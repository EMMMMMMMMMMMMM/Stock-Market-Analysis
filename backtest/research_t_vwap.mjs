/**
 * 做T执行层分时口径研究（2026-08-28，3D 节"分时适配可选后续"的量化收尾）
 * 背景：3D 已验证日K级做T（锚B k8%/j5%，次日开盘执行，IS 期望 +0.89%/次）；东财分钟K线
 *       实测仅存近 6 周、腾讯仅 320 根——真分时回测永久不可行。改用日K amount/volume 精确
 *       计算每日 VWAP（成交额÷成交量，分时可实现的"全天分批成交均价"），量化执行层的
 *       分时边际价值，框定分时优化的理论上限。
 * 三口径（T 买入端，卖出端固定次日开盘——3D 基线口径）：
 *   open = 次日开盘成交（3D 基线；现实可达：开盘挂单）
 *   vwap = 次日 VWAP 成交（分时可达近似上界：全天被动分批，均价成交）
 *   low  = 次日低点成交（分时理论上界：盘中精准抄底，现实不可达，仅框定剩余空间）
 * 注意：买价不同→卖出触发价（买价×1.05）不同→交易路径分叉，三口径各自完整模拟。
 * 判定：vwap-open = 分时执行的现实可得增益；low-vwap = 需要主动择时的理论剩余空间。
 * 用法：node backtest/research_t_vwap.mjs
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
    cands.push({ symbol: code, i: t, date: bar.date, side, level, atr: atr[t], atrRatio, confirm, zeroAbove });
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

// ---- 加载 ----
const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const daily = readCsv(f);
  // 每日 VWAP（amount/volume，后复权口径自洽：已验证 VWAP 恒在当日 high/low 区间内）
  for (const b of daily) b.vwap = b.volume > 0 ? b.amount / b.volume : b.close;
  const weekly = toWeekly(daily);
  return { code: m[1], name: m[2], daily, bars: weekly, cands: buildAll(weekly, m[1]) };
});
for (const s of stocks) s.dateIdx = new Map(s.daily.map((b, i) => [b.date, i]));
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

// ---- 354 笔主仓 ----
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
    trades.push({ s, sig, tr, date: sig.date, code: s.code, name: s.name, netReturn: tr.netReturn });
  }
}
console.log(`主配置交易: ${trades.length} 笔（应为 354）\n`);

// ---- T 叠加（锚B k8%/j5%），买入端三口径，卖出端固定次日开盘 ----
// buyMode: 'open' = 次日开盘买入（3D 基线）
//          'vwap' = 次日全天 VWAP 买入（分时可实现的被动成交均价，可达上界）
//          'low'  = 次日低点买入（盘中精准抄底，不可达，理论极限）
function tOverlay(trade, k, j, buyMode) {
  const s = trade.s, tr = trade.tr;
  const di = s.dateIdx.get(s.bars[trade.sig.i + 1].date);
  const dj = s.dateIdx.get(s.bars[tr.exitIdx].date);
  if (di == null || dj == null || dj <= di) return [];
  const anchor0 = s.daily[di].open;
  const results = [];
  const settle = (sellRaw, buyRaw) => {
    const buyNet = buyRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
    const sellNet = sellRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
    results.push(sellNet / buyNet - 1);
  };
  const buyPriceOf = (d) => d[buyMode === 'vwap' ? 'vwap' : buyMode === 'low' ? 'low' : 'open'];
  let held = null;
  let pending = false; // 次日待买
  let pendingSell = false; // 次日待卖
  let peak = anchor0;
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    peak = Math.max(peak, bar.close);
    const anchor = peak; // 锚B：持仓期最高收盘
    if (pending && held == null) { held = { raw: buyPriceOf(bar) }; pending = false; }
    else if (pendingSell && held != null) { settle(bar.open, held.raw); held = null; pendingSell = false; }
    if (held == null) {
      if (bar.close <= anchor * (1 - k)) pending = true;
    } else if (bar.close >= held.raw * (1 + j)) pendingSell = true;
  }
  if (held != null) settle(s.daily[dj].close, held.raw);
  return results;
}
function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0);
  const losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const fmt = (st) => st ? `${st.n}次 胜率${(st.wr * 100).toFixed(0)}% 均${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0次';

console.log('===== 做T 买入执行口径（卖出端固定次日开盘，锚B k8%/j5%）=====');
const K = 0.08, J = 0.05;
const out = {};
for (const mode of ['open', 'vwap', 'low']) {
  const all = [];
  const seg = { oos: [], is: [] };
  for (const t of trades) {
    const r = tOverlay(t, K, J, mode);
    all.push(...r);
    (t.date < OOS_END ? seg.oos : seg.is).push(...r);
  }
  const st = { all: stat(all), oos: stat(seg.oos), is: stat(seg.is) };
  out[mode] = st;
  console.log(
    `${mode === 'open' ? '开盘（3D基线）' : mode === 'vwap' ? 'VWAP（分时可达）' : '日内低点（理论上限）'}`
    + ` | 全部 ${fmt(st.all)} | OOS ${fmt(st.oos)} | IS ${fmt(st.is)}`
  );
}
console.log(`\n分时执行边际价值（IS 段）：`);
if (out.open.is && out.vwap.is) console.log(`  VWAP - 开盘 = ${((out.vwap.is.mean - out.open.is.mean) * 100).toFixed(2)}%/次（现实可得增益）`);
if (out.vwap.is && out.low.is) console.log(`  低点 - VWAP = ${((out.low.is.mean - out.vwap.is.mean) * 100).toFixed(2)}%/次（精准择时的理论剩余，不可得）`);

// ---- 附：卖出端 VWAP 口径对照（双向各测一遍看卖出择时空间）----
console.log('\n===== 附：卖出端 VWAP 口径对照（买入端固定开盘）=====');
function tOverlaySellVwap(trade, k, j) {
  const s = trade.s, tr = trade.tr;
  const di = s.dateIdx.get(s.bars[trade.sig.i + 1].date);
  const dj = s.dateIdx.get(s.bars[tr.exitIdx].date);
  if (di == null || dj == null || dj <= di) return [];
  const anchor0 = s.daily[di].open;
  const results = [];
  const settle = (sellRaw, buyRaw) => {
    const buyNet = buyRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
    const sellNet = sellRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
    results.push(sellNet / buyNet - 1);
  };
  let held = null, pending = false, pendingSell = false, peak = anchor0;
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    peak = Math.max(peak, bar.close);
    if (pending && held == null) { held = { raw: bar.open }; pending = false; }
    else if (pendingSell && held != null) { settle(bar.vwap, held.raw); held = null; pendingSell = false; }
    if (held == null) {
      if (bar.close <= peak * (1 - k)) pending = true;
    } else if (bar.close >= held.raw * (1 + j)) pendingSell = true;
  }
  if (held != null) settle(s.daily[dj].close, held.raw);
  return results;
}
{
  const all = [];
  const seg = { oos: [], is: [] };
  for (const t of trades) {
    const r = tOverlaySellVwap(t, K, J);
    all.push(...r);
    (t.date < OOS_END ? seg.oos : seg.is).push(...r);
  }
  out.sellVwap = { all: stat(all), oos: stat(seg.oos), is: stat(seg.is) };
  console.log(`卖出端VWAP | 全部 ${fmt(out.sellVwap.all)} | OOS ${fmt(out.sellVwap.oos)} | IS ${fmt(out.sellVwap.is)}`);
  if (out.open.is && out.sellVwap.is) console.log(`卖出端 VWAP - 开盘 = ${((out.sellVwap.is.mean - out.open.is.mean) * 100).toFixed(2)}%/次`);
}

fs.writeFileSync(path.resolve('backtest/output_v33/research_t_vwap.json'), JSON.stringify(out, null, 2));
console.log('\n已导出: backtest/output_v33/research_t_vwap.json');
