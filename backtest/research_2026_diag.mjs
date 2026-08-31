/**
 * 2026 年样本全亏诊断（2026-08-31）
 * 现象：pool_weekly15.mjs 分年 2026: 6笔 0% 期望 -9.37%（hfq 口径；TR 口径 -10.72%）
 *
 * 结论（2026-08-31，data15tr 总回报口径，354 笔研究口径）：
 *   1) 删失偏差是主因：20 周时间退出 → 亏损单 2~15 周止损入账、盈利单持仓未入账。
 *      2026 实际入场 13 笔 = 已平仓 6（全亏）+ 在持仓 7（含美的×2 A 级浮盈 +13.4%/+9.7%）。
 *      含浮动口径：13 笔主仓均值 -3.4%、V4.1 加权 ≈ -0.8~-1.6%/笔——"全亏"实为"微亏磨损"
 *   2) 环境同款年：沪深300 冲高回落（高点 4942 回撤 -7.1%，8 月破 MA40），0/6 笔触及 1R
 *      （历史 38% 触及）——动量顶部钝化的标准签名；2011（8笔 25% -10.0%）、2022（10笔
 *      20% -8.6%）第三次重演，IS 段已知衰退结构
 *   3) 池子变冷：零轴上金叉候选 14 个 vs 2025 年 38 个（-63%）——"鱼太少"（3D 边界②）
 *   4) 分级+T 正常工作：A 级 2 笔加权贡献 ≈ 0（京东方 T+4.4% 翻正 / 神华 T+7.7% 减亏大半），
 *      C 级免T 规则避开紫光国微 T -9.25%；伤害集中 B 级（加权 -8.4%，已知最弱层）；
 *      V4.1 全口径 -5.4%/笔 vs 裸主仓 -10.7%——伤害砍半
 *   5) 修复：报告层补 mark-to-market 分年列 + 数据边缘同股去重（在持仓不阻塞后续信号
 *      → 美的 04/07 两笔并发，实盘单持仓约束下第二笔不成立）；信号层不改（6 笔样本
 *      改规则 = 数据窥探，regime 应对已双向证伪 3C/3H/3G）
 * 口径注：pool_weekly15.mjs 默认 USE_TR=false 跑 data15（后复权 351 笔），本脚本与
 *       3C~3H 研究口径一致用 data15tr（总回报 354 笔）；同一套引擎代码，仅数据源开关不同。
 * 后续：报告层两项修复已于 2026-08-31 实施于 pool_weekly15.mjs（分年 MTM 列 +
 *       数据边缘同股去重——在持仓阻塞同股后续信号，美的 07-06 并发笔不再出现）；
 *       本脚本保留"不阻塞"原始行为作为偏差现象的存档记录（故在持仓 7 笔）。
 * 用法：node backtest/research_2026_diag.mjs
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
const IDX_RE = /^idx_000300_.*_日K_总回报\.csv$/;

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
  const mfe = (hi / entryRaw - 1);
  if (exitIdx < 0) {
    if (last >= bars.length) return { status: '持仓中', mfe, entry };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason, mfe, entry };
}
function tOverlay(trade, k, j) {
  const s = trade.s, tr = trade.tr;
  const di = s.dateIdx.get(s.bars[trade.sig.i + 1].date);
  const dj = s.dateIdx.get(s.bars[tr.exitIdx]?.date ?? s.bars[s.bars.length - 1].date);
  if (di == null || dj == null || dj <= di) return [];
  const anchor0 = s.daily[di].open;
  const results = [];
  const settle = (sellRaw, buyRaw) => {
    const buyNet = buyRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
    const sellNet = sellRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
    results.push(sellNet / buyNet - 1);
  };
  let held = null;
  let pending = false;
  let pendingSell = false;
  let peak = anchor0;
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    peak = Math.max(peak, bar.close);
    const anchor = peak;
    if (pending && held == null) { held = { raw: bar.open }; pending = false; }
    else if (pendingSell && held != null) { settle(bar.open, held.raw); held = null; pendingSell = false; }
    if (held == null) {
      if (bar.close <= anchor * (1 - k)) pending = true;
    } else if (bar.close >= held.raw * (1 + j)) pendingSell = true;
  }
  if (held != null) settle(s.daily[dj].close, held.raw);
  return results;
}

// ---- 加载 ----
const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f));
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
const T41 = (ar) => ar == null ? 'B' : ar <= 0.053 ? 'A' : ar <= 0.069 ? 'B' : 'C';
const W41 = { A: 1.0, B: 0.7, C: 0.4 };

// ---- 交易流水（含在持仓）----
const trades = [];
const openTrades = [];
for (const s of stocks) {
  const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
    if (sig.i <= lastExitI) continue;
    if (sig.i + 1 >= s.bars.length) continue;
    const e = s.bars[sig.i + 1];
    const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, 2.5, 20);
    const rec = { s, sig, tr, date: sig.date, code: s.code, name: s.name, netReturn: tr.netReturn };
    if (tr.status === '成交') { lastExitI = tr.exitIdx; trades.push(rec); }
    else openTrades.push(rec);
  }
}
for (const t of trades) {
  t.tier = T41(t.sig.atrRatio);
  t.tRets = tOverlay(t, 0.08, 0.05);
}

// ---- 指数环境 ----
const idxFile = fs.readdirSync(DATA_DIR).find((f) => IDX_RE.test(f));
const idxWeekly = toWeekly(readCsv(idxFile));
const idxClose = idxWeekly.map((b) => b.close);
const idxMa40 = sma(idxClose, 40);
const idx2026 = idxWeekly.filter((b) => b.date >= '2026-01-01');
const y0 = idx2026[0], yLast = idx2026[idx2026.length - 1];
const y2025End = idxWeekly.filter((b) => b.date < '2026-01-01').pop();
const peak = Math.max(...idx2026.map((b) => b.close));
const trough = Math.min(...idx2026.map((b) => b.close));
const ma40Now = idxMa40[idxWeekly.length - 1];
console.log('===== 1) 沪深300 2026 环境 =====');
console.log(`2026 周数:${idx2026.length} 年初:${y0.close.toFixed(0)} 前收:${y2025End.close.toFixed(0)} 最新:${yLast.close.toFixed(0)}(${yLast.date})`);
console.log(`YTD:${((yLast.close / y2025End.close - 1) * 100).toFixed(1)}%  年内高点:${peak.toFixed(0)} 低点:${trough.toFixed(0)} 高点回撤:${((yLast.close / peak - 1) * 100).toFixed(1)}%`);
console.log(`最新 MA40:${ma40Now == null ? '—' : ma40Now.toFixed(0)} → 指数${yLast.close > ma40Now ? '在 MA40 上方' : '在 MA40 下方'}`);
// MA40 上下方周数分布
let above = 0, below = 0;
for (let i = 0; i < idxWeekly.length; i++) { if (idxMa40[i] == null) continue; if (idxWeekly[i].date < '2026-01-01') continue; idxWeekly[i].close > idxMa40[i] ? above++ : below++; }
console.log(`2026 各周 MA40 状态: 上方${above}周 / 下方${below}周`);

// ---- 2) 2026 已平仓逐笔 ----
console.log('\n===== 2) 2026 已平仓交易逐笔 =====');
const t2026 = trades.filter((t) => t.date >= '2026-01-01');
console.log('信号日       股票            级  信号周ATR比  入场日       退出日       退出原因   净收益    MFE    持有周  T次数  T收益和');
for (const t of t2026) {
  const hold = t.tr.exitIdx - (t.sig.i + 1) + 1;
  const tSum = t.tRets.reduce((a, b) => a + b, 0);
  console.log(`${t.date}  ${t.name.padEnd(8)}  ${t.tier}  ${(t.sig.atrRatio * 100).toFixed(2)}%      ${t.s.bars[t.sig.i + 1].date}  ${t.s.bars[t.tr.exitIdx].date}  ${t.tr.reason.padEnd(5)}  ${(t.netReturn * 100).toFixed(2)}%  ${(t.tr.mfe * 100).toFixed(1)}%  ${hold}    ${t.tRets.length}    ${(tSum * 100).toFixed(2)}%`);
}

// ---- 3) 在持仓（2026 入场未退出 → 未计入 6 笔统计）----
console.log('\n===== 3) 在持仓交易（20周时间退出未到期，被排除在年度统计外）=====');
const open2026 = openTrades.filter((t) => t.date >= '2026-01-01');
const openAll = openTrades.filter((t) => t.date >= '2025-01-01');
for (const t of openAll) {
  const s = t.s;
  const entryIdx = t.sig.i + 1;
  const lastBar = s.bars[s.bars.length - 1];
  const unreal = (lastBar.close * (1 - BASE.slippage) * (1 - BASE.sellCost)) / t.tr.entry - 1;
  const hiSince = Math.max(...s.bars.slice(entryIdx).map((b) => b.high));
  const mfe = hiSince / s.bars[entryIdx].open - 1;
  const weeksHeld = s.bars.length - entryIdx;
  console.log(`${t.date}  ${t.name.padEnd(8)}  ${T41(t.sig.atrRatio)}级  入场${s.bars[entryIdx].date}  已持有${weeksHeld}周  浮动${(unreal * 100).toFixed(2)}%  MFE${(mfe * 100).toFixed(1)}%`);
}
console.log(`2026 入场的在持仓: ${open2026.length} 笔 | 2025 起入场在持仓: ${openAll.length} 笔`);

// ---- 4) 信号频率逐年 ----
console.log('\n===== 4) 池子温度：零轴上金叉候选数 / 成交笔数 逐年 =====');
const candByYear = {};
for (const s of stocks) for (const c of s.cands) { if (c.side !== 'B' || !c.zeroAbove || c.level === 'weak') continue; const y = c.date.slice(0, 4); candByYear[y] = (candByYear[y] ?? 0) + 1; }
const tradeByYear = {};
for (const t of trades) { const y = t.date.slice(0, 4); tradeByYear[y] = (tradeByYear[y] ?? 0) + 1; }
for (const y of Object.keys(candByYear).sort()) {
  if (y < '2020') continue;
  console.log(`${y}: 候选${String(candByYear[y] ?? 0).padStart(3)}  成交${String(tradeByYear[y] ?? 0).padStart(3)}`);
}

// ---- 5) 退出原因分布 ----
console.log('\n===== 5) 退出原因分布（已平仓笔数 / 均收益）=====');
const reasonStat = {};
for (const t of trades) { const y = t.date.slice(0, 4); const grp = y < '2021-08' ? 'OOS(2010~2021-07)' : 'IS(2021-08~)'; const key = `${grp}|${t.tr.reason}`; (reasonStat[key] ??= []).push(t.netReturn); }
for (const grp of ['OOS(2010~2021-07)', 'IS(2021-08~)']) {
  for (const reason of ['止损', '跳空止损', '保本退出', '追踪止盈', '时间退出']) {
    const list = reasonStat[`${grp}|${reason}`];
    if (!list) continue;
    const mean = list.reduce((a, b) => a + b, 0) / list.length;
    console.log(`${grp}  ${reason.padEnd(6)} ${String(list.length).padStart(3)}笔  均${(mean * 100).toFixed(2)}%`);
  }
}

// ---- 6) V4.1 加权口径 2026 伤害 ----
console.log('\n===== 6) V4.1 加权口径 2026（含做T）=====');
const contrib = (t) => W41[t.tier] * (t.netReturn + (t.tier === 'C' ? 0 : t.tRets.reduce((a, b) => a + b, 0)));
const c2026 = t2026.map(contrib);
const c2026Main = t2026.map((t) => W41[t.tier] * t.netReturn);
const mean = (l) => l.reduce((a, b) => a + b, 0) / l.length;
console.log(`主仓加权: ${c2026Main.length}笔 均${(mean(c2026Main) * 100).toFixed(2)}% | 加T后: ${c2026.length}笔 均${(mean(c2026) * 100).toFixed(2)}%`);
const tier2026 = {};
for (const t of t2026) { (tier2026[t.tier] ??= []).push(t); }
for (const g of ['A', 'B', 'C']) {
  const list = tier2026[g] ?? [];
  if (!list.length) { console.log(`${g}级: 0笔`); continue; }
  console.log(`${g}级: ${list.length}笔 主仓均${(mean(list.map((t) => t.netReturn)) * 100).toFixed(2)}% 加权贡献均${(mean(list.map(contrib)) * 100).toFixed(2)}%`);
}

// ---- 7) 历史类比：小样本全亏年是否出现过 ----
console.log('\n===== 7) 历史类比：同年 ≤10 笔且胜率 0~25% 的年份 =====');
const byYearTrades = {};
for (const t of trades) { const y = t.date.slice(0, 4); (byYearTrades[y] ??= []).push(t); }
for (const [y, list] of Object.entries(byYearTrades).sort()) {
  const wr = list.filter((t) => t.netReturn > 0).length / list.length;
  if (list.length <= 10 && wr <= 0.25) {
    const m = mean(list.map((t) => t.netReturn));
    console.log(`${y}: ${list.length}笔 胜率${(wr * 100).toFixed(0)}% 均${(m * 100).toFixed(2)}%`);
  }
}
console.log(`\n总计: 已平仓 ${trades.length} 笔 | 2026 已平仓 ${t2026.length} 笔 + 在持仓 ${open2026.length} 笔（在持仓未计入年度统计）`);

fs.writeFileSync(path.resolve('backtest/output_v33/research_2026_diag.json'), JSON.stringify({
  idx: { ytd: yLast.close / y2025End.close - 1, drawdownFromPeak: yLast.close / peak - 1, ma40: ma40Now, last: yLast.close, above, below },
  closed2026: t2026.map((t) => ({ date: t.date, code: t.code, name: t.name, tier: t.tier, atrRatio: t.sig.atrRatio, reason: t.tr.reason, netReturn: t.netReturn, mfe: t.tr.mfe, holdWeeks: t.tr.exitIdx - t.sig.i, tCount: t.tRets.length, tSum: t.tRets.reduce((a, b) => a + b, 0) })),
  openSince2025: openAll.map((t) => ({ date: t.date, code: t.code, name: t.name, tier: T41(t.sig.atrRatio) })),
  candByYear, tradeByYear,
  v41_2026: { mainMean: mean(c2026Main), comboMean: mean(c2026) },
}, null, 2));
console.log('已导出: backtest/output_v33/research_2026_diag.json');
