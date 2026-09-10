/**
 * 形态/顶背离质量闸门检验（B信号买点增强 · 方向1，2026-09-01）
 * 假设：周K零轴上金叉若伴随近期顶部结构（M顶/头肩顶/钻石顶 或 MACD/RSI/量价顶背离），是亏损单来源
 * 框架：与 3K 基本面闸门同款双段一致性判定——
 *   ① 命中组 vs 未命中组的 IS 期望差与 OOS 期望差须同向（防单段偶然）
 *   ② 闸门模拟：剔除命中组后 IS 期望须超过基准 +1.01%
 *   ③ 命中样本双段均须足量（<10 笔判"样本不可判"）
 * 数据：data15tr 自建总回报周K（与主配置基线同口径，354 笔）
 * 形态源：直接 import 前端 V4.2 TS 模块（patterns.ts / divergence.ts），与展示层零漂移
 * 无未来函数：每笔交易只用信号周（金叉周）及之前的周K做检测；新鲜度按关键点距信号周周数计
 * 边界：形态/背离的 date 为关键点（第二顶/右肩/收敛端/第二高点）日期，确认日可能更晚——
 *       weeksAgo 按关键点计，窗口 4/8/13 周三档扫描
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_pattern_gate.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------- 形态/背离模块：直接引前端 TS 源（Node 原生类型剥离 + register-ts 相对导入钩子） ----------
const { detectTopPatterns } = await import(pathToFileURL(path.resolve('app/src/core/patterns.ts')).href);
const { topDivergences } = await import(pathToFileURL(path.resolve('app/src/core/divergence.ts')).href);

// ---------- 回测引擎侧（逐行照搬 pool_weekly15.mjs，TR 口径） ----------
const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;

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
    if (rsi[i - 1] != null && rsi[i] != null) { if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', used: false }); if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', used: false }); }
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
  return { code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]), dateIdx: new Map(weekly.map((b, i) => [b.date, i])) };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

// OOS = 参数选择样本（2021-08 起）之前的全部历史；IS = 参数选择样本本身
const OOS_END = '2021-08-01';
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
        // 数据边缘在持仓：阻塞同股后续信号（3I 节同股去重，与主引擎一致）
        lastExitI = s.bars.length - 1;
        const lastClose = s.bars[s.bars.length - 1].close;
        openTrades.push({ date: sig.date, code: s.code, name: s.name, unreal: (lastClose * (1 - BASE.slippage) * (1 - BASE.sellCost)) / tr.entry - 1 });
        continue;
      }
      lastExitI = tr.exitIdx;
      // 额外记录 sigI（信号周索引），供形态上下文计算
      trades.push({ netReturn: tr.netReturn, reason: tr.reason, date: sig.date, code: s.code, name: s.name, sigI: sig.i });
    }
  }
  return { trades, openTrades };
}

const { trades: main, openTrades: mainOpen } = run(2.5, 20, true);
const baseAll = stat(main.map((t) => t.netReturn));
const baseOos = stat(main.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
const baseIs = stat(main.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));

console.log('===== 口径验证（应复现文档主配置基线）=====');
console.log(`基线  全期 ${pfmt(baseAll)} | OOS ${pfmt(baseOos)} | IS ${pfmt(baseIs)}`);
console.log(`预期  全期 354笔 胜率46% 期望5.19% PF1.92 | OOS 265笔 49% 6.60% 2.16 | IS 89笔 35% 1.01% 1.18`);
console.log(`在持仓 ${mainOpen.length} 笔（数据边缘，不入闸门统计，与主引擎一致）\n`);

// ---------- 形态/背离标注：每笔交易在信号周时点回看（无未来函数） ----------
const byCode = new Map(stocks.map((s) => [s.code, s]));
for (const t of main) {
  const s = byCode.get(t.code);
  const slice = s.bars.slice(0, t.sigI + 1); // 只用信号周及之前
  t.pats = detectTopPatterns(slice).map((p) => ({
    type: p.type, status: p.status, strength: p.strength,
    weeksAgo: t.sigI - s.dateIdx.get(p.date),
  }));
  t.divs = topDivergences(slice).map((d) => ({
    kind: d.kind, status: d.status, strength: d.strength,
    weeksAgo: t.sigI - s.dateIdx.get(d.date),
  }));
}

// 闸门判定辅助：窗口 w 周内是否存在指定状态的形态/背离
const hasPat = (t, w, statuses) => t.pats.some((p) => p.weeksAgo >= 0 && p.weeksAgo <= w && statuses.includes(p.status));
const hasDiv = (t, w, statuses) => t.divs.some((d) => d.weeksAgo >= 0 && d.weeksAgo <= w && statuses.includes(d.status));

// ---------- 闸门变体（W=8 周为主假设，4/13 为窗口稳健性） ----------
const VARIANTS = [
  { id: 'G1', label: '已确认形态（8周）', fn: (t) => hasPat(t, 8, ['confirmed']) },
  { id: 'G2', label: '已验证背离（8周）', fn: (t) => hasDiv(t, 8, ['verified']) },
  { id: 'G3', label: '已确认形态∪已验证背离（8周）【主假设】', fn: (t) => hasPat(t, 8, ['confirmed']) || hasDiv(t, 8, ['verified']) },
  { id: 'G4', label: '任意形态·含形成中（8周）', fn: (t) => hasPat(t, 8, ['forming', 'confirmed']) },
  { id: 'G5', label: '任意背离·含观察中（8周）', fn: (t) => hasDiv(t, 8, ['watching', 'verified']) },
  { id: 'G6', label: '任意形态∪任意背离（8周，最宽）', fn: (t) => hasPat(t, 8, ['forming', 'confirmed']) || hasDiv(t, 8, ['watching', 'verified']) },
  { id: 'G3@4', label: 'G3 主假设 · 窗口 4 周', fn: (t) => hasPat(t, 4, ['confirmed']) || hasDiv(t, 4, ['verified']) },
  { id: 'G3@10', label: 'G3 主假设 · 窗口 10 周', fn: (t) => hasPat(t, 10, ['confirmed']) || hasDiv(t, 10, ['verified']) },
  { id: 'G3@13', label: 'G3 主假设 · 窗口 13 周', fn: (t) => hasPat(t, 13, ['confirmed']) || hasDiv(t, 13, ['verified']) },
  { id: 'G6@4', label: 'G6 最宽 · 窗口 4 周', fn: (t) => hasPat(t, 4, ['forming', 'confirmed']) || hasDiv(t, 4, ['watching', 'verified']) },
  { id: 'G6@13', label: 'G6 最宽 · 窗口 13 周', fn: (t) => hasPat(t, 13, ['forming', 'confirmed']) || hasDiv(t, 13, ['watching', 'verified']) },
];

function segStats(arr) {
  return {
    oos: stat(arr.filter((t) => t.date < OOS_END).map((t) => t.netReturn)),
    is: stat(arr.filter((t) => t.date >= OOS_END).map((t) => t.netReturn)),
    all: stat(arr.map((t) => t.netReturn)),
  };
}

console.log('===== 闸门变体扫描（判定：IS/OOS 期望差同向 + 闸门过滤后 IS 期望超基准 + 双段样本足量）=====');
const results = [];
for (const v of VARIANTS) {
  const hit = main.filter(v.fn), miss = main.filter((t) => !v.fn(t));
  const h = segStats(hit), m = segStats(miss);
  const isGap = (h.is?.mean ?? 0) - (m.is?.mean ?? 0);
  const oosGap = (h.oos?.mean ?? 0) - (m.oos?.mean ?? 0);
  const consist = isGap !== 0 && oosGap !== 0 && Math.sign(isGap) === Math.sign(oosGap);
  const filtIs = stat(miss.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
  const improves = (filtIs?.mean ?? -Infinity) > baseIs.mean;
  const enough = (h.is?.n ?? 0) >= 10 && (h.oos?.n ?? 0) >= 10;
  const pass = consist && improves && enough;
  console.log(`[${v.id}] ${v.label}  命中 ${hit.length}/${main.length}`);
  console.log(`  命中组  全期 ${pfmt(h.all)} | OOS ${pfmt(h.oos)} | IS ${pfmt(h.is)}`);
  console.log(`  未命中  全期 ${pfmt(m.all)} | OOS ${pfmt(m.oos)} | IS ${pfmt(m.is)}`);
  console.log(`  IS期望差 ${(isGap * 100).toFixed(2)}pp | OOS期望差 ${(oosGap * 100).toFixed(2)}pp → 双段一致性 ${consist ? '✓' : '✗'}`);
  console.log(`  闸门模拟：剔除命中后 IS ${pfmt(filtIs)}（基准 +1.01%）→ ${improves ? '改善' : '无改善'}`);
  console.log(`  判定：${!enough ? '样本不可判（命中双段不足 10 笔）' : pass ? '**通过**' : '未通过'}\n`);
  results.push({ id: v.id, label: v.label, hitN: hit.length, hit: h, miss: m, isGap, oosGap, consist, improves, enough, pass, filtIs });
}

// ---------- 命中来源拆解（8 周窗，类型 × 状态） ----------
console.log('===== 命中来源拆解（8周窗；一笔可同时命中多来源，各组为该来源覆盖的子集）=====');
const PAT_NAME = { M: 'M顶', HS: '头肩顶', DIAMOND: '钻石顶' };
const DIV_NAME = { macd: 'MACD背离', rsi: 'RSI背离', volume: '量价背离' };
const STATUS_NAME = { forming: '形成中', confirmed: '已确认', watching: '观察中', verified: '已验证' };
const breakdown = [];
for (const type of ['M', 'HS', 'DIAMOND']) {
  for (const status of ['forming', 'confirmed']) {
    const sub = main.filter((t) => t.pats.some((p) => p.type === type && p.status === status && p.weeksAgo >= 0 && p.weeksAgo <= 8));
    if (!sub.length) continue;
    const st = segStats(sub);
    breakdown.push({ src: `${PAT_NAME[type]}·${STATUS_NAME[status]}`, n: sub.length, all: st.all, oos: st.oos, is: st.is });
  }
}
for (const kind of ['macd', 'rsi', 'volume']) {
  for (const status of ['watching', 'verified']) {
    const sub = main.filter((t) => t.divs.some((d) => d.kind === kind && d.status === status && d.weeksAgo >= 0 && d.weeksAgo <= 8));
    if (!sub.length) continue;
    const st = segStats(sub);
    breakdown.push({ src: `${DIV_NAME[kind]}·${STATUS_NAME[status]}`, n: sub.length, all: st.all, oos: st.oos, is: st.is });
  }
}
for (const b of breakdown) console.log(`${b.src.padEnd(10, '　')} ${String(b.n).padStart(3)}笔 | 全期 ${pfmt(b.all)} | OOS ${pfmt(b.oos)} | IS ${pfmt(b.is)}`);

// ---------- 主假设 G3 的弱年段（2021-08~2024-01）细分 ----------
const g3 = VARIANTS[2];
const weak = main.filter((t) => t.date >= '2021-08-01' && t.date < '2024-01-01');
const weakHit = weak.filter(g3.fn), weakMiss = weak.filter((t) => !g3.fn(t));
console.log('\n===== 主假设 G3 · 2021-08~2024-01 弱年段细分 =====');
console.log(`弱年段命中  ${pfmt(stat(weakHit.map((t) => t.netReturn)))}`);
console.log(`弱年段未命中 ${pfmt(stat(weakMiss.map((t) => t.netReturn)))}`);

// ---------- 反向发现稳健性：G3@10/G3@13 命中组剔除 Top3 大赢家后复算（防彩票驱动，3K 同款检验） ----------
console.log('\n===== 反向发现稳健性（10~13 周窗确认结构组，剔 Top3 大赢家）=====');
const robust = [];
for (const id of ['G3@10', 'G3@13']) {
  const v = VARIANTS.find((x) => x.id === id);
  const hit = main.filter(v.fn).slice().sort((a, b) => b.netReturn - a.netReturn);
  const top3 = hit.slice(0, 3).map((t) => `${t.name}${t.date.slice(0, 4)}年${(t.netReturn * 100).toFixed(1)}%`);
  const kept = segStats(hit.slice(3));
  const full = segStats(hit);
  console.log(`${id} 原始    全期 ${pfmt(full.all)} | OOS ${pfmt(full.oos)} | IS ${pfmt(full.is)}`);
  console.log(`${id} 剔Top3  全期 ${pfmt(kept.all)} | OOS ${pfmt(kept.oos)} | IS ${pfmt(kept.is)}   Top3: ${top3.join(' / ')}`);
  robust.push({ id, full, kept, top3 });
}

// ---------- 汇总判定 ----------
const passCount = results.filter((r) => r.pass).length;
console.log(`\n===== 汇总 =====`);
console.log(`${results.length} 个变体中通过三重判定（同向+改善+足量）的：${passCount} 个`);
console.log(`双段一致性通过：${results.filter((r) => r.consist).map((r) => r.id).join('、') || '无'}`);
console.log(`IS 期望改善通过：${results.filter((r) => r.improves).map((r) => r.id).join('、') || '无'}`);

// ---------- JSON 导出（供文档引用与追溯） ----------
const out = {
  meta: {
    generatedAt: new Date().toISOString(),
    script: 'research_pattern_gate.mjs',
    subject: '形态/顶背离质量闸门检验（B信号买点增强·方向1）',
    timeframe: 'weekly',
    barSemantics: 'detectTopPatterns/topDivergences 按传入序列的 bar 工作；本脚本传入周K（日K 经 toWeekly 聚合），全部窗口/间距参数均为周 bar。日K展示与周K研究共用同一套参数系为有意设计（设计文档 §3.19.4 二）',
    patternParams: { minInputBars: 60, swingConfirmBars: 3, swingReverseMinPct: 0.03, diamondWindowBars: [28, 36, 44], hitWindowsWeeks: [4, 8, 10, 13] },
    patternSource: '直接 import 前端 TS 源（app/src/core/patterns.ts / divergence.ts），与展示层零漂移',
    oosEnd: OOS_END,
  },
  baseline: { all: baseAll, oos: baseOos, is: baseIs, openTrades: mainOpen },
  variants: results.map(({ hit, miss, ...r }) => ({ ...r, hitN: r.hitN, hitAll: hit.all, hitOos: hit.oos, hitIs: hit.is, missAll: miss.all, missOos: miss.oos, missIs: miss.is })),
  breakdown,
  g3Weak: { hit: stat(weakHit.map((t) => t.netReturn)), miss: stat(weakMiss.map((t) => t.netReturn)) },
};
fs.writeFileSync(path.resolve('backtest/output_v33/research_pattern_gate.json'), JSON.stringify(out, null, 2));
console.log('\n已导出: backtest/output_v33/research_pattern_gate.json');
