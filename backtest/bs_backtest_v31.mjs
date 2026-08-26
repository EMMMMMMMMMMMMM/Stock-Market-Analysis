/**
 * B/S 信号 V3.1 回测引擎（对应 docs/BS信号计算逻辑.md V3.1）
 * 无第三方依赖，Node 18+ 直接运行：node backtest/bs_backtest_v31.mjs
 *
 * 实现 V3.1 基线参数（文档第二十二章）：
 *   MACD 12/26/9 · KDJ 9/3/3 · RSI 14 · MA60 · ADX 14 · ATR 14
 *   确认窗口 6 根 · 同向冷却 8 根（按波动率分层 6/8/10）· 反向冷却 3 根（2/3/4）
 *   止损 1.5 ATR · 止盈 2 ATR · 时间退出 10 根 · 滑点 1‰
 */

import fs from 'node:fs';
import path from 'node:path';

// ============ 参数区（V3.1 工程基线） ============
const CFG = {
  macdFast: 12, macdSlow: 26, macdSignal: 9,
  kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  warmupMacd: 33,          // MACD 暖机根数
  confirmWindow: 6,        // 确认回看窗口（含信号当根）
  cooldownBase: { same: 8, rev: 3 },
  cooldownByTier: { low: { same: 6, rev: 2 }, mid: { same: 8, rev: 3 }, high: { same: 10, rev: 4 } },
  stopAtr: 1.5, tpAtr: 2.0, timeExitBars: 10,
  slippage: 0.001,         // 双边滑点 1‰
  buyCost: 0.00025 + 0.00001,   // 佣金万2.5 + 过户费万0.1
  sellCost: 0.00025 + 0.005 + 0.00001, // 佣金 + 印花税万5 + 过户费
  strongAdxMin: 20,        // 强信号要求 ADX >= 20（不属于弱趋势/震荡层）
};

const DATA_DIR = process.env.BS_DATA_DIR || path.resolve('backtest/data');
const OUT_DIR = process.env.BS_OUT_DIR || path.resolve('backtest/output');
// 评估起始日：截取该日期之后的数据再计算指标（复现"仅一年样本"口径）；不设置则用全部历史
const EVAL_START = process.env.BS_EVAL_START || '';

// ============ 数据读取 ============
/** 解析单个 CSV：日期,开,高,低,收,成交量(股),成交额(元) */
function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    bars.push({
      date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4],
      volume: +p[5], amount: +p[6],
    });
  }
  return bars;
}

/** 从文件名解析 股票代码 + 名称 */
function parseMeta(file) {
  const m = file.match(/_(\d{6})_(.+)_日K_/);
  return m ? { code: m[1], name: m[2] } : { code: file, name: file };
}

// ============ 指标计算 ============
/** EMA 单序列（首值作种子） */
function ema(vals, n) {
  const k = 2 / (n + 1), out = [];
  let prev = vals[0];
  for (let i = 0; i < vals.length; i++) {
    prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

/** MACD 全序列 dif/dea */
function macdSeries(closes) {
  const e12 = ema(closes, CFG.macdFast), e26 = ema(closes, CFG.macdSlow);
  const dif = e12.map((v, i) => v - e26[i]);
  return { dif, dea: ema(dif, CFG.macdSignal) };
}

/** KDJ(9,3,3) 全序列 K/D（K、D 初值 50） */
function kdjSeries(bars) {
  const k = [], d = [];
  let ck = 50, cd = 50;
  for (let i = 0; i < bars.length; i++) {
    const s = Math.max(0, i - CFG.kdjN + 1);
    let hn = -Infinity, ln = Infinity;
    for (let j = s; j <= i; j++) { hn = Math.max(hn, bars[j].high); ln = Math.min(ln, bars[j].low); }
    const rsv = hn === ln ? 50 : ((bars[i].close - ln) / (hn - ln)) * 100;
    ck = (2 / 3) * ck + (1 / 3) * rsv;
    cd = (2 / 3) * cd + (1 / 3) * ck;
    k.push(ck); d.push(cd);
  }
  return { k, d };
}

/** RSI(14) Wilder 平滑版全序列（暖机段 null） */
function rsiWilder(closes, n = CFG.rsiN) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  let ag = g / n, al = l / n;
  out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (n - 1) + Math.max(d, 0)) / n;
    al = (al * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

/** 简单均线（暖机段 null） */
function sma(vals, n) {
  const out = new Array(vals.length).fill(null);
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    sum += vals[i];
    if (i >= n) sum -= vals[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/** 真实波幅 TR 全序列（首根用 high-low） */
function trSeries(bars) {
  return bars.map((b, i) => i === 0
    ? b.high - b.low
    : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)));
}

/** ATR(14) Wilder 平滑全序列（暖机段 null） */
function atrWilder(bars, n = CFG.atrN) {
  const tr = trSeries(bars);
  const out = new Array(bars.length).fill(null);
  if (bars.length <= n) return out;
  let a = 0;
  for (let i = 1; i <= n; i++) a += tr[i];
  a /= n; out[n] = a;
  for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; }
  return out;
}

/** ADX(14) Wilder 版全序列（暖机段 null，首值出现在第 27 根） */
function adxWilder(bars, n = CFG.adxN) {
  const len = bars.length;
  const out = new Array(len).fill(null);
  if (len < 2 * n + 1) return out;
  const tr = trSeries(bars);
  const pdm = [0], ndm = [0];
  for (let i = 1; i < len; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const dn = bars[i - 1].low - bars[i].low;
    pdm.push(up > dn && up > 0 ? up : 0);
    ndm.push(dn > up && dn > 0 ? dn : 0);
  }
  let str = 0, sp = 0, sn = 0;
  for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; }
  const dxs = [];
  const pushDx = () => {
    const dip = str === 0 ? 0 : (100 * sp) / str;
    const din = str === 0 ? 0 : (100 * sn) / str;
    const sum = dip + din;
    dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum);
  };
  pushDx();
  for (let i = n + 1; i < len; i++) {
    str = str - str / n + tr[i];
    sp = sp - sp / n + pdm[i];
    sn = sn - sn / n + ndm[i];
    pushDx();
  }
  // 首个 ADX = 前 n 个 DX 的均值，此后 Wilder 平滑
  let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[2 * n - 1] = adx;
  for (let i = n; i < dxs.length; i++) {
    adx = (adx * (n - 1) + dxs[i]) / n;
    out[n + i - 1] = adx;
  }
  return out;
}

/** VolMA5(t) = 前 5 根成交量均值（严禁包含当根） */
function volMa5Prev(volumes) {
  const out = new Array(volumes.length).fill(null);
  for (let t = 5; t < volumes.length; t++) {
    let s = 0;
    for (let j = t - 5; j < t; j++) s += volumes[j];
    out[t] = s / 5;
  }
  return out;
}

// ============ 涨跌停判定 ============
/** 按代码取涨跌幅限制：创业板(30)/科创板(68) 20%，其余 10% */
function limitPct(code) {
  return code.startsWith('30') || code.startsWith('68') ? 0.2 : 0.1;
}

/** 一字涨停：四价合一且涨幅贴近限制 */
function isOneWordLimitUp(bar, prevClose, pct) {
  const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9;
  return eq && prevClose > 0 && (bar.close - prevClose) / prevClose >= pct * 0.985;
}

/** 一字跌停：四价合一且跌幅贴近限制 */
function isOneWordLimitDown(bar, prevClose, pct) {
  const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9;
  return eq && prevClose > 0 && (bar.close - prevClose) / prevClose <= -pct * 0.985;
}

// ============ 信号引擎 ============
/**
 * 预计算全序列指标并生成候选信号（只含 MACD 触发 + 打分 + 分级，不含冷却）
 * config.abelation:
 *   'v31'    —— V3.1 完整（三类别去重，实验4/6）
 *   'noDedup'—— KDJ/RSI 各计 1 分不去重，无趋势类别（实验3：原三项验证）
 *   'ma60'   —— 仅趋势确认类别（实验1：MACD+MA60）
 */
function buildCandidates(bars, code, ablation = 'v31') {
  const closes = bars.map((b) => b.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(bars);
  const rsi = rsiWilder(closes);
  const ma60 = sma(closes, CFG.ma60);
  const atr = atrWilder(bars);
  const adx = adxWilder(bars);
  const vma5 = volMa5Prev(bars.map((b) => b.volume));

  // 预生成超买超卖事件（KDJ/RSI），供 6 根窗口匹配 + 用后即焚
  const oscEvents = [];
  for (let i = 1; i < bars.length; i++) {
    if (k[i] > d[i] && k[i - 1] < d[i - 1] && k[i - 1] < 20) oscEvents.push({ i, dir: 'B', type: 'KDJ 低位金叉', used: false });
    if (k[i] < d[i] && k[i - 1] > d[i - 1] && k[i - 1] > 80) oscEvents.push({ i, dir: 'S', type: 'KDJ 高位死叉', used: false });
    if (rsi[i - 1] != null && rsi[i] != null) {
      if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', type: 'RSI 超卖回升', used: false });
      if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', type: 'RSI 超买回落', used: false });
    }
  }

  const cands = [];
  // 起评位置：需 MACD 暖机 33 根 + MA60(t-5) 可用（t>=64）
  const startT = 64;
  for (let t = startT; t < bars.length; t++) {
    const golden = dif[t] > dea[t] && dif[t - 1] <= dea[t - 1];
    const dead = dif[t] < dea[t] && dif[t - 1] >= dea[t - 1];
    if (!golden && !dead) continue;
    const side = golden ? 'B' : 'S';
    const bar = bars[t], m = ma60[t];
    const slopeUp = ma60[t - 5] != null && m > ma60[t - 5];
    const slopeDown = ma60[t - 5] != null && m < ma60[t - 5];
    const atrRatio = atr[t] != null && bar.close > 0 ? atr[t] / bar.close : null;

    // —— 三类别确认打分 ——
    // 1) 趋势确认（仅当根）：B 取 Close>MA60 或 MA60 上行；S 取 Close<MA60 或 MA60 下行
    const trendOk = side === 'B' ? (bar.close > m || slopeUp) : (bar.close < m || slopeDown);
    const trendScore = trendOk ? 1 : 0;
    // 2) 超买超卖确认（6 根窗口 + 用后即焚）
    const win = oscEvents.filter((e) => !e.used && e.dir === side && e.i >= t - (CFG.confirmWindow - 1) && e.i <= t);
    const oscScore = win.length > 0 ? 1 : 0;
    if (win.length > 0) win.forEach((e) => { e.used = true; }); // 窗口内同向事件全部消耗
    // 3) 量能确认（仅当根，基准不含当根量）
    const volScore = vma5[t] != null && bar.volume > vma5[t] ? 1 : 0;

    // —— 消融实验的分数组合 ——
    let trendCat, oscCat, volCat;
    if (ablation === 'ma60') { trendCat = trendScore; oscCat = 0; volCat = 0; }
    else if (ablation === 'noDedup') {
      trendCat = 0;
      oscCat = win.length > 0 ? (win.filter((e) => e.type.startsWith('KDJ')).length > 0 ? 1 : 0) + (win.filter((e) => e.type.startsWith('RSI')).length > 0 ? 1 : 0) : 0;
      volCat = volScore;
    } else { trendCat = trendScore; oscCat = oscScore; volCat = volScore; }
    const confirm = trendCat + oscCat + volCat;

    // —— 零轴属性：以交叉完成时 DEA 位置定性 ——
    const zeroAbove = golden && dea[t] > 0;   // 零上金叉（顺趋势型 B）
    const zeroBelow = dead && dea[t] < 0;     // 零下死叉（顺趋势型 S）

    // —— 逆趋势判定（§8.3：B 逆势=收在 MA60 下；S 逆势=收在 MA60 上）——
    const counterTrend = side === 'B' ? bar.close < m : bar.close > m;

    // —— 分级（§9 级联判定）——
    let level;
    if (counterTrend) {
      level = confirm >= 3 ? 'mid' : 'weak';           // 逆趋势最高中信号
    } else if (side === 'B') {
      if (zeroAbove && trendCat === 1 && confirm >= 2 && adx[t] != null && adx[t] >= CFG.strongAdxMin) level = 'strong';
      else if (zeroAbove && confirm === 1) level = 'mid';
      else if (!zeroAbove && confirm >= 2) level = 'mid';
      else level = 'weak';
    } else {
      if (zeroBelow && trendCat === 1 && confirm >= 2 && adx[t] != null && adx[t] >= CFG.strongAdxMin) level = 'strong';
      else if (zeroBelow && confirm === 1) level = 'mid';
      else if (!zeroBelow && confirm >= 2) level = 'mid';
      else level = 'weak';
    }

    cands.push({
      symbol: code, i: t, date: bar.date, side, level,
      close: bar.close, dif: dif[t], dea: dea[t],
      zeroSide: side === 'B' ? (zeroAbove ? '零上' : '零下') : (zeroBelow ? '零下' : '零上'),
      ma60: m, ma60Slope: slopeUp ? '上行' : '下行',
      trendState: bar.close > m ? 'Close>MA60' : bar.close < m ? 'Close<MA60' : '贴线',
      adx: adx[t], atr: atr[t], atrRatio,
      kdjK: k[t], kdjD: d[t], rsi: rsi[t],
      volume: bar.volume, volMa5: vma5[t],
      trendCat, oscCat, volCat, confirm,
      counterTrend, oscEvents: win.map((e) => `${e.type}@${bars[e.i].date}`),
      amount: bar.amount,
    });
  }
  return { cands, adx, atr, ma60, dif, dea };
}

/** 波动率分层：把全部候选的 ATRRatio 汇池取三分位（§4.3 跨股分层） */
function tierThresholds(allCands) {
  const rs = allCands.map((c) => c.atrRatio).filter((v) => v != null).sort((a, b) => a - b);
  const q = (p) => rs[Math.min(rs.length - 1, Math.floor(p * rs.length))];
  return { t1: q(1 / 3), t2: q(2 / 3) };
}

/**
 * 冷却裁决（§10）：按时间顺序逐根裁决，强信号可豁免同向冷却（不豁免反向）
 * 返回 fired（生效信号）与 droppedByCooldown（被冷却丢弃的候选）
 */
function applyCooldown(cands, tiers) {
  const fired = [], dropped = [];
  let lastB = -Infinity, lastS = -Infinity;
  for (const c of cands) {
    const tier = c.atrRatio == null ? 'mid'
      : c.atrRatio <= tiers.t1 ? 'low' : c.atrRatio <= tiers.t2 ? 'mid' : 'high';
    const cd = CFG.cooldownByTier[tier];
    c.tier = tier;
    // 反向冷却：任何等级（含强）都不可突破
    if (c.side === 'B' && c.i - lastS < cd.rev) { c.dropReason = '反向冷却'; dropped.push(c); continue; }
    if (c.side === 'S' && c.i - lastB < cd.rev) { c.dropReason = '反向冷却'; dropped.push(c); continue; }
    // 同向冷却：强信号豁免并重置该方向计时
    if (c.side === 'B' && c.i - lastB < cd.same) {
      if (c.level === 'strong') { /* 豁免 */ } else { c.dropReason = `同向冷却(${tier})`; dropped.push(c); continue; }
    }
    if (c.side === 'S' && c.i - lastS < cd.same) {
      if (c.level === 'strong') { /* 豁免 */ } else { c.dropReason = `同向冷却(${tier})`; dropped.push(c); continue; }
    }
    if (c.side === 'B') lastB = c.i; else lastS = c.i;
    fired.push(c);
  }
  return { fired, dropped };
}

// ============ B 交易模拟 ============
/**
 * 模拟单笔 B 交易：T+1 开盘入场，ATR 止损/止盈/时间退出，一字板不可成交处理
 * 返回 null 表示无法执行（样本末端 / 一字涨停未成交）
 */
function simulateB(bars, sig, code) {
  const t = sig.i;
  if (t + 1 >= bars.length) return { status: '样本末端待执行' };
  const pct = limitPct(code);
  const eBar = bars[t + 1];
  if (isOneWordLimitUp(eBar, bars[t].close, pct)) return { status: '一字涨停未成交' };

  const atr = sig.atr;
  const entryRaw = eBar.open;
  const entry = entryRaw * (1 + CFG.slippage) * (1 + CFG.buyCost);
  const stop = entryRaw - CFG.stopAtr * atr;
  const tp = entryRaw + CFG.tpAtr * atr;

  let exitIdx = -1, exitRaw = 0, reason = '';
  for (let j = t + 1; j < Math.min(bars.length, t + 1 + CFG.timeExitBars); j++) {
    const b = bars[j];
    if (isOneWordLimitDown(b, bars[j - 1].close, pct)) continue; // 一字跌停无法卖出，继续持有
    // 保守规则：同根同时触及止损与止盈，按止损优先
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '止损(跳空)'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = '止损'; break; }
    if (b.open >= tp) { exitIdx = j; exitRaw = b.open; reason = '止盈(跳空)'; break; }
    if (b.high >= tp) { exitIdx = j; exitRaw = tp; reason = '止盈'; break; }
  }
  if (exitIdx < 0) {
    const last = Math.min(bars.length - 1, t + CFG.timeExitBars);
    if (t + CFG.timeExitBars >= bars.length) return { status: '样本末端持仓中' };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exit = exitRaw * (1 - CFG.slippage) * (1 - CFG.sellCost);
  const ret = exit / entry - 1;

  // MFE / MAE：入场日到出场日的最大有利/不利变动
  let hi = -Infinity, lo = Infinity;
  for (let j = t + 1; j <= exitIdx; j++) { hi = Math.max(hi, bars[j].high); lo = Math.min(lo, bars[j].low); }
  return {
    status: '成交', entryDate: eBar.date, entryPrice: +entryRaw.toFixed(3),
    exitDate: bars[exitIdx].date, exitPrice: +exitRaw.toFixed(3),
    stop: +stop.toFixed(3), tp: +tp.toFixed(3), reason,
    netReturn: ret, grossReturn: exitRaw / entryRaw - 1,
    holdBars: exitIdx - t, mfe: hi / entryRaw - 1, mae: lo / entryRaw - 1,
  };
}

/** S 信号观察统计（§17.2）：持有收益 / 规避回撤 / 机会成本 / 距下一 B */
function analyzeS(bars, sig, firedAll) {
  const t = sig.i;
  const base = bars[t].close;
  const fwd = (n) => t + n < bars.length ? bars[t + n].close / base - 1 : null;
  let minP = base, maxP = base, end = Math.min(bars.length - 1, t + 20);
  for (let j = t; j <= end; j++) { minP = Math.min(minP, bars[j].low); maxP = Math.max(maxP, bars[j].high); }
  const nextB = firedAll.find((s) => s.side === 'B' && s.i > t);
  return {
    fwd5: fwd(5), fwd10: fwd(10), fwd20: fwd(20),
    maxDD20: minP / base - 1,      // 20 日内最大回撤（不卖的代价）
    maxGain20: maxP / base - 1,    // 20 日内最大涨幅（卖飞的机会成本）
    barsToNextB: nextB ? nextB.i - t : null,
  };
}

// ============ 基准对照 ============
/** 基准 A：买入持有（期初开盘买、期末收盘卖，含成本） */
function benchmarkHold(bars) {
  const buy = bars[0].open * (1 + CFG.slippage) * (1 + CFG.buyCost);
  const sell = bars[bars.length - 1].close * (1 - CFG.slippage) * (1 - CFG.sellCost);
  return sell / buy - 1;
}

/** 基准 B：MACD 裸策略（金叉买/死叉卖，T+1 开盘成交，单仓位，含成本） */
function benchmarkMacdOnly(bars) {
  const closes = bars.map((b) => b.close);
  const { dif, dea } = macdSeries(closes);
  let pos = null, trades = [];
  for (let t = CFG.warmupMacd; t < bars.length; t++) {
    const golden = dif[t] > dea[t] && dif[t - 1] <= dea[t - 1];
    const dead = dif[t] < dea[t] && dif[t - 1] >= dea[t - 1];
    if (golden && !pos && t + 1 < bars.length) pos = { i: t + 1, price: bars[t + 1].open * (1 + CFG.slippage) * (1 + CFG.buyCost) };
    if (dead && pos && t + 1 < bars.length) {
      const sell = bars[t + 1].open * (1 - CFG.slippage) * (1 - CFG.sellCost);
      trades.push(sell / pos.price - 1);
      pos = null;
    }
  }
  const last = pos ? bars[bars.length - 1].close * (1 - CFG.slippage) * (1 + CFG.sellCost) / pos.price - 1 : null;
  if (last != null) trades.push(last);
  return {
    n: trades.length,
    ret: trades.reduce((a, b) => a * (1 + b), 1) - 1,
    winRate: trades.length ? trades.filter((r) => r > 0).length / trades.length : null,
  };
}

// ============ 统计工具 ============
function stats(list) {
  if (list.length === 0) return null;
  const s = [...list].sort((a, b) => a - b);
  const sum = list.reduce((a, b) => a + b, 0);
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  // 最大连续亏损
  let maxCL = 0, cl = 0;
  for (const v of list) { if (v <= 0) { cl++; maxCL = Math.max(maxCL, cl); } else cl = 0; }
  return {
    n: list.length,
    winRate: wins.length / list.length,
    mean: sum / list.length,
    median: s[Math.floor(s.length / 2)],
    avgWin: wins.length ? grossWin / wins.length : null,
    avgLoss: losses.length ? -grossLoss / losses.length : null,
    payoff: wins.length && losses.length ? (grossWin / wins.length) / (grossLoss / losses.length) : null,
    pf: grossLoss > 0 ? grossWin / grossLoss : null,
    expectancy: sum / list.length,
    maxConsecLoss: maxCL,
    best: s[s.length - 1], worst: s[0],
  };
}

/** 复合收益与最大回撤 */
function equityCurve(rets) {
  let eq = 1, peak = 1, mdd = 0;
  for (const r of rets) { eq *= 1 + r; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); }
  return { total: eq - 1, mdd };
}

// ============ 主流程 ============
function main() {
  const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.csv'));
  const stocks = files.map((f) => {
    const meta = parseMeta(f);
    let bars = readCsv(f);
    if (EVAL_START) bars = bars.filter((b) => b.date >= EVAL_START);
    return { ...meta, file: f, bars };
  });

  // 第一遍：全部候选（V3.1 完整口径）
  const built = stocks.map((s) => ({ ...s, ...buildCandidates(s.bars, s.code, 'v31') }));
  const tiers = tierThresholds(built.flatMap((b) => b.cands));

  const results = [];
  for (const b of built) {
    const { fired, dropped } = applyCooldown(b.cands, tiers);
    // B 交易（强/中生效信号，单仓位不重叠）
    const trades = [];
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || (sig.level !== 'strong' && sig.level !== 'mid')) continue;
      if (sig.i <= lastExitI) { sig.tradeStatus = '持仓重叠跳过'; continue; }
      const tr = simulateB(b.bars, sig, b.code);
      Object.assign(sig, { tradeStatus: tr.status });
      if (tr.status === '成交') {
        lastExitI = sig.i + tr.holdBars;
        trades.push({ ...tr, date: sig.date, level: sig.level, confirm: sig.confirm, i: sig.i });
      }
    }
    // S 观察
    for (const sig of fired) {
      if (sig.side === 'S' && (sig.level === 'strong' || sig.level === 'mid')) {
        Object.assign(sig, analyzeS(b.bars, sig, fired));
      }
    }

    // 信号分布
    const cnt = (side, level) => fired.filter((s) => s.side === side && s.level === level).length;
    const tradeRets = trades.filter((t) => t.status === '成交').map((t) => t.netReturn);
    const eq = equityCurve(tradeRets);

    // 消融：仅统计与 V3.1 相同交易框架下的口径差异（信号数与交易绩效）
    const ablations = {};
    for (const key of ['noDedup', 'ma60']) {
      const ab = buildCandidates(b.bars, b.code, key);
      const cd = applyCooldown(ab.cands, tiers);
      const abTrades = [];
      let lastI = -Infinity;
      for (const sig of cd.fired) {
        if (sig.side !== 'B' || sig.level === 'weak') continue;
        if (sig.i <= lastI) continue;
        const tr = simulateB(b.bars, sig, b.code);
        if (tr.status === '成交') { lastI = sig.i + tr.holdBars; abTrades.push(tr.netReturn); }
      }
      const abEq = equityCurve(abTrades);
      ablations[key] = {
        signals: cd.fired.filter((s) => s.side === 'B' && s.level !== 'weak').length,
        trades: abTrades.length,
        ret: abEq.total,
        winRate: abTrades.length ? abTrades.filter((r) => r > 0).length / abTrades.length : null,
      };
    }

    results.push({
      code: b.code, name: b.name, bars: b.bars, fired, dropped, trades,
      signalCounts: {
        B: { strong: cnt('B', 'strong'), mid: cnt('B', 'mid'), weak: cnt('B', 'weak') },
        S: { strong: cnt('S', 'strong'), mid: cnt('S', 'mid'), weak: cnt('S', 'weak') },
      },
      tradeStats: stats(tradeRets), equity: eq,
      buyHold: benchmarkHold(b.bars), macdOnly: benchmarkMacdOnly(b.bars),
      ablations,
      avgAmount: b.bars.reduce((a, x) => a + x.amount, 0) / b.bars.length,
    });
  }

  // 汇总输出
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const allFired = results.flatMap((r) => r.fired.map((s) => ({ ...s, name: r.name })));
  const allTrades = results.flatMap((r) => r.trades.map((t) => ({ ...t, code: r.code, name: r.name })));

  // 信号明细 CSV
  const sigHeader = '股票,日期,方向,等级,确认分,趋势,超买超卖,量能,零轴,MA60斜率,价格位置,逆势,ADX,ATR比,波动层,冷却状态,触发事件';
  const sigRows = allFired.map((s) => [
    `${s.symbol} ${s.name}`, s.date, s.side, s.level === 'strong' ? '强' : s.level === 'mid' ? '中' : '弱',
    s.confirm, s.trendCat, s.oscCat, s.volCat, s.zeroSide, s.ma60Slope, s.trendState,
    s.counterTrend ? '是' : '否', s.adx?.toFixed(1) ?? '', s.atrRatio?.toFixed(4) ?? '', s.tier ?? '',
    s.tradeStatus ?? '生效', (s.oscEvents || []).join('; '),
  ].join(','));
  fs.writeFileSync(path.join(OUT_DIR, 'signals_v31.csv'), '\uFEFF' + [sigHeader, ...sigRows].join('\n'), 'utf8');

  // 交易明细 CSV
  const trHeader = '股票,信号日,等级,确认分,入场日,入场价,止损,止盈,出场日,出场价,退出原因,净收益%,毛收益%,持仓根数,MFE%,MAE%';
  const trRows = allTrades.map((t) => [
    `${t.code} ${t.name}`, t.date, t.level === 'strong' ? '强' : '中', t.confirm,
    t.entryDate, t.entryPrice, t.stop, t.tp, t.exitDate, t.exitPrice, t.reason,
    (t.netReturn * 100).toFixed(2), (t.grossReturn * 100).toFixed(2), t.holdBars,
    (t.mfe * 100).toFixed(2), (t.mae * 100).toFixed(2),
  ].join(','));
  fs.writeFileSync(path.join(OUT_DIR, 'trades_v31.csv'), '\uFEFF' + [trHeader, ...trRows].join('\n'), 'utf8');

  // 汇总 JSON（供报告生成）
  const payload = {
    generatedAt: new Date().toISOString(),
    cfg: CFG, tiers,
    stocks: results.map((r) => ({
      code: r.code, name: r.name, nBars: r.bars.length,
      first: r.bars[0].date, last: r.bars[r.bars.length - 1].date,
      signalCounts: r.signalCounts,
      fired: r.fired.map((s) => ({ ...s, sAnalysis: s.fwd5 != null ? { fwd5: s.fwd5, fwd10: s.fwd10, fwd20: s.fwd20, maxDD20: s.maxDD20, maxGain20: s.maxGain20, barsToNextB: s.barsToNextB } : undefined })),
      droppedCount: r.dropped.length,
      trades: r.trades, tradeStats: r.tradeStats, equity: r.equity,
      buyHold: r.buyHold, macdOnly: r.macdOnly, ablations: r.ablations,
      avgAmount: r.avgAmount,
    })),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'summary_v31.json'), JSON.stringify(payload, null, 2), 'utf8');

  // 控制台摘要
  console.log('=== V3.1 基线回测完成 ===');
  console.log(`波动分层阈值: 低≤${tiers.t1.toFixed(4)} ≤中≤${tiers.t2.toFixed(4)} <高`);
  for (const r of results) {
    const c = r.signalCounts;
    console.log(
      `${r.code} ${r.name}: B强${c.B.strong}/中${c.B.mid}/弱${c.B.weak}  S强${c.S.strong}/中${c.S.mid}/弱${c.S.weak}` +
      `  交易${r.trades.length}笔 净收益${(r.equity.total * 100).toFixed(1)}% (持有${(r.buyHold * 100).toFixed(1)}%)`,
    );
  }
  const pooled = stats(allTrades.map((t) => t.netReturn));
  if (pooled) {
    console.log(`\n合并 ${pooled.n} 笔: 胜率${(pooled.winRate * 100).toFixed(1)}% 均值${(pooled.mean * 100).toFixed(2)}% 盈亏比${pooled.payoff?.toFixed(2) ?? '-'} PF${pooled.pf?.toFixed(2) ?? '-'} 最大连亏${pooled.maxConsecLoss}`);
  }
}

main();
