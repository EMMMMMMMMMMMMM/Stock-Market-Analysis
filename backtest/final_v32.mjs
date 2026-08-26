/**
 * V3.2 最终对比引擎：产出报告所需的完整数据
 * V3.2 正式规则 = V3.1 信号链路（不变）+ 混合退出（1.5ATR硬止损 + 保本推进 + 追踪止盈 + 时间退出10）
 * 可选档（可选过滤：ADX<25 且 乖离<10%）单独输出
 * 用法：node backtest/final_v32.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.005 + 0.00001, strongAdxMin: 20,
};
const DATA_DIR = path.resolve('backtest/data');
const OUT_DIR = path.resolve('backtest/output_v32');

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
function ema(vals, n) { const k = 2 / (n + 1), out = []; let prev = vals[0]; for (let i = 0; i < vals.length; i++) { prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k); out.push(prev); } return out; }
function macdSeries(closes) { const e12 = ema(closes, BASE.macdFast), e26 = ema(closes, BASE.macdSlow); const dif = e12.map((v, i) => v - e26[i]); return { dif, dea: ema(dif, BASE.macdSignal) }; }
function kdjSeries(bars) { const k = [], d = []; let ck = 50, cd = 50; for (let i = 0; i < bars.length; i++) { const s = Math.max(0, i - BASE.kdjN + 1); let hn = -Infinity, ln = Infinity; for (let j = s; j <= i; j++) { hn = Math.max(hn, bars[j].high); ln = Math.min(ln, bars[j].low); } const rsv = hn === ln ? 50 : ((bars[i].close - ln) / (hn - ln)) * 100; ck = (2 / 3) * ck + (1 / 3) * rsv; cd = (2 / 3) * cd + (1 / 3) * ck; k.push(ck); d.push(cd); } return { k, d }; }
function rsiWilder(closes, n = BASE.rsiN) { const out = new Array(closes.length).fill(null); if (closes.length <= n) return out; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; } let ag = g / n, al = l / n; out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; ag = (ag * (n - 1) + Math.max(d, 0)) / n; al = (al * (n - 1) + Math.max(-d, 0)) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function sma(vals, n) { const out = new Array(vals.length).fill(null); let sum = 0; for (let i = 0; i < vals.length; i++) { sum += vals[i]; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out[i] = sum / n; } return out; }
function trSeries(bars) { return bars.map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))); }
function atrWilder(bars, n = BASE.atrN) { const tr = trSeries(bars); const out = new Array(bars.length).fill(null); if (bars.length <= n) return out; let a = 0; for (let i = 1; i <= n; i++) a += tr[i]; a /= n; out[n] = a; for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; } return out; }
function adxWilder(bars, n = BASE.adxN) { const len = bars.length; const out = new Array(len).fill(null); if (len < 2 * n + 1) return out; const tr = trSeries(bars); const pdm = [0], ndm = [0]; for (let i = 1; i < len; i++) { const up = bars[i].high - bars[i - 1].high; const dn = bars[i - 1].low - bars[i].low; pdm.push(up > dn && up > 0 ? up : 0); ndm.push(dn > up && dn > 0 ? dn : 0); } let str = 0, sp = 0, sn = 0; for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; } const dxs = []; const pushDx = () => { const dip = str === 0 ? 0 : (100 * sp) / str; const din = str === 0 ? 0 : (100 * sn) / str; const sum = dip + din; dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum); }; pushDx(); for (let i = n + 1; i < len; i++) { str = str - str / n + tr[i]; sp = sp - sp / n + pdm[i]; sn = sn - sn / n + ndm[i]; pushDx(); } let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n; out[2 * n - 1] = adx; for (let i = n; i < dxs.length; i++) { adx = (adx * (n - 1) + dxs[i]) / n; out[n + i - 1] = adx; } return out; }
function volMa5Prev(volumes) { const out = new Array(volumes.length).fill(null); for (let t = 5; t < volumes.length; t++) { let s = 0; for (let j = t - 5; j < t; j++) s += volumes[j]; out[t] = s / 5; } return out; }
function limitPct(code) { return code.startsWith('30') || code.startsWith('68') ? 0.2 : 0.1; }
function isOneWordLimitUp(bar, prevClose, pct) { const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9; return eq && prevClose > 0 && (bar.close - prevClose) / prevClose >= pct * 0.985; }
function isOneWordLimitDown(bar, prevClose, pct) { const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9; return eq && prevClose > 0 && (bar.close - prevClose) / prevClose <= -pct * 0.985; }

function buildCandidates(bars, code) {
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
    if (k[i] > d[i] && k[i - 1] < d[i - 1] && k[i - 1] < 20) oscEvents.push({ i, dir: 'B', type: 'KDJ', used: false });
    if (k[i] < d[i] && k[i - 1] > d[i - 1] && k[i - 1] > 80) oscEvents.push({ i, dir: 'S', type: 'KDJ', used: false });
    if (rsi[i - 1] != null && rsi[i] != null) {
      if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', type: 'RSI', used: false });
      if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', type: 'RSI', used: false });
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
    cands.push({
      symbol: code, i: t, date: bar.date, side, level, close: bar.close,
      zeroSide: side === 'B' ? (zeroAbove ? '零上' : '零下') : (zeroBelow ? '零下' : '零上'),
      zeroAbove: side === 'B' ? zeroAbove : zeroBelow,
      ma60: m, ma60Slope: slopeUp ? '上行' : '下行', bias: m ? (bar.close - m) / m : null,
      adx: adx[t], atr: atr[t], atrRatio, confirm, counterTrend,
      riskFlag: (adx[t] != null && adx[t] >= 25 ? '趋势末端' : '') + (m && (bar.close - m) / m >= 0.10 ? (adx[t] != null && adx[t] >= 25 ? '+' : '') + '乖离超涨' : ''),
      oscEvents: win.map((e) => `${e.type}@${bars[e.i].date}`),
    });
  }
  return { cands, dif, dea };
}
function applyCooldown(cands, tiers) {
  const cd = { low: { same: 6, rev: 2 }, mid: { same: 8, rev: 3 }, high: { same: 10, rev: 4 } };
  const fired = [], dropped = [];
  let lastB = -Infinity, lastS = -Infinity;
  for (const c of cands) {
    const tier = c.atrRatio == null ? 'mid' : c.atrRatio <= tiers.t1 ? 'low' : c.atrRatio <= tiers.t2 ? 'mid' : 'high';
    c.tier = tier;
    const r = cd[tier];
    if (c.side === 'B' && c.i - lastS < r.rev) { c.dropReason = '反向冷却'; dropped.push(c); continue; }
    if (c.side === 'S' && c.i - lastB < r.rev) { c.dropReason = '反向冷却'; dropped.push(c); continue; }
    if (c.side === 'B' && c.i - lastB < r.same) { if (c.level !== 'strong') { c.dropReason = `同向冷却`; dropped.push(c); continue; } }
    if (c.side === 'S' && c.i - lastS < r.same) { if (c.level !== 'strong') { c.dropReason = `同向冷却`; dropped.push(c); continue; } }
    if (c.side === 'B') lastB = c.i; else lastS = c.i;
    fired.push(c);
  }
  return { fired, dropped };
}

/** 交易模拟：exit ∈ legacy | hybrid */
function simulateB(bars, sig, code, P) {
  const t = sig.i;
  if (t + 1 >= bars.length) return { status: '样本末端待执行' };
  const pct = limitPct(code);
  const eBar = bars[t + 1];
  if (isOneWordLimitUp(eBar, bars[t].close, pct)) return { status: '一字涨停未成交' };
  const atr = sig.atr;
  const entryRaw = eBar.open;
  if (P.adxMax < 900 && (sig.adx == null || sig.adx >= P.adxMax)) return { status: '过滤:ADX趋势末端' };
  if (P.biasMax < 9 && (sig.bias == null || sig.bias >= P.biasMax)) return { status: '过滤:乖离超涨' };
  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const R = P.stopAtr * atr;
  let stop = entryRaw - R;
  const tpFixed = P.exit === 'legacy' ? entryRaw + P.tpAtr * atr : null;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, beDone = false;
  const maxBars = P.timeExit;
  for (let j = t + 1; j < Math.min(bars.length, t + 1 + maxBars); j++) {
    const b = bars[j];
    if (isOneWordLimitDown(b, bars[j - 1].close, pct)) continue;
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = stop < entryRaw ? '止损(跳空)' : '保护性退出(跳空)'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出'); break; }
    if (tpFixed != null) {
      if (b.open >= tpFixed) { exitIdx = j; exitRaw = b.open; reason = '止盈(跳空)'; break; }
      if (b.high >= tpFixed) { exitIdx = j; exitRaw = tpFixed; reason = '止盈'; break; }
    }
    hi = Math.max(hi, b.high);
    if (P.exit === 'hybrid') {
      if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
      if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
    }
  }
  if (exitIdx < 0) {
    if (t + maxBars >= bars.length) return { status: '样本末端持仓中' };
    exitIdx = t + maxBars; exitRaw = bars[exitIdx].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  const ret = exitNet / entry - 1;
  let mHi = -Infinity, mLo = Infinity;
  for (let j = t + 1; j <= exitIdx; j++) { mHi = Math.max(mHi, bars[j].high); mLo = Math.min(mLo, bars[j].low); }
  return {
    status: '成交', entryDate: eBar.date, entryPrice: +entryRaw.toFixed(3),
    exitDate: bars[exitIdx].date, exitPrice: +exitRaw.toFixed(3),
    stopInit: +(entryRaw - R).toFixed(3), reason,
    netReturn: ret, grossReturn: exitRaw / entryRaw - 1,
    holdBars: exitIdx - t, mfe: mHi / entryRaw - 1, mae: mLo / entryRaw - 1,
  };
}

function stats(list) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  let maxCL = 0, cl = 0;
  for (const v of list) { if (v <= 0) { cl++; maxCL = Math.max(maxCL, cl); } else cl = 0; }
  return {
    n: list.length, winRate: wins.length / list.length,
    mean: list.reduce((a, b) => a + b, 0) / list.length, median: s[Math.floor(s.length / 2)],
    avgWin: wins.length ? gw / wins.length : null, avgLoss: losses.length ? -gl / losses.length : null,
    payoff: wins.length && losses.length ? (gw / wins.length) / (gl / losses.length) : null,
    pf: gl > 0 ? gw / gl : null, maxConsecLoss: maxCL, best: s[s.length - 1], worst: s[0],
  };
}
function equityCurve(rets) { let eq = 1, peak = 1, mdd = 0; for (const r of rets) { eq *= 1 + r; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); } return { total: eq - 1, mdd }; }
function benchmarkHold(bars) { return bars[bars.length - 1].close * (1 - BASE.slippage) * (1 - BASE.sellCost) / (bars[0].open * (1 + BASE.slippage) * (1 + BASE.buyCost)) - 1; }

const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.csv'));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const bars = readCsv(f);
  const { cands, dif, dea } = buildCandidates(bars, m[1]);
  cands.forEach((c) => { c._dif = dif; c._dea = dea; });
  return { code: m[1], name: m[2], bars, cands };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };
const SPLIT_A_END = '2024-11-30', SPLIT_B_END = '2025-08-25';
const segOf = (date) => date <= SPLIT_A_END ? 'A' : date <= SPLIT_B_END ? 'B' : 'C';

const V31 = { exit: 'legacy', stopAtr: 1.5, tpAtr: 2.0, timeExit: 10, adxMax: 999, biasMax: 999 };
const V32 = { exit: 'hybrid', stopAtr: 1.5, tpAtr: 0, timeExit: 10, adxMax: 999, biasMax: 999 };
const V32F = { exit: 'hybrid', stopAtr: 1.5, tpAtr: 0, timeExit: 10, adxMax: 25, biasMax: 0.10 };

function runAll(P) {
  const perStock = [];
  for (const s of stocks) {
    const { fired, dropped } = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
    const trades = [];
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak') continue;
      if (sig.i <= lastExitI) { sig.tradeStatus = '持仓重叠跳过'; continue; }
      const tr = simulateB(s.bars, sig, s.code, P);
      sig.tradeStatus = tr.status;
      if (tr.status === '成交') {
        lastExitI = sig.i + tr.holdBars;
        trades.push({ ...tr, date: sig.date, level: sig.level, confirm: sig.confirm, tier: sig.tier, adx: sig.adx, bias: sig.bias, zeroSide: sig.zeroSide, riskFlag: sig.riskFlag, seg: segOf(sig.date), code: s.code, name: s.name });
      }
    }
    const rets = trades.map((t) => t.netReturn);
    perStock.push({
      code: s.code, name: s.name, nBars: s.bars.length, first: s.bars[0].date, last: s.bars.at(-1).date,
      signalCounts: {
        B: { strong: fired.filter((x) => x.side === 'B' && x.level === 'strong').length, mid: fired.filter((x) => x.side === 'B' && x.level === 'mid').length, weak: fired.filter((x) => x.side === 'B' && x.level === 'weak').length },
        S: { strong: fired.filter((x) => x.side === 'S' && x.level === 'strong').length, mid: fired.filter((x) => x.side === 'S' && x.level === 'mid').length, weak: fired.filter((x) => x.side === 'S' && x.level === 'weak').length },
      },
      droppedCount: dropped.length, trades, tradeStats: stats(rets), equity: equityCurve(rets),
      buyHold: benchmarkHold(s.bars),
      segStats: {
        A: stats(trades.filter((t) => t.seg === 'A').map((t) => t.netReturn)),
        B: stats(trades.filter((t) => t.seg === 'B').map((t) => t.netReturn)),
        C: stats(trades.filter((t) => t.seg === 'C').map((t) => t.netReturn)),
      },
    });
  }
  return perStock;
}

const v31Res = runAll(V31);
const v32Res = runAll(V32);
const v32fRes = runAll(V32F);

function pooled(res, seg) {
  const all = res.flatMap((r) => r.trades).filter((t) => !seg || t.seg === seg);
  return { st: stats(all.map((t) => t.netReturn)), eq: equityCurve(all.map((t) => t.netReturn)), n: all.length, trades: all };
}
function show(label, res) {
  for (const seg of [null, 'A', 'B', 'C']) {
    const p = pooled(res, seg);
    const tag = seg ?? '全期';
    if (!p.st) { console.log(`${label} [${tag}]: 0 笔`); continue; }
    console.log(`${label} [${tag}]: ${p.st.n}笔 胜率${(p.st.winRate * 100).toFixed(0)}% 期望${(p.st.mean * 100).toFixed(2)}% 盈亏比${p.st.payoff?.toFixed(2) ?? '-'} PF${p.st.pf?.toFixed(2) ?? '∞'} 连亏${p.st.maxConsecLoss} 复合${(p.eq.total * 100).toFixed(1)}%`);
  }
  console.log('');
}
console.log('===== 最终对比（9股 × 3年 = 2023-08-01 ~ 2026-08-26） =====\n');
show('V3.1 基线', v31Res);
show('V3.2 正式（混合退出）', v32Res);
show('V3.2+可选过滤', v32fRes);

// 分级质量对照（V3.2 下）
console.log('===== V3.2 分级质量（全期） =====');
for (const lv of ['strong', 'mid']) {
  const p = pooled(v32Res).trades.filter((t) => t.level === lv);
  const st = stats(p.map((t) => t.netReturn));
  console.log(`${lv === 'strong' ? '强B' : '中B'}: ${st.n}笔 胜率${(st.winRate * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf?.toFixed(2) ?? '∞'}`);
}
// 风险标记层的价值验证
console.log('\n===== 风险标记层验证（V3.2 全期交易按标记分组） =====');
const allV32 = pooled(v32Res).trades;
for (const flag of ['趋势末端', '乖离超涨', '趋势末端+乖离超涨']) {
  const sel = allV32.filter((t) => t.riskFlag === flag);
  if (!sel.length) continue;
  const st = stats(sel.map((t) => t.netReturn));
  console.log(`标记[${flag}]: ${st.n}笔 胜率${(st.winRate * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf?.toFixed(2) ?? '∞'}`);
}
const clean = allV32.filter((t) => !t.riskFlag);
const stC = stats(clean.map((t) => t.netReturn));
console.log(`无标记: ${stC.n}笔 胜率${(stC.winRate * 100).toFixed(0)}% 期望${(stC.mean * 100).toFixed(2)}% PF${stC.pf?.toFixed(2) ?? '∞'}`);

// 退出原因分布对比
console.log('\n===== 退出原因分布 =====');
for (const [label, res] of [['V3.1', v31Res], ['V3.2', v32Res]]) {
  const rs = {};
  for (const t of pooled(res).trades) rs[t.reason] = (rs[t.reason] || 0) + 1;
  console.log(`${label}: ${Object.entries(rs).map(([k, v]) => `${k}${v}`).join(' · ')}`);
}

// 导出
fs.mkdirSync(OUT_DIR, { recursive: true });
const payload = {
  generatedAt: new Date().toISOString(),
  tiers: TIERS,
  splits: { A: `2023-08-01~${SPLIT_A_END}`, B: `${SPLIT_A_END}~${SPLIT_B_END}`, C: `${SPLIT_B_END}~2026-08-26` },
  v31: v31Res.map((r) => ({ ...r, trades: r.trades.map(({ code, name, ...t }) => ({ code, name, ...t })) })),
  v32: v32Res,
  v32f: v32fRes,
  pooled: {
    v31: { all: pooled(v31Res).st, eq: pooled(v31Res).eq, A: pooled(v31Res, 'A').st, B: pooled(v31Res, 'B').st, C: pooled(v31Res, 'C').st },
    v32: { all: pooled(v32Res).st, eq: pooled(v32Res).eq, A: pooled(v32Res, 'A').st, B: pooled(v32Res, 'B').st, C: pooled(v32Res, 'C').st },
    v32f: { all: pooled(v32fRes).st, eq: pooled(v32fRes).eq, A: pooled(v32fRes, 'A').st, B: pooled(v32fRes, 'B').st, C: pooled(v32fRes, 'C').st },
  },
};
fs.writeFileSync(path.join(OUT_DIR, 'final_compare.json'), JSON.stringify(payload, null, 2), 'utf8');

const hdr = '股票,信号日,等级,确认分,零轴,波动层,ADX,乖离%,风险标记,入场日,入场价,初始止损,出场日,出场价,退出原因,净收益%,毛收益%,持仓根数,MFE%,MAE%,时段';
const rows = (res) => res.flatMap((r) => r.trades.map((t) => [
  `${t.code} ${t.name}`, t.date, t.level === 'strong' ? '强' : '中', t.confirm, t.zeroSide, t.tier,
  t.adx?.toFixed(1) ?? '', t.bias != null ? (t.bias * 100).toFixed(1) : '', t.riskFlag || '',
  t.entryDate, t.entryPrice, t.stopInit, t.exitDate, t.exitPrice, t.reason,
  (t.netReturn * 100).toFixed(2), (t.grossReturn * 100).toFixed(2), t.holdBars,
  (t.mfe * 100).toFixed(2), (t.mae * 100).toFixed(2), t.seg,
].join(',')));
fs.writeFileSync(path.join(OUT_DIR, 'trades_v31_3y.csv'), '\uFEFF' + [hdr, ...rows(v31Res)].join('\n'), 'utf8');
fs.writeFileSync(path.join(OUT_DIR, 'trades_v32_3y.csv'), '\uFEFF' + [hdr, ...rows(v32Res)].join('\n'), 'utf8');
fs.writeFileSync(path.join(OUT_DIR, 'trades_v32f_3y.csv'), '\uFEFF' + [hdr, ...rows(v32fRes)].join('\n'), 'utf8');
console.log(`\n数据已导出: ${OUT_DIR}/final_compare.json + 3 份交易明细 CSV`);
