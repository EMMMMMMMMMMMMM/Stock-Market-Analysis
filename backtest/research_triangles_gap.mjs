/**
 * 日K 三角信号的隔夜跳空风险量化（2026-09-01，接 triangles_stat/why/cond）
 *
 * 用户问题：S 点收盘才确认，第二天开盘暴跌怎么办？B 点同样收盘才确认，怎么盘中告诉我？
 *
 * 量化口径：
 *   - gap = 信号次日开盘价 / 信号日收盘价 − 1（正 = 高开，负 = 低开）
 *   - B 视角：gap < 0 = 次日开盘比信号日收盘便宜（低开对买方有利）
 *   - S 视角：gap < 0 = 次日开盘比信号日收盘贵卖不出去（低开对卖方不利，即用户担心的暴跌）
 *   - 对照基线：全体股日的隔夜 gap 分布（S 日是否比普通日子更容易低开）
 *   - 成本参照：往返摩擦 0.30%；A 股个股隔夜 ±1% 属常见波动
 *
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_triangles_gap.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { realSignals } from '../app/src/core/indicators.ts';

const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    bars.push({ date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5] });
  }
  return bars;
}

const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f)).sort();
const gapsB = [], gapsS = [], gapsAll = [];
// 极端低开对卖方的"逃命价"参照：S 信号日若当日盘中已出现明显走弱，第二天开盘卖 vs 当日尾盘卖差多少

for (const f of files) {
  const bars = readCsv(f);
  if (bars.length < 80) continue;
  const pts = realSignals(bars.map((b) => ({ ...b })));
  const dateIdx = new Map(bars.map((b, i) => [b.date, i]));
  for (const p of pts) {
    const i = dateIdx.get(p.date);
    if (i == null || i + 1 >= bars.length) continue;
    const gap = bars[i + 1].open / bars[i].close - 1;
    if (p.type === 'B') gapsB.push(gap); else gapsS.push(gap);
  }
  for (let i = 0; i + 1 < bars.length; i++) gapsAll.push(bars[i + 1].open / bars[i].close - 1);
}

function dist(a) {
  const sorted = [...a].sort((x, y) => x - y);
  const q = (p) => sorted[Math.floor(p * (sorted.length - 1))];
  const mean = a.reduce((x, y) => x + y, 0) / a.length;
  return {
    n: a.length, mean,
    p5: q(0.05), p25: q(0.25), med: q(0.5), p75: q(0.75), p95: q(0.95),
    lt1: a.filter((x) => x < -0.01).length / a.length,
    lt2: a.filter((x) => x < -0.02).length / a.length,
    lt3: a.filter((x) => x < -0.03).length / a.length,
  };
}
const fmt = (v) => (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
const fmtN = (v) => (v * 100).toFixed(1) + '%';

function show(label, d) {
  console.log(`${label}（n=${d.n.toLocaleString()}）`);
  console.log(`  均值 ${fmt(d.mean)} · 中位 ${fmt(d.med)} · P5 ${fmt(d.p5)} ~ P95 ${fmt(d.p95)}`);
  console.log(`  低开>1%: ${fmtN(d.lt1)} · 低开>2%: ${fmtN(d.lt2)} · 低开>3%: ${fmtN(d.lt3)}`);
}

console.log('=== 日K 三角信号隔夜跳空分布（信号次日开盘 / 信号日收盘 − 1） ===\n');
console.log('【基线：全体股日】');
show('所有日子', dist(gapsAll));
console.log('\n【B 信号】（低开 = 次日开盘买入更便宜，对买方有利）');
show('B 信号次日', dist(gapsB));
console.log('\n【S 信号】（低开 = 比信号日收盘卖得更差，用户担心的"第二天开盘暴跌"）');
show('S 信号次日', dist(gapsS));

// 卖方视角：把低开当作成本，S 信号等待次日开盘执行 vs 假设信号日收盘立即执行 的期望差
const s = dist(gapsS), base = dist(gapsAll);
console.log('\n=== 卖方隔夜成本量化 ===');
console.log(`S 信号均值 gap ${fmt(s.mean)} vs 基线 ${fmt(base.mean)} → 差 ${fmt(s.mean - base.mean)}`);
console.log(`（负差 = S 信号次日比普通日子开盘更低，等待成本真实存在；正差 = S 日反而偏强，担心多余）`);
console.log(`低开>2% 频率：S 信号 ${fmtN(s.lt2)} vs 基线 ${fmtN(base.lt2)}（相对风险 ${(s.lt2 / base.lt2).toFixed(2)} 倍）`);

// 买方视角
const b = dist(gapsB);
console.log('\n=== 买方隔夜优势量化 ===');
console.log(`B 信号均值 gap ${fmt(b.mean)} vs 基线 ${fmt(base.mean)} → 差 ${fmt(b.mean - base.mean)}`);
console.log(`（负差 = B 信号次日开盘系统性更低，"恐慌低开"折价对次日开盘买入有利——与 3F 做T 结论同构）`);
