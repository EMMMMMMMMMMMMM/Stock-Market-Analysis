/**
 * 登顶概率评分回测 → V2 新逻辑版（强势延续 / 结构健康，2026-09-01 二次修订）
 * 背景：V1（文档 3M）已裁定登顶分作为减仓预警方向反了——高分时点后续收益更高、回撤更小；
 *       五因子在动量持仓语境捕捉的是"强势状态"而非"顶部"，pattern/resistance 双段一致（分高→回撤更小）；
 *       机制分析指出真正杀持仓的"趋势破位"不在评分维度内。
 * V2 按 3M 新逻辑重构检验（引擎/采样/口径不变，先复现 V1 基线防漂移）：
 *   ①~③⑤ 保留 V1 主检验（档位单调性 / 因子 Spearman / 背离拆分 / 按笔聚合——V1 结论的复现通道）
 *   ④A 结构健康分 H =（pattern + resistance）/2：五分位 × 后续收益/回撤 + 双段 Spearman
 *   ④B 趋势健康维度（V1 机制指出的缺失维度）：MA60 乖离、距 20 日高点回撤深度
 *   ④C 综合对照：原五因子总分（强势延续新解读）vs H vs 混合——方向性验证，非穷举拟合（防数据窥探）
 * 判定口径：双段（OOS/IS）Spearman 同号且 |ρ|≥0.2 才具规则潜力；0.1~0.2 为观察级信号（项目一贯标准）
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_top_score.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------- 前端 V4.2 模块直引（登顶评分全链路，与详情页零漂移） ----------
const core = (f) => import(pathToFileURL(path.resolve(`app/src/core/${f}.ts`)).href);
const { topSignal } = await core('top_scoring');
const { resistanceLevels } = await core('resistance');
const { detectTopPatterns } = await core('patterns');
const { topDivergences } = await core('divergence');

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
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, exitRaw, reason, exitNet };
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
  const daily = readCsv(f);
  const weekly = toWeekly(daily);
  return {
    code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]),
    daily, dailyIdx: new Map(daily.map((b, i) => [b.date, i])),
  };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

// 主配置交易：记录日K口径的入场/出场信息（评分采样与剩余收益计算用）
const trades = [];
for (const s of stocks) {
  const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak') continue;
    if (sig.i <= lastExitI) continue;
    if (!sig.zeroAbove) continue;
    if (sig.i + 1 >= s.bars.length) continue;
    const e = s.bars[sig.i + 1];
    const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, 2.5, 20);
    if (tr.status !== '成交') { lastExitI = s.bars.length - 1; continue; }
    lastExitI = tr.exitIdx;
    const entryDI = s.dailyIdx.get(e.date);
    const exitDI = s.dailyIdx.get(s.bars[tr.exitIdx].date);
    if (entryDI == null || exitDI == null) continue;
    trades.push({
      code: s.code, name: s.name, date: sig.date, netReturn: tr.netReturn,
      entryDI, exitDI, exitNet: tr.exitNet, reason: tr.reason,
    });
  }
}

const OOS_END = '2021-08-01';
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';
const baseAll = stat(trades.map((t) => t.netReturn));
const baseOos = stat(trades.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
const baseIs = stat(trades.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
console.log('===== 口径验证（应复现文档主配置基线）=====');
console.log(`基线  全期 ${pfmt(baseAll)} | OOS ${pfmt(baseOos)} | IS ${pfmt(baseIs)}`);
console.log(`预期  全期 354笔 46% 5.19% PF1.92 | OOS 265笔 49% 6.60% 2.16 | IS 89笔 35% 1.01% 1.18\n`);

// ---------- 逐笔持仓期采样评分（每 5 个交易日一次，前端同口径） ----------
const SCORE_WIN = 320;   // 评分输入窗口（P3 压力位标准）
const HORIZON = 20;      // 预测目标：后续 20 交易日
const samples = [];
for (const t of trades) {
  const s = stocks.find((x) => x.code === t.code);
  for (let di = t.entryDI; di <= t.exitDI; di += 5) {
    // 预测目标需要未来 HORIZON 根日K；数据末端不足的时点丢弃
    if (di + HORIZON >= s.daily.length) continue;
    const win = s.daily.slice(Math.max(0, di - SCORE_WIN + 1), di + 1);
    if (win.length < 40) continue;
    const closeNow = s.daily[di].close;
    // 前端链路：压力位（现价=当日收盘）→ 形态 → 背离 → 五因子评分
    const res = resistanceLevels(win, closeNow);
    const pats = detectTopPatterns(win);
    const divs = topDivergences(win);
    const sig = topSignal(win, res, pats, divs);
    // 预测目标
    const fut20 = s.daily.slice(di + 1, di + HORIZON + 1);
    const fwdRet = s.daily[di + HORIZON].close / closeNow - 1;
    const fwdDd = 1 - Math.min(...fut20.map((b) => b.low)) / closeNow;
    const remain = t.exitNet / closeNow - 1;   // 评分日后坚持到引擎出场的剩余收益
    // V2 新逻辑维度：结构健康分 H + 趋势健康因子（同窗口计算，无未来函数）
    const fScore = (key) => sig.factors.find((x) => x.key === key).score;
    const h = (fScore('pattern') + fScore('resistance')) / 2;
    const wc = win.map((b) => b.close).slice(-Math.min(60, win.length));
    const ma60Win = wc.reduce((a, b) => a + b, 0) / wc.length;
    const hi20 = Math.max(...win.slice(-20).map((b) => b.high));
    samples.push({
      code: t.code, name: t.name, date: s.daily[di].date,
      tradeKey: `${t.code}-${t.date}`,   // 信号周标识（按笔聚合分组键）
      prob: sig.probability, grade: sig.grade,
      f: Object.fromEntries(sig.factors.map((x) => [x.key, x.score])),
      divKinds: Object.fromEntries(['macd', 'rsi', 'volume'].map((k) => [k, divs.filter((d) => d.kind === k && d.status === 'verified').length])),
      h, ma60Bias: closeNow / ma60Win - 1, dd20: 1 - closeNow / hi20,
      fwdRet, fwdDd, remain,
    });
  }
}

console.log(`===== 采样规模 =====`);
console.log(`354 笔持仓 → ${samples.length} 个评分时点（每 5 个交易日采样）`);
const gradeDist = ['低', '中', '高', '极高'].map((g) => {
  const sub = samples.filter((x) => x.grade === g);
  return `${g} ${sub.length}（${((sub.length / samples.length) * 100).toFixed(1)}%）`;
});
console.log(`档位分布：${gradeDist.join(' | ')}\n`);

const bySeg = (arr) => ({
  all: arr,
  oos: arr.filter((x) => x.date < OOS_END),
  is: arr.filter((x) => x.date >= OOS_END),
});
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

// ---------- Spearman 秩相关（手写 rank） ----------
function spearman(xs, ys) {
  const n = xs.length;
  if (n < 10) return NaN;
  const rank = (v) => {
    const idx = v.map((x, i) => i).sort((a, b) => v[a] - v[b]);
    const r = new Array(n);
    let i = 0;
    while (i < n) {
      let j = i;
      while (j + 1 < n && v[idx[j + 1]] === v[idx[i]]) j++;
      const avg = (i + j) / 2 + 1;
      for (let k = i; k <= j; k++) r[idx[k]] = avg;
      i = j + 1;
    }
    return r;
  };
  const rx = rank(xs), ry = rank(ys);
  const mx = mean(rx), my = mean(ry);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
  return num / Math.sqrt(dx * dy);
}

// ---------- ① 档位 × 预测目标（总分有效性的主检验） ----------
console.log('===== ① 档位 × 后续 20 日收益 / 回撤 / 持仓剩余收益 =====');
console.log('（V1 原设计预期：高档位后续更差；V2 强势延续新解读：若高档位后续收益更高/回撤更小则新解读成立）');
for (const [segName, seg] of Object.entries(bySeg(samples))) {
  console.log(`--- ${segName.toUpperCase()}（${seg.length} 时点）---`);
  for (const g of ['低', '中', '高', '极高']) {
    const sub = seg.filter((x) => x.grade === g);
    if (!sub.length) { console.log(`  ${g.padEnd(2, '　')} 0 时点`); continue; }
    console.log(
      `  ${g.padEnd(2, '　')} ${String(sub.length).padStart(5)} 时点 | 后续20日收益 ${mean(sub.map((x) => x.fwdRet * 100)).toFixed(2)}% | 回撤 ${mean(sub.map((x) => x.fwdDd * 100)).toFixed(2)}% | 剩余收益 ${mean(sub.map((x) => x.remain * 100)).toFixed(2)}%`,
    );
  }
  const low = seg.filter((x) => x.grade === '低').map((x) => x.fwdRet);
  const high = seg.filter((x) => (x.grade === '高' || x.grade === '极高')).map((x) => x.fwdRet);
  if (low.length && high.length) console.log(`  高∪极高 − 低：后续收益差 ${(mean(high) * 100 - mean(low) * 100).toFixed(2)}pp\n`);
}

// ---------- ② 总分/单因子 Spearman（双段一致性，收益 + 回撤双目标） ----------
console.log('===== ② 评分与后续 20 日收益/回撤的 Spearman（收益负/回撤正 = 评分有效；双段同号为方向成立）=====');
const factorKeys = ['prob', 'pattern', 'resistance', 'divergence', 'momentum', 'volume'];
const rows = [];
for (const key of factorKeys) {
  const cols = {};
  for (const [segName, seg] of Object.entries(bySeg(samples))) {
    cols[segName] = spearman(seg.map((x) => (key === 'prob' ? x.prob : x.f[key])), seg.map((x) => x.fwdRet));
    cols[`${segName}_dd`] = spearman(seg.map((x) => (key === 'prob' ? x.prob : x.f[key])), seg.map((x) => x.fwdDd));
  }
  rows.push({ key, ...cols });
  console.log(`  ${key.padEnd(11)} 收益：全期 ${cols.all.toFixed(3)} | OOS ${cols.oos.toFixed(3)} | IS ${cols.is.toFixed(3)} || 回撤：全期 ${cols.all_dd.toFixed(3)} | OOS ${cols.oos_dd.toFixed(3)} | IS ${cols.is_dd.toFixed(3)}`);
}

// ---------- ③ 背离 kind 拆分（3L 洞见验证） ----------
console.log('\n===== ③ 已验证背离按 kind 拆分：含该类背离时点 vs 不含（后续 20 日收益）=====');
const KIND_NAME = { macd: 'MACD背离', rsi: 'RSI背离', volume: '量价背离' };
const divRows = [];
for (const kind of ['macd', 'rsi', 'volume']) {
  const line = {};
  for (const [segName, seg] of Object.entries(bySeg(samples))) {
    const has = seg.filter((x) => x.divKinds[kind] > 0);
    const not = seg.filter((x) => x.divKinds[kind] === 0);
    line[segName] = {
      hasN: has.length, hasRet: mean(has.map((x) => x.fwdRet)),
      notN: not.length, notRet: mean(not.map((x) => x.fwdRet)),
    };
  }
  divRows.push({ kind, ...line });
  const g = (s) => `${s.hasN}时点 ${(s.hasRet * 100).toFixed(2)}% vs 无 ${(s.notRet * 100).toFixed(2)}%（差 ${((s.hasRet - s.notRet) * 100).toFixed(2)}pp）`;
  console.log(`  ${KIND_NAME[kind].padEnd(9)} 全期 ${g(line.all)}`);
  console.log(`  ${''.padEnd(9)} OOS   差 ${((line.oos.hasRet - line.oos.notRet) * 100).toFixed(2)}pp（${line.oos.hasN}时点）| IS 差 ${((line.is.hasRet - line.is.notRet) * 100).toFixed(2)}pp（${line.is.hasN}时点）`);
}

// ---------- ④ 新逻辑评分（V2：按 3M 反向发现重构，替换 V1 已裁定无意义的背离权重对照） ----------
// 五分位分组表（Q1 最低 → Q5 最高）
function quintileTable(list, key, label) {
  const sorted = [...list].sort((a, b) => a[key] - b[key]);
  const n = sorted.length;
  const bins = [];
  for (let i = 0; i < 5; i++) bins.push(sorted.slice(Math.floor((n * i) / 5), Math.floor((n * (i + 1)) / 5)));
  console.log(`  --- ${label}：五分位（Q1 最低 → Q5 最高）---`);
  bins.forEach((b, i) => {
    if (!b.length) return;
    console.log(`  Q${i + 1} ${String(b.length).padStart(5)} 时点 | 后续20日收益 ${mean(b.map((x) => x.fwdRet * 100)).toFixed(2)}% | 回撤 ${mean(b.map((x) => x.fwdDd * 100)).toFixed(2)}%`);
  });
  return bins.map((b) => ({ n: b.length, fwdRet: mean(b.map((x) => x.fwdRet)), fwdDd: mean(b.map((x) => x.fwdDd)) }));
}

console.log('\n===== ④A 结构健康分 H =（pattern + resistance）/2（3M 双段一致因子合成）=====');
console.log('（新逻辑预期：H 高 = 结构健康 → 后续回撤更小；H 与回撤双段负相关即方向成立）');
const hQuint = quintileTable(samples, 'h', '全期 H');
const hCols = {};
for (const [segName, seg] of Object.entries(bySeg(samples))) {
  hCols[segName] = spearman(seg.map((x) => x.h), seg.map((x) => x.fwdRet));
  hCols[`${segName}_dd`] = spearman(seg.map((x) => x.h), seg.map((x) => x.fwdDd));
}
console.log(`  Spearman H vs 收益：全期 ${hCols.all.toFixed(3)} | OOS ${hCols.oos.toFixed(3)} | IS ${hCols.is.toFixed(3)}`);
console.log(`  Spearman H vs 回撤：全期 ${hCols.all_dd.toFixed(3)} | OOS ${hCols.oos_dd.toFixed(3)} | IS ${hCols.is_dd.toFixed(3)}`);

console.log('\n===== ④B 趋势健康维度（3M 机制指出的缺失维度：过热/回撤深度）=====');
const trendDefs = [
  { key: 'ma60Bias', label: 'MA60 乖离（高 = 超买过热）' },
  { key: 'dd20', label: '距 20 日高点回撤（高 = 回撤深）' },
];
const trendRows = [];
for (const d of trendDefs) {
  const cols = {};
  for (const [segName, seg] of Object.entries(bySeg(samples))) {
    cols[segName] = spearman(seg.map((x) => x[d.key]), seg.map((x) => x.fwdRet));
    cols[`${segName}_dd`] = spearman(seg.map((x) => x[d.key]), seg.map((x) => x.fwdDd));
  }
  trendRows.push({ key: d.key, label: d.label, ...cols });
  console.log(`  ${d.label}`);
  console.log(`    vs 收益：全期 ${cols.all.toFixed(3)} | OOS ${cols.oos.toFixed(3)} | IS ${cols.is.toFixed(3)} || vs 回撤：全期 ${cols.all_dd.toFixed(3)} | OOS ${cols.oos_dd.toFixed(3)} | IS ${cols.is_dd.toFixed(3)}`);
  for (const [segName, seg] of Object.entries(bySeg(samples))) {
    const sorted = [...seg].sort((a, b) => a[d.key] - b[d.key]);
    const mid = sorted[Math.floor(sorted.length / 2)][d.key];
    const lo = seg.filter((x) => x[d.key] <= mid).map((x) => x.fwdRet);
    const hi = seg.filter((x) => x[d.key] > mid).map((x) => x.fwdRet);
    console.log(`    ${segName.toUpperCase()} 中位分组 后续收益：低半 ${(mean(lo) * 100).toFixed(2)}% / 高半 ${(mean(hi) * 100).toFixed(2)}%（差 ${((mean(hi) - mean(lo)) * 100).toFixed(2)}pp）`);
  }
}

console.log('\n===== ④C 新逻辑综合评分对照（方向性验证，非穷举拟合）=====');
const blendVariants = [
  { id: 'P0 原五因子总分（强势延续新解读）', val: (x) => x.prob },
  { id: 'H0 结构健康分（pattern+resistance）', val: (x) => x.h },
  { id: 'B1 0.5×原分 + 0.5×H', val: (x) => 0.5 * x.prob + 0.5 * x.h },
];
const blendRows = [];
for (const v of blendVariants) {
  const cols = {};
  for (const [segName, seg] of Object.entries(bySeg(samples))) {
    cols[segName] = spearman(seg.map(v.val), seg.map((x) => x.fwdRet));
    cols[`${segName}_dd`] = spearman(seg.map(v.val), seg.map((x) => x.fwdDd));
  }
  blendRows.push({ id: v.id, ...cols });
  console.log(`  ${v.id.padEnd(26)} vs收益 全${cols.all.toFixed(3)}/OOS ${cols.oos.toFixed(3)}/IS ${cols.is.toFixed(3)} || vs回撤 全${cols.all_dd.toFixed(3)}/OOS ${cols.oos_dd.toFixed(3)}/IS ${cols.is_dd.toFixed(3)}`);
}

// ---------- 裁定：新逻辑信号双段一致性清单 ----------
console.log('\n===== 裁定（双段同号 = 方向成立；|ρ|≥0.2 具规则潜力，0.1~0.2 为观察级）=====');
const flag2 = (v1, v2) => (Math.sign(v1) === Math.sign(v2) ? `同号 ${v1.toFixed(3)}/${v2.toFixed(3)}` : `不同号 ${v1.toFixed(3)}/${v2.toFixed(3)}`);
console.log(`  结构健康分 H      vs收益 ${flag2(hCols.oos, hCols.is)} | vs回撤 ${flag2(hCols.oos_dd, hCols.is_dd)}`);
for (const r of trendRows) console.log(`  ${r.key.padEnd(10)} vs收益 ${flag2(r.oos, r.is)} | vs回撤 ${flag2(r.oos_dd, r.is_dd)}`);
for (const r of blendRows) console.log(`  ${r.id.slice(0, 2).padEnd(10)} vs收益 ${flag2(r.oos, r.is)} | vs回撤 ${flag2(r.oos_dd, r.is_dd)}`);

// ---------- ⑤ 按笔聚合稳健性（每笔取最高分时点，防笔内自相关夸大样本） ----------
console.log('\n===== ⑤ 按笔聚合稳健性（每笔持仓取最高评分时点，按档位看该笔剩余收益）=====');
const byTrade = new Map();
for (const x of samples) {
  if (!byTrade.has(x.tradeKey) || x.prob > byTrade.get(x.tradeKey).prob) byTrade.set(x.tradeKey, x);
}
const tradeMax = [...byTrade.values()];
for (const g of ['低', '中', '高', '极高']) {
  const sub = tradeMax.filter((x) => x.grade === g);
  if (!sub.length) { console.log(`  ${g.padEnd(2, '　')} 0 笔`); continue; }
  console.log(`  ${g.padEnd(2, '　')} ${String(sub.length).padStart(3)} 笔 | 持仓剩余收益 ${mean(sub.map((x) => x.remain * 100)).toFixed(2)}% | 后续20日收益 ${mean(sub.map((x) => x.fwdRet * 100)).toFixed(2)}%`);
}
const oosTr = tradeMax.filter((x) => x.date < OOS_END), isTr = tradeMax.filter((x) => x.date >= OOS_END);
console.log(`  Spearman（笔最高分 vs 剩余收益） OOS ${spearman(oosTr.map((x) => x.prob), oosTr.map((x) => x.remain)).toFixed(3)} | IS ${spearman(isTr.map((x) => x.prob), isTr.map((x) => x.remain)).toFixed(3)}`);

// ---------- JSON 导出 ----------
const out = {
  meta: { trades: trades.length, samples: samples.length, scoreWin: SCORE_WIN, horizon: HORIZON, sampleStep: 5 },
  baseline: { all: baseAll, oos: baseOos, is: baseIs },
  gradeDist: ['低', '中', '高', '极高'].map((g) => ({ grade: g, n: samples.filter((x) => x.grade === g).length })),
  gradeForward: ['低', '中', '高', '极高'].map((g) => {
    const seg = bySeg(samples.filter((x) => x.grade === g));
    return {
      grade: g,
      all: { n: seg.all.length, fwdRet: mean(seg.all.map((x) => x.fwdRet)), fwdDd: mean(seg.all.map((x) => x.fwdDd)), remain: mean(seg.all.map((x) => x.remain)) },
      oos: { n: seg.oos.length, fwdRet: mean(seg.oos.map((x) => x.fwdRet)), fwdDd: mean(seg.oos.map((x) => x.fwdDd)) },
      is: { n: seg.is.length, fwdRet: mean(seg.is.map((x) => x.fwdRet)), fwdDd: mean(seg.is.map((x) => x.fwdDd)) },
    };
  }),
  factorSpearman: rows,
  divKindSplit: divRows,
  structureHealth: {
    quintiles: hQuint,
    spearmanRet: { all: hCols.all, oos: hCols.oos, is: hCols.is },
    spearmanDd: { all: hCols.all_dd, oos: hCols.oos_dd, is: hCols.is_dd },
  },
  trendFactors: trendRows,
  newLogicVariants: blendRows,
  byTradeMax: ['低', '中', '高', '极高'].map((g) => {
    const sub = tradeMax.filter((x) => x.grade === g);
    return { grade: g, n: sub.length, remain: mean(sub.map((x) => x.remain)), fwdRet: mean(sub.map((x) => x.fwdRet)) };
  }),
};
fs.writeFileSync(path.resolve('backtest/output_v33/research_top_score.json'), JSON.stringify(out, null, 2));
console.log('\n已导出: backtest/output_v33/research_top_score.json');
