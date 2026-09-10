/**
 * 3I 结构重估警报（P3 报告监控题，2026-09-10）
 * 冻结口径：docs/设计方案_3I结构重估警报.md；权威依据：docs/BS信号计算逻辑.md 3I 节「监控」行
 * 判定阈值（3I 字面，不调参）：候选数 >25/年 且 已平仓胜率 <30% → 该年「结构重估警报」
 *   - 候选 = 周K MACD 零轴上金叉且非弱级（冷却前、生产门控前，与 3I 池温口径逐字一致）；
 *     已平仓 = V4.1 主仓 20周/2.5ATR 逐笔（在持仓阻塞同股后续信号，pool_weekly15 2026-08-31 去重口径）；
 *     MTM = 在持仓按数据末端收盘计浮动盈亏并入信号年（对照口径，防删失偏差误报，不改变主判定）
 * 锚点自检（AGENTS.md §3.3 第 5 条，任一不一致即 anchorOk=false，禁止解读）：
 *   ① 全期已平仓笔数 = diag 落盘 tradeByYear 求和，并与 pool 落盘 main.n 互检（动态，不写死快照数字）；
 *   ② candByYear / tradeByYear 与 research_2026_diag.json 逐位一致；
 *   ③ 末端年（跟随数据末端动态变化，非固定年份）MTM 对齐 pool_weekly15_tr.json 对应年份行。
 *   锚点目的是校验管线同构而非数据未变：data15tr 更新后先重跑 diag/pool_weekly15 重建权威落盘，锚点自动跟随。
 * 主池构成校验：动态锚点无法识别「缺股后 diag/pool 也基于残缺目录同源重建」与「改名后新旧文件同时残留」
 *   两类漂移，以 fetch_pool15.mjs 的 POOL 定义（版本控制内的单一事实源）为独立参照比对缺股/多股/
 *   同代码多文件重复/清单内部重复——任一不满足即 dataOk=false 禁止解读。
 * 红线：只报警不动作，ruleChangeAllowed 恒 false；manualReviewRequired 仅有效运行（anchorOk && dataOk）
 *   且末端进行中年（数据末端年 = 运行年；冻结快照/新年未补首根视为完整年）或本次新增触发年份时置真；
 *   比较基线 lastValidAlertYears 仅由有效运行刷新，无效运行携带旧有效基线。
 * 用法：node backtest/research_structure_alert.mjs（幂等，覆盖写 output_v33/structure_alert.json）
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;
const ANCHOR_DIAG = path.resolve('backtest/output_v33/research_2026_diag.json');
const ANCHOR_POOL = path.resolve('backtest/output_v33/pool_weekly15_tr.json');
const POOL_MANIFEST = path.resolve('backtest/fetch_pool15.mjs');
const OUT = path.resolve('backtest/output_v33/structure_alert.json');
const CAND_MIN = 25, WR_MAX = 0.30, BORDER_LO = 0.28, BORDER_HI = 0.32;

// ---------- 指标与管线（与 pool_weekly15.mjs / research_2026_diag.mjs 逐行同构） ----------
function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  let prevDate = null;
  for (let i = 1; i < lines.length; i++) {
    // 空白行单独忽略；列数不足的截断行直接抛异常（含文件名与行号），禁止静默丢弃导致指标序列少根
    if (!lines[i].trim()) continue;
    const p = lines[i].split(',');
    if (p.length < 7) throw new Error(`${file} 第 ${i + 1} 行仅 ${p.length} 列（<7，行情行疑似截断）`);
    // 空白数值单元格先拒绝：+'' 得 0 而非 NaN，会冒充合法的 0 绕过非有限与量额≥0 校验
    if (p.slice(1, 7).some((v) => v.trim() === '')) throw new Error(`${file} 第 ${i + 1} 行数值单元格为空`);
    // 日期须为真实日历日（YYYY-MM-DD）且逐行严格递增（重复/乱序拦截，防 toWeekly 并入错误周）
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p[0])) throw new Error(`${file} 第 ${i + 1} 行日期格式非法「${p[0]}」`);
    const [y, mo, d] = p[0].split('-').map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > new Date(y, mo, 0).getDate()) throw new Error(`${file} 第 ${i + 1} 行日期非真实日历日「${p[0]}」`);
    if (prevDate != null && p[0] <= prevDate) throw new Error(`${file} 第 ${i + 1} 行日期未严格递增「${p[0]}」（前值 ${prevDate}）`);
    prevDate = p[0];
    const b = { date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5], amount: +p[6] };
    // 非有限值（abc→NaN、溢出→Infinity）与 0 比较均为 false 会绕过价格校验，须先全字段 Number.isFinite
    if (![b.open, b.high, b.low, b.close, b.volume, b.amount].every(Number.isFinite) || b.open <= 0 || b.high <= 0 || b.low <= 0 || b.close <= 0 || b.volume < 0 || b.amount < 0) throw new Error(`${file} 第 ${i + 1} 行 ${b.date} 非法值（非有限或价格/量额越界）`);
    bars.push(b);
  }
  return bars;
}
function toWeekly(bars) {
  const out = [];
  let cur = null, prevDow = null;
  for (const b of bars) {
    const dow = new Date(b.date + 'T00:00:00').getDay();
    const newWeek = prevDow == null || dow < prevDow;
    if (newWeek) {
      if (cur) out.push(cur);
      cur = { date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
    }
    prevDow = dow;
  }
  if (cur) out.push(cur);
  return out;
}
function ema(vals, n) { const k = 2 / (n + 1), out = []; let prev = vals[0]; for (let i = 0; i < vals.length; i++) { prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k); out.push(prev); } return out; }
function macdSeries(closes) { const e12 = ema(closes, BASE.macdFast), e26 = ema(closes, BASE.macdSlow); const dif = e12.map((v, i) => v - e26[i]); return { dif, dea: ema(dif, BASE.macdSignal) }; }
function kdjSeries(bars) { const k = [], d = []; let ck = 50, cd = 50; for (let i = 0; i < bars.length; i++) { const s = Math.max(0, i - BASE.kdjN + 1); let hn = -Infinity, ln = Infinity; for (let j = s; j <= i; j++) { hn = Math.max(hn, bars[j].high); ln = Math.min(ln, bars[j].low); } const rsv = hn === ln ? 50 : ((bars[i].close - ln) / (hn - ln)) * 100; ck = (2 / 3) * ck + (1 / 3) * rsv; cd = (2 / 3) * cd + (1 / 3) * ck; k.push(ck); d.push(cd); } return { k, d }; }
function rsiWilder(closes, n = BASE.rsiN) { const out = new Array(closes.length).fill(null); if (closes.length <= n) return out; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; } let ag = g / n, al = l / n; out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; ag = (ag * (n - 1) + Math.max(d, 0)) / n; al = (al * (n - 1) + Math.max(-d, 0)) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function sma(vals, n) { const out = new Array(vals.length).fill(null); let sum = 0; for (let i = 0; i < vals.length; i++) { sum += vals[i]; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out[i] = sum / n; } return out; }
function trSeries(bars) { return bars.map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))); }
function atrWilder(bars, n = BASE.atrN) { const tr = trSeries(bars); const out = new Array(bars.length).fill(null); if (bars.length <= n) return out; let a = 0; for (let i = 1; i <= n; i++) a += tr[i]; a /= n; out[n] = a; for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; } return out; }
function adxWilder(bars, n = BASE.adxN) { const len = bars.length; const out = new Array(len).fill(null); if (len < 2 * n + 1) return out; const tr = trSeries(bars); const pdm = [0], ndm = [0]; for (let i = 1; i < len; i++) { const up = bars[i].high - bars[i - 1].high; const dn = bars[i - 1].low - bars[i].low; pdm.push(up > dn && up > 0 ? up : 0); ndm.push(dn > up && dn > 0 ? dn : 0); } let str = 0, sp = 0, sn = 0; for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; } const dxs = []; const pushDx = () => { const dip = str === 0 ? 0 : (100 * sp) / str; const din = str === 0 ? 0 : (100 * sn) / str; const sum = dip + din; dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum); }; pushDx(); for (let i = n + 1; i < len; i++) { str = str - str / n + tr[i]; sp = sp - sp / n + pdm[i]; sn = sn - sn / n + ndm[i]; pushDx(); } let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n; out[2 * n - 1] = adx; for (let i = n; i < dxs.length; i++) { adx = (adx * (n - 1) + dxs[i]) / n; out[n + i - 1] = adx; } return out; }
function volMa5Prev(volumes) { const out = new Array(volumes.length).fill(null); for (let t = 5; t < volumes.length; t++) { let s = 0; for (let j = t - 5; j < t; j++) s += volumes[j]; out[t] = s / 5; } return out; }

function buildAll(bars, code) {
  const closes = bars.map((b) => b.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(bars);
  const rsi = rsiWilder(closes);
  const ma60 = sma(closes, BASE.ma60);
  const atr = atrWilder(bars);
  const adx = adxWilder(bars);
  const vma5 = volMa5Prev(bars.map((b) => b.volume));
  const oscEvents = [];
  for (let i = 1; i < bars.length; i++) {
    if (k[i] > d[i] && k[i - 1] < d[i - 1] && k[i - 1] < 20) oscEvents.push({ i, dir: 'B', used: false });
    if (k[i] < d[i] && k[i - 1] > d[i - 1] && k[i - 1] > 80) oscEvents.push({ i, dir: 'S', used: false });
    if (rsi[i - 1] != null && rsi[i] != null) {
      if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', used: false });
      if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', used: false });
    }
  }
  const cands = [];
  for (let t = 64; t < bars.length; t++) {
    const golden = dif[t] > dea[t] && dif[t - 1] <= dea[t - 1];
    const dead = dif[t] < dea[t] && dif[t - 1] >= dea[t - 1];
    if (!golden && !dead) continue;
    const side = golden ? 'B' : 'S';
    const bar = bars[t], m = ma60[t];
    const slopeUp = ma60[t - 5] != null && m > ma60[t - 5];
    const slopeDown = ma60[t - 5] != null && m < ma60[t - 5];
    const atrRatio = atr[t] != null && bar.close > 0 ? atr[t] / bar.close : null;
    const trendOk = side === 'B' ? (bar.close > m || slopeUp) : (bar.close < m || slopeDown);
    const win = oscEvents.filter((e) => !e.used && e.dir === side && e.i >= t - (BASE.confirmWindow - 1) && e.i <= t);
    if (win.length > 0) win.forEach((e) => { e.used = true; });
    const volScore = vma5[t] != null && bar.volume > vma5[t] ? 1 : 0;
    const confirm = (trendOk ? 1 : 0) + (win.length > 0 ? 1 : 0) + volScore;
    const zeroAbove = golden && dea[t] > 0;
    const zeroBelow = dead && dea[t] < 0;
    const counterTrend = side === 'B' ? bar.close < m : bar.close > m;
    let level;
    if (counterTrend) level = confirm >= 3 ? 'mid' : 'weak';
    else if (side === 'B') {
      if (zeroAbove && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= BASE.strongAdxMin) level = 'strong';
      else if (zeroAbove && confirm === 1) level = 'mid';
      else if (!zeroAbove && confirm >= 2) level = 'mid';
      else level = 'weak';
    } else {
      if (zeroBelow && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= BASE.strongAdxMin) level = 'strong';
      else if (zeroBelow && confirm === 1) level = 'mid';
      else if (!zeroBelow && confirm >= 2) level = 'mid';
      else level = 'weak';
    }
    cands.push({ symbol: code, i: t, date: bar.date, side, level, atr: atr[t], atrRatio, confirm, counterTrend, zeroAbove, close: bar.close });
  }
  return cands;
}
function applyCooldown(cands, tiers) {
  const cd = { low: { same: 6, rev: 2 }, mid: { same: 8, rev: 3 }, high: { same: 10, rev: 4 } };
  const fired = [];
  let lastB = -Infinity, lastS = -Infinity;
  for (const c of cands) {
    const tier = c.atrRatio == null ? 'mid' : c.atrRatio <= tiers.t1 ? 'low' : c.atrRatio <= tiers.t2 ? 'mid' : 'high';
    const r = cd[tier];
    if (c.side === 'B' && c.i - lastS < r.rev) continue;
    if (c.side === 'S' && c.i - lastB < r.rev) continue;
    if (c.side === 'B' && c.i - lastB < r.same && c.level !== 'strong') continue;
    if (c.side === 'S' && c.i - lastS < r.same && c.level !== 'strong') continue;
    if (c.side === 'B') lastB = c.i; else lastS = c.i;
    fired.push(c);
  }
  return fired;
}
function simulateWeekly(bars, sig, entryIdx, entryRaw, stopAtr, timeExit) {
  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const R = stopAtr * sig.atr;
  let stop = entryRaw - R;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, beDone = false;
  const last = entryIdx + timeExit - 1;
  for (let j = entryIdx; j < Math.min(bars.length, entryIdx + timeExit); j++) {
    const b = bars[j];
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '跳空止损'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出'); break; }
    hi = Math.max(hi, b.high);
    if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
    if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
  }
  if (exitIdx < 0) {
    if (last >= bars.length) return { status: '持仓中', entry };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason };
}

// ---------- 数据加载与质量检查 ----------
const dq = { stockN: 0, dateRange: { first: null, last: null }, dataEndDaily: null, weeklyLastDateByStock: {}, dailyLastDateByStock: {}, missingFiles: [], anomalyFiles: [], latestYear: null, expectedStockN: 0, missingExpectedCodes: [], extraCodes: [], duplicatePresentCodes: [], duplicateExpectedCodes: [] };
const stocks = [];
const seenCodeFile = {};
for (const f of fs.readdirSync(DATA_DIR).filter((x) => FILE_RE.test(x)).sort()) {
  let daily = null;
  try { daily = readCsv(f); } catch (err) { dq.anomalyFiles.push(`${f}: ${err.message}`); continue; }
  if (daily.length === 0) { dq.missingFiles.push(`${f}: 解析 0 根日K`); continue; }
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  // 同代码多文件（改名残留等）：重复文件不参与计算，记入重复清单 → dataOk=false 禁止解读
  if (seenCodeFile[m[1]]) { dq.duplicatePresentCodes.push(`${m[1]}（${seenCodeFile[m[1]]} 与 ${f}）`); continue; }
  seenCodeFile[m[1]] = f;
  const lastDaily = daily[daily.length - 1].date;
  if (!dq.dataEndDaily || lastDaily > dq.dataEndDaily) dq.dataEndDaily = lastDaily;
  dq.dailyLastDateByStock[m[1]] = lastDaily;
  const weekly = toWeekly(daily);
  if (weekly.length < 65) dq.anomalyFiles.push(`${f}: 周K 仅 ${weekly.length} 根（<65，无法产生候选）`);
  stocks.push({ code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]) });
}
for (const s of stocks) {
  const first = s.bars[0].date, last = s.bars[s.bars.length - 1].date;
  dq.weeklyLastDateByStock[s.code] = last; // 周 K 末根（date 为周首日），仅落盘展示；一致性校验用日 K 末端
  if (!dq.dateRange.first || first < dq.dateRange.first) dq.dateRange.first = first;
  if (!dq.dateRange.last || last > dq.dateRange.last) dq.dateRange.last = last;
}
dq.stockN = stocks.length;
dq.latestYear = dq.dateRange.last ? dq.dateRange.last.slice(0, 4) : null;

// 主池构成校验：以 fetch_pool15.mjs 的 POOL 定义为独立参照（解析文本，无副作用）
const manifestSrc = fs.existsSync(POOL_MANIFEST) ? fs.readFileSync(POOL_MANIFEST, 'utf8') : '';
const expectedCodes = [...manifestSrc.matchAll(/\['(\d{6})',\s*'[^']+'\]/g)].map((m) => m[1]);
const presentCodes = stocks.map((s) => s.code);
dq.expectedStockN = expectedCodes.length;
dq.missingExpectedCodes = expectedCodes.filter((c) => !presentCodes.includes(c));
dq.extraCodes = presentCodes.filter((c) => !expectedCodes.includes(c));
// 清单内部重复（权威源理论不该有，防御性校验）：同代码在 POOL 出现多次
dq.duplicateExpectedCodes = [...new Set(expectedCodes.filter((c, i) => expectedCodes.indexOf(c) !== i))];

// ---------- 主仓流水（去重口径：在持仓阻塞同股后续信号） ----------
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };
const trades = [];
const openTrades = [];
for (const s of stocks) {
  const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak') continue;
    if (sig.i <= lastExitI) continue;
    if (!sig.zeroAbove) continue;
    if (sig.i + 1 >= s.bars.length) continue;
    const e = s.bars[sig.i + 1];
    const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, 2.5, 20);
    if (tr.status !== '成交') {
      lastExitI = s.bars.length - 1;
      const lastClose = s.bars[s.bars.length - 1].close;
      openTrades.push({ date: sig.date, code: s.code, name: s.name, unreal: (lastClose * (1 - BASE.slippage) * (1 - BASE.sellCost)) / tr.entry - 1 });
      continue;
    }
    lastExitI = tr.exitIdx;
    trades.push({ date: sig.date, code: s.code, name: s.name, netReturn: tr.netReturn });
  }
}

// ---------- 逐年统计（候选口径：冷却前、生产门控前，与 3I 池温一致） ----------
const candByYear = {};
for (const s of stocks) for (const c of s.cands) {
  if (c.side !== 'B' || !c.zeroAbove || c.level === 'weak') continue;
  const y = c.date.slice(0, 4);
  candByYear[y] = (candByYear[y] ?? 0) + 1;
}
const closedByYear = {}, openByYear = {};
for (const t of trades) { const y = t.date.slice(0, 4); (closedByYear[y] ??= []).push(t.netReturn); }
for (const t of openTrades) { const y = t.date.slice(0, 4); (openByYear[y] ??= []).push(t.unreal); }
const tradeByYear = {}; for (const y of Object.keys(closedByYear)) tradeByYear[y] = closedByYear[y].length;
// 末端年进行中判定：数据末端年 = 运行年才是未完整年；冻结历史快照复跑或新年尚未补入首根数据时，末端年已是完整年
const latestYearInProgress = dq.latestYear != null && dq.latestYear === String(new Date().getFullYear());

const yearKeys = [...new Set([...Object.keys(candByYear), ...Object.keys(closedByYear), ...Object.keys(openByYear)])].sort();
const yearRows = yearKeys.map((y) => {
  const closed = closedByYear[y] ?? [], open = openByYear[y] ?? [];
  const closedN = closed.length, mtmOpenN = open.length, mtmCombinedN = closedN + mtmOpenN;
  const combined = [...closed, ...open];
  const winRate = closedN ? closed.filter((v) => v > 0).length / closedN : null;
  const meanRet = closedN ? closed.reduce((a, b) => a + b, 0) / closedN : null;
  const mtmOpenMeanRet = mtmOpenN ? open.reduce((a, b) => a + b, 0) / mtmOpenN : null;
  const mtmCombinedWinRate = mtmCombinedN ? combined.filter((v) => v > 0).length / mtmCombinedN : null;
  const mtmCombinedMeanRet = mtmCombinedN ? combined.reduce((a, b) => a + b, 0) / mtmCombinedN : null;
  const candN = candByYear[y] ?? 0;
  const alert = candN > CAND_MIN && winRate != null && winRate < WR_MAX;
  const mtmAlert = candN > CAND_MIN && mtmCombinedWinRate != null && mtmCombinedWinRate < WR_MAX;
  const borderline = candN > CAND_MIN && winRate != null && winRate >= BORDER_LO && winRate <= BORDER_HI;
  let note = y === dq.latestYear
    ? (latestYearInProgress ? '数据末端年进行中：已平仓口径受删失偏差压低，人工复核须同看 MTM 对照口径' : '数据末端年为完整年（冻结快照或新年未补首根），不按删失偏差解读')
    : (candN > CAND_MIN && closedN === 0 ? '候选回暖但尚无已平仓样本，无法判定（false 为字面口径）' : '');
  return { year: y, candN, closedN, winRate, meanRet, mtmOpenN, mtmOpenMeanRet, mtmCombinedN, mtmCombinedWinRate, mtmCombinedMeanRet, alert, mtmAlert, borderline, note };
});

// ---------- 锚点自检（AGENTS.md §3.3：不一致禁止解读） ----------
// 锚点目的：校验本脚本管线与 diag/pool 权威管线同构（而非校验数据未变）——全部期望值从权威落盘动态读取，
// 不写死快照数字；主池 data15tr 更新后先重跑 diag/pool_weekly15 重建权威落盘，本脚本锚点即自动跟随新口径。
const anchorDiffs = [];
let diagJson = null, poolJson = null;
try { diagJson = JSON.parse(fs.readFileSync(ANCHOR_DIAG, 'utf8')); } catch { anchorDiffs.push('锚点文件缺失或不可解析：research_2026_diag.json（主池数据更新后须先重跑 research_2026_diag.mjs）'); }
try { poolJson = JSON.parse(fs.readFileSync(ANCHOR_POOL, 'utf8')); } catch { anchorDiffs.push('锚点文件缺失或不可解析：pool_weekly15_tr.json（主池数据更新后须先重跑 pool_weekly15.mjs tr）'); }
const diagTradeByYear = diagJson?.tradeByYear ?? {};
const expectedN = Object.values(diagTradeByYear).reduce((a, b) => a + b, 0);
if (diagJson && expectedN > 0 && trades.length !== expectedN) anchorDiffs.push(`全期已平仓 ${trades.length} 笔 ≠ diag 落盘 ${expectedN} 笔`);
if (diagJson && poolJson && poolJson.main?.n != null && expectedN !== poolJson.main.n) anchorDiffs.push(`diag 落盘 ${expectedN} 笔 ≠ pool 落盘 ${poolJson.main.n} 笔（两权威快照互不一致，先重建）`);
if (diagJson) {
  const cmp = (mine, ref, label) => {
    const mk = [...new Set([...Object.keys(mine), ...Object.keys(ref)])].sort();
    for (const y of mk) if ((mine[y] ?? 0) !== (ref[y] ?? 0)) anchorDiffs.push(`${label}[${y}] ${mine[y] ?? 0} ≠ 权威 ${ref[y] ?? 0}`);
  };
  cmp(candByYear, diagJson.candByYear ?? {}, 'candByYear');
  cmp(tradeByYear, diagTradeByYear, 'tradeByYear');
}
if (poolJson) {
  // 末端年 MTM 锚点跟随数据末端年份（动态）：数据更新跨年后自动对齐 pool 落盘的新末端年行
  const LY = dq.latestYear;
  const ref = poolJson.years?.[LY], my = yearRows.find((r) => r.year === LY);
  const near = (a, b) => a != null && b != null && Math.abs(a - b) < 1e-9;
  if (!ref || !my) anchorDiffs.push(`锚点缺失：pool_weekly15_tr.json years[${LY}] 或本脚本 ${LY} 年行（主池数据更新后须先重跑 pool_weekly15.mjs tr）`);
  else {
    if (my.closedN !== ref.n) anchorDiffs.push(`${LY} 已平仓 ${my.closedN} 笔 ≠ 权威 ${ref.n} 笔`);
    if (my.winRate !== ref.wr) anchorDiffs.push(`${LY} 已平仓胜率 ${my.winRate} ≠ 权威 ${ref.wr}`);
    if (!near(my.meanRet, ref.mean)) anchorDiffs.push(`${LY} 已平仓期望 ${my.meanRet} ≠ 权威 ${ref.mean}`);
    if (my.mtmOpenN !== ref.mtm?.openN) anchorDiffs.push(`${LY} 在持仓 ${my.mtmOpenN} 笔 ≠ 权威 ${ref.mtm?.openN} 笔`);
    if (!near(my.mtmOpenMeanRet, ref.mtm?.openMean)) anchorDiffs.push(`${LY} 在持仓均值 ${my.mtmOpenMeanRet} ≠ 权威 ${ref.mtm?.openMean}`);
    if (my.mtmCombinedN !== ref.n + ref.mtm?.openN) anchorDiffs.push(`${LY} 含浮动 ${my.mtmCombinedN} 笔 ≠ 权威 ${ref.n + (ref.mtm?.openN ?? 0)} 笔`);
    if (!near(my.mtmCombinedMeanRet, ref.mtm?.combinedMean)) anchorDiffs.push(`${LY} 含浮动均值 ${my.mtmCombinedMeanRet} ≠ 权威 ${ref.mtm?.combinedMean}`);
  }
}
const anchorOk = anchorDiffs.length === 0;
// 数据完整性：无缺失/异常文件 + 全部股票日 K 末端对齐 + 主池构成对齐权威清单（任一不满足 → dataOk=false，禁止解读）
// 末端一致性必须用日 K 末端：周 K 末根 date 是周首日，个股停在周中时其周 K 末端仍与全池同周，会掩盖截断漂移
const lastDateSet = new Set(Object.values(dq.dailyLastDateByStock));
const dataIssues = [
  ...dq.missingFiles,
  ...dq.anomalyFiles,
  ...(dq.expectedStockN === 0 ? ['权威主池清单解析失败：fetch_pool15.mjs 的 POOL 未解析到任何代码'] : []),
  ...dq.missingExpectedCodes.map((c) => `主池缺股 ${c}（在权威清单中但 data15tr 无有效数据）`),
  ...dq.extraCodes.map((c) => `主池多股 ${c}（data15tr 有数据但不在权威清单中）`),
  ...dq.duplicatePresentCodes.map((d) => `主池股票文件重复：${d}（同代码多文件残留，清理后重跑）`),
  ...dq.duplicateExpectedCodes.map((c) => `权威清单代码重复：${c}（fetch_pool15.mjs POOL 中出现多次）`),
  ...(dq.stockN === 0 ? ['data15tr 无任何可解析股票'] : []),
  ...(lastDateSet.size !== 1 ? [`股票日K末端日期分布不唯一：${[...lastDateSet].join('、')}`] : []),
];
const dataOk = dataIssues.length === 0;

// ---------- verdict（机器可读，三层结论分开写） ----------
const alertYears = yearRows.filter((r) => r.alert).map((r) => r.year), borderlineYears = yearRows.filter((r) => r.borderline).map((r) => r.year), latestRow = yearRows.find((r) => r.year === dq.latestYear);
const latestYearAlertRaw = latestRow?.alert ?? false;
const latestYearAlert = latestYearInProgress && latestYearAlertRaw; // 完整末端年触发只算存量，不计复核标记
const historicalAlertYears = latestYearInProgress ? alertYears.filter((y) => y !== dq.latestYear) : alertYears.slice();
// 比较基线：仅有效运行刷新 lastValidAlertYears，无效运行携带旧有效基线（防丢年后误报新增/吞掉新警报）
let prevValidAlertYears = null;
try { const pv = JSON.parse(fs.readFileSync(OUT, 'utf8'))?.verdict; prevValidAlertYears = pv?.lastValidAlertYears !== undefined ? pv.lastValidAlertYears : pv?.alertYears ?? null; } catch {}
const newAlertYears = prevValidAlertYears == null ? [] : alertYears.filter((y) => !prevValidAlertYears.includes(y));
const validRun = anchorOk && dataOk; // manualReviewRequired 只代表「当前/新增周期需人工处理」：历史存量、无效运行均不置真
const manualReviewRequired = validRun && (latestYearAlert || newAlertYears.length > 0);
const latestYearStatus = {
  year: dq.latestYear, inProgress: latestYearInProgress, alert: latestYearAlertRaw, candN: latestRow?.candN ?? 0,
  closedN: latestRow?.closedN ?? 0, winRate: latestRow?.winRate ?? null, mtmCombinedN: latestRow?.mtmCombinedN ?? 0,
  mtmCombinedWinRate: latestRow?.mtmCombinedWinRate ?? null, mtmCombinedMeanRet: latestRow?.mtmCombinedMeanRet ?? null,
  mtmAlert: latestRow?.mtmAlert ?? false,
  note: latestYearInProgress ? '进行中年已平仓胜率受删失偏差压低（3I 已证明），复核须同时看 MTM 对照口径' : '数据末端年为完整年（冻结快照或新年未补首根），不按删失偏差解读',
};
const verdict = {
  anchorOk, dataOk, anchorDiffs, alertYears, historicalAlertYears, latestYearAlert, newAlertYears, borderlineYears, latestYearStatus,
  lastValidAlertYears: validRun ? alertYears : prevValidAlertYears, baselineUpdated: validRun,
  manualReviewRequired, ruleChangeAllowed: false,
  conclusionLevel: {
    raw: anchorOk && dataOk
      ? `原始计算通过锚点自检：全期已平仓 ${trades.length} 笔（对齐 diag 落盘 ${expectedN}）、candByYear/tradeByYear 与 diag 逐年逐位一致、末端年 ${dq.latestYear} MTM 对齐 pool 权威口径（已平仓 ${latestRow?.closedN ?? 0} 笔、在持仓 ${latestRow?.mtmOpenN ?? 0} 笔、含浮动 ${latestRow?.mtmCombinedN ?? 0} 笔）`
      : `锚点或数据完整性未通过（${[...anchorDiffs, ...dataIssues].join('；')}），本次结果禁止解读，先排查数据更新或口径漂移`,
    alert: alertYears.length
      ? `触发 3I 结构重估警报年份（全清单）：${alertYears.join('、')}${borderlineYears.length ? `；压线标记：${borderlineYears.join('、')}（28%~32%，不改变判定布尔）` : ''}；其中历史存量 ${historicalAlertYears.join('、') || '无'}、末端年（${latestYearInProgress ? '进行中' : '完整'}）触发${latestYearAlertRaw ? '是' : '否'}、本次新增 ${newAlertYears.join('、') || '无'}——manualReviewRequired=${manualReviewRequired}`
      : '无年份触发 3I 结构重估警报（候选 >25/年 且 已平仓胜率 <30% 未同时成立）',
    action: '不构成任何规则改动（ruleChangeAllowed=false）：manualReviewRequired 仅在有效运行（anchorOk && dataOk）且末端进行中年或本次新增年份触发时置真——历史存量、无效运行、完整末端年复跑均不置真；比较基线 lastValidAlertYears 仅由有效运行刷新（无效运行携带旧基线防污染），触发后按设计方案 §3.5 人工复核流程处理，禁止从本脚本派生停开/降仓/过滤动作',
  },
};

// ---------- 落盘与控制台 ----------
const meta = {
  script: 'backtest/research_structure_alert.mjs',
  timeframe: 'weekly', runAt: new Date().toISOString(),
  dataDir: 'backtest/data15tr', dataEnd: dq.dataEndDaily,
  thresholds: { candMin: CAND_MIN, wrMax: WR_MAX, borderlineLo: BORDER_LO, borderlineHi: BORDER_HI },
  criteria: {
    candidate: '周K MACD 零轴上金叉且非弱级（applyCooldown 冷却前、生产门控前，与 3I 池温口径一致）',
    closed: 'V4.1 主仓 20周/2.5ATR 已平仓逐笔（在持仓阻塞同股后续信号，pool_weekly15 2026-08-31 去重口径）',
    mtm: '在持仓按数据末端收盘计浮动盈亏并入信号年（对照口径，不改变主判定）',
  },
  anchors: ['全期已平仓笔数对齐 diag 落盘 tradeByYear 求和，并与 pool 落盘 main.n 互检（动态，不写死快照数字）',
    'candByYear/tradeByYear 对齐 research_2026_diag.json',
    `末端年 MTM 对齐 pool_weekly15_tr.json（跟随数据末端年份 ${dq.latestYear} 动态）`],
  dataQuality: dq,
};
fs.writeFileSync(OUT, JSON.stringify({ meta, years: yearRows, verdict }, null, 2));

const pct = (v) => v == null ? '  —  ' : `${(v * 100).toFixed(1)}%`, ret = (v) => v == null ? '    —   ' : `${(v * 100).toFixed(2)}%`;
console.log(`===== 3I 结构重估警报（P3）=====`);
console.log(`数据：${dq.stockN} 股 · 日K ${dq.dateRange.first} 起 至 ${dq.dataEndDaily}（周K 末根 ${dq.dateRange.last}）· TR 总回报口径（候选 ${Object.values(candByYear).reduce((a, b) => a + b, 0)} 个，已平仓 ${trades.length} 笔，在持仓 ${openTrades.length} 笔）`);
console.log(`锚点：${anchorOk ? `全部通过（全期 ${trades.length} 笔对齐 diag/pool 落盘 / candByYear / tradeByYear / 末端年 ${dq.latestYear} MTM）` : '未通过，禁止解读'}`);
if (anchorDiffs.length) anchorDiffs.forEach((d) => console.log(`  ✗ ${d}`));
console.log(`主池构成：${stocks.length}/${dq.expectedStockN} 对齐 fetch_pool15.mjs 权威清单`);
if (!dataOk) dataIssues.forEach((d) => console.log(`  ✗ ${d}`));
console.log(`\n年份  候选  平仓  胜率   期望     含浮动(笔/胜率/期望)          判定`);
for (const r of yearRows) {
  const flag = r.alert ? (r.borderline ? '⚠ 触发（压线）' : '⚠ 触发') : r.borderline ? '压线' : r.year === dq.latestYear ? '进行中' : '—';
  const mtm = r.mtmOpenN ? `+${r.mtmOpenN} → ${r.mtmCombinedN}笔 ${pct(r.mtmCombinedWinRate)} ${ret(r.mtmCombinedMeanRet)}` : '—（无在持仓）';
  console.log(`${r.year}  ${String(r.candN).padStart(4)}  ${String(r.closedN).padStart(4)}  ${pct(r.winRate)}  ${ret(r.meanRet)}  ${mtm.padEnd(30)}  ${flag}`);
}
console.log(`\n触发与提示：`);
console.log(`  警报年份全清单（候选 >25 且 已平仓胜率 <30%）：${alertYears.length ? alertYears.join('、') : '无'}`);
console.log(`  其中历史存量：${historicalAlertYears.length ? historicalAlertYears.join('、') : '无'}（已过去的结构恶化年，不置人工复核标记）`);
console.log(`  本次新增（相对上次有效基线）：${newAlertYears.length ? newAlertYears.join('、') : '无'}`);
console.log(`  压线标记（候选 >25 且 胜率 28%~32%）：${borderlineYears.length ? borderlineYears.join('、') : '无'}`);
console.log(`  MTM 对照触发：${yearRows.filter((r) => r.mtmAlert).map((r) => r.year).join('、') || '无'}`);
console.log(`  数据末端年 ${dq.latestYear}：${latestYearInProgress ? '进行中' : '完整年（冻结快照或新年未补首根）'}${latestYearAlertRaw ? ' 且已触发警报' : '，未触发'}——已平仓 ${latestRow?.closedN ?? 0} 笔 ${pct(latestRow?.winRate)}，含浮动 ${latestRow?.mtmCombinedN ?? 0} 笔 ${pct(latestRow?.mtmCombinedWinRate)} ${ret(latestRow?.mtmCombinedMeanRet)}${latestYearInProgress ? '，按删失偏差优先解释' : ''}`);
console.log(`  比较基线 lastValidAlertYears=${JSON.stringify(verdict.lastValidAlertYears)}（本次${validRun ? '有效运行，已刷新' : '无效运行，携带旧有效基线'}）`);
console.log(`  manualReviewRequired=${manualReviewRequired}（有效运行且末端年或新增触发时才置真；历史存量、无效运行、完整末端年复跑均不置真）`);
console.log(`\n===== verdict（三层结论）=====`);
console.log(`[原始计算] ${verdict.conclusionLevel.raw}`);
console.log(`[警报判定] ${verdict.conclusionLevel.alert}`);
console.log(`[行动边界] ${verdict.conclusionLevel.action}`);
console.log(`\n落盘：${OUT}`);
