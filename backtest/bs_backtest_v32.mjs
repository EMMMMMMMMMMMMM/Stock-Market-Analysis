/**
 * B/S 信号 V3.2 研究引擎
 * 在 V3.1 基线之上叠加四组补充算法（均由 2023-08~2025-08 训练段网格确定，2025-08-26 起为样本外验证段）：
 *   A. 入场质量过滤：趋势末端过滤（ADX 上限）+ 乖离率上限（追高过滤）
 *   B. 波动率分层止损：低/中/高波动层使用不同 ATR 止损倍数
 *   C. 退出结构：保本推进（浮盈 1R 止损上移入场价）+ 追踪止盈（浮盈 2R 后回撤 1R 退出）+ MACD 反向退出
 *   D. 时间退出延长（配合追踪让趋势走完）
 * 用法：
 *   node backtest/bs_backtest_v32.mjs            # 网格搜索（训练段）+ 最优组合验证段评估
 *   node backtest/bs_backtest_v32.mjs --export   # 同时导出 V3.1/V3.2 明细 CSV
 */
import fs from 'node:fs';
import path from 'node:path';

// ============ 基础设施（与 V3.1 引擎一致） ============
const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.005 + 0.00001, strongAdxMin: 20,
};
const DATA_DIR = path.resolve('backtest/data');
const OUT_DIR = path.resolve('backtest/output_v32');
const TRAIN_END = '2025-08-25';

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

// ============ 信号生成（V3.1 口径不变 + V3.2 特征字段） ============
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
      dif: dif[t], dea: dea[t], zeroAbove: side === 'B' ? zeroAbove : zeroBelow,
      ma60: m, bias: m ? (bar.close - m) / m : null,
      adx: adx[t], atr: atr[t], atrRatio, confirm, counterTrend,
      oscEvents: win.map((e) => `${e.type}@${bars[e.i].date}`),
    });
  }
  return { cands, dif, dea };
}

// ============ 冷却（V3.1 口径不变） ============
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
    if (c.side === 'B' && c.i - lastB < r.same) { if (c.level !== 'strong') { c.dropReason = `同向冷却(${tier})`; dropped.push(c); continue; } }
    if (c.side === 'S' && c.i - lastS < r.same) { if (c.level !== 'strong') { c.dropReason = `同向冷却(${tier})`; dropped.push(c); continue; } }
    if (c.side === 'B') lastB = c.i; else lastS = c.i;
    fired.push(c);
  }
  return { fired, dropped };
}

// ============ V3.2 交易模拟 ============
/**
 * 支持两种退出结构：
 *   legacy: V3.1 原版（固定止损 1.5ATR + 固定止盈 2ATR + 时间退出 N 根）
 *   hybrid: 分层止损 + 保本推进(1R) + 追踪止盈(2R启动,回撤1R) + 时间退出 + 可选MACD反向退出
 * 过滤参数在 entryFilter 中裁决，不通过的信号返回 {status:'filtered'}
 */
function simulateB(bars, sig, code, P) {
  const t = sig.i;
  if (t + 1 >= bars.length) return { status: '末端' };
  const pct = limitPct(code);
  const eBar = bars[t + 1];
  if (isOneWordLimitUp(eBar, bars[t].close, pct)) return { status: '一字涨停未成交' };

  const atr = sig.atr;
  const entryRaw = eBar.open;

  // —— V3.2 入场过滤（补充算法 A）——
  if (P.exit === 'hybrid') {
    if (P.adxMax < 900 && (sig.adx == null || sig.adx >= P.adxMax)) return { status: '过滤:ADX趋势末端' };
    if (P.biasMax < 9 && (sig.bias == null || sig.bias >= P.biasMax)) return { status: '过滤:乖离追高' };
  }

  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);

  // —— 分层止损倍数（补充算法 B）——
  const stopMult = P.exit === 'hybrid' ? P.stopByTier[sig.tier] : 1.5;
  const R = stopMult * atr;                       // 初始风险距离
  let stop = entryRaw - R;
  const tpFixed = P.exit === 'legacy' ? entryRaw + 2 * atr : null; // legacy 才有固定止盈

  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw;
  let beDone = false;
  const maxBars = P.exit === 'hybrid' ? P.timeExit : 10;
  const deadCrossAfter = (j) => { // MACD 死叉在 j 根收盘确认 → j+1 开盘退出（无未来函数）
    if (!P.macdExit || j + 1 >= bars.length) return false;
    return sig._dif[j] < sig._dea[j] && sig._dif[j - 1] >= sig._dea[j - 1];
  };

  for (let j = t + 1; j < Math.min(bars.length, t + 1 + maxBars); j++) {
    const b = bars[j];
    if (isOneWordLimitDown(b, bars[j - 1].close, pct)) continue;
    // 1) 旧止损先判（含跳空按开盘）
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = stop < entryRaw ? '止损(跳空)' : '保护性退出(跳空)'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : stop >= entryRaw * 1.0005 ? (beDone ? (stop > entryRaw * 1.02 ? '追踪止盈' : '保本退出') : '保本退出') : '止损'; break; }
    // 2) legacy 固定止盈
    if (tpFixed != null) {
      if (b.open >= tpFixed) { exitIdx = j; exitRaw = b.open; reason = '止盈(跳空)'; break; }
      if (b.high >= tpFixed) { exitIdx = j; exitRaw = tpFixed; reason = '止盈'; break; }
    }
    // 3) 更新持仓期高点（同根先判止损后推进，保守）
    hi = Math.max(hi, b.high);
    if (P.exit === 'hybrid') {
      if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; } // 保本（留成本）
      if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);                                     // 追踪止盈
    }
    // 4) MACD 反向退出（收盘确认，次日开盘执行）
    if (deadCrossAfter(j)) {
      if (j + 1 < bars.length) { exitIdx = j + 1; exitRaw = bars[j + 1].open; reason = 'MACD反向退出'; break; }
    }
  }
  if (exitIdx < 0) {
    if (t + maxBars >= bars.length) return { status: '样本末端持仓中' };
    exitIdx = t + maxBars; exitRaw = bars[exitIdx].close; reason = '时间退出';
  }
  const exit = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  const ret = exit / entry - 1;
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

// ============ 统计 ============
function stats(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  let maxCL = 0, cl = 0;
  for (const v of list) { if (v <= 0) { cl++; maxCL = Math.max(maxCL, cl); } else cl = 0; }
  return {
    n: list.length, winRate: wins.length / list.length,
    mean: list.reduce((a, b) => a + b, 0) / list.length,
    avgWin: wins.length ? gw / wins.length : null, avgLoss: losses.length ? -gl / losses.length : null,
    payoff: wins.length && losses.length ? (gw / wins.length) / (gl / losses.length) : null,
    pf: gl > 0 ? gw / gl : null, maxConsecLoss: maxCL,
  };
}
function equityCurve(rets) { let eq = 1, peak = 1, mdd = 0; for (const r of rets) { eq *= 1 + r; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); } return { total: eq - 1, mdd }; }

// ============ 主流程 ============
const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.csv'));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const bars = readCsv(f);
  const { cands, dif, dea } = buildCandidates(bars, m[1]);
  cands.forEach((c) => { c._dif = dif; c._dea = dea; });
  return { code: m[1], name: m[2], bars, cands };
});

// 波动分层（跨股三分位，与 V3.1 相同口径）
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q(1 / 3), t2: q(2 / 3) };

/** 跑一个参数组合，返回逐股交易列表（含 train/test 标注） */
function runConfig(P) {
  const trades = [];
  for (const s of stocks) {
    const { fired } = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak') continue;
      if (sig.i <= lastExitI) continue;
      const tr = simulateB(s.bars, sig, s.code, P);
      if (tr.status === '成交') {
        lastExitI = sig.i + tr.holdBars;
        trades.push({
          code: s.code, name: s.name, date: sig.date, level: sig.level, confirm: sig.confirm,
          tier: sig.tier, adx: sig.adx, bias: sig.bias, seg: sig.date <= TRAIN_END ? 'train' : 'test', ...tr,
        });
      }
    }
  }
  return trades;
}

function report(label, trades, seg) {
  const sel = trades.filter((t) => t.seg === seg);
  const st = stats(sel.map((t) => t.netReturn));
  const eq = equityCurve(sel.map((t) => t.netReturn));
  if (!st) return console.log(`${label} [${seg}]: 0 笔`);
  console.log(`${label} [${seg}]: ${st.n}笔 胜率${(st.winRate * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% 盈亏比${st.payoff?.toFixed(2) ?? '-'} PF${st.pf?.toFixed(2) ?? '∞'} 连亏${st.maxConsecLoss} 复合${(eq.total * 100).toFixed(1)}%`);
  return { st, eq, trades: sel };
}

// ============ 网格搜索（训练段） ============
console.log('===== V3.1 基线（3年全样本，含训练/验证分离） =====');
const legacyTrades = runConfig({ exit: 'legacy' });
report('V3.1', legacyTrades, 'train');
report('V3.1', legacyTrades, 'test');

console.log('\n===== 网格搜索（训练段，hybrid 退出） =====');
const grid = {
  adxMax: [20, 25, 30, 999],
  biasMax: [0.08, 0.10, 0.15, 999],
  stopLow: [1.0, 1.5], stopMid: [1.0, 1.5, 2.0], stopHigh: [1.5, 2.0, 2.5, 3.0],
  timeExit: [10, 15],
  macdExit: [true, false],
};
const results = [];
for (const adxMax of grid.adxMax) for (const biasMax of grid.biasMax)
  for (const sl of grid.stopLow) for (const sm of grid.stopMid) for (const sh of grid.stopHigh)
    for (const timeExit of grid.timeExit) for (const macdExit of grid.macdExit) {
      const P = { exit: 'hybrid', adxMax, biasMax, stopByTier: { low: sl, mid: sm, high: sh }, timeExit, macdExit };
      const tr = runConfig(P);
      const train = tr.filter((t) => t.seg === 'train').map((t) => t.netReturn);
      const st = stats(train);
      if (st && st.n >= 25) results.push({ P, st, trades: tr });
    }
// 按"期望 × sqrt(n) 简单稳健分"排序，同时看 PF
results.sort((a, b) => (b.st.mean * Math.sqrt(b.st.n) + (b.st.pf ?? 9)) - (a.st.mean * Math.sqrt(a.st.n) + (a.st.pf ?? 9)));
console.log(`有效组合（训练段≥25笔）: ${results.length} 个，Top 12：`);
for (const r of results.slice(0, 12)) {
  const P = r.P;
  console.log(
    `期望${(r.st.mean * 100).toFixed(2)}% 胜率${(r.st.winRate * 100).toFixed(0)}% PF${r.st.pf?.toFixed(2) ?? '∞'} n=${r.st.n}` +
    ` | adxMax=${P.adxMax === 999 ? '∞' : P.adxMax} biasMax=${P.biasMax === 999 ? '∞' : P.biasMax}` +
    ` 止损L/M/H=${P.stopByTier.low}/${P.stopByTier.mid}/${P.stopByTier.high} 时间${P.timeExit} MACD退${P.macdExit ? '开' : '关'}`,
  );
}

// ============ 最优组合 + 消融（验证段） ============
const best = results[0];
console.log('\n===== 最优组合（训练段选择 → 验证段评估） =====');
report('V3.2完整', best.trades, 'train');
report('V3.2完整', best.trades, 'test');

console.log('\n===== 消融（均在最优参数基础上逐项去除） =====');
const ab = (label, patch) => {
  const P = { ...best.P, ...patch };
  const tr = runConfig(P);
  report(label, tr, 'train');
  report(label, tr, 'test');
};
ab('无ADX过滤', { adxMax: 999 });
ab('无乖离过滤', { biasMax: 999 });
ab('分层止损→统一1.5', { stopByTier: { low: 1.5, mid: 1.5, high: 1.5 } });
ab('无MACD反向退出', { macdExit: false });
ab('时间退出10根', { timeExit: 10 });
ab('仅过滤无新退出(legacy+过滤)', { exit: 'legacy' });

// 导出
if (process.argv.includes('--export')) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const hdr = '股票,信号日,等级,确认分,波动层,ADX,乖离%,入场日,入场价,初始止损,出场日,出场价,退出原因,净收益%,毛收益%,持仓根数,MFE%,MAE%,样本段';
  const rows = (ts) => ts.map((t) => [
    `${t.code} ${t.name}`, t.date, t.level === 'strong' ? '强' : '中', t.confirm, t.tier,
    t.adx?.toFixed(1) ?? '', t.bias != null ? (t.bias * 100).toFixed(1) : '',
    t.entryDate, t.entryPrice, t.stopInit, t.exitDate, t.exitPrice, t.reason,
    (t.netReturn * 100).toFixed(2), (t.grossReturn * 100).toFixed(2), t.holdBars,
    (t.mfe * 100).toFixed(2), (t.mae * 100).toFixed(2), t.seg,
  ].join(','));
  fs.writeFileSync(path.join(OUT_DIR, 'trades_v32.csv'), '\uFEFF' + [hdr, ...rows(best.trades)].join('\n'), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'trades_v31.csv'), '\uFEFF' + [hdr, ...rows(legacyTrades)].join('\n'), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'grid_top30.json'), JSON.stringify(results.slice(0, 30).map((r) => ({ P: r.P, stats: r.st })), null, 2), 'utf8');
  console.log(`\n明细已导出: ${OUT_DIR}`);
}
