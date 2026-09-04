/**
 * 风格条件变量研究（BS信号计算逻辑.md 第 15 条 ①②，3K 同构，2026-09-04）
 * 背景：量价/基本面/形态/拥挤度/资金流/regime 六类探索完毕后，风格（value/growth 轮动）是唯一
 *       未试过的条件维度；数据干净——日频、无陈旧度、信号周五同时点可得（无未来函数）。
 * 假设①：风格状态作为逐笔条件变量——信号触发时点的科技/银行 20 日相对动量分档（3 档，
 *        sellProtocol.rotationSideOf 口径：rot=银行动量−科技动量，|rot|>3 才算明确一侧），
 *        3K 同构双段一致性检验；若通过则风格入 ATR 分级同层的仓位结构，若不通过则风格维度正式关闭。
 * 假设②：钝化年预警器——2011/2022/2026 三个顶部钝化年的前一年（2010/2021/2025）银行是否显著
 *        跑赢科技（n=3 仅方向参考）。
 * 载体：ETF 对（512800 银行 × 159915 创业板，fetch_style_etf.mjs 缓存，2017-09 起可标注）
 *       + 篮子对（sellProtocol BANK_BASKET × TECH_BASKET，data15tr 全池数据，2011 起全覆盖
 *        ——与卖出协议轮动门控同口径，ETF 样本仅 9 年牛市占比高的问题由此对冲）。
 * 标注：信号周五（信号周最后交易日，周K 收盘=周五收盘，同时点可得）的 20 日动量
 *       close/close[-21]-1（篮子为成分均值，与 server/sellProtocol.mjs basketMom20 同口径）。
 * 分析：3K 规格——覆盖/载体一致性 → 双段（OOS<2021-08-01<=IS）切分 IS 期望优先 → 风格×个股侧
 *       交叉 → 分级拆层/弱年段/2026 回看 → 仓位模拟 → 稳健性（剔Top3/阈值扫描/载体互换）→ 钝化年预警器。
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_style_tier.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------- 卖出协议模块：直接引前端 TS 源（Node 原生类型剥离 + register-ts 相对导入钩子） ----------
const sp = await import(pathToFileURL(path.resolve('app/src/core/sellProtocol.ts')).href);
const { BANK_BASKET, TECH_BASKET, ROT_STRONG, sellSideOf, rotationSideOf } = sp;

// ---------- 交易管线（与 research_fund_gate.mjs 完全一致，354 笔主配置） ----------
const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data15tr');
const STYLE_DIR = path.resolve('backtest/data15style');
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
    if (last >= bars.length) return { status: '持仓中', entry };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason };
}

// ---------- 载体数据 ----------
function loadEtf(code, name) {
  const bars = JSON.parse(fs.readFileSync(path.join(STYLE_DIR, `${code}_${name}.json`), 'utf8'));
  const idxMap = new Map(bars.map((b, i) => [b.date, i]));
  return { code, name, dates: bars.map((b) => b.date), closes: bars.map((b) => b.close), idxMap };
}
const ETF_BANK = loadEtf('512800', '银行ETF华宝');
const ETF_TECH = loadEtf('159915', '创业板ETF易方达');
const ETF_SEMI = loadEtf('512480', '半导体ETF国联安');
const ETF_T50 = loadEtf('515000', '科技ETF华宝');

// ---------- 个股池与交易日历 ----------
const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const daily = readCsv(f);
  const weekly = toWeekly(daily);
  return {
    code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]),
    dailyDates: daily.map((b) => b.date), dailyCloses: daily.map((b) => b.close),
    dailyIdx: new Map(daily.map((b, i) => [b.date, i])),
  };
});
// 主日历：上证指数（A 股全交易日，2010 起）
const calendar = readCsv('idx_000001_上证指数_日K_总回报.csv').map((b) => b.date);

// ---------- 交易流水（354 笔主配置，与 research_fund_gate 一致） ----------
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };
const T41 = (ar) => ar == null ? 'B' : ar <= 0.053 ? 'A' : ar <= 0.069 ? 'B' : 'C';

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
for (const t of trades) {
  t.tier = T41(t.sig.atrRatio);
  t.stockSide = sellSideOf(t.code);
}

// ---------- 风格标注 ----------
/** 二分查找：日历中 < target 的最后一个日期下标 */
const bisectLeft = (arr, target) => { let lo = 0, hi = arr.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < target) lo = mid + 1; else hi = mid; } return lo; };
/** 信号周五 = 信号周首个交易日起、入场周首交易日前的最后一个日历日（即信号周最后交易日） */
function sigFridayOf(t) {
  const nextWeek = t.s.bars[t.sig.i + 1].date;
  const i = bisectLeft(calendar, nextWeek) - 1;
  return calendar[i] >= t.sig.date ? calendar[i] : null;
}
/** ETF 20 日动量：close/close[-21]-1（与 server basketMom20 同口径） */
function etfMom(etf, d) {
  let i = etf.idxMap.get(d);
  if (i == null) { i = bisectLeft(etf.dates, d) - 1; if (i < 0) return null; }
  if (i < 21) return null;
  return etf.closes[i] / etf.closes[i - 21] - 1;
}
/** 篮子 20 日动量：成分股各自 close/close[-21]-1 的均值（成分不足 minCount 返回 null） */
function basketMomAt(codes, d, minCount) {
  const rets = [];
  for (const code of codes) {
    const s = stockByCode.get(code);
    if (!s) continue;
    const i = s.dailyIdx.get(d);
    if (i == null || i < 21) continue;
    rets.push(s.dailyCloses[i] / s.dailyCloses[i - 21] - 1);
  }
  return rets.length >= minCount ? rets.reduce((a, b) => a + b, 0) / rets.length : null;
}
const stockByCode = new Map(stocks.map((s) => [s.code, s]));

for (const t of trades) {
  const d = sigFridayOf(t);
  t.friday = d;
  if (d) {
    const bm = etfMom(ETF_BANK, d), tm = etfMom(ETF_TECH, d);
    if (bm != null && tm != null) { t.etfRot = (bm - tm) * 100; t.etfSide = rotationSideOf(t.etfRot); }
    const bb = basketMomAt(BANK_BASKET, d, 2), tb = basketMomAt(TECH_BASKET, d, 3);
    if (bb != null && tb != null) { t.bskRot = (bb - tb) * 100; t.bskSide = rotationSideOf(t.bskRot); }
  }
}

// ---------- 统计工具（3K 同款） ----------
function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0);
  const gw = wins.reduce((a, b) => a + b, 0);
  const gl = Math.abs(list.filter((v) => v <= 0).reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${String(st.n).padStart(3)}笔 ${Math.round(st.wr * 100)}% 均${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '   0笔';
const segOf = (t, a, b) => t.date >= a && t.date < b;
const isT = (t) => segOf(t, OOS_END, '9999');
const oosT = (t) => segOf(t, '0000', OOS_END);
function segStats(list) {
  return {
    all: stat(list.map((t) => t.netReturn)),
    oos: stat(list.filter(oosT).map((t) => t.netReturn)),
    is: stat(list.filter(isT).map((t) => t.netReturn)),
  };
}
/** 双分支双段对比：打印 是/否 两支的全期|OOS|IS 与两段期望差（3K 规格） */
function branchReport(title, list, fnYes) {
  const yes = list.filter(fnYes), no = list.filter((t) => !fnYes(t));
  const sy = segStats(yes), sn = segStats(no);
  console.log(`\n${title}: 是${yes.length}笔 / 否${no.length}笔`);
  console.log(`  是: 全期 ${pfmt(sy.all)} | OOS ${pfmt(sy.oos)} | IS ${pfmt(sy.is)}`);
  console.log(`  否: 全期 ${pfmt(sn.all)} | OOS ${pfmt(sn.oos)} | IS ${pfmt(sn.is)}`);
  if (sy.is && sn.is && sy.oos && sn.oos) {
    const di = (sy.is.mean - sn.is.mean) * 100, dO = (sy.oos.mean - sn.oos.mean) * 100;
    console.log(`  IS 期望差 ${di.toFixed(2)}pp | OOS 期望差 ${dO.toFixed(2)}pp → ${di * dO > 0 ? '双段同向' : di * dO < 0 ? '双段反向' : '零'}`);
  }
  return { yes: sy, no: sn };
}
const pearson = (xs, ys) => {
  const v = xs.map((x, i) => [x, ys[i]]).filter(([a, b]) => a != null && b != null);
  if (v.length < 8) return null;
  const mx = v.reduce((s, p) => s + p[0], 0) / v.length, my = v.reduce((s, p) => s + p[1], 0) / v.length;
  const sxy = v.reduce((s, [a, b]) => s + (a - mx) * (b - my), 0);
  const sx = Math.sqrt(v.reduce((s, [a]) => s + (a - mx) ** 2, 0)), sy = Math.sqrt(v.reduce((s, [, b]) => s + (b - my) ** 2, 0));
  return sxy / (sx * sy);
};

// ================= 0) 覆盖与载体一致性 =================
console.log('===== 0) 标注覆盖与载体一致性 =====');
const etfAnn = trades.filter((t) => t.etfSide), bskAnn = trades.filter((t) => t.bskSide);
const earliest = (list) => list.reduce((m, t) => (t.date < m ? t.date : m), '9999').slice(0, 10);
console.log(`354 笔主配置：ETF 载体可标注 ${etfAnn.length} 笔（最早 ${earliest(etfAnn)}）｜篮子载体可标注 ${bskAnn.length} 笔（最早 ${earliest(bskAnn)}）`);
const noBsk = trades.filter((t) => !t.bskSide);
console.log(`篮子缺失 ${noBsk.length} 笔: ${noBsk.map((t) => `${t.name}${t.date.slice(0, 7)}(${(t.netReturn * 100).toFixed(1)}%)`).join('、')}`);
const both = trades.filter((t) => t.etfSide && t.bskSide);
const agree = both.filter((t) => t.etfSide === t.bskSide).length;
console.log(`双载体同时标注 ${both.length} 笔：分档一致率 ${(agree / both.length * 100).toFixed(1)}%｜rot 相关系数 ${pearson(both.map((t) => t.etfRot), both.map((t) => t.bskRot))?.toFixed(3)}`);
const sideCnt = { bank: 0, tech: 0, neutral: 0 };
for (const t of bskAnn) sideCnt[t.bskSide]++;
console.log(`篮子载体分档分布：银行侧 ${sideCnt.bank} / 中性 ${sideCnt.neutral} / 科技侧 ${sideCnt.tech}`);
const stockSideCnt = { bank: 0, tech: 0, null: 0 };
for (const t of trades) stockSideCnt[t.stockSide ?? 'null']++;
console.log(`个股侧分布（sellSideOf）：银行股 ${stockSideCnt.bank} 笔 / 科技股 ${stockSideCnt.tech} 笔 / 非两侧 ${stockSideCnt.null} 笔`);

// ================= 1) 主检验：ETF 载体（512800×159915，2017-09 起） =================
console.log('\n===== 1) 主检验：ETF 载体风格 3 档（rot=银行动量−科技动量，±3pp 分档） =====');
for (const sideName of ['bank', 'neutral', 'tech']) {
  const list = etfAnn.filter((t) => t.etfSide === sideName);
  const st = segStats(list);
  console.log(`${sideName === 'bank' ? '银行侧' : sideName === 'tech' ? '科技侧' : '中性  '}: 全期 ${pfmt(st.all)} | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}
const etfRes = {};
etfRes.C1 = branchReport('对比① 银行侧 vs 其余（ETF）', etfAnn, (t) => t.etfSide === 'bank');
etfRes.C2 = branchReport('对比② 科技侧 vs 其余（ETF）', etfAnn, (t) => t.etfSide === 'tech');
etfRes.C3 = branchReport('对比③ 两侧明确 vs 中性（ETF）', etfAnn, (t) => t.etfSide !== 'neutral');

// ================= 2) 载体扩展：篮子载体（sellProtocol 同口径，15 年全池） =================
console.log('\n===== 2) 载体扩展：篮子载体风格 3 档（BANK_BASKET×TECH_BASKET，全池 354 笔） =====');
for (const sideName of ['bank', 'neutral', 'tech']) {
  const list = bskAnn.filter((t) => t.bskSide === sideName);
  const st = segStats(list);
  console.log(`${sideName === 'bank' ? '银行侧' : sideName === 'tech' ? '科技侧' : '中性  '}: 全期 ${pfmt(st.all)} | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}
const bskRes = {};
bskRes.C1 = branchReport('对比① 银行侧 vs 其余（篮子）', bskAnn, (t) => t.bskSide === 'bank');
bskRes.C2 = branchReport('对比② 科技侧 vs 其余（篮子）', bskAnn, (t) => t.bskSide === 'tech');
bskRes.C3 = branchReport('对比③ 两侧明确 vs 中性（篮子）', bskAnn, (t) => t.bskSide !== 'neutral');
// 逐年分档分布（牛市混杂的直视证据）
console.log('\n篮子载体逐年分档分布（银行侧/中性/科技侧 → 交易数）：');
const byYear = new Map();
for (const t of bskAnn) { const y = t.date.slice(0, 4); if (!byYear.has(y)) byYear.set(y, { bank: 0, neutral: 0, tech: 0 }); byYear.get(y)[t.bskSide]++; }
for (const [y, c] of [...byYear].sort()) console.log(`  ${y}: 银行${c.bank} 中性${c.neutral} 科技${c.tech}`);

// ================= 3) 风格×个股侧交叉 =================
console.log('\n===== 3) 风格×个股侧交叉（顺/逆风格，篮子载体） =====');
const cls = bskAnn.filter((t) => t.stockSide);
const alignOf = (t) => {
  if (t.bskSide === 'neutral' || !t.stockSide) return 'neutral';
  return t.bskSide === t.stockSide ? 'align' : 'counter';
};
for (const [label, key] of [['顺风格(风格在本股所属侧)', 'align'], ['逆风格(风格在对侧)', 'counter'], ['中性环境', 'neutral']]) {
  const st = segStats(cls.filter((t) => alignOf(t) === key));
  console.log(`${label}: 全期 ${pfmt(st.all)} | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}
// 拆细：科技股×各风格档 / 银行股×各风格档
for (const ss of ['tech', 'bank']) {
  for (const st2 of ['bank', 'neutral', 'tech']) {
    const list = bskAnn.filter((t) => t.stockSide === ss && t.bskSide === st2);
    if (!list.length) continue;
    const st = segStats(list);
    console.log(`${ss === 'tech' ? '科技股' : '银行股'}×${st2 === 'bank' ? '银行侧' : st2 === 'tech' ? '科技侧' : '中性'}: 全期 ${pfmt(st.all)} | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
  }
}
// 非两侧股（纯环境效应，样本最大）
console.log('非两侧股（纯环境效应）：');
for (const st2 of ['bank', 'neutral', 'tech']) {
  const list = bskAnn.filter((t) => !t.stockSide && t.bskSide === st2);
  const st = segStats(list);
  console.log(`  风格=${st2 === 'bank' ? '银行侧' : st2 === 'tech' ? '科技侧' : '中性'}: 全期 ${pfmt(st.all)} | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}

// ================= 4) 子集细分（3K 规格） =================
console.log('\n===== 4) 子集细分（主对比① 银行侧 vs 其余，篮子载体） =====');
const c1y = bskAnn.filter((t) => t.bskSide === 'bank'), c1n = bskAnn.filter((t) => t.bskSide !== 'bank');
const subsets = [
  ['A级', (t) => t.tier === 'A'], ['B级', (t) => t.tier === 'B'], ['C级', (t) => t.tier === 'C'],
  ['2011~2013弱年', (t) => t.date >= '2011-01-01' && t.date < '2014-01-01'],
  ['2021~2023弱年', (t) => t.date >= '2021-01-01' && t.date < '2024-01-01'],
  ['2024~2026', (t) => t.date >= '2024-01-01'],
];
for (const [label, fn] of subsets) {
  const a = c1y.filter(fn), b = c1n.filter(fn);
  console.log(`${label}: 银行侧 ${pfmt(stat(a.map((t) => t.netReturn)))} vs 其余 ${pfmt(stat(b.map((t) => t.netReturn)))}`);
}
console.log('\n2026 年已平仓回看（风格档×个股侧）：');
for (const t of bskAnn.filter((t) => t.date >= '2026-01-01')) {
  console.log(`  ${t.name} ${t.tier}级 ${(t.netReturn * 100).toFixed(2)}%: 风格=${t.bskSide === 'bank' ? '银行侧' : t.bskSide === 'tech' ? '科技侧' : '中性'} 个股侧=${t.stockSide ?? '非两侧'} rot=${t.bskRot.toFixed(1)}pp`);
}

// ================= 5) 仓位模拟（若风格入仓位结构） =================
console.log('\n===== 5) 仓位模拟（V4.1 权重 × 风格调制，篮子载体全池） =====');
const W41 = { A: 1.0, B: 0.7, C: 0.4 };
const variants = [
  ['V0 基线（V4.1 权重）', (t) => W41[t.tier]],
  ['V1 银行侧全体降半仓', (t) => W41[t.tier] * (t.bskSide === 'bank' ? 0.5 : 1)],
  ['V2 逆风格降半仓（两侧股）', (t) => W41[t.tier] * (t.stockSide && t.bskSide !== 'neutral' && t.bskSide !== t.stockSide ? 0.5 : 1)],
  ['V3 科技侧全体降半仓', (t) => W41[t.tier] * (t.bskSide === 'tech' ? 0.5 : 1)],
];
const simResults = {};
for (const [label, wOf] of variants) {
  const wmean = (list) => { const v = list.map((t) => wOf(t) * t.netReturn); return v.reduce((a, b) => a + b, 0) / v.length; };
  const all = wmean(bskAnn), oos = wmean(bskAnn.filter(oosT)), is = wmean(bskAnn.filter(isT));
  simResults[label] = { all, oos, is };
  console.log(`${label}: 全期 均${(all * 100).toFixed(2)}% | OOS 均${(oos * 100).toFixed(2)}% | IS 均${(is * 100).toFixed(2)}%`);
}

// ================= 6) 稳健性 =================
console.log('\n===== 6) 稳健性 =====');
// 6a) 剔除 Top3 大赢家（彩票驱动检验）
const top3 = [...trades].sort((a, b) => b.netReturn - a.netReturn).slice(0, 3);
console.log(`剔 Top3（${top3.map((t) => t.name + t.date.slice(0, 4)).join('、')}）后主对比①：`);
for (const [carrier, annKey, sideKey] of [['ETF', 'etfSide', 'etfSide'], ['篮子', 'bskSide', 'bskSide']]) {
  const pool = trades.filter((t) => t[annKey] && !top3.includes(t));
  const y = pool.filter((t) => t[sideKey] === 'bank'), n = pool.filter((t) => t[sideKey] !== 'bank');
  const yi = stat(y.filter(isT).map((t) => t.netReturn)), ni = stat(n.filter(isT).map((t) => t.netReturn));
  const yo = stat(y.filter(oosT).map((t) => t.netReturn)), no = stat(n.filter(oosT).map((t) => t.netReturn));
  console.log(`  ${carrier}: IS ${yi && ni ? ((yi.mean - ni.mean) * 100).toFixed(2) : '—'}pp | OOS ${yo && no ? ((yo.mean - no.mean) * 100).toFixed(2) : '—'}pp`);
}
// 6b) 阈值扫描（2/3/5pp，同族符号翻转检验）
console.log('阈值扫描（|rot|>T 分档，主对比① IS/OOS 期望差，篮子载体）：');
for (const T of [2, 3, 5]) {
  const y = bskAnn.filter((t) => t.bskRot > T), n = bskAnn.filter((t) => t.bskRot <= T);
  const yi = stat(y.filter(isT).map((t) => t.netReturn)), ni = stat(n.filter(isT).map((t) => t.netReturn));
  const yo = stat(y.filter(oosT).map((t) => t.netReturn)), no = stat(n.filter(oosT).map((t) => t.netReturn));
  const di = yi && ni ? (yi.mean - ni.mean) * 100 : null, dO = yo && no ? (yo.mean - no.mean) * 100 : null;
  console.log(`  T=${T}: IS ${di?.toFixed(2)}pp | OOS ${dO?.toFixed(2)}pp${di != null && dO != null ? (di * dO > 0 ? ' 同向' : ' 反向') : ''}`);
}
// 6c) 科技载体互换（创业板→半导体/科技龙头，ETF 对）
console.log('科技载体互换（主对比① IS/OOS 期望差，ETF 对）：');
for (const alt of [ETF_SEMI, ETF_T50]) {
  const ann = [];
  for (const t of trades) {
    if (!t.friday) continue;
    const bm = etfMom(ETF_BANK, t.friday), tm = etfMom(alt, t.friday);
    if (bm != null && tm != null) ann.push({ ...t, altSide: rotationSideOf((bm - tm) * 100) });
  }
  const y = ann.filter((t) => t.altSide === 'bank'), n = ann.filter((t) => t.altSide !== 'bank');
  const yi = stat(y.filter(isT).map((t) => t.netReturn)), ni = stat(n.filter(isT).map((t) => t.netReturn));
  const yo = stat(y.filter(oosT).map((t) => t.netReturn)), no = stat(n.filter(oosT).map((t) => t.netReturn));
  console.log(`  ${alt.name}（${ann.length}笔）: IS ${yi && ni ? ((yi.mean - ni.mean) * 100).toFixed(2) : '—'}pp | OOS ${yo && no ? ((yo.mean - no.mean) * 100).toFixed(2) : '—'}pp`);
}

// ================= 7) 钝化年预警器（假设②） =================
console.log('\n===== 7) 钝化年预警器（前一年银行−科技年度收益差 vs 次年交易表现） =====');
/** 年度收益：上年末收盘→本年末收盘（数据不足整年则 null） */
function yearRet(series) {
  const out = new Map();
  for (let y = 2010; y <= 2026; y++) {
    const iEnd = bisectLeft(series.dates, `${y + 1}-01-01`) - 1;
    const iBeg = bisectLeft(series.dates, `${y}-01-01`) - 1;
    if (iEnd < 0 || iBeg < 0 || series.dates[iEnd].slice(0, 4) !== String(y)) continue;
    if (series.dates[iBeg].slice(0, 4) !== String(y - 1)) continue; // 须有上年末基期（整年）
    out.set(y, series.closes[iEnd] / series.closes[iBeg] - 1);
  }
  return out;
}
const etfYear = { bank: yearRet(ETF_BANK), tech: yearRet(ETF_TECH) };
// 篮子等权日收益指数（成分每日可得者取均值，cumprod；处理成分中途上市的自然进入）
function basketYearIndex(codes) {
  const rets = new Map(); // date → 等权日收益
  for (let i = 1; i < calendar.length; i++) {
    const d0 = calendar[i - 1], d1 = calendar[i];
    const rs = [];
    for (const code of codes) {
      const s = stockByCode.get(code);
      const j0 = s.dailyIdx.get(d0), j1 = s.dailyIdx.get(d1);
      if (j0 == null || j1 == null) continue;
      rs.push(s.dailyCloses[j1] / s.dailyCloses[j0] - 1);
    }
    if (rs.length >= 2) rets.set(d1, rs.reduce((a, b) => a + b, 0) / rs.length);
  }
  const out = new Map();
  let v = 1;
  const dates = [...rets.keys()];
  for (let k = 0; k < dates.length; k++) {
    v *= 1 + rets.get(dates[k]);
    out.set(dates[k], v);
  }
  return { rets, idx: out, dates };
}
const bskIdx = { bank: basketYearIndex(BANK_BASKET), tech: basketYearIndex(TECH_BASKET) };
function basketYearRet(idxObj) {
  const out = new Map();
  for (let y = 2010; y <= 2026; y++) {
    const before = idxObj.dates.filter((d) => d < `${y}-01-01`);
    const within = idxObj.dates.filter((d) => d >= `${y}-01-01` && d < `${y + 1}-01-01`);
    if (!before.length || !within.length) continue;
    out.set(y, idxObj.idx.get(within.at(-1)) / idxObj.idx.get(before.at(-1)) - 1);
  }
  return out;
}
const bskYear = { bank: basketYearRet(bskIdx.bank), tech: basketYearRet(bskIdx.tech) };
// 次年池内交易表现
const nextYearTrades = new Map();
for (let y = 2011; y <= 2026; y++) {
  const list = trades.filter((t) => t.date.slice(0, 4) === String(y));
  nextYearTrades.set(y, list);
}
console.log('年度表（篮子 2010 起全覆盖；ETF 对 2018 起整年——银行 ETF 2017-08 上市）');
console.log('年份 | 篮子:银行 篮子:科技 篮子差 | ETF:银行 ETF:科技 ETF差 | 次年交易 n/胜率/均值');
for (let y = 2010; y <= 2025; y++) {
  const nb = nextYearTrades.get(y + 1);
  const ns = stat(nb.map((t) => t.netReturn));
  const fmt = (v) => v == null ? '    —' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%';
  const bb = bskYear.bank.get(y), bt = bskYear.tech.get(y);
  const eb = etfYear.bank.get(y), et = etfYear.tech.get(y);
  console.log(`${y} | ${fmt(bb)} ${fmt(bt)} 差${bb != null && bt != null ? ((bb - bt) * 100).toFixed(1) + 'pp' : '  —'} | ${fmt(eb)} ${fmt(et)} 差${eb != null && et != null ? ((eb - et) * 100).toFixed(1) + 'pp' : '  —'} | ${ns ? `${ns.n}笔 ${Math.round(ns.wr * 100)}% ${(ns.mean * 100).toFixed(1)}%` : '无交易'}`);
}
// 三个钝化年前一年检验
console.log('\n三个钝化年的前一年检验（假设：钝化年前一年银行显著跑赢科技）：');
for (const [prior, dull] of [[2010, 2011], [2021, 2022], [2025, 2026]]) {
  const bb = bskYear.bank.get(prior), bt = bskYear.tech.get(prior);
  const eb = etfYear.bank.get(prior), et = etfYear.tech.get(prior);
  const spreadB = bb != null && bt != null ? (bb - bt) * 100 : null;
  const spreadE = eb != null && et != null ? (eb - et) * 100 : null;
  console.log(`  ${dull} 钝化年 ← 前一年 ${prior}: 篮子差 ${spreadB?.toFixed(1) ?? '—'}pp ${spreadB != null ? (spreadB > 0 ? '银行跑赢✓' : '银行跑输✗') : ''}｜ETF 差 ${spreadE?.toFixed(1) ?? '—'}pp ${spreadE != null ? (spreadE > 0 ? '银行跑赢✓' : '银行跑输✗') : ''}`);
}
// 基率与前一年差 → 次年表现的全年样本相关（n 小，仅方向）
const spreadNext = [];
for (let y = 2010; y <= 2025; y++) {
  const bb = bskYear.bank.get(y), bt = bskYear.tech.get(y);
  const ns = nextYearTrades.get(y + 1);
  if (bb == null || bt == null || !ns.length) continue;
  spreadNext.push({ y, spread: (bb - bt) * 100, nextMean: ns.reduce((s, t) => s + t.netReturn, 0) / ns.length, nextWr: ns.filter((t) => t.netReturn > 0).length / ns.length });
}
const bankWinYears = spreadNext.filter((p) => p.spread > 0).length;
console.log(`\n前一年银行跑赢科技的年份 ${bankWinYears}/${spreadNext.length}（基率 ${(bankWinYears / spreadNext.length * 100).toFixed(0)}%）`);
console.log(`前一年篮子差 → 次年交易均值相关 r=${pearson(spreadNext.map((p) => p.spread), spreadNext.map((p) => p.nextMean))?.toFixed(3)}｜→ 次年胜率相关 r=${pearson(spreadNext.map((p) => p.spread), spreadNext.map((p) => p.nextWr))?.toFixed(3)}（n=${spreadNext.length}，仅方向参考）`);
// 分组对照：前一年银行跑赢 vs 跑输 → 次年交易表现
const g1 = spreadNext.filter((p) => p.spread > 0), g2 = spreadNext.filter((p) => p.spread <= 0);
const g1Trades = g1.flatMap((p) => nextYearTrades.get(p.y + 1)), g2Trades = g2.flatMap((p) => nextYearTrades.get(p.y + 1));
console.log(`前一年银行跑赢组 → 次年交易 ${pfmt(stat(g1Trades.map((t) => t.netReturn)))}`);
console.log(`前一年银行跑输组 → 次年交易 ${pfmt(stat(g2Trades.map((t) => t.netReturn)))}`);

// ================= 导出 =================
const exportData = {
  coverage: { total: trades.length, etf: etfAnn.length, basket: bskAnn.length, carrierAgree: both.length ? agree / both.length : null, carrierCorr: pearson(both.map((t) => t.etfRot), both.map((t) => t.bskRot)) },
  etfTiers: Object.fromEntries(['bank', 'neutral', 'tech'].map((s) => [s, segStats(etfAnn.filter((t) => t.etfSide === s))])),
  bskTiers: Object.fromEntries(['bank', 'neutral', 'tech'].map((s) => [s, segStats(bskAnn.filter((t) => t.bskSide === s))])),
  etfContrasts: etfRes, bskContrasts: bskRes,
  sim: simResults,
  trades: trades.map((t) => ({ date: t.date, name: t.name, code: t.code, tier: t.tier, ret: t.netReturn, stockSide: t.stockSide, friday: t.friday, bskSide: t.bskSide ?? null, bskRot: t.bskRot ?? null, etfSide: t.etfSide ?? null, etfRot: t.etfRot ?? null })),
  align: Object.fromEntries(['align', 'counter', 'neutral'].map((k) => [k, segStats(cls.filter((t) => alignOf(t) === k))])),
  dullYear: {
    bskYear: { bank: Object.fromEntries(bskYear.bank), tech: Object.fromEntries(bskYear.tech) },
    etfYear: { bank: Object.fromEntries(etfYear.bank), tech: Object.fromEntries(etfYear.tech) },
    priors: { 2010: bskYear.bank.get(2010) != null ? [(bskYear.bank.get(2010) - bskYear.tech.get(2010)) * 100, null] : null, 2021: [(bskYear.bank.get(2021) - bskYear.tech.get(2021)) * 100, (etfYear.bank.get(2021) - etfYear.tech.get(2021)) * 100], 2025: [(bskYear.bank.get(2025) - bskYear.tech.get(2025)) * 100, (etfYear.bank.get(2025) - etfYear.tech.get(2025)) * 100] },
    spreadNextCorr: { mean: pearson(spreadNext.map((p) => p.spread), spreadNext.map((p) => p.nextMean)), wr: pearson(spreadNext.map((p) => p.spread), spreadNext.map((p) => p.nextWr)), n: spreadNext.length },
    groups: { bankWin: stat(g1Trades.map((t) => t.netReturn)), bankLose: stat(g2Trades.map((t) => t.netReturn)) },
  },
};
fs.writeFileSync(path.resolve('backtest/output_v33/research_style_tier.json'), JSON.stringify(exportData, null, 2));
console.log('\n已导出: backtest/output_v33/research_style_tier.json');
