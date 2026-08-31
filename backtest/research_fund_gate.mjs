/**
 * 基本面质量闸门探针（3K 节，2026-08-31）
 * 背景：3C~3H 后量价因子空间已穷尽（拥挤度/量比/资金流/regime 全证伪），基本面是唯一未碰
 *       的大类。假设：周K金叉是量价信号，"基本面正在恶化的金叉"是 B/C 级亏损单来源
 *       （2026 年 6 笔全亏里科大讯飞、紫光国微均处业绩下修期）。
 * 数据：东财 RPT_LICO_FN_CPD 季度财报（fetch_fund15.mjs），1999 起完整，NOTICE_DATE 齐全。
 * 标注：入场时点最新已公告财报 = noticeDate <= 信号周五（严格无未来函数，周末公告不入）。
 *
 * 结论（2026-08-31，354 笔全标注，假设证伪，方向关闭）：
 *   1) 假设被 2026 直接证伪：6 笔亏损里 5 笔净利同比高增长（讯飞+80.6%/宁德+42.3%/宇通
 *      +35.4%/紫光+25%），唯一净利下滑的神华反而是亏最少的——高增长+金叉=增长已定价
 *   2) IS 三分位倒 U：净利同比低 -0.91% / 中 +5.86% / 高 -1.73%（26%胜率 PF0.76 最差）
 *   3) 七变量双段一致性无一通过：V1 IS +0.77pp 但 OOS 反向、闸门模拟 IS 期望反降
 *      （1.67%→1.50%）；V6/V7 IS 强正向但子样本 11/29 笔不可判
 *   4) V2/V5 双段一致"反向"（营收净利双正 IS -1.21% vs 非双正 +4.44%）经 robust 脚本
 *      三道检验拆穿：剔Top3仍在但分级拆层后破裂（A 级 OOS PF6.97→IS 反转 1.27 vs 4.12；
 *      C 级 OOS +16.02%→IS -6.67%）+ 行业构成=红利周期风格（神华×8 工行×6 中石化×5），
 *      2020/2024/2025 三周期反转年贡献全部超额，2021~2023 连续 3 年全负无衰退保护
 *   5) A 级质量因子仅 OOS 牛市段有效（71% PF6.97）——"2021 后结构失效"又一例证
 *
 * 变量（全部二分，只用入场时点已知信息）：
 *   V1 净利同比符号     npYoY > 0
 *   V2 营收同比符号     revYoY > 0
 *   V3 净利动量方向     npYoY - 上季 npYoY > 0（加速/减速——业绩下修代理）
 *   V4 ROE 同比变化     年化ROE(当期) - 年化ROE(去年同期) > 0（消除季节性）
 *   V5 双正组合         npYoY>0 且 revYoY>0
 *   V6 盈利状态         np > 0（最新财报归母净利为正——亏损公司过滤）
 *   V7 财报新鲜度       入场日 - noticeDate <= 120 天
 * 分析：3C 规格——全期/OOS/IS 双段切分，IS 期望优先；附 B/C 级子集、2021~2023 弱年段、2026 回看。
 * 用法：node backtest/research_fund_gate.mjs（稳健性补充：research_fund_robust.mjs）
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data15tr');
const FUND_DIR = path.resolve('backtest/data15fund');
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

// ---- 基本面标注 ----
function annRoe(rec) {
  if (rec.roe == null) return null;
  const q = rec.qdate?.slice(-2);
  if (q === 'Q1') return rec.roe * 4;
  if (q === 'Q2') return rec.roe * 2;
  if (q === 'Q3') return (rec.roe * 4) / 3;
  return rec.roe;
}
function annotateFund(recs, decisionDate) {
  // recs 按 reportDate 升序；找 noticeDate <= 决策日（信号周五）的最新一条——严格无未来函数
  let latest = null, idx = -1;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.noticeDate && r.noticeDate <= decisionDate) { latest = r; idx = i; }
  }
  if (!latest) return null;
  const prev = idx > 0 ? recs[idx - 1] : null;
  const prevYearQ = latest.qdate ? latest.qdate.replace(/^(\d+)/, (y) => String(+y - 1)) : null;
  const yoySame = prevYearQ ? recs.find((r) => r.qdate === prevYearQ) : null;
  const staleDays = Math.round((new Date(decisionDate) - new Date(latest.noticeDate)) / 86400000);
  const roeNow = annRoe(latest), roePrevY = yoySame ? annRoe(yoySame) : null;
  return {
    latest, prev, yoySame, staleDays,
    V1: latest.npYoY != null ? latest.npYoY > 0 : null,
    V2: latest.revYoY != null ? latest.revYoY > 0 : null,
    V3: latest.npYoY != null && prev?.npYoY != null ? latest.npYoY - prev.npYoY > 0 : null,
    V4: roeNow != null && roePrevY != null ? roeNow - roePrevY > 0 : null,
    V5: latest.npYoY != null && latest.revYoY != null ? latest.npYoY > 0 && latest.revYoY > 0 : null,
    V6: latest.np != null ? latest.np > 0 : null,
    V7: staleDays <= 120,
  };
}

// ---- 加载与交易流水 ----
const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const daily = readCsv(f);
  const weekly = toWeekly(daily);
  const fundFile = path.join(FUND_DIR, `${m[1]}_${m[2]}.json`);
  const fund = fs.existsSync(fundFile) ? JSON.parse(fs.readFileSync(fundFile, 'utf8')) : [];
  fund.sort((a, b) => (a.reportDate < b.reportDate ? -1 : 1));
  return { code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]), fund };
});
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
  t.fund = annotateFund(t.s.fund, t.sig.date);
}

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0);
  const gw = wins.reduce((a, b) => a + b, 0);
  const gl = Math.abs(list.filter((v) => v <= 0).reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const pfmt = (st) => st ? `${String(st.n).padStart(3)}笔 ${Math.round(st.wr * 100)}% 均${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '   0笔';
const segOf = (t, a, b) => t.date >= a && t.date < b;

// ---- 0) 覆盖验证 ----
console.log('===== 0) 标注覆盖 =====');
const noFund = trades.filter((t) => !t.fund);
console.log(`354 笔中成功标注 ${trades.length - noFund.length} 笔，缺失 ${noFund.length} 笔${noFund.length ? '（' + noFund.map((t) => t.name).join('/') + '）' : ''}`);
if (trades[0].fund) {
  const f = trades[0].fund;
  console.log(`示例首笔 ${trades[0].name} ${trades[0].date}: 最新财报 ${f.latest.qdate} 公告${f.latest.noticeDate} 陈旧${f.staleDays}天 净利同比${f.latest.npYoY?.toFixed(1)}% 营收同比${f.latest.revYoY?.toFixed(1)}%`);
}
const staleList = trades.filter((t) => t.fund).map((t) => t.fund.staleDays);
console.log(`财报陈旧度: 中位${staleList.sort((a, b) => a - b)[Math.floor(staleList.length / 2)]}天 均值${Math.round(staleList.reduce((a, b) => a + b, 0) / staleList.length)}天`);

// ---- 1) 变量双分支切分 ----
const VARS = [
  ['V1', '净利同比>0'], ['V2', '营收同比>0'], ['V3', '净利动量加速'], ['V4', 'ROE同比改善'],
  ['V5', '营收净利双正'], ['V6', '最新财报盈利'], ['V7', '财报新鲜≤120天'],
];
console.log('\n===== 1) 七变量双分支（全期 | OOS | IS）=====');
const varResults = {};
for (const [vk, vname] of VARS) {
  const yes = trades.filter((t) => t.fund?.[vk] === true);
  const no = trades.filter((t) => t.fund?.[vk] === false);
  const seg = (list) => ({
    all: stat(list.map((t) => t.netReturn)),
    oos: stat(list.filter((t) => segOf(t, '0000', OOS_END)).map((t) => t.netReturn)),
    is: stat(list.filter((t) => segOf(t, OOS_END, '9999')).map((t) => t.netReturn)),
  });
  const sy = seg(yes), sn = seg(no);
  varResults[vk] = { yes: sy, no: sn };
  console.log(`\n${vname}(${vk}): 是${yes.length}笔 / 否${no.length}笔`);
  console.log(`  是: 全期 ${pfmt(sy.all)} | OOS ${pfmt(sy.oos)} | IS ${pfmt(sy.is)}`);
  console.log(`  否: 全期 ${pfmt(sn.all)} | OOS ${pfmt(sn.oos)} | IS ${pfmt(sn.is)}`);
  if (sy.is && sn.is) console.log(`  IS 期望差: ${((sy.is.mean - sn.is.mean) * 100).toFixed(2)}pp`);
}

// ---- 2) 最有效变量的子集细分 ----
console.log('\n===== 2) 子集细分（净利同比符号 V1，最基础变量）=====');
const v1y = trades.filter((t) => t.fund?.V1 === true), v1n = trades.filter((t) => t.fund?.V1 === false);
const subsets = [
  ['B级', (t) => t.tier === 'B'], ['C级', (t) => t.tier === 'C'],
  ['2021~2023弱年', (t) => t.date >= '2021-01-01' && t.date < '2024-01-01'],
  ['2024~2026', (t) => t.date >= '2024-01-01'],
];
for (const [label, fn] of subsets) {
  const a = v1y.filter(fn), b = v1n.filter(fn);
  console.log(`${label}: 净利增 ${pfmt(stat(a.map((t) => t.netReturn)))} vs 净利降 ${pfmt(stat(b.map((t) => t.netReturn)))}`);
}
// 三分位（连续值而非二分）
console.log('\n净利同比三分位（IS 段）:');
const isT = trades.filter((t) => segOf(t, OOS_END, '9999') && t.fund?.latest.npYoY != null);
const sorted = [...isT].sort((a, b) => a.fund.latest.npYoY - b.fund.latest.npYoY);
const n3 = Math.floor(sorted.length / 3);
for (const [label, part] of [['低(最差)', sorted.slice(0, n3)], ['中', sorted.slice(n3, 2 * n3)], ['高(最好)', sorted.slice(2 * n3)]]) {
  console.log(`${label}: ${pfmt(stat(part.map((t) => t.netReturn)))}（净利同比中位 ${part[Math.floor(part.length / 2)].fund.latest.npYoY.toFixed(1)}%）`);
}

// ---- 3) 2026 年回看 ----
console.log('\n===== 3) 2026 年 6 笔标注回看 =====');
for (const t of trades.filter((t) => t.date >= '2026-01-01')) {
  const f = t.fund;
  console.log(`${t.name} ${t.tier}级 ${(t.netReturn * 100).toFixed(2)}%: ${f.latest.qdate}(公告${f.latest.noticeDate}) 净利同比${f.latest.npYoY == null ? 'null' : f.latest.npYoY.toFixed(1) + '%'} 营收同比${f.latest.revYoY == null ? 'null' : f.latest.revYoY.toFixed(1) + '%'} ROE${f.latest.roe?.toFixed(1) ?? 'null'}`);
}

// ---- 4) V4.1 组合口径模拟（若 V1 作闸门）----
console.log('\n===== 4) 闸门模拟：V4.1 + 剔除净利同比≤0（IS 期望优先原则检验）=====');
const W41 = { A: 1.0, B: 0.7, C: 0.4 };
const gateOn = trades.filter((t) => t.fund?.V1 !== false); // 保留净利增长或无标注
const gateOff = trades;
const comboMean = (list) => {
  const vals = list.map((t) => W41[t.tier] * t.netReturn);
  return { n: vals.length, mean: vals.reduce((a, b) => a + b, 0) / vals.length, wr: list.filter((t) => t.netReturn > 0).length / list.length };
};
for (const [label, list] of [['V4.1 基准(354)', gateOff], ['V1 闸门后', gateOn]]) {
  const isL = list.filter((t) => segOf(t, OOS_END, '9999'));
  const oosL = list.filter((t) => segOf(t, '0000', OOS_END));
  const a = comboMean(list), i = comboMean(isL), o = comboMean(oosL);
  console.log(`${label}: 全期${a.n}笔 均${(a.mean * 100).toFixed(2)}% 胜率${Math.round(a.wr * 100)}% | OOS 均${(o.mean * 100).toFixed(2)}% | IS ${i.n}笔 均${(i.mean * 100).toFixed(2)}% 胜率${Math.round(i.wr * 100)}%`);
}

fs.writeFileSync(path.resolve('backtest/output_v33/research_fund_gate.json'), JSON.stringify({
  coverage: { total: trades.length, annotated: trades.length - noFund.length },
  varResults,
  v1Subsets: subsets.map(([label]) => label),
  gate: { off: comboMean(gateOff), on: comboMean(gateOn) },
  t2026: trades.filter((t) => t.date >= '2026-01-01').map((t) => ({ name: t.name, tier: t.tier, ret: t.netReturn, npYoY: t.fund?.latest.npYoY, revYoY: t.fund?.latest.revYoY, qdate: t.fund?.latest.qdate })),
}, null, 2));
console.log('\n已导出: backtest/output_v33/research_fund_gate.json');
