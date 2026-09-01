/**
 * 日K BS 三角（realSignals，观察层展示信号）描述统计（2026-09-01）
 *
 * 背景：日K/分时图上的 BS 三角与周K 引擎信号不同，从未回测过。本脚本用
 * 49 股 × 15 年总回报日K 池对其做首次胜率画像（描述统计，非规则验证）。
 *
 * 设计：
 *   - 直接复用前端 realSignals 原实现（register-ts 导入，零口径漂移）
 *   - 每股取全历史日K（2010 起），信号在窗口外但全部可见（realSignals 用满序列算指标）
 *   - 准确性两个口径：信号日收盘 → N 日后收盘（N=1/3/5/10/20）
 *   - 对照基线：全体股日等权随机入场的同窗口收益（剔除大盘漂移后的信号净贡献）
 *   - 稳健性：OOS/IS 分段（2021-08-01 切分，与官方回测同界）+ 按命中指标拆分
 *   - 成本参考：A 股单边摩擦 ≈0.15%（滑点+佣金+印花税卖单边），对照净贡献判断可交易性
 *
 * 结论边界：描述统计仅回答"三角标注历史上发生了什么"，不构成规则升级依据。
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_triangles_stat.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { realSignals } from '../app/src/core/indicators.ts';

const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;
const OOS_END = '2021-08-01';
const HORIZONS = [1, 3, 5, 10, 20];
const COST = 0.0015; // 单边摩擦（往返 ≈0.30%，与官方做T 口径一致）

/** 日K 条（date/open/high/low/close/volume） */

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
const recs = [];
// 基线：全体股日 收盘→N日后收盘 收益（含所有日子，不分信号与否）
let baseSum = {}, baseN = 0;

for (const f of files) {
  const code = f.slice(2, 8);
  const bars = readCsv(f);
  if (bars.length < 60) continue;
  // realSignals 期望 KLineItem 形状（date/open/high/low/close/volume）
  const kline = bars.map((b) => ({ date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));
  const pts = realSignals(kline);
  const dateIdx = new Map(bars.map((b, i) => [b.date, i]));
  for (const p of pts) {
    const i = dateIdx.get(p.date);
    if (i == null || i + Math.max(...HORIZONS) >= bars.length) continue; // 末端信号无法评估持有期
    const rets = {};
    for (const n of HORIZONS) rets[n] = bars[i + n].close / bars[i].close - 1;
    recs.push({ code, date: p.date, type: p.type, reason: p.reason, rets });
  }
  // 基线（每根可评估的K线都计入）
  for (let i = 0; i + Math.max(...HORIZONS) < bars.length; i++) {
    baseN++;
    for (const n of HORIZONS) baseSum[n] = (baseSum[n] ?? 0) + (bars[i + n].close / bars[i].close - 1);
  }
}
const baseMean = {};
for (const n of HORIZONS) baseMean[n] = baseSum[n] / baseN;

// ===== 统计函数 =====
function stat(list, n) {
  if (list.length === 0) return null;
  const rs = list.map((r) => r.rets[n]);
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const win = rs.filter((r) => r > 0).length / rs.length;
  const sorted = [...rs].sort((a, b) => a - b);
  const mid = sorted[Math.floor(sorted.length / 2)];
  return { n: list.length, win, mean, med: mid, edge: mean - baseMean[n] };
}
function fmt(v, pct = true) {
  if (v == null) return '—';
  return (v >= 0 ? '+' : '') + (pct ? (v * 100).toFixed(2) + '%' : v.toFixed(0));
}
function segName(date) { return date < OOS_END ? 'OOS' : 'IS'; }

// ===== 总体：B vs S =====
console.log('=== 日K BS 三角描述统计（realSignals 原实现 · 49 股 × 15 年总回报） ===\n');
const Bs = recs.filter((r) => r.type === 'B'), Ss = recs.filter((r) => r.type === 'S');
console.log(`信号总数: ${recs.length}（B ${Bs.length} / S ${Ss.length}）· 基线股日 ${baseN.toLocaleString()}\n`);
console.log('【B 信号】信号日收盘 → N 日后收盘（胜率 / 期望 / 中位 / 相对基线净贡献）');
for (const n of HORIZONS) {
  const s = stat(Bs, n);
  if (s) console.log(`  ${String(n).padStart(2)}日: 胜率 ${(s.win * 100).toFixed(1)}% · 期望 ${fmt(s.mean)} · 中位 ${fmt(s.med)} · 净贡献 ${fmt(s.edge)}`);
}
console.log('\n【S 信号】信号日收盘 → N 日后收盘（数值为正=跌得少/涨得多，S 的"胜"= 后市下跌）');
for (const n of HORIZONS) {
  const s = stat(Ss, n);
  if (s) console.log(`  ${String(n).padStart(2)}日: 反向胜率 ${((1 - s.win) * 100).toFixed(1)}% · 期望 ${fmt(s.mean)} · 净贡献 ${fmt(s.edge)}`);
}

// ===== 分段稳健性 =====
console.log('\n【OOS/IS 分段】（2021-08-01 切分，与官方回测同界）');
for (const [label, pool] of [['B', Bs], ['S', Ss]]) {
  const oos = pool.filter((r) => segName(r.date) === 'OOS'), is = pool.filter((r) => segName(r.date) === 'IS');
  const o5 = stat(oos, 5), i5 = stat(is, 5);
  console.log(`  ${label} 信号 5日: OOS(${oos.length}) 胜率 ${o5 ? (o5.win * 100).toFixed(1) : '—'}% · IS(${is.length}) 胜率 ${i5 ? (i5.win * 100).toFixed(1) : '—'}%`);
  if (o5 && i5) console.log(`        OOS 期望 ${fmt(o5.mean)} / 净贡献 ${fmt(o5.edge)} · IS 期望 ${fmt(i5.mean)} / 净贡献 ${fmt(i5.edge)}`);
}

// ===== 按命中指标拆分（B 信号 5 日口径）=====
console.log('\n【B 信号按命中指标拆分】（5 日口径；一个信号可命中多指标，各自计入）');
const byReason = new Map();
for (const r of Bs) {
  for (const part of r.reason.split(' + ')) {
    const arr = byReason.get(part) ?? [];
    arr.push(r);
    byReason.set(part, arr);
  }
}
for (const [reason, list] of byReason) {
  const s = stat(list, 5);
  if (s) console.log(`  ${reason}: n=${s.n} · 胜率 ${(s.win * 100).toFixed(1)}% · 净贡献 ${fmt(s.edge)}`);
}

// ===== 可交易性判断 =====
const b5 = stat(Bs, 5);
console.log('\n【可交易性】B 信号 5 日净贡献 vs 往返摩擦（0.30%）');
if (b5) {
  const net = b5.edge - COST * 2;
  console.log(`  净贡献 ${fmt(b5.edge)} − 摩擦 0.30% = ${fmt(net)} → ${net > 0 ? '名义可覆盖成本（但未验证规则级）' : '不足以覆盖交易成本'}`);
}

// 输出 JSON 存档
const out = {
  meta: { date: '2026-09-01', pool: 'data15tr 49 股 15 年总回报', signals: recs.length, B: Bs.length, S: Ss.length, baseDays: baseN },
  baseMean,
  B: Object.fromEntries(HORIZONS.map((n) => [n, stat(Bs, n)])),
  S: Object.fromEntries(HORIZONS.map((n) => [n, stat(Ss, n)])),
  byReason: Object.fromEntries([...byReason].map(([r, l]) => [r, stat(l, 5)])),
};
fs.writeFileSync(path.resolve('backtest/output_v33/triangles_stat.json'), JSON.stringify(out, null, 2));
console.log('\n已存档 backtest/output_v33/triangles_stat.json');
