// V5 反向组稳健性补充诊断（防大赢家驱动 / 分级混杂 / 分年稳定性）
// 结论：剔 Top3 差异仍在（4.53% vs 3.04%）非彩票驱动；但分级拆层后双段一致性全部破裂
//   （A 级 OOS 双正 PF6.97 → IS 反转 1.27 vs 4.12；C 级 OOS 非双正 +16.02% → IS -6.67%）；
//   行业构成=红利周期（神华×8 工行×6 中石化×5），2020/24/25 周期反转年贡献全部超额，
//   2021~2023 连续 3 年全负无衰退保护——全池"双段一致反向"是分层混杂产物，方向关闭。
// 用法：node backtest/research_fund_robust.mjs
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('backtest/data15tr');
const FUND_DIR = path.resolve('backtest/data15fund');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;
const OOS_END = '2021-08-01';
const BASE = { macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14, confirmWindow: 6, slippage: 0.001, strongAdxMin: 20, buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001 };

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) { const p = lines[i].split(','); if (p.length < 7) continue; bars.push({ date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5], amount: +p[6] }); }
  return bars;
}
function toWeekly(bars) {
  const out = []; let cur = null, prevDow = null;
  for (const b of bars) { const dow = new Date(b.date + 'T00:00:00').getDay(); const nw = prevDow == null || dow < prevDow; if (nw) { if (cur) out.push(cur); cur = { date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }; } else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; } prevDow = dow; }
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
    else if (side === 'B') { if (zeroAbove && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= BASE.strongAdxMin) level = 'strong'; else if (zeroAbove && confirm === 1) level = 'mid'; else if (!zeroAbove && confirm >= 2) level = 'mid'; else level = 'weak'; }
    else { if (zeroBelow && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= BASE.strongAdxMin) level = 'strong'; else if (zeroBelow && confirm === 1) level = 'mid'; else if (!zeroBelow && confirm >= 2) level = 'mid'; else level = 'weak'; }
    cands.push({ symbol: code, i: t, date: bar.date, side, level, atr: atr[t], atrRatio, confirm, zeroAbove });
  }
  return cands;
}
function applyCooldown(cands, tiers) {
  const cd = { low: { same: 6, rev: 2 }, mid: { same: 8, rev: 3 }, high: { same: 10, rev: 4 } };
  const fired = []; let lastB = -Infinity, lastS = -Infinity;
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
  if (exitIdx < 0) { if (last >= bars.length) return { status: '持仓中', entry }; exitIdx = last; exitRaw = bars[last].close; reason = '时间退出'; }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason };
}

const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const fundFile = path.join(FUND_DIR, `${m[1]}_${m[2]}.json`);
  const fund = fs.existsSync(fundFile) ? JSON.parse(fs.readFileSync(fundFile, 'utf8')) : [];
  fund.sort((a, b) => (a.reportDate < b.reportDate ? -1 : 1));
  const weekly = toWeekly(readCsv(f));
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
    let latest = null;
    for (const r of s.fund) if (r.noticeDate && r.noticeDate <= sig.date) latest = r;
    trades.push({ s, sig, tr, date: sig.date, code: s.code, name: s.name, netReturn: tr.netReturn, fund: latest, tier: T41(sig.atrRatio) });
  }
}
const v5 = (t) => t.fund?.npYoY != null && t.fund?.revYoY != null ? t.fund.npYoY > 0 && t.fund.revYoY > 0 : null;
const bothPos = trades.filter((t) => v5(t) === true);
const notBoth = trades.filter((t) => v5(t) === false);

function stat(list) {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const wins = list.filter((v) => v > 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(list.filter((v) => v <= 0).reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, median: mid, pf: gl > 0 ? gw / gl : null };
}
const pf2 = (st) => st ? `${st.n}笔 ${Math.round(st.wr * 100)}% 均${(st.mean * 100).toFixed(2)}% 中位${(st.median * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

console.log('===== A) 双正组 vs 非双正组：均值 vs 中位数（防大赢家驱动）=====');
for (const [label, list] of [['双正(268)', bothPos], ['非双正(86)', notBoth]]) {
  const rets = list.map((t) => t.netReturn);
  const sorted = [...rets].sort((a, b) => b - a);
  const cut3 = rets.filter((v) => v < sorted[3]);
  console.log(`${label}: ${pf2(stat(rets))} | 剔除Top3后 均${(cut3.reduce((a, b) => a + b, 0) / cut3.length * 100).toFixed(2)}%（Top3: ${sorted.slice(0, 3).map((v) => (v * 100).toFixed(0) + '%').join(' ')}）`);
}

console.log('\n===== B) 非双正组分级分布（防 C 级混杂：高波动彩票股？）=====');
for (const g of ['A', 'B', 'C']) {
  const a = bothPos.filter((t) => t.tier === g), b = notBoth.filter((t) => t.tier === g);
  console.log(`${g}级: 双正 ${pf2(stat(a.map((t) => t.netReturn)))} | 非双正 ${pf2(stat(b.map((t) => t.netReturn)))}`);
}
console.log(`占比: 双正 A${bothPos.filter((t) => t.tier === 'A').length}/${bothPos.length} B${bothPos.filter((t) => t.tier === 'B').length} C${bothPos.filter((t) => t.tier === 'C').length} | 非双正 A${notBoth.filter((t) => t.tier === 'A').length}/${notBoth.length} B${notBoth.filter((t) => t.tier === 'B').length} C${notBoth.filter((t) => t.tier === 'C').length}`);

console.log('\n===== C) 非双正组分年（稳定性：哪几年贡献？）=====');
const byYear = {};
for (const t of notBoth) (byYear[t.date.slice(0, 4)] ??= []).push(t.netReturn);
const byYearPos = {};
for (const t of bothPos) (byYearPos[t.date.slice(0, 4)] ??= []).push(t.netReturn);
for (const y of [...new Set([...Object.keys(byYear), ...Object.keys(byYearPos)])].sort()) {
  const a = stat(byYear[y] ?? []), b = stat(byYearPos[y] ?? []);
  console.log(`${y}: 非双正 ${a ? `${a.n}笔 均${(a.mean * 100).toFixed(1)}%` : '—'.padEnd(8)} | 双正 ${b ? `${b.n}笔 均${(b.mean * 100).toFixed(1)}%` : '—'.padEnd(8)}`);
}

console.log('\n===== D) 非双正组行业构成（前10）=====');
const cnt = {};
for (const t of notBoth) cnt[t.name] = (cnt[t.name] ?? 0) + 1;
console.log(Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([n, c]) => `${n}×${c}`).join(' '));

console.log('\n===== E) A 级 × V5 双段切分（质量因子在核心层是否有效）=====');
for (const g of ['A', 'B', 'C']) {
  const a = bothPos.filter((t) => t.tier === g), b = notBoth.filter((t) => t.tier === g);
  const seg = (list, from, to) => pf2(stat(list.filter((t) => t.date >= from && t.date < to).map((t) => t.netReturn)));
  console.log(`${g}级 双正: OOS ${seg(a, '0000', OOS_END)} | IS ${seg(a, OOS_END, '9999')}`);
  console.log(`${g}级 非双正: OOS ${seg(b, '0000', OOS_END)} | IS ${seg(b, OOS_END, '9999')}`);
}
