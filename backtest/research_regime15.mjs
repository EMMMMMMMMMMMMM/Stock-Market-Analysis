/**
 * 2021 后结构走弱应对 · regime 代理变量探索（任务 2，进度清单 20260827）
 * 背景：OOS PF 2.16 vs IS 1.18，2021~2023 连续 3 年 PF<0.7——动量在 2021 后衰减
 * 任务 1 结论：动量 = 行业β + 个股特质混合 → 择时应做在个股信号层叠加 regime 过滤
 * 变量设计（全部只用截至信号周的数据，无未来函数）：
 *   A. 指数 MA40 上/下（已知基准：个股池全期 1.92→2.57，但 IS 段仅 1.18→1.22）
 *   B. 指数 52 周动量 正/负
 *   C. 指数波动率状态：沪深300 26 周已实现波动率，expanding 分位（高波动 = 分位≥60%）
 *   D. 动量拥挤度：过去 13 周全池 MACD 金叉候选数，expanding 分位（拥挤 = 分位≥70%）
 * 分析：354 笔逐笔标注变量后条件切分（OOS / IS / 全期 / 2021~2023 弱年段 / 分年）
 * 判定：能在 2021~2023 系统性降仓、且不明显削减 2024~2026 盈利交易者为有效变量
 * 用法：node backtest/research_regime15.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^(d|idx)_\d{6}_.*_日K_总回报\.csv$/;
const OOS_END = '2021-08-01';

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    bars.push({ date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5], amount: +p[6] });
  }
  return bars;
}
function toWeekly(bars) {
  const out = [];
  let cur = null, prevDow = null;
  for (const b of bars) {
    const dow = new Date(b.date + 'T00:00:00').getDay();
    const newWeek = prevDow == null || dow < prevDow;
    if (newWeek) { if (cur) out.push(cur); cur = { date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }; }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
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
    if (last >= bars.length) return { status: '持仓中' };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason };
}
function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  // aw=平均单笔盈利幅度 al=平均单笔亏损幅度 pl=盈亏比(均盈÷均亏)
  const aw = wins.length ? gw / wins.length : null;
  const al = losses.length ? gl / losses.length : null;
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null, aw, al, pl: aw != null && al > 0 ? aw / al : null };
}
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)} 盈亏比${st.pl == null ? '—' : st.pl.toFixed(2)}(均盈+${st.aw == null ? '—' : (st.aw * 100).toFixed(1)}% 均亏-${st.al == null ? '—' : (st.al * 100).toFixed(1)}%)` : '0笔';

// ---- 加载个股池 ----
const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_.+\.csv$/.test(f) && FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const weekly = toWeekly(readCsv(f));
  return { code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]) };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

// ---- 重建 354 笔主配置交易 ----
const trades = [];
for (const s of stocks) {
  const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
    if (sig.i <= lastExitI) continue;
    if (sig.i + 1 >= s.bars.length) continue;
    const e = s.bars[sig.i + 1];
    const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, 2.5, 20);
    if (tr.status !== '成交') continue;
    lastExitI = tr.exitIdx;
    trades.push({ netReturn: tr.netReturn, date: sig.date, code: s.code, name: s.name });
  }
}
console.log(`主配置交易: ${trades.length} 笔（应为 354）`);
console.log(`OOS: ${pfmt(stat(trades.filter((t) => t.date < OOS_END).map((t) => t.netReturn)))}`);
console.log(`IS:  ${pfmt(stat(trades.filter((t) => t.date >= OOS_END).map((t) => t.netReturn)))}\n`);

// ---- 指数 regime 变量（沪深300 周线，TR 口径）----
const idxFile = fs.readdirSync(DATA_DIR).find((f) => /^idx_000300_.*_日K_.+\.csv$/.test(f) && FILE_RE.test(f));
const idxWeekly = toWeekly(readCsv(idxFile));
const idxClose = idxWeekly.map((b) => b.close);
const idxMa40 = sma(idxClose, 40);
// 52 周动量
const mom52 = idxClose.map((c, i) => (i >= 52 ? c / idxClose[i - 52] - 1 : null));
// 26 周已实现波动率（周收益 std 年化）
const rets = idxClose.map((c, i) => (i === 0 ? 0 : c / idxClose[i - 1] - 1));
const vol26 = idxClose.map((_, i) => {
  if (i < 26) return null;
  const w = rets.slice(i - 25, i + 1);
  const m = w.reduce((a, b) => a + b, 0) / w.length;
  return Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / (w.length - 1)) * Math.sqrt(52);
});
// expanding 分位（只用截至 t 的历史，无未来数据）
const expandingPct = (series) => {
  const out = new Array(series.length).fill(null);
  const hist = [];
  for (let i = 0; i < series.length; i++) {
    if (series[i] != null) {
      hist.push(series[i]);
      const sorted = [...hist].sort((a, b) => a - b);
      out[i] = sorted.filter((v) => v <= series[i]).length / sorted.length;
    }
  }
  return out;
};
const volPct = expandingPct(vol26);

// ---- 动量拥挤度：过去 13 周全池 MACD 金叉候选数（B 方向全部级别）----
const crossDates = stocks.flatMap((s) => s.cands.filter((c) => c.side === 'B').map((c) => c.date)).sort();
const crossCount13 = idxWeekly.map((b, i) => {
  // 找到截至该周（含）的 13 周窗口内的金叉数；周索引与日期对齐用二分
  const cur = b.date;
  let lo = 0, hi = crossDates.length - 1, curIdx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (crossDates[mid] <= cur) { curIdx = mid; lo = mid + 1; } else hi = mid - 1; }
  if (curIdx < 0) return null;
  let start = curIdx;
  // 窗口起点：往前找 12 周（用周线索引近似：跳过 12 个周线 bar）
  const startDate = i >= 12 ? idxWeekly[i - 12].date : idxWeekly[0].date;
  lo = 0; hi = curIdx;
  let startIdx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (crossDates[mid] >= startDate) { startIdx = mid; hi = mid - 1; } else lo = mid + 1; }
  if (startIdx < 0) return null;
  return curIdx - startIdx + 1;
});
const crowdPct = expandingPct(crossCount13);

// ---- 逐笔标注变量 ----
const idxDateIdx = new Map(idxWeekly.map((b, i) => [b.date, i]));
for (const t of trades) {
  // 信号周对齐：找指数周线中 ≤ 信号日期的最近一周
  let j = -1;
  for (let i = idxWeekly.length - 1; i >= 0; i--) { if (idxWeekly[i].date <= t.date) { j = i; break; } }
  t.j = j;
  t.ma40Up = j >= 0 && idxMa40[j] != null && idxClose[j] > idxMa40[j];
  t.mom52Pos = j >= 0 && mom52[j] != null && mom52[j] > 0;
  t.volHigh = j >= 0 && volPct[j] != null && volPct[j] >= 0.6;
  t.crowded = j >= 0 && crowdPct[j] != null && crowdPct[j] >= 0.7;
}

// ---- 条件切分 ----
const WEAK = (t) => t.date >= '2021-01-01' && t.date < '2024-01-01'; // 2021~2023 弱年段
function cut(label, cond, keepTrue) {
  const inGroup = trades.filter((t) => keepTrue(t));
  const outGroup = trades.filter((t) => !keepTrue(t));
  const seg = (list, a, b) => list.filter((t) => t.date >= a && t.date < b);
  console.log(`\n--- ${label} ---`);
  console.log(`满足组   全期: ${pfmt(stat(inGroup.map((t) => t.netReturn)))}`);
  console.log(`         OOS:  ${pfmt(stat(seg(inGroup, '0000', OOS_END).map((t) => t.netReturn)))}`);
  console.log(`         IS:   ${pfmt(stat(seg(inGroup, OOS_END, '9999').map((t) => t.netReturn)))}`);
  console.log(`         21~23:${pfmt(stat(inGroup.filter(WEAK).map((t) => t.netReturn)))}`);
  console.log(`不满足组 全期: ${pfmt(stat(outGroup.map((t) => t.netReturn)))}`);
  console.log(`         OOS:  ${pfmt(stat(seg(outGroup, '0000', OOS_END).map((t) => t.netReturn)))}`);
  console.log(`         IS:   ${pfmt(stat(seg(outGroup, OOS_END, '9999').map((t) => t.netReturn)))}`);
  console.log(`         21~23:${pfmt(stat(outGroup.filter(WEAK).map((t) => t.netReturn)))}`);
  // 分年 PF（满足组）
  const byY = {};
  for (const t of inGroup) (byY[t.date.slice(0, 4)] ??= []).push(t.netReturn);
  console.log(`满足组分年PF: ` + Object.entries(byY).map(([y, l]) => `${y}:${stat(l).pf?.toFixed(2) ?? '∞'}`).join(' '));
  return { in: stat(inGroup.map((t) => t.netReturn)), out: stat(outGroup.map((t) => t.netReturn)) };
}

console.log('===== regime 代理变量条件切分（354 笔）=====');
const fA = cut('A. 沪深300 周线 MA40 上方（基准）', null, (t) => t.ma40Up);
const fB = cut('B. 沪深300 52 周动量为正', null, (t) => t.mom52Pos);
const fC = cut('C. 沪深300 波动率分位 < 60%（低波动）', null, (t) => !t.volHigh);
const fD = cut('D. 动量拥挤度分位 < 70%（不拥挤）', null, (t) => !t.crowded);

// ---- 组合试验：MA40 上 + 低波动 + 不拥挤 ----
console.log('\n===== 组合：MA40上 ∧ 低波动 ∧ 不拥挤 =====');
const combo = trades.filter((t) => t.ma40Up && !t.volHigh && !t.crowded);
const seg2 = (list, a, b) => list.filter((t) => t.date >= a && t.date < b);
console.log(`组合组 全期: ${pfmt(stat(combo.map((t) => t.netReturn)))}`);
console.log(`      OOS:  ${pfmt(stat(seg2(combo, '0000', OOS_END).map((t) => t.netReturn)))}`);
console.log(`      IS:   ${pfmt(stat(seg2(combo, OOS_END, '9999').map((t) => t.netReturn)))}`);
console.log(`      21~23:${pfmt(stat(combo.filter(WEAK).map((t) => t.netReturn)))}`);
const byY2 = {};
for (const t of combo) (byY2[t.date.slice(0, 4)] ??= []).push(t.netReturn);
console.log(`分年PF: ` + Object.entries(byY2).map(([y, l]) => `${y}:${stat(l).pf?.toFixed(2) ?? '∞'}`).join(' '));

fs.writeFileSync(path.resolve('backtest/output_v33/research_regime15.json'), JSON.stringify({
  base: { oos: stat(trades.filter((t) => t.date < OOS_END).map((t) => t.netReturn)), is: stat(trades.filter((t) => t.date >= OOS_END).map((t) => t.netReturn)), all: stat(trades.map((t) => t.netReturn)) },
  filters: { ma40: fA, mom52: fB, lowvol: fC, crowd: fD },
  combo: { all: stat(combo.map((t) => t.netReturn)), oos: stat(seg2(combo, '0000', OOS_END).map((t) => t.netReturn)), is: stat(seg2(combo, OOS_END, '9999').map((t) => t.netReturn)), weak: stat(combo.filter(WEAK).map((t) => t.netReturn)) },
}, null, 2));
console.log('\n已导出: backtest/output_v33/research_regime15.json');
