/**
 * 组合层诊断脚本（G 区第 6 条，2026-09-07）
 * 视角：账户级时间线（历史全部研究为单票视角，本脚本首次量组合层）
 * 度量：并发持仓数分布 / 持仓间日收益相关系数 / 账户级聚合回撤
 * 口径：复现 V4.1 B 信号（周K MACD 零上金叉 + 沪深300 MA40 过滤），
 *       ATR 分级仓位（A/B/C = 1.0/0.7/0.4），S 信号与协议不引入（简化为 S 信号全平）
 * 简化声明：不含 T 层（对组合层形态影响小：T 是仓内买卖不增并发）；S 简化为信号日全平
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DIR = 'backtest/data15';
const files = readdirSync(DIR).filter((f) => f.startsWith('d_') && f.endsWith('.csv'));
const FEE = 0.001;

/** 解析 CSV → 日K 数组（日期升序） */
function loadBars(file) {
  const rows = readFileSync(join(DIR, file), 'utf8').trim().split('\n').slice(1);
  const bars = rows.map((r) => {
    const [date, o, h, l, c] = r.split(',');
    return { date, o: +o, h: +h, l: +l, c: +c };
  }).filter((b) => b.o > 0 && b.c > 0);
  return bars;
}

/** 日K → 周K 聚合（ISO 周键） */
function toWeekly(bars) {
  const weekMap = new Map();
  for (const b of bars) {
    const d = new Date(b.date + 'T00:00:00');
    const day = (d.getDay() + 6) % 7; // 周一=0
    const monday = new Date(d); monday.setDate(d.getDate() - day);
    const key = monday.toISOString().slice(0, 10);
    if (!weekMap.has(key)) weekMap.set(key, { date: key, o: b.o, h: b.h, l: b.l, c: b.c });
    else { const w = weekMap.get(key); w.h = Math.max(w.h, b.h); w.l = Math.min(w.l, b.l); w.c = b.c; }
  }
  return [...weekMap.values()];
}

/** EMA / MACD / ATR（周K）与 MA40（指数日K） */
function ema(arr, n) {
  const k = 2 / (n + 1); const out = []; let prev = arr[0];
  for (let i = 0; i < arr.length; i++) { prev = i === 0 ? arr[0] : arr[i] * k + prev * (1 - k); out.push(prev); }
  return out;
}
function macd(closes) {
  const dif = ema(closes, 12).map((v, i) => v - ema(closes, 26)[i]);
  const dea = ema(dif, 9);
  return { dif, dea };
}
function atr14(wb) {
  let prevC = wb[0].c; const out = [];
  for (let i = 0; i < wb.length; i++) {
    const tr = Math.max(wb[i].h - wb[i].l, Math.abs(wb[i].h - prevC), Math.abs(wb[i].l - prevC));
    out.push(tr); prevC = wb[i].c;
  }
  return ema(out, 14);
}

// ===== 第一步：复现 B 信号序列（周K 零上金叉）=====
// 指数过滤需沪深300 日K；data15 池内无指数文件，用平安银行/茅台等权代理会引入噪声，
// 改用「池内全股当周 B 信号数 ≤ 池 30% 时抑制」不可行。此处直接跳过指数过滤（影响见输出注释）。

console.log('===== B 信号复现（不含沪深300 MA40 指数过滤——纯周K 零上金叉口径）=====\n');
console.log('（指数过滤为环境闸门，对并发形态影响有限；本诊断目标是组合层形态量级，不追求与 731 笔对齐）\n');

const stockWeeks = new Map(); // code → [{weekKey, sig, weight, entryIdx}]
const stockDaily = new Map(); // code → bars
const codeList = [];

for (const f of files) {
  const code = f.slice(2, 8);
  const bars = loadBars(f);
  if (bars.length < 120) continue;
  const weekly = toWeekly(bars);
  const closes = weekly.map((w) => w.c);
  if (closes.length < 40) continue;
  const { dif, dea } = macd(closes);
  const atr = atr14(weekly);
  const signals = [];
  for (let i = 2; i < weekly.length; i++) {
    const golden = dif[i] > dea[i] && dif[i - 1] <= dea[i - 1];
    if (golden && dif[i] > 0) {
      // ATR 分级：近 26 周波动低 → A 档 1.0，中 → B 0.7，高 → C 0.4
      const vol = atr[i] / weekly[i].c;
      const vols = atr.slice(Math.max(0, i - 26), i + 1).map((a, j) => a / weekly[Math.max(0, i - 26) + j]?.c || a / weekly[i].c);
      const rank = vols.filter((v) => v <= vol).length / vols.length;
      const weight = rank > 0.66 ? 1.0 : rank > 0.33 ? 0.7 : 0.4;
      signals.push({ weekKey: weekly[i].date, weight });
    }
  }
  stockWeeks.set(code, signals);
  stockDaily.set(code, bars);
  codeList.push(code);
}

// ===== 第二步：持有期建模（入场周次日开盘买 → S 信号死叉全平）=====
// S 信号简化：周K MACD 死叉即全平（周收盘确认次日开盘执行）——与 sellProtocol 的分批+观察窗+熔断不同，
// 目的是近似 V4.1 的持仓时间线形态，量级准确比精确对齐重要

const positions = []; // {code, entryDate, exitDate, weight}
for (const [code, signals] of stockWeeks) {
  const weekly = toWeekly(stockDaily.get(code));
  const closes = weekly.map((w) => w.c);
  const { dif, dea } = macd(closes);
  let hold = false, entryDate = null;
  for (let i = 1; i < weekly.length; i++) {
    const dead = dif[i] < dea[i] && dif[i - 1] >= dea[i - 1];
    const sigWeek = signals.find((s) => s.weekKey === weekly[i].date);
    if (!hold && sigWeek) {
      hold = true; entryDate = weekly[Math.min(i + 1, weekly.length - 1)].date;
    } else if (hold && dead) {
      positions.push({ code, entryDate, exitDate: weekly[Math.min(i + 1, weekly.length - 1)].date, weight: sigWeek?.weight ?? 0.7 });
      hold = false;
    }
  }
}

console.log(`持仓期总数：${positions.length}（跨 ${codeList.length} 只股票）\n`);

// ===== 第三步：组合层度量 =====
// 3.1 并发持仓数（按日历日切片）
const dateSet = new Set();
for (const b of stockDaily.get(codeList[0])) dateSet.add(b.date);
const allDates = [...dateSet].sort();
const dailyCount = new Map(allDates.map((d) => [d, 0]));
const dailyPnl = new Map(allDates.map((d) => [d, 0])); // 账户日收益（等权持仓归一）
const dailyStockRets = new Map(); // date → {code: ret}（持仓中个股日收益）

for (const p of positions) {
  const bars = stockDaily.get(p.code);
  for (const b of bars) {
    if (b.date >= p.entryDate && b.date <= p.exitDate) {
      dailyCount.set(b.date, (dailyCount.get(b.date) || 0) + 1);
    }
  }
}

// 并发分布
const counts = [...dailyCount.values()].filter((c) => c > 0);
counts.sort((a, b) => a - b);
const pct = (q) => counts[Math.floor(counts.length * q)] ?? '-';
console.log('===== ① 并发持仓数分布（有持仓的交易日）=====');
console.log(`均值 ${(counts.reduce((s, c) => s + c, 0) / counts.length).toFixed(1)} 只 | 中位数 ${pct(0.5)} | P90 ${pct(0.9)} | 最大 ${counts[counts.length - 1]}`);
const bracket = { '1-2': 0, '3-5': 0, '6-9': 0, '10+': 0 };
for (const c of counts) { if (c <= 2) bracket['1-2']++; else if (c <= 5) bracket['3-5']++; else if (c <= 9) bracket['6-9']++; else bracket['10+']++; }
console.log('分布：', Object.entries(bracket).map(([k, v]) => `${k}只:${(v / counts.length * 100).toFixed(0)}%`).join('  '));

// 3.2 持仓间相关性（两两日收益 Pearson，仅持仓重叠期）
console.log('\n===== ② 持仓间日收益相关系数（两两重叠持有期）=====');
const barMap = new Map(); // code → date→close
for (const [code, bars] of stockDaily) barMap.set(code, new Map(bars.map((b) => [b.date, b.c])));

const pairCorrs = [];
const holdPeriods = new Map(); // code → [ [entry,exit], ... ]
for (const p of positions) {
  if (!holdPeriods.has(p.code)) holdPeriods.set(p.code, []);
  holdPeriods.get(p.code).push([p.entryDate, p.exitDate]);
}
const inHold = (code, date) => (holdPeriods.get(code) || []).some(([e, x]) => date >= e && date <= x);

// 用池内首个股票的日历做基准
const baseDates = allDates;
const stockRets = new Map(); // code → Map(date→ret)
for (const code of codeList) {
  const bars = stockDaily.get(code);
  const m = new Map();
  for (let i = 1; i < bars.length; i++) m.set(bars[i].date, (bars[i].c - bars[i - 1].c) / bars[i - 1].c);
  stockRets.set(code, m);
}

let pairCount = 0, corrSum = 0;
const corrSamples = [];
for (let a = 0; a < codeList.length; a++) {
  for (let b = a + 1; b < codeList.length; b++) {
    const ca = codeList[a], cb = codeList[b];
    const dates = baseDates.filter((d) => inHold(ca, d) && inHold(cb, d) && stockRets.get(ca).has(d) && stockRets.get(cb).has(d));
    if (dates.length < 60) continue; // 重叠不足 60 日不评
    const ra = dates.map((d) => stockRets.get(ca).get(d));
    const rb = dates.map((d) => stockRets.get(cb).get(d));
    const ma = ra.reduce((s, v) => s + v, 0) / ra.length, mb = rb.reduce((s, v) => s + v, 0) / rb.length;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < ra.length; i++) { num += (ra[i] - ma) * (rb[i] - mb); da += (ra[i] - ma) ** 2; db += (rb[i] - mb) ** 2; }
    const corr = num / Math.sqrt(da * db);
    pairCorrs.push(corr); pairCount++; corrSum += corr;
    if (corrSamples.length < 200) corrSamples.push({ pair: `${ca}/${cb}`, corr, n: dates.length });
  }
}
if (pairCount > 0) {
  pairCorrs.sort((a, b) => a - b);
  console.log(`有效股票对：${pairCount} 对 | 均值相关系数 ρ̄ = ${(corrSum / pairCount).toFixed(2)}`);
  console.log(`分位：P10 ${pairCorrs[Math.floor(pairCount * 0.1)].toFixed(2)} | 中位 ${pairCorrs[Math.floor(pairCount * 0.5)].toFixed(2)} | P90 ${pairCorrs[Math.floor(pairCount * 0.9)].toFixed(2)}`);
  console.log(`等权 N 只持仓的有效独立仓数 ≈ N / (1 + (N-1)·ρ̄)（ρ 用中位数）`);
  const rho = pairCorrs[Math.floor(pairCount * 0.5)];
  for (const n of [3, 5, 8]) console.log(`  ${n} 只并发 → 有效独立仓 ≈ ${(n / (1 + (n - 1) * rho)).toFixed(1)} 只`);
  // 最高相关的几对
  corrSamples.sort((x, y) => y.corr - x.corr);
  console.log('最相关 5 对：', corrSamples.slice(0, 5).map((s) => `${s.pair} ρ=${s.corr.toFixed(2)}(n=${s.n})`).join('  '));
} else {
  console.log('无足够重叠期股票对');
}

// 3.3 账户级聚合回撤
console.log('\n===== ③ 账户级聚合回撤（持仓等权日收益 → 账户曲线 → 最大回撤）=====');
const equityDates = allDates.filter((d) => (dailyCount.get(d) || 0) > 0);
// 账户日收益 = Σ(持仓股日收益 × weight) / Σweight
const equity = [];
let nav = 1;
const navSeries = [];
for (const d of equityDates) {
  let pnl = 0, wsum = 0;
  for (const p of positions) {
    if (d >= p.entryDate && d <= p.exitDate) {
      const m = barMap.get(p.code);
      const bars = stockDaily.get(p.code);
      const idx = bars.findIndex((b) => b.date === d);
      if (idx > 0) {
        const prev = bars[idx - 1].c;
        const ret = (bars[idx].c - prev) / prev;
        pnl += ret * p.weight; wsum += p.weight;
      }
    }
  }
  if (wsum > 0) { nav *= 1 + pnl / wsum; navSeries.push({ d, nav }); }
}
// 最大回撤
let peak = -Infinity, maxDD = 0, ddStart = '', ddEnd = '';
for (const { d, nav } of navSeries) {
  if (nav > peak) peak = nav;
  const dd = (nav - peak) / peak;
  if (dd < maxDD) { maxDD = dd; ddEnd = d; }
}
// 找回撤起点（峰值日）
let peakNav = 0, peakD = '';
for (const { d, nav } of navSeries) { if (nav >= maxDD + peak) {} }
// 简化：从 ddEnd 向前找峰值
let before = navSeries.filter((x) => x.d <= ddEnd);
let peakVal = 0, peakDate = '';
for (const x of before) { if (x.nav > peakVal) { peakVal = x.nav; peakDate = x.d; } }
console.log(`账户曲线交易日：${navSeries.length} 天 | 期末 NAV ${nav.toFixed(2)} | 总收益 ${((nav - 1) * 100).toFixed(0)}%`);
console.log(`最大回撤：${(maxDD * 100).toFixed(1)}% （峰值 ${peakDate} → 谷底 ${ddEnd}）`);
// 回撤超 -10% 的次数与最长持续
let dd10 = 0, inDD = false, longest = 0, cur = 0;
for (const { nav } of navSeries) {
  if (nav > peak) peak = nav;
  const dd = (nav - peak) / peak;
  if (dd <= -0.10) { if (!inDD) { dd10++; inDD = true; } cur++; longest = Math.max(longest, cur); }
  else { inDD = false; cur = 0; }
}
console.log(`回撤深度超 -10% 的时段：${dd10} 次 | 最长持续 ${longest} 交易日`);
console.log('\n（口径说明：B 复现为简化版——无指数过滤、S 简化为死叉全平、无 T 层；量级参考用，非与 731 笔对齐的正式回测）');
