/**
 * 诊断：15年数据 IS 段 PF 1.00 vs 5年数据同期 PF 1.69 的差异分解
 * 三个嫌疑：A) 数据源差异（东财qfq vs 腾讯hfq 的周收益是否一致）
 *          B) TIERS 分层阈值（5年候选池 vs 15年候选池的分位数）
 *          C) 暖机截断（5年数据 64 周暖机导致 2021~2022-10 无信号）
 * 用法：node backtest/diag_data15.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DIR5 = path.resolve('backtest/data');
const DIR15 = path.resolve('backtest/data15');

function readCsv(dir, file) {
  const raw = fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    const b = { date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5], amount: +p[6] };
    if (b.open <= 0 || b.high <= 0 || b.low <= 0 || b.close <= 0) throw new Error(`${file} ${b.date} 非法价格`);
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
    if (newWeek) { if (cur) out.push(cur); cur = { ...b }; }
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
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

// ===== A) 数据源一致性：同一股票两套数据的周收益对比 =====
console.log('===== A) 东财qfq(data/) vs 腾讯hfq(data15/) 周收益一致性（2022-01 起）=====');
const probe = ['600519_贵州茅台', '600036_招商银行', '601088_中国神华', '600900_长江电力', '300750_宁德时代', '601012_隆基绿能'];
for (const key of probe) {
  const [code, name] = key.split('_');
  const f5 = fs.readdirSync(DIR5).find((f) => f.startsWith(`d_${code}_`) && f.endsWith('前复权.csv'));
  const f15 = fs.readdirSync(DIR15).find((f) => f.startsWith(`d_${code}_`) && f.endsWith('后复权.csv'));
  if (!f5 || !f15) { console.log(`${name}: 缺文件`); continue; }
  const w5 = toWeekly(readCsv(DIR5, f5)).filter((b) => b.date >= '2022-01-01');
  const w15 = toWeekly(readCsv(DIR15, f15)).filter((b) => b.date >= '2022-01-01');
  const m5 = new Map(w5.map((b, i) => [b.date, i]));
  let n = 0, bigDiff = 0, sumAbs = 0, worst = 0;
  for (let i = 1; i < w15.length; i++) {
    const j = m5.get(w15[i].date);
    if (j == null || j === 0) continue;
    const r15 = w15[i].close / w15[i - 1].close - 1;
    const r5 = w5[j].close / w5[j - 1].close - 1;
    const d = Math.abs(r15 - r5);
    n++; sumAbs += d; if (d > 0.005) bigDiff++; if (d > worst) worst = d;
  }
  const cum5 = w5.at(-1).close / w5[0].close - 1, cum15 = w15.at(-1).close / w15[0].close - 1;
  console.log(`${name}: 对齐${n}周 | 平均周收益差${(sumAbs / n * 100).toFixed(3)}% | >0.5%差异${bigDiff}周(${(bigDiff / n * 100).toFixed(0)}%) | 最大差${(worst * 100).toFixed(2)}% | 累计: qfq ${(cum5 * 100).toFixed(1)}% vs hfq ${(cum15 * 100).toFixed(1)}%`);
}

// ===== B) TIERS 对比 =====
function loadPool(dir, suffix) {
  const files = fs.readdirSync(dir).filter((f) => new RegExp(`^d_\\d{6}_.*_日K_${suffix}\\.csv$`).test(f));
  return files.map((f) => {
    const m = f.match(/_(\d{6})_(.+)_日K_/);
    const weekly = toWeekly(readCsv(dir, f));
    return { code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]) };
  });
}
const pool5 = loadPool(DIR5, '前复权');
const pool15 = loadPool(DIR15, '后复权');
const tiersOf = (pool) => {
  const arr = pool.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
  return { t1: arr[Math.floor(arr.length / 3)], t2: arr[Math.floor(arr.length * 2 / 3)], n: arr.length };
};
const T5 = tiersOf(pool5), T15 = tiersOf(pool15);
console.log('\n===== B) TIERS 分层阈值（ATR/价格 33%/67% 分位）=====');
console.log(`5年池: t1=${T5.t1.toFixed(4)} t2=${T5.t2.toFixed(4)}（${T5.n}个候选）`);
console.log(`15年池: t1=${T15.t1.toFixed(4)} t2=${T15.t2.toFixed(4)}（${T15.n}个候选）`);

// ===== C) 分解：同一引擎（15年数据）不同日期窗 / 不同TIERS =====
function run(pool, tiers, stopAtr, timeExit, dateMin) {
  const trades = [];
  for (const s of pool) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), tiers);
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak') continue;
      if (sig.i <= lastExitI) continue;
      if (!sig.zeroAbove) continue;
      if (dateMin && sig.date < dateMin) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      const e = s.bars[sig.i + 1];
      const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, stopAtr, timeExit);
      if (tr.status !== '成交') continue;
      lastExitI = tr.exitIdx;
      trades.push({ netReturn: tr.netReturn, date: sig.date, name: s.name });
    }
  }
  return trades;
}
console.log('\n===== C) IS 段差异分解（引擎统一为 15年数据/新成本，20周/2.5ATR 零轴上）=====');
const variants = [
  ['15年数据+15年TIERS 全IS(2021-08起)', run(pool15, T15, 2.5, 20, '2021-08-01')],
  ['15年数据+15年TIERS 2022-11起(模拟暖机)', run(pool15, T15, 2.5, 20, '2022-11-01')],
  ['15年数据+5年TIERS 2022-11起', run(pool15, T5, 2.5, 20, '2022-11-01')],
  ['15年数据+5年TIERS 全IS', run(pool15, T5, 2.5, 20, '2021-08-01')],
];
for (const [label, tr] of variants) {
  const st = stat(tr.map((t) => t.netReturn));
  console.log(`${label.padEnd(38)} | ${pfmt(st)}`);
}
// 5年数据同引擎（成本也统一为新口径）作对照
const tr5 = run(pool5, T5, 2.5, 20, null);
console.log(`${'5年数据+5年TIERS 全期(旧对照)'.padEnd(38)} | ${pfmt(stat(tr5.map((t) => t.netReturn)))}`);
const tr5is = tr5.filter((t) => t.date >= '2021-08-01');
console.log(`${'5年数据+5年TIERS 其中IS部分'.padEnd(38)} | ${pfmt(stat(tr5is.map((t) => t.netReturn)))}`);

// 信号日期差异抽样：同一股票两套数据在重叠期的金叉日期
console.log('\n===== D) 信号日期差异抽样（2022-11 后零轴上金叉，前5只股票）=====');
for (const s15 of pool15.slice(0, 5)) {
  const s5 = pool5.find((s) => s.code === s15.code);
  const d15 = new Set(s15.cands.filter((c) => c.side === 'B' && c.zeroAbove && c.date >= '2022-11-01' && c.level !== 'weak').map((c) => c.date));
  const d5 = new Set((s5?.cands ?? []).filter((c) => c.side === 'B' && c.zeroAbove && c.date >= '2022-11-01' && c.level !== 'weak').map((c) => c.date));
  const only15 = [...d15].filter((d) => !d5.has(d));
  const only5 = [...d5].filter((d) => !d15.has(d));
  console.log(`${s15.name}: 15年${d15.size}个 vs 5年${d5.size}个 | 仅15年:${only15.join(' ') || '-'} | 仅5年:${only5.join(' ') || '-'}`);
}
