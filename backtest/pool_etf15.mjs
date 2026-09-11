/**
 * 行业 ETF 中性化验证：12 只 ETF（2 宽基 + 10 行业）日K 聚合周K
 * 核心问题：个股池的周K 动量（TR 口径 OOS PF 2.16 / 全期 1.92）来自个股特质还是行业β？
 * 判定标准（进度清单 20260827）：
 *   1. 行业 ETF 上 PF 与个股接近 → 动量主要来自行业β，V4.0 应在行业/指数层面构建信号
 *   2. 行业 ETF 上明显弱 → 个股特质动量为主，个股池保留
 *   3. 中证500ETF 结果 → 直接回答结论能否外推中小盘
 * 引擎：与 pool_weekly15.mjs 完全同构（同一信号、同一冷却、同一退出结构），仅三处适配：
 *   a. 数据目录指向 etf15，标的匹配 etf_ 前缀
 *   b. 交易成本改为 ETF 真实口径（无印花税）：买入万2.5 佣金，卖出万2.5 佣金（个股卖出另有万5 印花税）
 *      成本差 ~0.05%/笔，周线级 +3.5% 期望下可忽略，报告注明
 *   c. 新增逐 ETF 统计（行业中性化的核心证据）
 * 数据说明：分红 ETF 用 hfqday（510300/510500/512010 等），无分红 ETF 用不复权 day 序列
 *          （无除权事件时两者等价）；ETF 无送转配股，hfq 与 TR 口径差异远小于个股
 * 注意：半导体/新能源车/酒/光伏 ETF 为 2019~2020 上市，64 周预热后 OOS 段（~2021-07）样本极短，
 *      逐 ETF 表的 OOS 列需结合上市时间解读
 * 输出：整体三件套（主配置 + 参数平原 + 指数 MA 过滤）+ 分年 + 逐 ETF 统计 + 与个股基线对比
 * 用法：node backtest/pool_etf15.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { toWeekly } from './weekKey.mjs';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  // ETF 口径：无印花税、无过户费，双边仅佣金；滑点 0.1% 与个股一致（保守）
  buyCost: 0.00025, sellCost: 0.00025,
};
const DATA_DIR = path.resolve('backtest/etf15');
const FILE_RE = /^etf_\d{6}_.*_日K_后复权\.csv$/;
// 逐 ETF 统计的行业标签（与 49 股池 11 行业分类的对应关系，用于结果解读）
const GROUP = {
  '510300': '宽基-沪深300', '510500': '宽基-中证500',
  '512880': '金融-证券', '512800': '金融-银行',
  '512010': '医药', '512690': '白酒食品', '512480': '科技-半导体', '515030': '科技-新能源车',
  '515790': '科技-光伏', '512400': '有色', '512200': '地产建材', '159928': '消费零售',
};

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

const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const weekly = toWeekly(readCsv(f));
  return { code: m[1], name: m[2], group: GROUP[m[1]] || '?', bars: weekly, cands: buildAll(weekly, m[1]) };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

// OOS = 参数选择样本（2021-08 起）之前的全部历史；IS = 参数选择样本本身（与个股池同一划分）
const OOS_END = '2021-08-01';
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

function run(stopAtr, timeExit, zeroOnly) {
  const trades = [];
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
      if (tr.status !== '成交') continue;
      lastExitI = tr.exitIdx;
      trades.push({ netReturn: tr.netReturn, reason: tr.reason, date: sig.date, code: s.code, name: s.name, group: s.group });
    }
  }
  return trades;
}

console.log(`行业 ETF 中性化验证（${stocks.length} 只 ETF，样本 ${stocks[0].bars[0].date} ~ ${stocks.at(-1).bars.at(-1).date}）`);
console.log(`引擎与个股池完全同构，成本口径为 ETF 真实值（无印花税）`);
console.log(`OOS 段 = ~2021-08（参数选择前的全部历史，真样本外）\n`);

// ---- 0) 逐 ETF 统计（行业中性化核心证据）----
console.log('===== 0) 逐 ETF 统计（零轴上 20周/2.5ATR）=====');
const perEtf = [];
for (const s of stocks) {
  const trades = [];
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
    trades.push({ netReturn: tr.netReturn, date: sig.date });
  }
  const o = stat(trades.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
  const i_ = stat(trades.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
  const a = stat(trades.map((t) => t.netReturn));
  console.log(`${s.code} ${s.name.padEnd(10)} [${s.group}] 上市${s.bars[0].date} | 全期: ${pfmt(a)} | OOS: ${o ? `${o.n}笔 PF${o.pf == null ? '∞' : o.pf.toFixed(2)}` : '0笔'} | IS: ${i_ ? `${i_.n}笔 PF${i_.pf == null ? '∞' : i_.pf.toFixed(2)}` : '0笔'}`);
  perEtf.push({ code: s.code, name: s.name, group: s.group, listed: s.bars[0].date, all: a, oos: o, is: i_ });
}

// ---- 1) ETF 池整体：零轴上 20周/2.5ATR ----
const main = run(2.5, 20, true);
const oos = stat(main.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
const is_ = stat(main.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
const all = stat(main.map((t) => t.netReturn));
console.log('\n===== 1) ETF 池整体：零轴上 20周/2.5ATR =====');
console.log(`OOS ~2021-08: ${pfmt(oos)}`);
console.log(`IS  2021-08~今:  ${pfmt(is_)}`);
console.log(`全期:            ${pfmt(all)}`);
// 个股池基线对比（TR 口径存档数字）
const base = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v33/pool_weekly15_tr.json'), 'utf8'));
console.log(`个股池基线对比:   OOS ${base.main.oos.pf.toFixed(2)}(${base.main.oos.n}笔) / IS ${base.main.is.pf.toFixed(2)}(${base.main.is.n}笔) / 全期 ${base.main.all.pf.toFixed(2)}(${base.main.all.n}笔)`);

// ---- 2) 分年 ----
console.log('\n===== 2) 分年统计 =====');
const byYear = {};
for (const t of main) (byYear[t.date.slice(0, 4)] ??= []).push(t.netReturn);
const yearStats = {};
for (const [y, list] of Object.entries(byYear)) { yearStats[y] = stat(list); console.log(`${y}: ${pfmt(stat(list))}`); }

// ---- 3) 参数平原（OOS / IS）----
console.log('\n===== 3) 参数平原（OOS段PF / IS段PF / 全期PF）=====');
const plateau = [];
for (const te of [15, 18, 20, 22, 25]) {
  for (const sa of [2.0, 2.5, 3.0]) {
    const tr = run(sa, te, true);
    const o = stat(tr.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
    const i = stat(tr.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
    const a = stat(tr.map((t) => t.netReturn));
    console.log(`零轴上 ${te}周/${sa}ATR`.padEnd(18) + ` | OOS: ${pfmt(o)} | IS: ${pfmt(i)} | 全期: ${pfmt(a)}`);
    plateau.push({ te, sa, oos: o, is: i, all: a });
  }
}

// ---- 4) 指数趋势过滤（沪深300 周线 MA 上方才开仓）----
console.log('\n===== 4) 指数（沪深300）周线 MA 过滤 =====');
function loadIndexWeekly() {
  const idxFile = fs.readdirSync(DATA_DIR).find((f) => /^idx_000300_.*_日K_.+\.csv$/.test(f));
  if (!idxFile) return null;
  const weekly = toWeekly(readCsv(idxFile));
  const closes = weekly.map((b) => b.close);
  return { weekly, ma30: sma(closes, 30), ma40: sma(closes, 40), ma60: sma(closes, 60) };
}
const idx = loadIndexWeekly();
const filterRows = [];
if (idx) {
  for (const n of [30, 40, 60]) {
    const ma = idx[`ma${n}`];
    const aboveAt = (date) => {
      const i = idx.weekly.findIndex((b) => b.date > date);
      const j = (i === -1 ? idx.weekly.length : i) - 1;
      return ma[j] != null && idx.weekly[j].close > ma[j];
    };
    const tr = main.filter((t) => aboveAt(t.date));
    const o = stat(tr.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
    const i2 = stat(tr.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
    const a = stat(tr.map((t) => t.netReturn));
    console.log(`沪深300 周线 MA${n} 上方 | OOS: ${pfmt(o)} | IS: ${pfmt(i2)} | 全期: ${pfmt(a)}`);
    filterRows.push({ n, oos: o, is: i2, all: a });
    if (n === 40) {
      const byY = {};
      for (const t of tr) (byY[t.date.slice(0, 4)] ??= []).push(t.netReturn);
      console.log(`  MA${n} 分年: ` + Object.entries(byY).map(([y, l]) => `${y}:${stat(l).pf?.toFixed(2) ?? '∞'}`).join(' '));
    }
  }
}

// ---- 5) 宽基单独对照（510300 / 510500）----
console.log('\n===== 5) 宽基对照（中小盘外推 + 行业中性基线）=====');
for (const code of ['510300', '510500']) {
  const row = perEtf.find((r) => r.code === code);
  console.log(`${row.name}  全期: ${pfmt(row.all)} | OOS: ${row.oos ? `PF${row.oos.pf?.toFixed(2) ?? '∞'} ${row.oos.n}笔` : '0笔'} | IS: ${row.is ? `PF${row.is.pf?.toFixed(2) ?? '∞'} ${row.is.n}笔` : '0笔'}`);
}

// ---- 6) 稳健性复核（leave-one-out / bootstrap / 剔除牛年，2026-09-11 ISO 修正后补齐落盘）----
console.log('\n===== 6) 稳健性复核 =====');
// 6a. leave-one-out：逐只剔除 ETF 后重算全池 PF，检验结论是否被单只 ETF 驱动
const loo = stocks.map((s) => {
  const rest = main.filter((t) => t.code !== s.code).map((t) => t.netReturn);
  return { code: s.code, name: s.name, all: stat(rest) };
});
const looPfs = loo.map((r) => r.all?.pf).filter((v) => v != null);
console.log(`leave-one-out 全期 PF: ${Math.min(...looPfs).toFixed(2)} ~ ${Math.max(...looPfs).toFixed(2)}`);
// 6b. bootstrap：固定种子 LCG，2,000 次有放回重采样，统计全池 PF<1 概率（种子固定保证幂等可复现）
let seed = 20260911;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const rets = main.map((t) => t.netReturn);
const BOOT = 2000;
let lt1 = 0;
for (let b = 0; b < BOOT; b++) {
  const sample = Array.from({ length: rets.length }, () => rets[Math.floor(rnd() * rets.length)]);
  const st = stat(sample);
  if (st.pf != null && st.pf < 1) lt1++;
}
console.log(`bootstrap ${BOOT} 次: PF<1 概率 ${((lt1 / BOOT) * 100).toFixed(1)}%（为正置信度 ${((1 - lt1 / BOOT) * 100).toFixed(0)}%）`);
// 6c. 剔除 2017/2020 牛年后全池统计（牛市依赖检验）
const BULL = ['2017', '2020'];
const exBull = stat(main.filter((t) => !BULL.includes(t.date.slice(0, 4))).map((t) => t.netReturn));
console.log(`剔除 ${BULL.join('/')} 牛年: ${pfmt(exBull)}`);

fs.writeFileSync(path.resolve('backtest/output_v33/pool_etf15.json'), JSON.stringify({
  perEtf: perEtf.map((r) => ({ code: r.code, name: r.name, group: r.group, listed: r.listed, all: r.all, oos: r.oos, is: r.is })),
  main: { oos, is: is_, all, n: main.length },
  years: yearStats,
  plateau: plateau.map((r) => ({ te: r.te, sa: r.sa, oos: r.oos, is: r.is, all: r.all })),
  regimeFilter: filterRows.map((r) => ({ n: r.n, oos: r.oos, is: r.is, all: r.all })),
  robustness: {
    leaveOneOut: loo.map((r) => ({ code: r.code, name: r.name, all: r.all })),
    leaveOneOutPfRange: [Math.min(...looPfs), Math.max(...looPfs)],
    bootstrap: { iterations: BOOT, seed: 20260911, pfLt1Prob: lt1 / BOOT },
    exBullYears: { years: BULL, all: exBull },
  },
}, null, 2));
console.log('\n已导出: backtest/output_v33/pool_etf15.json');
