/**
 * 「二次启动」跨池复验（设计方案_二次启动机制落地.md · P0，2026-09-08）
 * 机制：金叉前 10~13 周存在已确认顶部形态/已验证顶背离的 B 信号双段更优（3L 留存洞见①，
 *   三次独立复现：3L 主发现 / 3M pattern 因子反向佐证 / 3N k3 深回撤佐证）
 * 口径：与 research_pattern_gate.mjs 逐条同构（netReturn 口径，无 T 层/无仓位分级）——
 *   slice = 信号周及之前的周K（无未来函数）；weeksAgo 按关键点计；
 *   命中（w 周）= 已确认形态（confirmed）∪ 已验证背离（verified），0 ≤ weeksAgo ≤ w
 * 判定（预注册，见设计方案 §3.1，任一失败即否决）：
 *   ① 科技池 IS 段（≥2021-08）：13 周命中组 vs 池内基线，胜率差 ≥ +5pp 且期望差 > 0
 *   ② 剔 Top3 大赢家后胜率差方向保留（> 0）
 *   ③ 10 周窗与 13 周窗胜率差同向（符号翻转即否决）
 * 自检：主池 354 笔须逐位复现 3L 节表格（10 周 IS 11 笔 55%/+6.38%、13 周 IS 20 笔 50%/+3.14%），不符即中止
 * 解读警示：科技池按 2026-09-06 市值筛选有幸存者/赢家偏差；同板块相关性强，有效样本 ≈ 名义 1/3~1/2
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_second_start.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------- 形态/背离模块：直接引前端 TS 源（Node 原生类型剥离 + register-ts 相对导入钩子） ----------
const { detectTopPatterns } = await import(pathToFileURL(path.resolve('app/src/core/patterns.ts')).href);
const { topDivergences } = await import(pathToFileURL(path.resolve('app/src/core/divergence.ts')).href);

// ---------- 回测引擎侧（逐行照搬 research_pattern_gate.mjs，TR 口径） ----------
const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const TR_DIR = path.resolve('backtest/data15tr');
const TECH_DIR = path.resolve('backtest/data15tech');
const OUT_DIR = path.resolve('backtest/output_secondstart');
const OOS_END = '2021-08-01';
const W_MAIN = 13, W_SUB = 10; // 主口径 13 周 / 稳健性参照 10 周（预注册）

function readCsv(file) {
  const raw = fs.readFileSync(path.join(TR_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    bars.push({ date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5], amount: +p[6] });
  }
  return bars;
}
/** 扩池 JSON：cols=[date,open,close,high,low,volume,amount]，rows 按行数组 */
function readTechJson(file) {
  const j = JSON.parse(fs.readFileSync(path.join(TECH_DIR, file), 'utf8'));
  return j.rows.map((r) => ({ date: r[0], open: r[1], high: r[3], low: r[4], close: r[2], volume: r[5], amount: r[6] }));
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
      cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low);
      cur.close = b.close; cur.volume += b.volume;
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
    if (rsi[i - 1] != null && rsi[i] != null) { if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', used: false }); if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', used: false }); }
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
    const counterTrend = side === 'B' ? bar.close < m : bar.close > m;
    let level;
    if (counterTrend) level = confirm >= 3 ? 'mid' : 'weak';
    else if (side === 'B') {
      if (zeroAbove && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= BASE.strongAdxMin) level = 'strong';
      else if (zeroAbove && confirm === 1) level = 'mid';
      else if (!zeroAbove && confirm >= 2) level = 'mid';
      else level = 'weak';
    } else {
      if (!zeroAbove) level = confirm >= 2 ? 'mid' : 'weak';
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
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 + 0 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason };
}

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

/** 跑一个池（netReturn 口径，与 pattern_gate run(2.5,20,true) 同构；数据边缘在持仓不入统计） */
function runPool(stocks) {
  for (const s of stocks) s.dateIdx = new Map(s.bars.map((b, i) => [b.date, i]));
  const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
  const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
  const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };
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
      if (tr.status !== '成交') { lastExitI = s.bars.length - 1; continue; }
      lastExitI = tr.exitIdx;
      trades.push({ netReturn: tr.netReturn, date: sig.date, code: s.code, name: s.name, sigI: sig.i, s });
    }
  }
  trades.sort((a, b) => (a.date < b.date ? -1 : 1));
  return trades;
}

/** 二次启动标注：每笔交易在信号周时点回看（无未来函数），weeksAgo 按关键点计 */
function tagSecondStart(trades) {
  for (const t of trades) {
    const s = t.s;
    const slice = s.bars.slice(0, t.sigI + 1); // 只用信号周及之前
    t.pats = detectTopPatterns(slice).map((p) => ({ type: p.type, status: p.status, weeksAgo: t.sigI - s.dateIdx.get(p.date) }));
    t.divs = topDivergences(slice).map((d) => ({ kind: d.kind, status: d.status, weeksAgo: t.sigI - s.dateIdx.get(d.date) }));
  }
}
const hit = (t, w) =>
  t.pats.some((p) => p.weeksAgo >= 0 && p.weeksAgo <= w && p.status === 'confirmed') ||
  t.divs.some((d) => d.weeksAgo >= 0 && d.weeksAgo <= w && d.status === 'verified');

/* ==================== 主流程 ==================== */

// ① 主池（data15tr，自检锚）
const trFiles = fs.readdirSync(TR_DIR).filter((f) => /^d_\d{6}_.*_日K_总回报\.csv$/.test(f));
const mainPool = trFiles.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const bars = toWeekly(readCsv(f));
  return { code: m[1], name: m[2], bars, cands: buildAll(bars, m[1]) };
});
const mainTrades = runPool(mainPool);
tagSecondStart(mainTrades);

// ② 自检：主池须逐位复现 3L 节表格（防脚本漂移，不符即中止）
const isOf = (list) => list.filter((t) => t.date >= OOS_END);
const oosOf = (list) => list.filter((t) => t.date < OOS_END);
console.log('===== ① 主池自检（netReturn 口径，须逐位复现 3L 节表格） =====');
const selfCheck = [];
for (const w of [W_SUB, W_MAIN]) {
  const hitTrades = mainTrades.filter((t) => hit(t, w));
  const is = stat(isOf(hitTrades).map((t) => t.netReturn)), oos = stat(oosOf(hitTrades).map((t) => t.netReturn));
  const expect = w === W_SUB ? { isN: 11, isWr: 0.55, isMean: 0.0638 } : { isN: 20, isWr: 0.50, isMean: 0.0314 };
  const ok = is && is.n === expect.isN && Math.abs(is.wr - expect.isWr) < 0.005 && Math.abs(is.mean - expect.isMean) < 0.0005;
  selfCheck.push(ok);
  console.log(`${w} 周窗命中 全期 ${pfmt(stat(hitTrades.map((t) => t.netReturn)))}`);
  console.log(`  IS: ${pfmt(is)} | OOS: ${pfmt(oos)} ${ok ? '✓ 对齐 3L' : '✗ 不符预期 ' + JSON.stringify(expect)}`);
}
const baseIs = stat(isOf(mainTrades).map((t) => t.netReturn)), baseOos = stat(oosOf(mainTrades).map((t) => t.netReturn));
console.log(`基线  IS: ${pfmt(baseIs)} | OOS: ${pfmt(baseOos)}`);
if (!selfCheck.every(Boolean)) { console.error('\n主池自检未通过，中止（口径漂移，禁止进入科技池判定）'); process.exit(1); }

// ③ 科技池（data15tech，40 只）
const poolIdx = JSON.parse(fs.readFileSync(path.join(TECH_DIR, 'pool.json'), 'utf8'));
const indOf = new Map(poolIdx.stocks.map((s) => [s.code, s.industry]));
const techFiles = fs.readdirSync(TECH_DIR).filter((f) => /^\d{6}\.json$/.test(f));
const techPool = techFiles.map((f) => {
  const code = f.slice(0, 6);
  const bars = toWeekly(readTechJson(f));
  return { code, name: indOf.get(code) ?? code, industry: indOf.get(code) ?? null, bars, cands: buildAll(bars, code) };
});
const techTrades = runPool(techPool);
tagSecondStart(techTrades);
console.log(`\n===== ② 科技池 ${techPool.length} 只（netReturn 口径，${techTrades.length} 笔） =====`);
const tBaseAll = stat(techTrades.map((t) => t.netReturn));
const tBaseIs = stat(isOf(techTrades).map((t) => t.netReturn)), tBaseOos = stat(oosOf(techTrades).map((t) => t.netReturn));
console.log(`基线  全期: ${pfmt(tBaseAll)}`);
console.log(`      IS:   ${pfmt(tBaseIs)} | OOS: ${pfmt(tBaseOos)}`);

const poolReport = { techStocks: techPool.length, techTrades: techTrades.length, windows: {} };
for (const w of [W_SUB, W_MAIN]) {
  const hitTrades = techTrades.filter((t) => hit(t, w));
  const is = stat(isOf(hitTrades).map((t) => t.netReturn)), oos = stat(oosOf(hitTrades).map((t) => t.netReturn));
  poolReport.windows[w] = { hitAll: hitTrades.length, hitIs: is?.n ?? 0, hitOos: oos?.n ?? 0, is, oos, hitTrades: hitTrades.map((t) => ({ code: t.code, date: t.date, ret: t.netReturn })) };
  console.log(`\n${w} 周窗命中 全期 ${pfmt(stat(hitTrades.map((t) => t.netReturn)))}`);
  console.log(`  IS: ${pfmt(is)} | OOS: ${pfmt(oos)}`);
  const wrDiff = is && tBaseIs ? (is.wr - tBaseIs.wr) * 100 : null;
  const meanDiff = is && tBaseIs ? (is.mean - tBaseIs.mean) * 100 : null;
  console.log(`  IS 胜率差 ${wrDiff == null ? 'null' : wrDiff.toFixed(1) + 'pp'} | IS 期望差 ${meanDiff == null ? 'null' : meanDiff.toFixed(2) + 'pp'}`);
  poolReport.windows[w].isWrDiffPp = wrDiff; poolReport.windows[w].isMeanDiffPp = meanDiff;
}

// ④ 三重判定（预注册）
console.log(`\n===== ③ 三重判定（预注册口径：主窗 ${W_MAIN} 周 / 参照 ${W_SUB} 周，IS 段 = ${OOS_END} 后） =====`);
const wMain = poolReport.windows[W_MAIN], wSub = poolReport.windows[W_SUB];
const verdict = {};
// 判定①：主窗 IS 胜率差 ≥ +5pp 且期望差 > 0（IS 命中 ≥10 笔才可判，不足即「样本不可判」）
verdict.j1 = wMain.is && wMain.is.n >= 10 && wMain.isWrDiffPp >= 5 && wMain.isMeanDiffPp > 0
  ? { pass: true, note: `IS 胜率差 ${wMain.isWrDiffPp.toFixed(1)}pp ≥ +5pp 且期望差 ${wMain.isMeanDiffPp.toFixed(2)}pp > 0（命中 ${wMain.is.n} 笔）` }
  : { pass: false, note: wMain.is == null || wMain.is.n < 10 ? `IS 命中 ${wMain.hitIs} 笔 <10，样本不可判` : `IS 胜率差 ${wMain.isWrDiffPp?.toFixed(1)}pp 或期望差 ${wMain.isMeanDiffPp?.toFixed(2)}pp 未达标` };
// 判定②：主窗 IS 命中组剔 Top3 大赢家后胜率差方向保留（>0）
const isHitMain = isOf(techTrades.filter((t) => hit(t, W_MAIN)));
const top3Set = new Set([...isHitMain].sort((a, b) => b.netReturn - a.netReturn).slice(0, 3));
const top3 = [...top3Set].map((t) => `${t.code} ${(t.netReturn * 100).toFixed(1)}%`);
const exTop3Stat = stat(isHitMain.filter((t) => !top3Set.has(t)).map((t) => t.netReturn));
const exWrDiff = exTop3Stat && tBaseIs ? (exTop3Stat.wr - tBaseIs.wr) * 100 : null;
verdict.j2 = exWrDiff != null && exWrDiff > 0
  ? { pass: true, note: `剔 Top3（${top3.join('、')}）后 IS 胜率差 ${exWrDiff.toFixed(1)}pp > 0（剩 ${exTop3Stat.n} 笔）` }
  : { pass: false, note: `剔 Top3 后胜率差 ${exWrDiff == null ? 'null' : exWrDiff.toFixed(1) + 'pp'} 未保留正方向` };
// 判定③：10 周与 13 周窗 IS 胜率差同向（同号）
const d13 = wMain.isWrDiffPp, d10 = wSub.isWrDiffPp;
verdict.j3 = d13 != null && d10 != null && d13 * d10 > 0
  ? { pass: true, note: `10 周窗 ${d10.toFixed(1)}pp 与 13 周窗 ${d13.toFixed(1)}pp 同向（均${d13 > 0 ? '正' : '负'}）` }
  : { pass: false, note: `窗口翻转：10 周 ${d10?.toFixed(1)}pp vs 13 周 ${d13?.toFixed(1)}pp 符号不一致或不可算` };
for (const [k, v] of Object.entries(verdict)) console.log(`判定${k.slice(1)}：${v.pass ? '✓ 过' : '✗ 不过'} —— ${v.note}`);
const allPass = verdict.j1.pass && verdict.j2.pass && verdict.j3.pass;
console.log(`\n【总裁决】${allPass ? '三重判定全过 → 机制跨池成立，启动 P1/P2（呈用户裁决）' : '任一失败 → 二次启动降级归档（呈用户裁决）'}`);

// ⑤ 落盘
fs.mkdirSync(OUT_DIR, { recursive: true });
const out = {
  meta: {
    generatedAt: new Date().toISOString(), script: 'research_second_start.mjs',
    subject: '二次启动跨池复验（P0）', oosEnd: OOS_END, wMain: W_MAIN, wSub: W_SUB,
    timeframe: 'weekly',
    barSemantics: 'detectTopPatterns/topDivergences 按传入序列的 bar 工作；本脚本传入周K（日K 经 toWeekly 聚合），全部窗口/间距参数均为周 bar。日K展示与周K研究共用同一套参数系为有意设计（设计文档 §3.19.4 二）',
    patternParams: { minInputBars: 60, swingConfirmBars: 3, swingReverseMinPct: 0.03, diamondWindowBars: [28, 36, 44], hitWindowsWeeks: [W_SUB, W_MAIN] },
    patternSource: '直接 import 前端 TS 源（app/src/core/patterns.ts / divergence.ts），与展示层零漂移',
    caliber: 'netReturn（与 3L 同口径，无 T 层/仓位分级）',
    rules: '预注册三重判定：①主窗 IS 胜率差≥+5pp 且期望差>0（命中≥10 笔）②剔 Top3 后方向保留 ③10/13 周窗同向',
    warning: '科技池按 2026-09-06 市值筛选有幸存者/赢家偏差；同板块相关性强，有效样本 ≈ 名义 1/3~1/2',
  },
  mainPool: { trades: mainTrades.length, baseIs, baseOos, selfCheckPassed: selfCheck.every(Boolean) },
  techPool: {
    stocks: techPool.length, trades: techTrades.length, baseAll: tBaseAll, baseIs: tBaseIs, baseOos: tBaseOos,
    windows: Object.fromEntries(Object.entries(poolReport.windows).map(([w, v]) => [w, { hitAll: v.hitAll, hitIs: v.hitIs, hitOos: v.hitOos, is: v.is, oos: v.oos, isWrDiffPp: v.isWrDiffPp, isMeanDiffPp: v.isMeanDiffPp }])),
    isHitMainTop3: top3,
    exTop3Stat, exTop3WrDiffPp: exWrDiff,
    isHitMainDetail: isHitMain.map((t) => ({ code: t.code, name: t.name, date: t.date, ret: t.netReturn, pats: t.pats.filter((p) => p.status === 'confirmed' && p.weeksAgo >= 0 && p.weeksAgo <= W_MAIN), divs: t.divs.filter((d) => d.status === 'verified' && d.weeksAgo >= 0 && d.weeksAgo <= W_MAIN) })),
  },
  verdict,
  allPass,
};
fs.writeFileSync(path.join(OUT_DIR, 'p0_cross_pool.json'), JSON.stringify(out, null, 1));
console.log(`\n落盘：${path.relative(process.cwd(), path.join(OUT_DIR, 'p0_cross_pool.json'))}`);
