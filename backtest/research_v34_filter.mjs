/**
 * V3.4 议题终结验证（2026-08-28）：V3.2 遗留的"强 B 质量倒挂 + ADX/乖离过滤层适配"
 * 问题：入场质量过滤层在日频时代（V3.2/V3.3）全部失效，换到周K框架（V4.0 主仓 354 笔）后，
 *       ADX / MA60乖离 / 距20周高 / 量比 作为【过滤层】（直接剔除信号）能否带来双段稳定增益？
 *       V4.1 已用 ATR/close 分级做风险预算（3E 节），本测试回答过滤层是否还有独立价值。
 * 设计：354 笔主配置交易（零轴上金叉 20周/2.5ATR），每个因子取【信号周】数值，
 *       网格阈值剔除（高值剔除/低值剔除两种方向），看 OOS（2010~2021-07）/ IS（2021-08 后）
 *       双段 PF 与期望是否同向改善；另测 level 分组重现 V3.2 强B倒挂。
 * 判定：某过滤配置"有效"= OOS/IS 双段 PF 均不低于基线且至少一段实质改善（IS 期望 +50% 以上）
 * 用法：node backtest/research_v34_filter.mjs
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
    if (newWeek) { if (cur) out.push(cur); cur = { date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, amount: b.amount }; }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; cur.amount += b.amount; }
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
  const high20 = []; // 截至本周的 20 周滚动最高收盘
  for (let i = 0; i < bars.length; i++) {
    const s = Math.max(0, i - 19);
    let h = -Infinity;
    for (let j = s; j <= i; j++) h = Math.max(h, bars[j].close);
    high20.push(h);
  }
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
    // V3.4 过滤层候选因子（全部取信号周数值）
    const bias = m != null && m > 0 ? bar.close / m - 1 : null;          // MA60 乖离
    const distHigh = high20[t] > 0 ? bar.close / high20[t] - 1 : null;   // 距 20 周高（负值）
    const volRatio = vma5[t] != null && vma5[t] > 0 ? bar.volume / vma5[t] : null; // 量比
    cands.push({
      symbol: code, i: t, date: bar.date, side, level, atr: atr[t], atrRatio, confirm,
      zeroAbove, close: bar.close, adx: adx[t], bias, distHigh, volRatio,
    });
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

// ---- 加载与主配置交易 ----
const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const weekly = toWeekly(readCsv(f));
  return { code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]) };
});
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
    trades.push({ netReturn: tr.netReturn, date: sig.date, code: s.code, name: s.name, ...sig });
  }
}
console.log(`主配置交易: ${trades.length} 笔（应为 354）\n`);

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';
const segs = (list) => ({
  oos: stat(list.filter((t) => t.date < OOS_END).map((t) => t.netReturn)),
  is: stat(list.filter((t) => t.date >= OOS_END).map((t) => t.netReturn)),
});
const BASELINE = segs(trades);
console.log(`基线: OOS ${pfmt(BASELINE.oos)} | IS ${pfmt(BASELINE.is)}\n`);

// ---- 1) V3.2 强B倒挂在周线的重现：level 分组 ----
console.log('===== 1) level 分组（V3.2 强B倒挂检查）=====');
for (const lv of ['strong', 'mid']) {
  const st = segs(trades.filter((t) => t.level === lv));
  console.log(`level=${lv.padEnd(6)} | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}

// ---- 2) 过滤层网格：剔除某因子越界信号 ----
// 每因子两方向：'dropHigh'（剔除因子值>阈值）/ 'dropLow'（剔除因子值<阈值）
// 因子与网格（覆盖 V3.2 提过的 ADX、乖离、量比 + 3E 弃用的距高）
const FACTORS = [
  { key: 'adx', label: 'ADX', grids: [15, 20, 25, 30], modes: ['dropLow'] },
  { key: 'bias', label: 'MA60乖离', grids: [0.15, 0.25, 0.4, 0.6], modes: ['dropHigh'] },
  { key: 'distHigh', label: '距20周高', grids: [-0.15, -0.1, -0.05, -0.02], modes: ['dropLow'] },
  { key: 'volRatio', label: '量比', grids: [0.8, 1.0, 1.2, 1.5], modes: ['dropLow', 'dropHigh'] },
  { key: 'confirm', label: '确认分', grids: [1, 2], modes: ['dropLow'] },
];
console.log('\n===== 2) 过滤层网格（双段需同向不劣于基线才算候选）=====');
const rows = [];
for (const f of FACTORS) {
  for (const mode of f.modes) {
    for (const th of f.grids) {
      const kept = trades.filter((t) => {
        const v = t[f.key];
        if (v == null) return true; // 因子缺失的信号保留（不惩罚）
        return mode === 'dropHigh' ? v <= th : v >= th;
      });
      const st = segs(kept);
      const vsBase = {
        oosPf: BASELINE.oos.pf != null && st.oos.pf != null ? st.oos.pf - BASELINE.oos.pf : null,
        isPf: BASELINE.is.pf != null && st.is.pf != null ? st.is.pf - BASELINE.is.pf : null,
        isMeanGain: BASELINE.is != null && st.is != null ? st.is.mean - BASELINE.is.mean : null,
      };
      rows.push({ factor: f.label, mode, th, n: kept.length, oos: st.oos, is: st.is, ...vsBase });
      console.log(
        `${f.label}${mode === 'dropHigh' ? '剔除>' : '剔除<'}${th} | 剩${kept.length}笔 | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`
        + ` | ΔOOS_PF ${vsBase.oosPf == null ? '-' : vsBase.oosPf.toFixed(2)} ΔIS_PF ${vsBase.isPf == null ? '-' : vsBase.isPf.toFixed(2)} ΔIS期望 ${vsBase.isMeanGain == null ? '-' : (vsBase.isMeanGain * 100).toFixed(2) + '%'}`
      );
    }
  }
}

// ---- 3) 有效性判定汇总 ----
const candidates = rows.filter((r) =>
  r.oos && r.is && r.oos.n >= 30 && r.is.n >= 15 // 样本量下限
  && (r.oosPf == null || r.oosPf >= -0.05)      // OOS PF 不得实质恶化
  && (r.isPf == null || r.isPf >= -0.05)        // IS PF 不得实质恶化
  && (r.isMeanGain != null && r.isMeanGain >= 0.005)); // IS 期望至少 +0.5%
console.log('\n===== 3) 双段同向候选（OOS/IS PF 均不劣 + IS 期望≥+0.5%）=====');
if (candidates.length === 0) {
  console.log('无候选 —— 所有过滤层配置在双段无稳定增益');
} else {
  for (const c of candidates) console.log(`${c.factor} ${c.mode}${c.th} 剩${c.n}笔 IS期望增益${(c.isMeanGain * 100).toFixed(2)}%`);
}

// ---- 4) 稳健性补充：ADX 端点外推 + 乖离平原 + 组合 + 与 V4.1 A 级重叠 ----
console.log('\n===== 4a) ADX 网格外推（30 是首轮网格端点，防端点伪影）=====');
const adxExt = [];
for (const th of [28, 30, 32, 35, 40, 45]) {
  const kept = trades.filter((t) => t.adx == null || t.adx >= th);
  const st = segs(kept);
  adxExt.push({ th, n: kept.length, oos: st.oos, is: st.is });
  console.log(`ADX剔除<${th} | 剩${kept.length}笔 | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}
console.log('\n===== 4b) MA60 乖离参数平原 =====');
const biasPlain = [];
for (const th of [0.2, 0.25, 0.3]) {
  const kept = trades.filter((t) => t.bias == null || t.bias <= th);
  const st = segs(kept);
  biasPlain.push({ th, n: kept.length, oos: st.oos, is: st.is });
  console.log(`乖离剔除>${th} | 剩${kept.length}笔 | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}
console.log('\n===== 4c) 组合测试（ADX≥30 + 乖离≤0.25，及与量比组合）=====');
const combos = [
  ['ADX≥30 + 乖离≤0.25', (t) => (t.adx == null || t.adx >= 30) && (t.bias == null || t.bias <= 0.25)],
  ['乖离≤0.25 + 量比≥1', (t) => (t.bias == null || t.bias <= 0.25) && (t.volRatio == null || t.volRatio >= 1)],
];
const comboRows = [];
for (const [label, pred] of combos) {
  const kept = trades.filter(pred);
  const st = segs(kept);
  comboRows.push({ label, n: kept.length, oos: st.oos, is: st.is });
  console.log(`${label} | 剩${kept.length}笔 | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}
console.log('\n===== 4d) ADX≥30 与 V4.1 ATR 分级的重叠度（是否与已有分级冗余）=====');
// 用 3E 固定阈值口径：A 级 atrRatio ≤ 0.053
const adx30 = trades.filter((t) => t.adx != null && t.adx >= 30);
const tierOf = (t) => (t.atrRatio == null ? 'B' : t.atrRatio <= 0.053 ? 'A' : t.atrRatio <= 0.069 ? 'B' : 'C');
for (const lv of ['A', 'B', 'C']) {
  const inAdx30 = adx30.filter((t) => tierOf(t) === lv).length;
  const total = trades.filter((t) => tierOf(t) === lv).length;
  console.log(`${lv} 级: ${inAdx30}/${total} 笔同时满足 ADX≥30（重叠率 ${(100 * inAdx30 / total).toFixed(0)}%）`);
}
// ADX≥30 分级交叉：过滤后各 ATR 级的质量
console.log('过滤后（ADX≥30）按 ATR 级分层:');
for (const lv of ['A', 'B', 'C']) {
  const st = segs(adx30.filter((t) => tierOf(t) === lv));
  console.log(`  ${lv} 级 | OOS ${pfmt(st.oos)} | IS ${pfmt(st.is)}`);
}

fs.writeFileSync(path.resolve('backtest/output_v33/research_v34_filter.json'), JSON.stringify({
  baseline: BASELINE, levelGroups: ['strong', 'mid'].map((lv) => ({ lv, ...segs(trades.filter((t) => t.level === lv)) })),
  grid: rows.map((r) => ({ factor: r.factor, mode: r.mode, th: r.th, n: r.n, oos: r.oos, is: r.is })),
  candidates: candidates.map((c) => ({ factor: c.factor, mode: c.mode, th: c.th })),
  adxExt, biasPlain, combos: comboRows,
}, null, 2));
console.log('\n已导出: backtest/output_v33/research_v34_filter.json');
