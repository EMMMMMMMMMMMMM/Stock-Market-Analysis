/**
 * 分级体系规则验证 · 任务 4 第二步（进度清单 20260827）
 * 输入：research_tier15.mjs 单因子切分结论——ATR/close 是唯一双段单调且 IS 段实质改善的因子
 * 设计：A/B/C 三级规则，权重仓位映射；与做T叠加（任务 5）联动组合验证
 * 规则候选：
 *   V1 纯 ATR：A = atrRatio ≤ 0.053；C = atrRatio > 0.069；B = 其余
 *   V2 ATR+ADX：A = 低 ATR 且 ADX ≥ 24.6（趋势强度确认）；C = 高 ATR；B = 其余
 *   V3 ATR+温和动量：A = 低 ATR 且 mom52Self ≤ 0.28（排除极端动量股）；C = 高 ATR；B = 其余
 * 验证：OOS/IS/全期/分年 + 每级信号密度；expanding 分位版复验（排除阈值窥探）
 * 联动：A 级满仓+开T（T 收益按任务 5 规则叠加）、B 级标准仓+开T、C 级半仓免T
 * 用法：node backtest/research_tier_rule15.mjs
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
// 任务 5 做T参数：锚B（持仓期最高收盘上移）、回撤 3% 买、反弹 5% 卖、次日开盘成交
// 2026-09-01 起正式方案由 k8 改为 k3（3N 设计空间研究：k3~k10 宽平原，k3/j5 总贡献最强，
// 833 轮单轮 +1.98%）；分级阈值/仓位映射不变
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
function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

// ---- 加载（同时保留日K做T）----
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

// ---- 重建 354 笔 + 标注因子 + T叠加 ----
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
    const t = { netReturn: tr.netReturn, date: sig.date, code: s.code, name: s.name, sig, s, tr };
    t.atrRatio = sig.atrRatio;
    t.adx = sig.adx;
    const closes = s.bars.map((b) => b.close);
    t.mom52Self = sig.i >= 52 ? closes[sig.i] / closes[sig.i - 52] - 1 : null;
    t.tReturns = tOverlay(t);
    t.tMean = t.tReturns.length ? t.tReturns.reduce((a, b) => a + b, 0) / t.tReturns.length : null;
    trades.push(t);
  }
}
console.log(`主配置交易: ${trades.length} 笔（应为 354）`);

// ---- 分级规则定义 ----
// ATR 阈值来自单因子切分三分位（0.053 / 0.069）；ADX 中位阈值 24.6；自身 52 周动量低分位 0.28
const RULES = {
  V1: (t) => t.atrRatio == null ? 'B' : (t.atrRatio <= 0.053 ? 'A' : t.atrRatio > 0.069 ? 'C' : 'B'),
  V2: (t) => {
    if (t.atrRatio == null || t.adx == null) return 'B';
    if (t.atrRatio <= 0.053 && t.adx >= 24.6) return 'A';
    if (t.atrRatio > 0.069) return 'C';
    return 'B';
  },
  V3: (t) => {
    if (t.atrRatio == null || t.mom52Self == null) return 'B';
    if (t.atrRatio <= 0.053 && t.mom52Self <= 0.28) return 'A';
    if (t.atrRatio > 0.069) return 'C';
    return 'B';
  },
};
// 仓位与T联动映射
const SIZING = { A: 1.0, B: 0.7, C: 0.4 };
const T_ON = { A: true, B: true, C: false };

const seg = (list, a, b) => list.filter((t) => t.date >= a && t.date < b);
function byYear(list) {
  const byY = {};
  for (const t of list) (byY[t.date.slice(0, 4)] ??= []).push(t.netReturn);
  return Object.entries(byY).map(([y, l]) => `${y}:${stat(l).pf?.toFixed(2) ?? '∞'}`).join(' ');
}

const out = { base: stat(trades.map((t) => t.netReturn)), rules: {} };
for (const [rname, rule] of Object.entries(RULES)) {
  console.log(`\n===== 分级规则 ${rname} =====`);
  const groups = { A: [], B: [], C: [] };
  for (const t of trades) groups[rule(t)].push(t);
  const r = { groups: {} };
  for (const g of ['A', 'B', 'C']) {
    const gTrades = groups[g];
    const sAll = stat(gTrades.map((t) => t.netReturn));
    const sOos = stat(seg(gTrades, '0000', OOS_END).map((t) => t.netReturn));
    const sIs = stat(seg(gTrades, OOS_END, '9999').map((t) => t.netReturn));
    console.log(`${g}级(${gTrades.length}笔) 全期: ${pfmt(sAll)} | OOS: ${pfmt(sOos)} | IS: ${pfmt(sIs)}`);
    console.log(`    分年PF: ${byYear(gTrades)}`);
    r.groups[g] = { all: sAll, oos: sOos, is: sIs, n: gTrades.length };
  }
  // 加权组合（分级仓位 + A/B 级开T）
  // 三种 T 记账口径（k3 多轮结构下 tMean×1.0 不再是保守下界，须并列报告）：
  //   tSum×1.0  全量真实执行（T 单位=主仓等额，上界）
  //   tSum×0.5  全量半仓执行（现实规模，T 单位=半主仓）
  //   tMean×1.0 历史口径（k8 时代选定，仅作连续性对照——对多轮结构失真：健康持仓多轮小赚被
  //             1/n 折扣、衰败持仓单轮强平大亏全额计入，k3 下 IS 贡献被系统性低估）
  const port = (list, tAcc) => list.map((t) => {
    const g = rule(t);
    const size = SIZING[g];
    let tContribution = 0;
    if (tAcc && T_ON[g] && t.tReturns.length) {
      const tSum = t.tReturns.reduce((a, b) => a + b, 0);
      tContribution = tAcc === 'tSum1' ? tSum : tAcc === 'tSum05' ? tSum * 0.5 : t.tMean * 1.0;
    }
    return t.netReturn * size + tContribution;
  });
  const accs = [['tSum1', '含T·全量w=1（真实执行上界）'], ['tSum05', '含T·全量w=0.5（现实规模）'], ['tMean', '含T·tMean×1.0（k8历史口径，对照）']];
  for (const [acc, label] of accs) {
    const pa = port(trades, acc);
    const c = { all: stat(pa), oos: stat(port(seg(trades, '0000', OOS_END), acc)), is: stat(port(seg(trades, OOS_END, '9999'), acc)) };
    console.log(`加权组合（${label}） 全期: ${pfmt(c.all)} | OOS: ${pfmt(c.oos)} | IS: ${pfmt(c.is)}`);
    if (acc === 'tSum1') r.comboWithT = c;
    if (acc === 'tMean') r.comboTMean = c;
  }
  const pn = port(trades, null);
  console.log(`加权组合（无T） 全期: ${pfmt(stat(pn))} | OOS: ${pfmt(stat(port(seg(trades, '0000', OOS_END), null)))} | IS: ${pfmt(stat(port(seg(trades, OOS_END, '9999'), null)))}`);
  r.comboNoT = { all: stat(pn), oos: stat(port(seg(trades, '0000', OOS_END), null)), is: stat(port(seg(trades, OOS_END, '9999'), null)) };
  out.rules[rname] = r;
}
function seg2(list) { return list; }

// ---- expanding 分位复验（排除阈值窥探：阈值只用截至信号日的历史）----
console.log('\n===== expanding 分位复验（V1 规则，阈值随时间更新）=====');
// 按信号日期排序，滚动计算已见 atrRatio 的三分位
const sorted = [...trades].sort((a, b) => a.date < b.date ? -1 : 1);
const seen = [];
const expGroup = { A: [], B: [], C: [] };
for (const t of sorted) {
  if (t.atrRatio != null) {
    seen.push(t.atrRatio);
    const arr = [...seen].sort((a, b) => a - b);
    const e1 = arr[Math.floor(arr.length / 3)], e2 = arr[Math.floor(arr.length * 2 / 3)];
    expGroup[t.atrRatio <= e1 ? 'A' : t.atrRatio > e2 ? 'C' : 'B'].push(t);
  } else expGroup.B.push(t);
}
for (const g of ['A', 'B', 'C']) {
  const gTrades = expGroup[g];
  console.log(`${g}级(${gTrades.length}笔) 全期: ${pfmt(stat(gTrades.map((t) => t.netReturn)))} | OOS: ${pfmt(stat(seg(gTrades, '0000', OOS_END).map((t) => t.netReturn)))} | IS: ${pfmt(stat(seg(gTrades, OOS_END, '9999').map((t) => t.netReturn)))}`);
}
out.expanding = {};
for (const g of ['A', 'B', 'C']) out.expanding[g] = { all: stat(expGroup[g].map((t) => t.netReturn)), oos: stat(seg(expGroup[g], '0000', OOS_END).map((t) => t.netReturn)), is: stat(seg(expGroup[g], OOS_END, '9999').map((t) => t.netReturn)), n: expGroup[g].length };

fs.writeFileSync(path.resolve('backtest/output_v33/research_tier_rule15.json'), JSON.stringify(out, null, 2));
console.log('\n已导出: backtest/output_v33/research_tier_rule15.json');
