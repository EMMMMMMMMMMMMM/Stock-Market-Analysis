/**
 * 周K 结构 15 年验证：49 股日K（2010 起）聚合周K
 * 核心问题：零轴上金叉 + 20周/2.5ATR 是真实结构还是 5 年样本的又一次过拟合？
 * 关键设计：参数（20周/2.5ATR）是在 2021-08~2026-08 数据上选出的，
 *          因此 2010~2021-07 的全部历史都是真样本外（OOS 段）。
 * 数据说明：后复权收益 = 含分红再投的总回报口径，跨段连续无负价。
 *          （腾讯 hfq 存在无除权日收益压缩噪声，tr 模式用自建总回报序列修正）
 * 输出：
 *   1) OOS（2010-08~2021-07）vs IS（2021-08~2026-08）vs 全期
 *   2) 5 个 3 年滚动窗口稳定性
 *   3) 参数平原重扫（15/18/20/22/25周 × 2.0/2.5/3.0ATR，OOS/IS PF）
 *   4) 分年统计（20周/2.5ATR，含 mark-to-market 在持仓浮动并入信号年——3I 节报告层修复，2026-08-31）
 * 报告层修复（3I 节，2026-08-31）：
 *   - 同股去重：在持仓交易（数据末端未平仓）阻塞同股后续信号（实盘单持仓约束），
 *     消除数据边缘并发仓（如 2026 美的 04/07 两笔）；
 *   - 分年 MTM：在持仓按最新收盘计浮动盈亏并入信号年，消除"进行中年份被系统性低估"的删失偏差
 * 用法：node backtest/pool_weekly15.mjs [tr]  （tr = 用 data15tr 自建总回报数据）
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
// 注意：卖出印花税按 2023-08 减半后的万5 计（与 pool_weekly 一致）；2010-2023 实际为万10，
// 15 年全期成本被低估约每笔 0.05%，对周线级 +3.5% 期望的结论影响可忽略，报告注明。
const USE_TR = process.argv[2] === 'tr';
const DATA_DIR = path.resolve(USE_TR ? 'backtest/data15tr' : 'backtest/data15');
const FILE_RE = new RegExp(`^(d|idx)_\\d{6}_.*_日K_${USE_TR ? '总回报' : '后复权'}\\.csv$`);

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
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
    if (newWeek) {
      if (cur) out.push(cur);
      cur = { date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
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
    if (last >= bars.length) return { status: '持仓中', entry };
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

const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_.+\.csv$/.test(f) && FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const weekly = toWeekly(readCsv(f));
  return { code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]) };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

// OOS = 参数选择样本（2021-08 起）之前的全部历史；IS = 参数选择样本本身
const OOS_END = '2021-08-01';
const WINDOWS = [
  ['W1 2011~2013', '2011-01-01', '2014-01-01'],
  ['W2 2014~2016', '2014-01-01', '2017-01-01'],
  ['W3 2017~2019', '2017-01-01', '2020-01-01'],
  ['W4 2020~2022', '2020-01-01', '2023-01-01'],
  ['W5 2023~2026', '2023-01-01', '2027-01-01'],
];
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

function run(stopAtr, timeExit, zeroOnly) {
  const trades = [];
  const openTrades = [];
  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak') continue;
      if (sig.i <= lastExitI) continue;
      if (zeroOnly && !sig.zeroAbove) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      const e = s.bars[sig.i + 1];
      const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, stopAtr, timeExit);
      if (tr.status !== '成交') {
        // 数据边缘在持仓：实盘单持仓约束下该仓位占据至数据末端，阻塞同股后续信号（3I 节同股去重）
        lastExitI = s.bars.length - 1;
        const lastClose = s.bars[s.bars.length - 1].close;
        openTrades.push({
          date: sig.date, code: s.code, name: s.name, entryDate: e.date,
          unreal: (lastClose * (1 - BASE.slippage) * (1 - BASE.sellCost)) / tr.entry - 1,
        });
        continue;
      }
      lastExitI = tr.exitIdx;
      trades.push({ netReturn: tr.netReturn, reason: tr.reason, date: sig.date, code: s.code, name: s.name });
    }
  }
  return { trades, openTrades };
}

console.log(`周K 15 年验证（${stocks.length}股，样本 ${stocks[0].bars[0].date} ~ ${stocks.at(-1).bars.at(-1).date}）`);
console.log(`OOS 段 = 2010 ~ ${OOS_END}（参数选择前的全部历史，真样本外）\n`);

// ---- 1) 主配置：零轴上 20周/2.5ATR ----
const { trades: main, openTrades: mainOpen } = run(2.5, 20, true);
const oos = stat(main.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
const is_ = stat(main.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
const all = stat(main.map((t) => t.netReturn));
console.log('===== 1) 零轴上 20周/2.5ATR =====');
console.log(`OOS 2010~2021-07: ${pfmt(oos)}`);
console.log(`IS  2021-08~今:  ${pfmt(is_)}`);
console.log(`全期 15 年:      ${pfmt(all)}`);

// ---- 2) 滚动窗口 ----
console.log('\n===== 2) 5 个 3 年滚动窗口 =====');
const winStats = [];
for (const [label, b, e] of WINDOWS) {
  const st = stat(main.filter((t) => t.date >= b && t.date < e).map((t) => t.netReturn));
  console.log(`${label}: ${pfmt(st)}`);
  winStats.push({ label, ...st });
}

// ---- 3) 分年 ----
console.log('\n===== 3) 分年统计（含 mark-to-market：在持仓按最新收盘计浮动盈亏，并入信号年）=====');
const byYear = {};
for (const t of main) (byYear[t.date.slice(0, 4)] ??= []).push(t.netReturn);
const openByYear = {};
for (const t of mainOpen) (openByYear[t.date.slice(0, 4)] ??= []).push(t.unreal);
const yearStats = {};
for (const [y, list] of Object.entries(byYear)) {
  const st = stat(list);
  yearStats[y] = st;
  const o = openByYear[y];
  if (o && o.length) {
    const oMean = o.reduce((a, b) => a + b, 0) / o.length;
    const mtmMean = (list.reduce((a, b) => a + b, 0) + o.reduce((a, b) => a + b, 0)) / (list.length + o.length);
    yearStats[y].mtm = { openN: o.length, openMean: oMean, combinedMean: mtmMean };
    console.log(`${y}: ${pfmt(st)} | 在持仓${o.length}笔 浮动均${(oMean * 100).toFixed(2)}% → 含浮动${list.length + o.length}笔 期望${(mtmMean * 100).toFixed(2)}%`);
  } else {
    console.log(`${y}: ${pfmt(st)}`);
  }
}
if (mainOpen.length) {
  console.log(`在持仓明细（数据末端未平仓，${mainOpen.length} 笔，去重后每股仅最早一笔）:`);
  for (const t of mainOpen) console.log(`  ${t.date} ${t.name} 入场${t.entryDate} 浮动${(t.unreal * 100).toFixed(2)}%`);
}

// ---- 4) 参数平原（OOS / IS）----
console.log('\n===== 4) 参数平原（OOS段PF / IS段PF）=====');
const plateau = [];
for (const te of [15, 18, 20, 22, 25]) {
  for (const sa of [2.0, 2.5, 3.0]) {
    const { trades: tr } = run(sa, te, true);
    const o = stat(tr.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
    const i = stat(tr.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
    const a = stat(tr.map((t) => t.netReturn));
    console.log(`零轴上 ${te}周/${sa}ATR`.padEnd(18) + ` | OOS: ${pfmt(o)} | IS: ${pfmt(i)} | 全期: ${pfmt(a)}`);
    plateau.push({ te, sa, oos: o, is: i, all: a });
  }
}

// ---- 5) 大输家分布（OOS 段，检验尾部风险）----
console.log('\n===== 5) OOS 段最大 10 笔亏损 =====');
const oosTrades = main.filter((t) => t.date < OOS_END).sort((a, b) => a.netReturn - b.netReturn).slice(0, 10);
for (const t of oosTrades) console.log(`${t.date} ${t.name} ${t.reason} ${(t.netReturn * 100).toFixed(2)}%`);

// ---- 6) 指数趋势过滤（假设驱动：中期动量只应在指数上行期暴露）----
// 沪深300 周线 MA 上方才允许新开仓；测 MA30/40/60 三档避免单点挑选
console.log('\n===== 6) 指数（沪深300）周线 MA 过滤 =====');
function loadIndexWeekly() {
  const idxFile = fs.readdirSync(DATA_DIR).find((f) => /^idx_000300_.*_日K_.+\.csv$/.test(f) && FILE_RE.test(f));
  if (!idxFile) return null;
  const weekly = toWeekly(readCsv(idxFile));
  const closes = weekly.map((b) => b.close);
  return { weekly, ma30: sma(closes, 30), ma40: sma(closes, 40), ma60: sma(closes, 60) };
}
const idx = loadIndexWeekly();
const regimeFilters = [];
if (idx) {
  for (const n of [30, 40, 60]) {
    const ma = idx[`ma${n}`];
    const aboveAt = (date) => {
      const i = idx.weekly.findIndex((b) => b.date > date);
      const j = (i === -1 ? idx.weekly.length : i) - 1;
      return ma[j] != null && idx.weekly[j].close > ma[j];
    };
    regimeFilters.push({ n, aboveAt });
  }
}
const filterRows = [];
for (const { n, aboveAt } of regimeFilters) {
  const tr = main.filter((t) => aboveAt(t.date));
  const o = stat(tr.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
  const i2 = stat(tr.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
  const a = stat(tr.map((t) => t.netReturn));
  console.log(`沪深300 周线 MA${n} 上方 | OOS: ${pfmt(o)} | IS: ${pfmt(i2)} | 全期: ${pfmt(a)}`);
  filterRows.push({ n, oos: o, is: i2, all: a });
  // 分年（MA40 档）
  if (n === 40) {
    const byY = {};
    for (const t of tr) (byY[t.date.slice(0, 4)] ??= []).push(t.netReturn);
    console.log(`  MA${n} 分年: ` + Object.entries(byY).map(([y, l]) => `${y}:${stat(l).pf?.toFixed(2) ?? '∞'}`).join(' '));
  }
}

fs.writeFileSync(path.resolve(`backtest/output_v33/pool_weekly15${USE_TR ? '_tr' : ''}.json`), JSON.stringify({
  main: { oos, is: is_, all, n: main.length },
  windows: winStats.map((w) => ({ label: w.label, n: w.n, wr: w.wr, mean: w.mean, pf: w.pf })),
  years: yearStats,
  openTrades: mainOpen,
  plateau: plateau.map((r) => ({ te: r.te, sa: r.sa, oos: r.oos, is: r.is, all: r.all })),
  worst10: oosTrades,
  regimeFilter: filterRows.map((r) => ({ n: r.n, oos: r.oos, is: r.is, all: r.all })),
}, null, 2));
console.log(`\n已导出: backtest/output_v33/pool_weekly15${USE_TR ? '_tr' : ''}.json`);
