/**
 * 做T频次结构与全成本敏感性研究（2026-08-31）
 * 两个问题：
 *   Q1 T 收益是否依赖"一仓多次做T"？（每笔主仓 T 次数分布 + 仅首T对照 + 官方记账口径对比）
 *   Q2 手续费+印花税+滑点全计之下，T 是否仍为正？（成本阶梯 9 档扫描 + IS 盈亏平衡滑点）
 *
 * 结论（2026-08-31，354 笔 / 450 轮，口径复现 3D 全部数字）：
 *   1) 成本早已全计：每次往返摩擦 ≈0.30%（滑点0.1%×2 + 佣金0.025%×2 + 印花税万5卖单边
 *      + 过户费0.001%×2）；毛收益 2.07% − 摩擦 ≈ 净 1.76%/次，历史已报告数字全为净收益
 *   2) 不依赖多轮：频次 1轮143/2轮73/3轮28/4+轮18，过半触发笔仅 1 轮；IS 段仅首轮贡献
 *      +0.89%/笔 > 全量和 +0.64%/笔（IS 后续轮次均值 -0.43%，多为衰败持仓退出日强平）——
 *      多轮增益只存在于早期牛市（全期全量和 1.39% > 仅首 1.16%）
 *   3) 成本极稳健：万10旧税率 → IS +0.84%；滑点翻倍20bp → +0.69%；双杀(万10+30bp) → +0.44%；
 *      IS 盈亏平衡滑点 52bp/边 = 现行假设 10bp 的 5.2 倍安全边际
 *   4) 2026 实况：5 笔开T 9 轮合计 +10.6%（+1.77%/笔）——全亏年里 T 是唯一正贡献层
 *   5) 无规则变更：官方 V4.1 已用最保守 tMean×1.0 记账（IS 贡献仅 +0.22%/笔，真实执行更好）
 *
 * 口径：与 3D/3F 同构——锚B 收盘出信号次日开盘成交，T 单位=主仓同规模；
 *       2026-09-01 起正式参数由 k8%/j5% 改为 k3%/j5%（3N 采纳，用户决策），本脚本同步重跑
 *       成本敏感性与 IS 盈亏平衡滑点（k3 单轮毛收益更薄，此项为关键风险验证）
 *       主配置 354 笔（data15tr 总回报），V4.1 分级固定阈值 0.053/0.069，A/B 开T、C 免T
 * 设计：T 路径（买卖触发）与成本无关 → 先跑一遍路径记录每轮 (买价,卖价)，再按不同成本假设重结算
 * 用法：node backtest/research_t_cost.mjs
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
const COMMISSION = 0.00025, TRANSFER = 0.00001;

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
// T 路径（不结算成本）：记录每轮 (买价, 卖价)；触发与成本无关，可按任意成本假设重结算
function tOverlayPath(trade, k, j) {
  const s = trade.s, tr = trade.tr;
  const di = s.dateIdx.get(s.bars[trade.sig.i + 1].date);
  const dj = s.dateIdx.get(s.bars[tr.exitIdx].date);
  if (di == null || dj == null || dj <= di) return [];
  const rounds = [];
  let held = null, pending = false, pendingSell = false, peak = s.daily[di].open;
  const sell = (sellRaw, buyRaw) => rounds.push({ buyRaw, sellRaw });
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    peak = Math.max(peak, bar.close);
    const anchor = peak;
    if (pending && held == null) { held = { raw: bar.open }; pending = false; }
    else if (pendingSell && held != null) { sell(bar.open, held.raw); held = null; pendingSell = false; }
    if (held == null) {
      if (bar.close <= anchor * (1 - k)) pending = true;
    } else if (bar.close >= held.raw * (1 + j)) pendingSell = true;
  }
  if (held != null) sell(s.daily[dj].close, held.raw);
  return rounds;
}

// ---- 加载与主配置 ----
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
  t.rounds = tOverlayPath(t, 0.03, 0.05);
}

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0);
  const losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${st.n}次 ${(st.wr * 100).toFixed(0)}% 单次${(st.mean * 100).toFixed(2)}%` : '0次';
const settle = (r, cost) => {
  const buyNet = r.buyRaw * (1 + cost.slip) * (1 + cost.buyCost);
  const sellNet = r.sellRaw * (1 - cost.slip) * (1 - cost.sellCost);
  return sellNet / buyNet - 1;
};
const CUR = { slip: 0.001, buyCost: COMMISSION + TRANSFER, sellCost: COMMISSION + TRANSFER + 0.0005 }; // 现行口径（与 BASE 等价）

// ---- 口径验证：应复现 3D 数字 ----
const allRounds = trades.flatMap((t) => t.rounds);
const cur = {
  all: stat(allRounds.map((r) => settle(r, CUR))),
  oos: stat(trades.filter((t) => t.date < OOS_END).flatMap((t) => t.rounds).map((r) => settle(r, CUR))),
  is: stat(trades.filter((t) => t.date >= OOS_END).flatMap((t) => t.rounds).map((r) => settle(r, CUR))),
};
console.log('===== 0) 口径验证（现行成本，k3/j5 应复现 3N·A3：833次 71% +1.98% / IS 177次 62% +1.07%）=====');
console.log(`全部 ${pfmt(cur.all)} | OOS ${pfmt(cur.oos)} | IS ${pfmt(cur.is)}`);

// ---- 1) 每笔主仓的 T 次数分布 ----
console.log('\n===== 1) T 次数分布（354 笔主仓）=====');
const freq = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
for (const t of trades) freq[Math.min(4, t.rounds.length)]++;
const nWith = trades.filter((t) => t.rounds.length > 0).length;
console.log(`0次:${freq[0]}笔 | 1次:${freq[1]}笔 | 2次:${freq[2]}笔 | 3次:${freq[3]}笔 | 4次及以上:${freq[4]}笔`);
console.log(`触发率 ${nWith}/${trades.length} = ${(nWith / trades.length * 100).toFixed(0)}% | 总轮次 ${allRounds.length} | 触发笔均 ${(allRounds.length / nWith).toFixed(2)} 轮`);
const isTrades = trades.filter((t) => t.date >= OOS_END);
const isRounds = isTrades.flatMap((t) => t.rounds);
const freqIS = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
for (const t of isTrades) freqIS[Math.min(4, t.rounds.length)]++;
console.log(`IS 段: 0次:${freqIS[0]} | 1次:${freqIS[1]} | 2次:${freqIS[2]} | 3次:${freqIS[3]} | 4+:${freqIS[4]}（共 ${isRounds.length} 轮）`);

// ---- 2) 记账口径对比：T 贡献是否依赖一仓多轮 ----
console.log('\n===== 2) IS 段 T 贡献（每笔主仓摊，现行成本，仅 A/B 级计T）=====');
const ab = (list) => list.filter((t) => t.tier !== 'C');
const contrib = (list, mode) => {
  let sum = 0, n = 0;
  for (const t of ab(list)) {
    const rets = t.rounds.map((r) => settle(r, CUR));
    if (!rets.length) continue;
    n++;
    if (mode === 'sum') sum += rets.reduce((a, b) => a + b, 0);
    else if (mode === 'first') sum += rets[0];
    else if (mode === 'mean') sum += rets.reduce((a, b) => a + b, 0) / rets.length; // 官方 V4.1 口径（tMean×1.0）
  }
  return { perTradeAll: sum / list.length, perTTrade: n ? sum / n : 0, nT: n };
};
const allList = trades;
for (const [label, list] of [['全期(354笔)', allList], ['IS(89笔)', isTrades]]) {
  const s1 = contrib(list, 'sum'), s2 = contrib(list, 'first'), s3 = contrib(list, 'mean');
  console.log(`${label} 全量和:${(s1.perTradeAll * 100).toFixed(2)}%/笔 | 仅首T:${(s2.perTradeAll * 100).toFixed(2)}%/笔 | 官方均值口径:${(s3.perTradeAll * 100).toFixed(2)}%/笔（开T笔数 ${s3.nT}）`);
}
// 3D 的"叠加后"数字（全仓做T全量和）
const sumAll = cur.all.mean * allRounds.length / trades.length;
const sumIS = cur.is.mean * isRounds.length / isTrades.length;
console.log(`对照 3D 全仓叠加: 全期 +${(sumAll * 100).toFixed(2)}%/笔 | IS +${(sumIS * 100).toFixed(2)}%/笔`);

// ---- 3) 成本阶梯扫描 ----
console.log('\n===== 3) 成本阶梯（单次净收益，全成本已计）=====');
console.log('印花税         滑点/边    往返摩擦   全部单次           IS单次            OOS单次');
const ladder = [];
for (const stampBp of [5, 10]) {
  for (const slipBp of [10, 20, 30, 40, 50]) {
    const cost = { slip: slipBp / 10000, buyCost: COMMISSION + TRANSFER, sellCost: COMMISSION + TRANSFER + stampBp / 10000 };
    const a = stat(allRounds.map((r) => settle(r, cost)));
    const i2 = stat(isRounds.map((r) => settle(r, cost)));
    const o = stat(trades.filter((t) => t.date < OOS_END).flatMap((t) => t.rounds).map((r) => settle(r, cost)));
    const fric = (1 + cost.slip) * (1 + cost.buyCost) / ((1 - cost.slip) * (1 - cost.sellCost)) - 1;
    const mark = stampBp === 5 && slipBp === 10 ? ' ← 现行口径' : '';
    console.log(`万${stampBp}        ${slipBp}bp      ${(fric * 100).toFixed(2)}%     ${pfmt(a)}  ${pfmt(i2)}  ${pfmt(o)}${mark}`);
    ladder.push({ stampBp, slipBp, friction: fric, all: a, is: i2, oos: o });
  }
}
// 零成本参照（毛收益）
const zero = { slip: 0, buyCost: 0, sellCost: 0 };
const grossAll = stat(allRounds.map((r) => settle(r, zero)));
const grossIS = stat(isRounds.map((r) => settle(r, zero)));
console.log(`零成本毛收益参照: 全部 ${pfmt(grossAll)} | IS ${pfmt(grossIS)}（现行净收益 + 摩擦 ≈ 毛）`);

// ---- 4) IS 盈亏平衡滑点 ----
console.log('\n===== 4) IS 盈亏平衡（印花税万10 固定，找 IS 单次净收益归零的滑点）=====');
let lo = 0, hi = 0.01;
const isMeanAt = (slip, stampBp = 10) => {
  const cost = { slip, buyCost: COMMISSION + TRANSFER, sellCost: COMMISSION + TRANSFER + stampBp / 10000 };
  return stat(isRounds.map((r) => settle(r, cost))).mean;
};
for (let it = 0; it < 40; it++) {
  const mid = (lo + hi) / 2;
  if (isMeanAt(mid) > 0) lo = mid; else hi = mid;
}
console.log(`IS 盈亏平衡滑点 ≈ ${(lo * 10000).toFixed(0)}bp/边（现行假设 10bp/边，安全边际 ${(lo * 10000).toFixed(0)} / 10 ≈ ${(lo / 0.001).toFixed(1)} 倍）`);
console.log(`IS 单次净收益: 现行(${(isMeanAt(0.001, 5) * 100).toFixed(2)}%) → 万10税+20bp滑点(${(isMeanAt(0.002) * 100).toFixed(2)}%) → 平衡点(${(isMeanAt(lo) * 100).toFixed(2)}%)`);

// ---- 5) 2026 年 T 轮次回顾 ----
console.log('\n===== 5) 2026 年 T 轮次（A/B 级计入，C 级免T）=====');
const t2026 = trades.filter((t) => t.date >= '2026-01-01');
for (const t of t2026) {
  const rets = t.rounds.map((r) => settle(r, CUR));
  const on = t.tier !== 'C';
  console.log(`${t.name} ${t.tier}级 ${on ? '计T' : '免T'}: ${rets.length}轮 ${on ? rets.map((v) => (v * 100).toFixed(2) + '%').join(' / ') || '—' : '（假设开T则为 ' + rets.map((v) => (v * 100).toFixed(2) + '%').join(' / ') + '）'}`);
}

fs.writeFileSync(path.resolve('backtest/output_v33/research_t_cost.json'), JSON.stringify({
  verify: cur,
  freq, freqIS, nWith, totalRounds: allRounds.length,
  accounting: {
    all: contrib(allList, 'sum'), allFirst: contrib(allList, 'first'), allMean: contrib(allList, 'mean'),
    is: contrib(isTrades, 'sum'), isFirst: contrib(isTrades, 'first'), isMeanAcc: contrib(isTrades, 'mean'),
  },
  ladder,
  gross: { all: grossAll, is: grossIS },
  breakevenSlip: { is: lo, stampBp: 10 },
}, null, 2));
console.log('\n已导出: backtest/output_v33/research_t_cost.json');
