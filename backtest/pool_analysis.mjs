/**
 * 大样本归因分析：
 * 1) 原9股 vs 新增40股 子样本表现（V3.2 与 V3.3 规则）
 * 2) V3.2 全量 648 笔入场特征切分（大样本重验 9 股时代的因子结论）
 * 输出：控制台
 * 用法：node backtest/pool_analysis.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, stopAtr: 1.5, timeExit: 10, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data');
const SEGS = [
  ['D', '2021-08-01', '2023-08-01'],
  ['A', '2023-08-01', '2024-11-30'],
  ['B', '2024-11-30', '2025-08-25'],
  ['C', '2025-08-25', '2099-01-01'],
];
const segOf = (date) => { for (const [g, b, e] of SEGS) if (date >= b && date < e) return g; return null; };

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
function ema(vals, n) { const k = 2 / (n + 1), out = []; let prev = vals[0]; for (let i = 0; i < vals.length; i++) { prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k); out.push(prev); } return out; }
function macdSeries(closes) { const e12 = ema(closes, BASE.macdFast), e26 = ema(closes, BASE.macdSlow); const dif = e12.map((v, i) => v - e26[i]); return { dif, dea: ema(dif, BASE.macdSignal) }; }
function kdjSeries(bars) { const k = [], d = []; let ck = 50, cd = 50; for (let i = 0; i < bars.length; i++) { const s = Math.max(0, i - BASE.kdjN + 1); let hn = -Infinity, ln = Infinity; for (let j = s; j <= i; j++) { hn = Math.max(hn, bars[j].high); ln = Math.min(ln, bars[j].low); } const rsv = hn === ln ? 50 : ((bars[i].close - ln) / (hn - ln)) * 100; ck = (2 / 3) * ck + (1 / 3) * rsv; cd = (2 / 3) * cd + (1 / 3) * ck; k.push(ck); d.push(cd); } return { k, d }; }
function rsiWilder(closes, n = BASE.rsiN) { const out = new Array(closes.length).fill(null); if (closes.length <= n) return out; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; } let ag = g / n, al = l / n; out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; ag = (ag * (n - 1) + Math.max(d, 0)) / n; al = (al * (n - 1) + Math.max(-d, 0)) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function sma(vals, n) { const out = new Array(vals.length).fill(null); let sum = 0; for (let i = 0; i < vals.length; i++) { sum += vals[i]; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out[i] = sum / n; } return out; }
function trSeries(bars) { return bars.map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))); }
function atrWilder(bars, n = BASE.atrN) { const tr = trSeries(bars); const out = new Array(bars.length).fill(null); if (bars.length <= n) return out; let a = 0; for (let i = 1; i <= n; i++) a += tr[i]; a /= n; out[n] = a; for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; } return out; }
function adxWilder(bars, n = BASE.adxN) { const len = bars.length; const out = new Array(len).fill(null); if (len < 2 * n + 1) return out; const tr = trSeries(bars); const pdm = [0], ndm = [0]; for (let i = 1; i < len; i++) { const up = bars[i].high - bars[i - 1].high; const dn = bars[i - 1].low - bars[i].low; pdm.push(up > dn && up > 0 ? up : 0); ndm.push(dn > up && dn > 0 ? dn : 0); } let str = 0, sp = 0, sn = 0; for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; } const dxs = []; const pushDx = () => { const dip = str === 0 ? 0 : (100 * sp) / str; const din = str === 0 ? 0 : (100 * sn) / str; const sum = dip + din; dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum); }; pushDx(); for (let i = n + 1; i < len; i++) { str = str - str / n + tr[i]; sp = sp - sp / n + pdm[i]; sn = sn - sn / n + ndm[i]; pushDx(); } let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n; out[2 * n - 1] = adx; for (let i = n; i < dxs.length; i++) { adx = (adx * (n - 1) + dxs[i]) / n; out[n + i - 1] = adx; } return out; }
function volMa5Prev(volumes) { const out = new Array(volumes.length).fill(null); for (let t = 5; t < volumes.length; t++) { let s = 0; for (let j = t - 5; j < t; j++) s += volumes[j]; out[t] = s / 5; } return out; }
function limitPct(code) { return code.startsWith('30') || code.startsWith('68') ? 0.2 : 0.1; }
function isOneWordLimitUp(bar, prevClose, pct) { const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9; return eq && prevClose > 0 && (bar.close - prevClose) / prevClose >= pct * 0.985; }
function isOneWordLimitDown(bar, prevClose, pct) { const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9; return eq && prevClose > 0 && (bar.close - prevClose) / prevClose <= -pct * 0.985; }

const INDUSTRY = {
  '600036': '金融', '601398': '金融', '601288': '金融', '601318': '金融', '600030': '金融', '300059': '金融',
  '600519': '白酒食品', '000858': '白酒食品', '000568': '白酒食品', '002304': '白酒食品', '600887': '白酒食品', '603288': '白酒食品',
  '600276': '医药', '300760': '医药', '000538': '医药', '002044': '医药', '300015': '医药',
  '300750': '新能源', '002594': '新能源', '601012': '新能源', '600438': '新能源',
  '002415': '科技', '002230': '科技', '000063': '科技', '002049': '科技', '688981': '科技', '000725': '科技',
  '600900': '能源公用', '601088': '能源公用', '600028': '能源公用', '601857': '能源公用',
  '601899': '有色', '600362': '有色', '603993': '有色',
  '000333': '家电汽车', '000651': '家电汽车', '600690': '家电汽车', '600066': '家电汽车',
  '600048': '地产建材', '600585': '地产建材', '601668': '地产建材',
  '600009': '交运物流', '601021': '交运物流', '002352': '交运物流', '601111': '交运物流',
  '600309': '化工机械', '000338': '化工机械', '600150': '化工机械',
  '601888': '消费零售',
};

function buildAll(bars, code) {
  const closes = bars.map((b) => b.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(bars);
  const rsi = rsiWilder(closes);
  const ma60 = sma(closes, BASE.ma60);
  const atr = atrWilder(bars);
  const adx = adxWilder(bars);
  const vma5 = volMa5Prev(bars.map((b) => b.volume));
  const hh20 = new Array(bars.length).fill(null);
  for (let t = 20; t < bars.length; t++) { let h = -Infinity; for (let j = t - 20; j < t; j++) h = Math.max(h, bars[j].high); hh20[t] = h; }
  const oscEvents = [];
  for (let i = 1; i < bars.length; i++) {
    if (k[i] > d[i] && k[i - 1] < d[i - 1] && k[i - 1] < 20) oscEvents.push({ i, dir: 'B', type: 'KDJ', used: false });
    if (k[i] < d[i] && k[i - 1] > d[i - 1] && k[i - 1] > 80) oscEvents.push({ i, dir: 'S', type: 'KDJ', used: false });
    if (rsi[i - 1] != null && rsi[i] != null) {
      if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', type: 'RSI', used: false });
      if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', type: 'RSI', used: false });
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
    cands.push({
      symbol: code, i: t, date: bar.date, side, level, close: bar.close, ma60: m,
      bias: m ? (bar.close - m) / m : null, adx: adx[t], atr: atr[t], atrRatio, confirm, counterTrend,
      hh20: hh20[t], breakout20: hh20[t] != null && bar.close > hh20[t],
      volRatio: vma5[t] && vma5[t] > 0 ? bar.volume / vma5[t] : null,
      nearHigh: hh20[t] != null ? bar.close / hh20[t] - 1 : null,
      prev5Ret: bar.close / bars[t - 5].close - 1,
      zeroAbove, histNorm: (dif[t] - dea[t]) / (atr[t] ?? bar.close * 0.02),
      difNorm: dif[t] / (atr[t] ?? bar.close * 0.02),
    });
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

function simulate(bars, sig, entryIdx, entryRaw, code) {
  const pct = limitPct(code);
  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const R = BASE.stopAtr * sig.atr;
  let stop = entryRaw - R;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, beDone = false;
  const last = entryIdx + BASE.timeExit - 1;
  for (let j = entryIdx; j < Math.min(bars.length, entryIdx + BASE.timeExit); j++) {
    const b = bars[j];
    if (isOneWordLimitDown(b, bars[j - 1].close, pct)) continue;
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = stop < entryRaw ? '止损(跳空)' : '保护性退出(跳空)'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出'); break; }
    hi = Math.max(hi, b.high);
    if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
    if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
  }
  if (exitIdx < 0) {
    if (last >= bars.length) return { status: '样本末端持仓中' };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  const reached = ['追踪止盈', '保本退出', '保护性退出(跳空)'].includes(reason);
  return { status: '成交', netReturn: exitNet / entry - 1, reason, exitIdx, reached1R: reached, holdBars: exitIdx - entryIdx + 1, entryPrice: entryRaw };
}

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${st.n}笔 胜率${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_前复权\.csv$/.test(f));
const OLD9 = new Set(['600036', '601398', '601288', '601318', '300059', '600519', '000858', '300750', '600900']);
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const bars = readCsv(f);
  return { code: m[1], name: m[2], bars, cands: buildAll(bars, m[1]), old: OLD9.has(m[1]) };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

function runAll(filterFn) {
  const trades = [];
  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak') continue;
      if (sig.i <= lastExitI) continue;
      if (filterFn && !filterFn(sig)) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      const e = s.bars[sig.i + 1];
      if (isOneWordLimitUp(e, s.bars[sig.i].close, limitPct(sig.symbol))) continue;
      const tr = simulate(s.bars, sig, sig.i + 1, e.open, s.code);
      if (tr.status !== '成交') continue;
      lastExitI = tr.exitIdx;
      trades.push({ ...tr, ...sig, seg: segOf(sig.date), old: s.old, industry: INDUSTRY[s.code] ?? '其他' });
    }
  }
  return trades;
}

const BASE_TRADES = runAll(null);
console.log(`===== 1) 原9股 vs 新增40股（V3.2 基线规则，全部信号）=====`);
for (const [label, cond] of [['原9股', (t) => t.old], ['新增40股', (t) => !t.old]]) {
  const list = BASE_TRADES.filter(cond);
  console.log(`${label} 全期: ${pfmt(stat(list.map((t) => t.netReturn)))}`);
  for (const [g] of SEGS) {
    const seg = stat(list.filter((t) => t.seg === g).map((t) => t.netReturn));
    console.log(`   ${g}段: ${pfmt(seg)}`);
  }
}

console.log(`\n===== 2) V3.3 过滤后 原9股 vs 新增40股 =====`);
const V33_TRADES = BASE_TRADES.filter((t) => t.nearHigh != null && t.nearHigh >= -0.01 && t.volRatio != null && t.volRatio <= 1.5);
for (const [label, cond] of [['原9股', (t) => t.old], ['新增40股', (t) => !t.old]]) {
  const list = V33_TRADES.filter(cond);
  console.log(`${label} 全期: ${pfmt(stat(list.map((t) => t.netReturn)))}`);
  for (const [g] of SEGS) {
    const seg = stat(list.filter((t) => t.seg === g).map((t) => t.netReturn));
    console.log(`   ${g}段: ${pfmt(seg)}`);
  }
}

console.log(`\n===== 3) 648 笔 V3.2 交易入场特征切分（大样本）=====`);
const cuts = [
  ['距20日高 ≥ -1%', (t) => t.nearHigh >= -0.01],
  ['突破20日高 (>0)', (t) => t.nearHigh > 0],
  ['距高 < -1%', (t) => t.nearHigh < -0.01],
  ['量比 ≤ 1.5', (t) => t.volRatio <= 1.5],
  ['量比 ≤ 1.2', (t) => t.volRatio <= 1.2],
  ['零轴上金叉', (t) => t.zeroAbove],
  ['零轴下金叉', (t) => !t.zeroAbove],
  ['顺趋势(MA60上)', (t) => !t.counterTrend],
  ['逆趋势(MA60下)', (t) => t.counterTrend],
  ['强信号', (t) => t.level === 'strong'],
  ['中信号', (t) => t.level === 'mid'],
  ['乖离 < 5%', (t) => t.bias != null && t.bias < 0.05],
  ['乖离 ≥ 10%', (t) => t.bias != null && t.bias >= 0.10],
  ['ADX < 20', (t) => t.adx != null && t.adx < 20],
  ['ADX ≥ 25', (t) => t.adx != null && t.adx >= 25],
  ['确认分 = 3', (t) => t.confirm === 3],
  ['确认分 ≤ 1', (t) => t.confirm <= 1],
];
for (const [name, fn] of cuts) {
  const y = BASE_TRADES.filter(fn), n = BASE_TRADES.filter((t) => !fn(t));
  console.log(`${name.padEnd(14)} | 满足: ${pfmt(stat(y.map((t) => t.netReturn)))} | 不满足: ${pfmt(stat(n.map((t) => t.netReturn)))}`);
}

console.log(`\n===== 4) 行业分组（V3.2 基线）=====`);
const byInd = {};
for (const t of BASE_TRADES) (byInd[t.industry] ??= []).push(t);
for (const [ind, list] of Object.entries(byInd).sort()) {
  console.log(`${ind.padEnd(6)} ${pfmt(stat(list.map((t) => t.netReturn)))}`);
}

console.log(`\n===== 5) 分时段×特征交互（距高≥-1% 组合量比，各段PF）=====`);
const combo = BASE_TRADES.filter((t) => t.nearHigh >= -0.01 && t.volRatio <= 1.5);
for (const [g] of SEGS) {
  const seg = combo.filter((t) => t.seg === g);
  console.log(`${g}段 距高+量比: ${pfmt(stat(seg.map((t) => t.netReturn)))}`);
}

console.log(`\n===== 6) 大赢家/大输家行业分布（V3.2 全部 648 笔）=====`);
const bigWin = BASE_TRADES.filter((t) => t.netReturn > 0.05), bigLoss = BASE_TRADES.filter((t) => t.netReturn < -0.04);
const cntBy = (list) => { const m = {}; for (const t of list) m[t.industry] = (m[t.industry] || 0) + 1; return m; };
console.log(`收益>5% (${bigWin.length}笔):`, JSON.stringify(cntBy(bigWin)));
console.log(`收益<-4% (${bigLoss.length}笔):`, JSON.stringify(cntBy(bigLoss)));
