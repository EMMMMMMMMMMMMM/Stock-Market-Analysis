/**
 * 日K BS 三角表现差的归因诊断（2026-09-01，接 triangles_stat.mjs）
 *
 * 背景：17805 个信号 15 年描述统计显示日K 三角净贡献 ≈ 0（B 5日 −0.06%），
 * 其中 KDJ 低位金叉（占 B 信号 63%）净贡献 −0.18% 是最大拖累。
 *
 * 归因假设（逐一检验）：
 *   H1 接刀假设：KDJ 低位金叉多发于下跌趋势（价格 < MA60 且 MA60 向下），
 *      低位金叉只是死猫反弹，反弹结束继续跌
 *   H2 零轴假设：周K 引擎的核心过滤（MACD 零轴上金叉）搬到日K 能否救回信号——
 *      零轴下金叉 = 下跌中继，零轴上金叉 = 趋势中回调
 *   H3 聚集假设：无冷却外的过滤导致信号扎堆，连环信号 = 越抄越低
 *   H4 周期错配假设：9/14 期短指标在日K 上只捕捉 2~4 周波段，
 *      而这些波段本身被更长周期趋势支配（顺势段信号与逆势段信号性质完全不同）
 *
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_triangles_why.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { realSignals } from '../app/src/core/indicators.ts';

const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;
const N_FWD = 5; // 评估持有期统一 5 日

// 与 indicators.ts 同构的指标实现（ema 以首值为种子、KDJ 2/3 平滑种子 50）
function ema(vals, n) { const k = 2 / (n + 1), out = []; let prev = vals[0]; for (let i = 0; i < vals.length; i++) { prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k); out.push(prev); } return out; }
function macdSeries(closes) { const e12 = ema(closes, 12), e26 = ema(closes, 26); const dif = e12.map((v, i) => v - e26[i]); return { dif, dea: ema(dif, 9) }; }
function sma(vals, n) { const out = new Array(vals.length).fill(null); let sum = 0; for (let i = 0; i < vals.length; i++) { sum += vals[i]; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out[i] = sum / n; } return out; }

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
// 信号记录：环境上下文 + 前向收益
const recs = [];
let baseSum = 0, baseN = 0;

for (const f of files) {
  const bars = readCsv(f);
  if (bars.length < 80) continue;
  const kline = bars.map((b) => ({ ...b }));
  const pts = realSignals(kline);
  const closes = bars.map((b) => b.close);
  const { dif } = macdSeries(closes);
  const ma60 = sma(closes, 60);
  const ma20 = sma(closes, 20);
  const dateIdx = new Map(bars.map((b, i) => [b.date, i]));

  for (const p of pts) {
    const i = dateIdx.get(p.date);
    if (i == null || i + N_FWD >= bars.length) continue;
    const fwd = bars[i + N_FWD].close / bars[i].close - 1;
    const prev20 = i >= 20 ? bars[i].close / bars[i - 20].close - 1 : null;
    recs.push({
      type: p.type, reason: p.reason, fwd,
      difAbove0: dif[i] > 0,                                  // H2：MACD 零轴位置（触发指标含 MACD 时才有意义，但仍记录全局）
      aboveMA60: ma60[i] != null && bars[i].close > ma60[i],   // H1：趋势位置
      ma60Up: ma60[i] != null && ma60[i - 5] != null && ma60[i] > ma60[i - 5], // H1：趋势方向
      prev20,                                                 // H4：前期动量
      idx: i, code: f,
    });
  }
  // 基线
  for (let i = 0; i + N_FWD < bars.length; i++) { baseN++; baseSum += bars[i + N_FWD].close / bars[i].close - 1; }
}
const baseMean = baseSum / baseN;

function stat(list) {
  if (list.length === 0) return null;
  const mean = list.reduce((a, r) => a + r.fwd, 0) / list.length;
  const win = list.filter((r) => r.fwd > 0).length / list.length;
  return { n: list.length, win, mean, edge: mean - baseMean };
}
const fmt = (v) => (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
function row(label, list) {
  const s = stat(list);
  console.log(`  ${label}: n=${s ? s.n.toLocaleString() : 0} · 胜率 ${s ? (s.win * 100).toFixed(1) : '—'}% · 期望 ${s ? fmt(s.mean) : '—'} · 净贡献 ${s ? fmt(s.edge) : '—'}`);
}

const Bs = recs.filter((r) => r.type === 'B');
const kdjB = Bs.filter((r) => r.reason.includes('KDJ'));
console.log('=== 归因诊断：日K 三角为何表现差（B 信号 5 日前向，基线 = 全体股日） ===');
console.log(`样本：B ${Bs.length}（KDJ 触发 ${kdjB.length} 占 ${(kdjB.length / Bs.length * 100).toFixed(0)}%）\n`);

console.log('【H1 趋势环境分桶】（价格 vs MA60 × MA60 方向）');
row('顺势（价>MA60 且 MA60↑）', Bs.filter((r) => r.aboveMA60 && r.ma60Up));
row('高位回落（价>MA60 但 MA60↓）', Bs.filter((r) => r.aboveMA60 && !r.ma60Up));
row('低位反弹（价<MA60 但 MA60↑）', Bs.filter((r) => !r.aboveMA60 && r.ma60Up));
row('接刀区（价<MA60 且 MA60↓）', Bs.filter((r) => !r.aboveMA60 && !r.ma60Up));

console.log('\n【H1b KDJ 低位金叉单独拆（验证"接刀假设"）】');
row('KDJ·顺势', kdjB.filter((r) => r.aboveMA60 && r.ma60Up));
row('KDJ·接刀区', kdjB.filter((r) => !r.aboveMA60 && !r.ma60Up));

console.log('\n【H2 MACD 零轴过滤（周K 引擎的核心过滤搬到日K）】');
row('B·零轴上（dif>0）', Bs.filter((r) => r.difAbove0));
row('B·零轴下（dif<0）', Bs.filter((r) => !r.difAbove0));
const macdB = Bs.filter((r) => r.reason.includes('MACD'));
row('MACD金叉·零轴上', macdB.filter((r) => r.difAbove0));
row('MACD金叉·零轴下', macdB.filter((r) => !r.difAbove0));

console.log('\n【H3 信号聚集（同股 10 日内连环 B）】');
// 按 code 分组找连环
const byCode = new Map();
for (const r of Bs) { const a = byCode.get(r.code) ?? []; a.push(r); byCode.set(r.code, a); }
let chain = [], solo = [];
for (const [, list] of byCode) {
  const sorted = [...list].sort((a, b) => a.idx - b.idx);
  let prevIdx = -Infinity;
  for (const r of sorted) {
    if (r.idx - prevIdx <= 10) chain.push(r); else solo.push(r);
    prevIdx = r.idx;
  }
}
row('连环 B（10 日内再次触发）', chain);
row('孤立 B', solo);

console.log('\n【H4 前期动量分桶（前 20 日涨跌）】');
row('B·前20日上涨（动量延续段）', Bs.filter((r) => r.prev20 != null && r.prev20 > 0));
row('B·前20日下跌（超跌段）', Bs.filter((r) => r.prev20 != null && r.prev20 <= 0));

console.log('\n【对照：S 信号趋势环境（对称性检查）】');
const Ss = recs.filter((r) => r.type === 'S');
row('S·顺势空（价<MA60 且 MA60↓）', Ss.filter((r) => !r.aboveMA60 && !r.ma60Up));
row('S·逆势空（价>MA60 且 MA60↑）', Ss.filter((r) => r.aboveMA60 && r.ma60Up));

console.log(`\n基线（全体股日 5 日）: ${fmt(baseMean)} · n=${baseN.toLocaleString()}`);
fs.writeFileSync(path.resolve('backtest/output_v33/triangles_why.json'), JSON.stringify({ baseMean, n: { B: Bs.length, KDJ: kdjB.length } }, null, 2));
