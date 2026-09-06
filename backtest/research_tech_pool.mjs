/**
 * 科技扩池 V4.1 回测（任务批次3）
 * 问题：科技股 IS 样本（2021-08 后）在主池仅 9 笔，无法判断「科技板块在当前环境下行不行」
 * 数据：backtest/data15tech/{code}.json（fetch_tech_pool.mjs 抓取，40 只，后复权，含幸存者/赢家偏差）
 * 口径：与 research_dormancy_rule.mjs（P0 基线 354 笔复现脚本）完全同构——
 *   周K 信号（64 周暖机）→ 冷却（池内三分位）→ 次日开盘入场 → 2.5ATR 追踪止损 + 20 周时间退出
 *   → V4.1 组合 = 信号收益×分级仓位（A1.0/B0.7/C0.4，固定阈值 0.053/0.069）+ A/B 做T（k3/j5 全轮次 w=1）
 * 对照：主池 49 股全管线（复现 354 笔基线后取科技 9 只子集，与 2026-09-05 板块拆解同口径）
 * 解读警示：名单按 2026-09-06 流通市值筛选，IS 段结论偏乐观（幸存者/赢家偏差）；
 *   同板块同时段交易相关性强，名义笔数的有效样本 ≈ 独立笔数的 1/3~1/2
 * 用法：node backtest/research_tech_pool.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const TR_DIR = path.resolve('backtest/data15tr');
const TECH_DIR = path.resolve('backtest/data15tech');
const OOS_END = '2021-08-01';
const T_K = 0.03, T_J = 0.05;
const MAIN_TECH = new Set(['000063', '000725', '002049', '002230', '002415', '300750', '600438', '601012', '688981']);

/* ==================== 数据加载 ==================== */

/** 主池 CSV：date,open,high,low,close,volume,amount */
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

/* ==================== 管线（与 research_dormancy_rule.mjs 同构） ==================== */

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
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason };
}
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

const RULE = (t) => t.atrRatio == null ? 'B' : (t.atrRatio <= 0.053 ? 'A' : t.atrRatio > 0.069 ? 'C' : 'B');
const SIZING = { A: 1.0, B: 0.7, C: 0.4 };
const T_ON = { A: true, B: true, C: false };
const combo = (t) => {
  const g = RULE(t);
  const tSum = T_ON[g] && t.tReturns.length ? t.tReturns.reduce((a, b) => a + b, 0) : 0;
  return t.netReturn * SIZING[g] + tSum;
};

/** 跑一个池：返回交易列表（含 combo 收益与归因字段） */
function runPool(stocks) {
  for (const s of stocks) s.dateIdx = new Map(s.daily.map((b, i) => [b.date, i]));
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
      if (tr.status !== '成交') continue;
      lastExitI = tr.exitIdx;
      const t = { netReturn: tr.netReturn, date: sig.date, code: s.code, name: s.name, industry: s.industry, sig, s, tr };
      t.atrRatio = sig.atrRatio;
      t.tReturns = tOverlay(t);
      t.combo = combo(t);
      trades.push(t);
    }
  }
  trades.sort((a, b) => (a.date < b.date ? -1 : 1));
  return trades;
}

/* ==================== 统计与输出 ==================== */

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';
const seg = (list, a, b) => list.filter((t) => t.date >= a && t.date < b);
const threeSeg = (trades) => ({
  all: stat(trades.map((t) => t.combo)),
  oos: stat(seg(trades, '0000', OOS_END).map((t) => t.combo)),
  is: stat(seg(trades, OOS_END, '9999').map((t) => t.combo)),
});
const printSeg = (label, trades) => {
  const s = threeSeg(trades);
  console.log(`${label}\n  全期: ${pfmt(s.all)}\n  OOS: ${pfmt(s.oos)}\n  IS(2021-08后): ${pfmt(s.is)}`);
  return s;
};

/* ==================== 主流程 ==================== */

// ① 主池全管线（基线复现 + 科技 9 只对照）
const trFiles = fs.readdirSync(TR_DIR).filter((f) => /^d_\d{6}_.*_日K_总回报\.csv$/.test(f));
const mainPool = trFiles.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const daily = readCsv(f);
  return { code: m[1], name: m[2], industry: null, daily, bars: toWeekly(daily), cands: buildAll(toWeekly(daily), m[1]) };
});
const mainTrades = runPool(mainPool);
console.log(`===== 主池基线复现（应为 354 笔） =====`);
const mainBase = stat(mainTrades.map((t) => t.combo));
console.log(`全池: ${pfmt(mainBase)}\n`);
const mainTech = mainTrades.filter((t) => MAIN_TECH.has(t.code));

// ② 科技扩池 40 只
const poolIdx = JSON.parse(fs.readFileSync(path.join(TECH_DIR, 'pool.json'), 'utf8'));
const indOf = new Map(poolIdx.stocks.map((s) => [s.code, s.industry]));
const techFiles = fs.readdirSync(TECH_DIR).filter((f) => /^\d{6}\.json$/.test(f));
console.log(`===== 科技扩池 ${techFiles.length}/40 只 =====`);
const techPool = techFiles.map((f) => {
  const code = f.slice(0, 6);
  const daily = readTechJson(f);
  return { code, name: indOf.get(code) ?? code, industry: indOf.get(code) ?? null, daily, bars: toWeekly(daily), cands: buildAll(toWeekly(daily), code) };
});
const techTrades = runPool(techPool);

// ③ 三组对照
console.log('\n===== ① 主池科技 9 只（对照，全池三分位口径） =====');
printSeg('主池科技', mainTech);
console.log('\n===== ② 科技扩池 40 只（本池三分位口径） =====');
const techSeg = printSeg('扩池科技', techTrades);

// ④ 合并视角（主池 49 + 扩池 40 同时运行，池内各自三分位）——科技板块总画像
console.log('\n===== ③ 主池科技9 + 扩池40 合并（科技板块总画像） =====');
printSeg('合并科技', [...mainTech, ...techTrades]);

// ⑤ 分年（扩池）
console.log('\n===== 扩池分年 =====');
const byYear = {};
for (const t of techTrades) (byYear[t.date.slice(0, 4)] ??= []).push(t);
for (const y of Object.keys(byYear).sort()) {
  const st = stat(byYear[y].map((t) => t.combo));
  console.log(`${y}: ${pfmt(st)}`);
}

// ⑥ 行业分解（扩池 IS 段）
console.log('\n===== 扩池 IS 段行业分解 =====');
const byInd = {};
for (const t of seg(techTrades, OOS_END, '9999')) (byInd[t.industry ?? '未知'] ??= []).push(t);
const indRows = Object.entries(byInd).sort((a, b) => b[1].length - a[1].length);
for (const [ind, list] of indRows) {
  const st = stat(list.map((t) => t.combo));
  console.log(`${ind}: ${pfmt(st)}`);
}

// ⑦ 个股贡献（扩池 IS 段，前 10 差/好）
console.log('\n===== 扩池 IS 段个股（期望升序，尾 5 差 + 首 5 好） =====');
const byStock = {};
for (const t of seg(techTrades, OOS_END, '9999')) (byStock[t.code] ??= { name: t.name, ind: t.industry, list: [] }).list.push(t.combo);
const stockRows = Object.entries(byStock).map(([code, v]) => ({ code, name: v.name, ind: v.ind, st: stat(v.list) })).sort((a, b) => a.st.mean - b.st.mean);
for (const r of [...stockRows.slice(0, 5), ...stockRows.slice(-5)]) {
  console.log(`${r.code} ${r.name}(${r.ind ?? '未知'}): ${pfmt(r.st)}`);
}

console.log('\n===== 解读警示 =====');
console.log('· 名单按 2026-09-06 流通市值前 40 筛选：幸存者/赢家偏差，IS 段结论偏乐观');
console.log('· 同板块同时段交易相关性强：名义笔数 ÷ 3~2 才是有效独立样本');
console.log('· 结论定位：回答「科技板块在当前环境行不行」的统计画像，不构成任何规则改动依据');
