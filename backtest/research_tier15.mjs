/**
 * 分级体系周线重建 · 任务 4（进度清单 20260827）
 * 背景：日频确认计分制已证伪（确认分=3 PF 0.39 最差）；需在周线级别重新校准信号分级。
 * 方法：354 笔主配置交易（零轴上金叉 + 20周/2.5ATR，TR 口径）逐笔标注候选因子，
 *       单因子三分位切分，OOS/IS 双段分组统计——只有双段方向一致的因子才能入选分级。
 * 候选因子（全部只用截至信号周的数据，无未来函数）：
 *   1. confirm     确认分（trendOk/osc/vol 三项，0~3）
 *   2. adx         ADX 原值
 *   3. atrPct      ATR/close 全池分位
 *   4. crowdPct    动量拥挤度分位（任务 2 移交：过去 13 周全池金叉数 expanding 分位）
 *   5. mom52Self   个股自身 52 周动量
 *   6. distHigh20  信号柱收盘距 20 周最高收盘（V3.3 因子周线重测）
 *   7. volRatio    信号柱量比（当周量 / 前 5 周均量）
 *   8. level       信号强度（strong/mid，引擎内置分级——检验其现有区分度）
 *   9. difMargin   DIF 高于 DEA 的幅度（金叉新鲜度）
 * 判定标准：三分组（低/中/高）在 OOS 段与 IS 段排序方向一致（如高组两段都优于低组），
 *           且高组 IS 段 PF 相对全样本 IS 基线（1.18）有实质抬升。
 * 用法：node backtest/research_tier15.mjs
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
    cands.push({ symbol: code, i: t, date: bar.date, side, level, atr: atr[t], atrRatio, confirm, counterTrend, zeroAbove, close: bar.close, adx: adx[t], dif, dea, volRatio: vma5[t] != null && vma5[t] > 0 ? bar.volume / vma5[t] : null });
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
    trades.push({ netReturn: tr.netReturn, date: sig.date, code: s.code, name: s.name, sig, s, tr });
  }
}
console.log(`主配置交易: ${trades.length} 笔（应为 354）`);
console.log(`基线 OOS: ${pfmt(stat(trades.filter((t) => t.date < OOS_END).map((t) => t.netReturn)))}`);
console.log(`基线 IS:  ${pfmt(stat(trades.filter((t) => t.date >= OOS_END).map((t) => t.netReturn)))}\n`);

// ---- 拥挤度分位（任务 2 移植：过去 13 周全池 B 金叉候选数 expanding 分位）----
const crossDates = stocks.flatMap((s) => s.cands.filter((c) => c.side === 'B').map((c) => c.date)).sort();
const idxFile = fs.readdirSync(DATA_DIR).find((f) => /^idx_000300_.*_日K_.+\.csv$/.test(f) && FILE_RE.test(f));
const idxWeekly = toWeekly(readCsv(idxFile));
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
const crossCount13 = idxWeekly.map((b, i) => {
  const cur = b.date;
  let lo = 0, hi = crossDates.length - 1, curIdx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (crossDates[mid] <= cur) { curIdx = mid; lo = mid + 1; } else hi = mid - 1; }
  if (curIdx < 0) return null;
  const startDate = i >= 12 ? idxWeekly[i - 12].date : idxWeekly[0].date;
  lo = 0; hi = curIdx;
  let startIdx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (crossDates[mid] >= startDate) { startIdx = mid; hi = mid - 1; } else lo = mid + 1; }
  if (startIdx < 0) return null;
  return curIdx - startIdx + 1;
});
const crowdPct = expandingPct(crossCount13);
const idxDateToJ = new Map();
idxWeekly.forEach((b, i) => idxDateToJ.set(b.date, i));
function crowdAt(dateStr) {
  let j = -1;
  for (let i = idxWeekly.length - 1; i >= 0; i--) { if (idxWeekly[i].date <= dateStr) { j = i; break; } }
  return j >= 0 && crowdPct[j] != null ? crowdPct[j] : null;
}

// ---- 逐笔标注候选因子 ----
for (const t of trades) {
  const { sig, s } = t;
  const bar = s.bars[sig.i];
  const closes = s.bars.map((b) => b.close);
  // 自身 52 周动量
  t.mom52Self = sig.i >= 52 ? closes[sig.i] / closes[sig.i - 52] - 1 : null;
  // 距 20 周最高收盘（含当周）
  let hi20 = -Infinity;
  for (let j = Math.max(0, sig.i - 19); j <= sig.i; j++) hi20 = Math.max(hi20, closes[j]);
  t.distHigh20 = hi20 > 0 ? bar.close / hi20 - 1 : null;
  // 引擎内置因子
  t.confirm = sig.confirm;
  t.adx = sig.adx;
  t.atrRatio = sig.atrRatio;
  t.volRatio = sig.volRatio;
  t.level = sig.level;
  // 金叉新鲜度：DIF 高于 DEA 幅度（占价格比例）
  t.difMargin = (sig.dif[sig.i] - sig.dea[sig.i]) / bar.close;
  // 拥挤度
  t.crowdPct = crowdAt(t.date);
}

// ---- 单因子三分位切分 ----
function cut3(name, key) {
  const vals = trades.map((t) => t[key]).filter((v) => v != null).sort((a, b) => a - b);
  if (vals.length < 30) { console.log(`--- ${name}: 有效样本不足，跳过 ---`); return null; }
  const q = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
  const t1 = q(1 / 3), t2 = q(2 / 3);
  const seg = (list, a, b) => list.filter((t) => t.date >= a && t.date < b).map((t) => t.netReturn);
  console.log(`\n--- ${name}（三分位阈值 ${t1.toFixed(3)} / ${t2.toFixed(3)}）---`);
  const groups = [
    ['低组', trades.filter((t) => t[key] != null && t[key] <= t1)],
    ['中组', trades.filter((t) => t[key] != null && t[key] > t1 && t[key] <= t2)],
    ['高组', trades.filter((t) => t[key] != null && t[key] > t2)],
  ];
  const out = { name, t1, t2, groups: {} };
  for (const [gname, g] of groups) {
    const oos = seg(g, '0000', OOS_END), is = seg(g, OOS_END, '9999'), all = g.map((t) => t.netReturn);
    console.log(`${gname} 全期: ${pfmt(stat(all))}`);
    console.log(`     OOS:  ${pfmt(stat(oos))}`);
    console.log(`     IS:   ${pfmt(stat(is))}`);
    out.groups[gname] = { all: stat(all), oos: stat(oos), is: stat(is) };
  }
  // 排序一致性判定：高组-低组的 OOS 期望差与 IS 期望差同号
  const hiO = out.groups['高组'].oos?.mean ?? 0, loO = out.groups['低组'].oos?.mean ?? 0;
  const hiI = out.groups['高组'].is?.mean ?? 0, loI = out.groups['低组'].is?.mean ?? 0;
  const consistent = Math.sign(hiO - loO) === Math.sign(hiI - loI) && Math.abs(hiO - loO) > 0.01;
  out.consistent = consistent;
  const dO = ((hiO - loO) * 100).toFixed(1), dI = ((hiI - loI) * 100).toFixed(1);
  console.log(`双段方向一致: ${consistent ? '✓' : '✗'}（高组-低组 OOS ${dO}% / IS ${dI}%）`);
  return out;
}

console.log('===== 候选因子单因子三分位切分（354 笔）=====');
const factors = [];
factors.push(cut3('1. 确认分 confirm (trendOk/osc/vol)', 'confirm'));
factors.push(cut3('2. ADX 原值', 'adx'));
factors.push(cut3('3. ATR/close 全池分位', 'atrRatio'));
factors.push(cut3('4. 拥挤度分位 crowdPct', 'crowdPct'));
factors.push(cut3('5. 自身 52 周动量', 'mom52Self'));
factors.push(cut3('6. 距 20 周高 distHigh20', 'distHigh20'));
factors.push(cut3('7. 信号周量比 volRatio', 'volRatio'));
factors.push(cut3('9. 金叉新鲜度 difMargin', 'difMargin'));

// ---- 引擎内置 level 分级区分度（strong/mid 两组对照）----
console.log('\n--- 8. 引擎内置 level（strong vs mid）---');
const lvS = trades.filter((t) => t.level === 'strong'), lvM = trades.filter((t) => t.level === 'mid');
const segL = (list, a, b) => list.filter((t) => t.date >= a && t.date < b).map((t) => t.netReturn);
const levelOut = {
  strong: { all: stat(lvS.map((t) => t.netReturn)), oos: stat(segL(lvS, '0000', OOS_END)), is: stat(segL(lvS, OOS_END, '9999')) },
  mid: { all: stat(lvM.map((t) => t.netReturn)), oos: stat(segL(lvM, '0000', OOS_END)), is: stat(segL(lvM, OOS_END, '9999')) },
};
console.log(`strong(${lvS.length}笔) 全期: ${pfmt(levelOut.strong.all)} | OOS: ${pfmt(levelOut.strong.oos)} | IS: ${pfmt(levelOut.strong.is)}`);
console.log(`mid   (${lvM.length}笔) 全期: ${pfmt(levelOut.mid.all)} | OOS: ${pfmt(levelOut.mid.oos)} | IS: ${pfmt(levelOut.mid.is)}`);

fs.writeFileSync(path.resolve('backtest/output_v33/research_tier15.json'), JSON.stringify({
  base: { oos: stat(trades.filter((t) => t.date < OOS_END).map((t) => t.netReturn)), is: stat(trades.filter((t) => t.date >= OOS_END).map((t) => t.netReturn)), all: stat(trades.map((t) => t.netReturn)) },
  factors: factors.filter(Boolean),
  level: levelOut,
}, null, 2));
console.log('\n已导出: backtest/output_v33/research_tier15.json');
