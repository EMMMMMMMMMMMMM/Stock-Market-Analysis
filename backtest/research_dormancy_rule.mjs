/**
 * 3I 剩余路径验证：顶部钝化年监控（滚动触及 1R 率）能否转化为停新开规则
 * 背景：2026 分年诊断（3I 节）发现死年份签名 = 触及 1R 率骤降（2026 0/6 vs 历史 38%），
 *       2011/2018/2022 同款顶部钝化年。本脚本回答两个问题：
 *   ① 监控指标能否在死年份前 1/3 段点亮（识别及时性）
 *   ② 「亮起时停新开仓」能否双段提高胜率与期望（规则价值）
 * 口径：与 research_tier_rule15.mjs 完全同构（354 笔主配置 + V1 分级 + k3/j5 全量 w=1），
 *       每笔标注 touched1R（持仓期内最高价触及 entry+1R，即 simulateWeekly 的保本触发条件）
 * 判定标准（项目规范）：双段（OOS/IS）期望同时改善才算通过——胜率抬升但期望下降 = 灭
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
const T_K = 0.03, T_J = 0.05;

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
  const out = []; let cur = null, prevDow = null;
  for (const b of bars) {
    const dow = new Date(b.date + 'T00:00:00').getDay();
    if (prevDow == null || dow < prevDow) {
      if (cur) out.push(cur);
      cur = { date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    } else {
      cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume;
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
    cands.push({ symbol: code, i: t, date: bar.date, side, level, atr: atr[t], atrRatio, confirm, counterTrend, zeroAbove, close: bar.close, adx: adx[t] });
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
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason, touched1R: hi >= entryRaw + R };
}
function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_.+\.csv$/.test(f) && FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const daily = readCsv(f);
  const weekly = toWeekly(daily);
  return { code: m[1], name: m[2], daily, bars: weekly, cands: buildAll(weekly, m[1]) };
});
for (const s of stocks) s.dateIdx = new Map(s.daily.map((b, i) => [b.date, i]));
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

function tOverlay(trade) {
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
  let held = null, pending = null, peak = anchor0;
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    peak = Math.max(peak, bar.close);
    if (pending === 'buy' && held == null) { held = { raw: bar.open }; pending = null; }
    else if (pending === 'sell' && held != null) { settle(bar.open, held.raw); held = null; pending = null; }
    if (held == null) {
      if (bar.close <= peak * (1 - T_K)) pending = 'buy';
    } else if (bar.close >= held.raw * (1 + T_J)) pending = 'sell';
  }
  if (held != null) settle(s.daily[dj].close, held.raw);
  return results;
}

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
    const t = { netReturn: tr.netReturn, touched1R: tr.touched1R, date: sig.date, code: s.code, name: s.name, sig, s, tr };
    t.atrRatio = sig.atrRatio;
    t.tReturns = tOverlay(t);
    trades.push(t);
  }
}
trades.sort((a, b) => (a.date < b.date ? -1 : 1));
console.log(`主配置交易: ${trades.length} 笔（应为 354）`);
console.log(`触及 1R 全样本: ${trades.filter((t) => t.touched1R).length}/${trades.length} = ${(trades.filter((t) => t.touched1R).length / trades.length * 100).toFixed(0)}%（历史均值 38% 口径）\n`);

// V4.1 组合口径（V1 分级 + A/B 开T 全量 w=1）
const RULE = (t) => t.atrRatio == null ? 'B' : (t.atrRatio <= 0.053 ? 'A' : t.atrRatio > 0.069 ? 'C' : 'B');
const SIZING = { A: 1.0, B: 0.7, C: 0.4 };
const T_ON = { A: true, B: true, C: false };
const combo = (t) => {
  const g = RULE(t);
  const tSum = T_ON[g] && t.tReturns.length ? t.tReturns.reduce((a, b) => a + b, 0) : 0;
  return t.netReturn * SIZING[g] + tSum;
};
const seg = (list, a, b) => list.filter((t) => t.date >= a && t.date < b);

/* ==================== ① 识别及时性：死年份前 1/3 段能否点亮 ==================== */
console.log('===== ① 死年份识别及时性（滚动 12 笔触及率 < 15% 且样本 ≥6 即亮） =====');
const WIN = 12;
const DEAD_YEARS = ['2011', '2018', '2022', '2026'];
const byYear = {};
for (const t of trades) (byYear[t.date.slice(0, 4)] ??= []).push(t);
for (const y of DEAD_YEARS) {
  const list = byYear[y] || [];
  if (!list.length) { console.log(`${y}: 年内无信号`); continue; }
  // 全局滚动：用截至该笔之前的全部历史（近 12 笔）计算触及率
  let firstAlert = null, minRate = 1, alertCount = 0;
  for (const t of list) {
    const idx = trades.indexOf(t);
    const hist = trades.slice(Math.max(0, idx - WIN), idx);   // 不含当笔（事前信息）
    if (hist.length < 6) continue;
    const rate = hist.filter((h) => h.touched1R).length / hist.length;
    minRate = Math.min(minRate, rate);
    if (rate < 0.15) { alertCount++; if (!firstAlert) firstAlert = t.date; }
  }
  // 前 1/3 段 = 年内日历 4 月末前（1/3 × 12 个月）
  const early = firstAlert && firstAlert.slice(5, 7) <= '04';
  const yearTouch = list.filter((t) => t.touched1R).length;
  console.log(`${y}: 年内 ${list.length} 笔 触及1R ${yearTouch}(${(yearTouch / list.length * 100).toFixed(0)}%) | 监控最低触及率 ${(minRate * 100).toFixed(0)}% | 首次点亮 ${firstAlert ?? '未点亮'}${early ? '（年内前1/3段 ✓）' : firstAlert ? '（偏晚 ✗）' : ''} | 年内亮灯笔数 ${alertCount}`);
}

/* ==================== ② 规则模拟：亮起时停新开（双段验证） ==================== */
console.log('\n===== ② 停新开规则双段验证（滚动触及率跌破阈值停开、回升恢复） =====');
const baseAll = stat(trades.map(combo));
const baseOos = stat(seg(trades, '0000', OOS_END).map(combo));
const baseIs = stat(seg(trades, OOS_END, '9999').map(combo));
console.log(`基线（全量开仓）     全期: ${pfmt(baseAll)} | OOS: ${pfmt(baseOos)} | IS: ${pfmt(baseIs)}\n`);

// 停新开模拟：按时间顺序逐笔，监控用截至上一笔的滚动触及率
function simulateHalt(threshold, resume) {
  const kept = [], skipped = [];
  let halted = false;
  for (let i = 0; i < trades.length; i++) {
    const hist = trades.slice(Math.max(0, i - WIN), i);
    if (hist.length >= 6) {
      const rate = hist.filter((h) => h.touched1R).length / hist.length;
      if (halted) { if (rate >= resume) halted = false; }
      else if (rate < threshold) halted = true;
    }
    (halted ? skipped : kept).push(trades[i]);
  }
  return { kept, skipped };
}

for (const [th, rs] of [[0.15, 0.15], [0.15, 0.25], [0.20, 0.25], [0.10, 0.15]]) {
  const { kept, skipped } = simulateHalt(th, rs);
  const kAll = stat(kept.map(combo)), kOos = stat(seg(kept, '0000', OOS_END).map(combo)), kIs = stat(seg(kept, OOS_END, '9999').map(combo));
  const skNet = skipped.map(combo);
  const skStat = stat(skNet);
  console.log(`阈值${(th * 100).toFixed(0)}%/恢复${(rs * 100).toFixed(0)}%: 保留 ${kept.length} 笔 跳过 ${skipped.length} 笔（跳过笔合计 ${skStat ? `${(skNet.reduce((a, b) => a + b, 0) * 100).toFixed(1)}%/${skStat.n}笔 均${(skStat.mean * 100).toFixed(2)}%` : '0'}）`);
  console.log(`  保留组合 全期: ${pfmt(kAll)} | OOS: ${pfmt(kOos)} | IS: ${pfmt(kIs)}`);
  console.log(`  vs 基线  胜率差 ${kAll && baseAll ? ((kAll.wr - baseAll.wr) * 100).toFixed(1) : '?'}pp 全期 / ${kOos && baseOos ? ((kOos.wr - baseOos.wr) * 100).toFixed(1) : '?'}pp OOS / ${kIs && baseIs ? ((kIs.wr - baseIs.wr) * 100).toFixed(1) : '?'}pp IS；期望差 ${kAll && baseAll ? ((kAll.mean - baseAll.mean) * 100).toFixed(2) : '?'}pp 全期 / ${kOos && baseOos ? ((kOos.mean - baseOos.mean) * 100).toFixed(2) : '?'}pp OOS / ${kIs && baseIs ? ((kIs.mean - baseIs.mean) * 100).toFixed(2) : '?'}pp IS`);
}

/* ==================== ③ 变体：停开期间已亮灯信号的当笔是否也有区分力（信息性检查） ==================== */
console.log('\n===== ③ 亮灯状态下开仓笔 vs 正常开仓笔画像（信息性） =====');
{
  const lit = [], normal = [];
  let halted = false;
  for (let i = 0; i < trades.length; i++) {
    const hist = trades.slice(Math.max(0, i - WIN), i);
    if (hist.length >= 6) {
      const rate = hist.filter((h) => h.touched1R).length / hist.length;
      if (halted) { if (rate >= 0.15) halted = false; }
      else if (rate < 0.15) halted = true;
    }
    (halted ? lit : normal).push(trades[i]);
  }
  console.log(`亮灯期开仓（不停开模拟）: ${pfmt(stat(lit.map(combo)))}`);
  console.log(`正常期开仓            : ${pfmt(stat(normal.map(combo)))}`);
  console.log(`（若亮灯期笔期望显著为负且低于正常期，说明监控有区分力——但停开规则是否兑现仍看②）`);
}
