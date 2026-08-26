/**
 * V3.3 最终验证：V3.2 基线 vs V3.3（距20日高≥-1% + 量比≤1.5）
 * 输出：三时段统计、净值曲线、逐笔、被过滤交易分析、分股表现 → output_v33/final_v33.json
 * 用法：node backtest/final_v33.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, stopAtr: 1.5, timeExit: 10, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data');
const OUT_DIR = path.resolve('backtest/output_v33');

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

function findEntry(bars, sig, cfg) {
  const t = sig.i, pct = limitPct(sig.symbol);
  const t1 = () => {
    if (t + 1 >= bars.length) return { status: '样本末端待执行' };
    const e = bars[t + 1];
    if (isOneWordLimitUp(e, bars[t].close, pct)) return { status: '一字涨停未成交' };
    return { status: '成交', entryIdx: t + 1, entryRaw: e.open };
  };
  if (cfg.nearHigh != null && !(sig.nearHigh != null && sig.nearHigh >= cfg.nearHigh)) return { status: '放弃:距20日高过远' };
  if (cfg.volMax != null && !(sig.volRatio != null && sig.volRatio <= cfg.volMax)) return { status: '放弃:极端放量' };
  return t1();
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
  let eq = 1; for (const v of list) eq *= 1 + v;
  const sorted = [...list].sort((a, b) => a - b);
  let maxDD = 0, peak = 1, cur = 1;
  for (const v of list) { cur *= 1 + v; peak = Math.max(peak, cur); maxDD = Math.max(maxDD, 1 - cur / peak); }
  let maxConsecLoss = 0, cl = 0;
  for (const v of list) { if (v <= 0) { cl++; maxConsecLoss = Math.max(maxConsecLoss, cl); } else cl = 0; }
  return { n: list.length, winRate: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null, eq, maxDD, maxConsecLoss, worst: sorted[0], best: sorted[sorted.length - 1] };
}

const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.csv'));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const bars = readCsv(f);
  return { code: m[1], name: m[2], bars, cands: buildAll(bars, m[1]) };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };
const SPLIT_A_END = '2024-11-30', SPLIT_B_END = '2025-08-25';
const segOf = (date) => date <= SPLIT_A_END ? 'A' : date <= SPLIT_B_END ? 'B' : 'C';

function runVariant(cfg, recordRejected = false) {
  const trades = [], rejected = [];
  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak') continue;
      if (sig.i <= lastExitI) continue;
      const en = findEntry(s.bars, sig, cfg);
      if (en.status !== '成交') {
        if (recordRejected && en.status.startsWith('放弃')) rejected.push({ date: sig.date, seg: segOf(sig.date), code: s.code, name: s.name, level: sig.level, reason: en.status, nearHigh: sig.nearHigh, volRatio: sig.volRatio });
        continue;
      }
      const tr = simulate(s.bars, sig, en.entryIdx, en.entryRaw, s.code);
      if (tr.status !== '成交') continue;
      lastExitI = tr.exitIdx;
      trades.push({ ...tr, date: sig.date, seg: segOf(sig.date), code: s.code, name: s.name, level: sig.level, nearHigh: sig.nearHigh, volRatio: sig.volRatio });
    }
  }
  return { trades, rejected };
}

const V32 = runVariant({});
const V33 = runVariant({ nearHigh: -0.01, volMax: 1.5 }, true);

// 被过滤掉的 V3.2 交易：按信号日期+代码匹配
const v33KeyHas = (t) => V33.trades.some((v) => v.date === t.date && v.code === t.code);
const droppedTrades = V32.trades.filter((t) => !v33KeyHas(t));
const newTrades = V33.trades.filter((t) => !V32.trades.some((v) => v.date === t.date && v.code === t.code));

function curveOf(trades) {
  const sorted = [...trades].sort((a, b) => (a.date + a.code < b.date + b.code ? -1 : 1));
  let eq = 100;
  return sorted.map((t) => { eq *= 1 + t.netReturn; return { d: t.date, c: t.code, n: t.name, e: +eq.toFixed(2) }; });
}

function fullStats(trades) {
  const seg = {};
  for (const g of ['A', 'B', 'C']) {
    const st = stat(trades.filter((t) => t.seg === g).map((t) => t.netReturn));
    seg[g] = st ? { n: st.n, winRate: +st.winRate.toFixed(4), mean: +st.mean.toFixed(4), pf: st.pf == null ? null : +st.pf.toFixed(2), eq: +(st.eq * 100 - 100).toFixed(1) } : null;
  }
  const all = stat(trades.map((t) => t.netReturn));
  return {
    seg, all: { n: all.n, winRate: +all.winRate.toFixed(4), mean: +all.mean.toFixed(4), pf: all.pf == null ? null : +all.pf.toFixed(2), eq: +(all.eq * 100 - 100).toFixed(1), maxDD: +all.maxDD.toFixed(4), maxConsecLoss: all.maxConsecLoss, worst: +(all.worst * 100).toFixed(2), best: +(all.best * 100).toFixed(2) },
    reached1R: +(trades.filter((t) => t.reached1R).length / trades.length).toFixed(4),
    reasons: trades.reduce((acc, t) => { acc[t.reason] = (acc[t.reason] || 0) + 1; return acc; }, {}),
  };
}

const byStock = (trades) => {
  const m = {};
  for (const t of trades) {
    (m[t.name] ??= { code: t.code, list: [] }).list.push(t.netReturn);
  }
  const out = {};
  for (const [nm, v] of Object.entries(m)) {
    const st = stat(v.list);
    out[nm] = { code: v.code, n: st.n, winRate: +(st.winRate * 100).toFixed(0), mean: +(st.mean * 100).toFixed(2), pf: st.pf == null ? null : +st.pf.toFixed(2), eq: +(st.eq * 100 - 100).toFixed(1) };
  }
  return out;
};

const result = {
  meta: { stocks: stocks.map((s) => `${s.code} ${s.name}`), period: '2023-08 ~ 2026-08', segA: '2023-08~2024-11', segB: '2024-11~2025-08', segC: '2025-08~2026-08', splitA: SPLIT_A_END, splitB: SPLIT_B_END },
  v32: { stats: fullStats(V32.trades), curve: curveOf(V32.trades), trades: V32.trades.map(slim), byStock: byStock(V32.trades) },
  v33: { stats: fullStats(V33.trades), curve: curveOf(V33.trades), trades: V33.trades.map(slim), byStock: byStock(V33.trades) },
  dropped: droppedTrades.map((t) => ({ date: t.date, seg: t.seg, code: t.code, name: t.name, level: t.level, reason: t.reason, nearHigh: t.nearHigh == null ? null : +(t.nearHigh * 100).toFixed(2), volRatio: t.volRatio == null ? null : +t.volRatio.toFixed(2), ret: +(t.netReturn * 100).toFixed(2), v33Reason: t.nearHigh != null && t.nearHigh < -0.01 ? '距20日高过远' : '极端放量' })),
};
function slim(t) {
  return { date: t.date, seg: t.seg, code: t.code, name: t.name, level: t.level, entry: +t.entryPrice.toFixed(2), reason: t.reason, ret: +(t.netReturn * 100).toFixed(2), hold: t.holdBars, reached1R: t.reached1R, nearHigh: t.nearHigh == null ? null : +(t.nearHigh * 100).toFixed(2), volRatio: t.volRatio == null ? null : +t.volRatio.toFixed(2) };
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'final_v33.json'), JSON.stringify(result, null, 2));

// 控制台摘要
const p = (label, st) => console.log(`${label}: ${st.n}笔 胜率${(st.winRate * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf ?? '∞'} 复合${st.eq}% 回撤${(st.maxDD * 100).toFixed(1)}%`);
console.log('===== V3.2 基线 =====');
p('全期', result.v32.stats.all);
for (const g of ['A', 'B', 'C']) { const s = result.v32.stats.seg[g]; console.log(`${g}段: ${s.n}笔 胜率${(s.winRate * 100).toFixed(0)}% PF${s.pf} 复合${s.eq}%`); }
console.log('\n===== V3.3（距20日高≥-1% + 量比≤1.5）=====');
p('全期', result.v33.stats.all);
console.log(`触及1R率: ${(result.v33.stats.reached1R * 100).toFixed(0)}% (V3.2: ${(result.v32.stats.reached1R * 100).toFixed(0)}%)`);
for (const g of ['A', 'B', 'C']) { const s = result.v33.stats.seg[g]; console.log(`${g}段: ${s.n}笔 胜率${(s.winRate * 100).toFixed(0)}% PF${s.pf} 复合${s.eq}%`); }
console.log(`\n被过滤: ${result.dropped.length}笔，其平均收益 ${((result.dropped.reduce((a, b) => a + b.ret, 0) / result.dropped.length)).toFixed(2)}%`);
if (newTrades.length) console.log(`注意: V3.3 有 ${newTrades.length} 笔基线没有的解锁交易: ${newTrades.map((t) => `${t.date} ${t.name}`).join('、')}`);
const dByReason = {};
for (const d of result.dropped) { (dByReason[d.v33Reason] ??= []).push(d.ret); }
for (const [k, v] of Object.entries(dByReason)) console.log(`  ${k}: ${v.length}笔 平均${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(2)}%`);
console.log(`\n已导出: ${OUT_DIR}/final_v33.json`);
