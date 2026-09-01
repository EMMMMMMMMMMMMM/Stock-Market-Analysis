/**
 * 日K 三角归因补充：环境条件基线（2026-09-01，接 research_triangles_why.mjs）
 *
 * 问题：why 脚本的净贡献对照的是"全体股日"全局基线，但趋势环境本身决定收益漂移
 * （上涨环境的股日天然正收益），全局基线会把环境效应混入信号效应。
 *
 * 修正：每个环境桶内单独计算基线（该环境全部股日），净贡献 = 信号日均值 − 同环境基线。
 * 这是归因的正确口径：回答"同样的环境里，出信号的日子是否比没出信号的日子更好"。
 *
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_triangles_cond.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { realSignals } from '../app/src/core/indicators.ts';

const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;
const N_FWD = 5;

function ema(vals, n) { const k = 2 / (n + 1), out = []; let prev = vals[0]; for (let i = 0; i < vals.length; i++) { prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k); out.push(prev); } return out; }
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

/** 一次遍历收集：B 信号日期集合 + 各环境桶的全部股日前向收益与信号日前向收益 + 各指标触发日 */
const sig = { trendUp: [], highFall: [], rebound: [], knife: [] }; // B 信号日（四环境桶）
const all = { trendUp: [], highFall: [], rebound: [], knife: [] }; // 全部股日（四环境桶）
const sigDates = new Set();
const rsiDays = [], kdjDays = [], macdDays = [];
const globalAll = [];

for (const f of files) {
  const bars = readCsv(f);
  if (bars.length < 80) continue;
  const pts = realSignals(bars.map((b) => ({ ...b })));
  const dateIdx = new Map(bars.map((b, i) => [b.date, i]));
  for (const p of pts) if (p.type === 'B') {
    const i = dateIdx.get(p.date);
    if (i == null || i + N_FWD >= bars.length) continue;
    const fwd = bars[i + N_FWD].close / bars[i].close - 1;
    sigDates.add(f + '|' + p.date);
    if (p.reason.includes('RSI')) rsiDays.push(fwd);
    if (p.reason.includes('KDJ')) kdjDays.push(fwd);
    if (p.reason.includes('MACD')) macdDays.push(fwd);
  }
  const closes = bars.map((b) => b.close);
  const ma60 = sma(closes, 60);
  for (let i = 65; i + N_FWD < bars.length; i++) {
    const fwd = bars[i + N_FWD].close / bars[i].close - 1;
    const key = f + '|' + bars[i].date;
    const above = bars[i].close > ma60[i];
    const up = ma60[i] > ma60[i - 5];
    const bucket = above && up ? 'trendUp' : above && !up ? 'highFall' : !above && up ? 'rebound' : 'knife';
    all[bucket].push(fwd);
    globalAll.push(fwd);
    if (sigDates.has(key)) sig[bucket].push(fwd);
  }
}

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const win = (a) => (a.length ? a.filter((x) => x > 0).length / a.length : null);
const fmt = (v) => (v == null ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%');

console.log('=== 环境条件基线下的净贡献（B 信号 5 日） ===');
console.log('口径：净贡献 = 该环境信号日均值 − 该环境全部股日均值（同环境对照，剔除环境漂移）\n');
for (const [key, label] of [['trendUp', '顺势  价>MA60 且 MA60↑'], ['highFall', '高位回落 价>MA60 但 MA60↓'], ['rebound', '低位反弹 价<MA60 但 MA60↑'], ['knife', '接刀区  价<MA60 且 MA60↓']]) {
  const sm = mean(sig[key]), am = mean(all[key]);
  const sw = win(sig[key]), aw = win(all[key]);
  const edge = sm != null && am != null ? sm - am : null;
  const wgap = sw != null && aw != null ? sw - aw : null;
  console.log(`  ${label}:`);
  console.log(`      环境基线 ${fmt(am)}（胜率 ${(aw * 100).toFixed(1)}% · n=${all[key].length.toLocaleString()}）`);
  console.log(`      B 信号 ${fmt(sm)}（胜率 ${(sw * 100).toFixed(1)}% · n=${sig[key].length.toLocaleString()}）→ 条件净贡献 ${fmt(edge)} · 胜率差 ${(wgap * 100).toFixed(1)}pp`);
}

console.log('\n=== 触发指标的条件净贡献（对照全局基线，验证"信息含量稀释"） ===');
const gm = mean(globalAll);
const gw = win(globalAll);
for (const [label, dates] of [['RSI 超卖回升', rsiDays], ['KDJ 低位金叉', kdjDays], ['MACD 金叉', macdDays]]) {
  const m = mean(dates), w = win(dates);
  console.log(`  ${label}: n=${dates.length.toLocaleString()} · 胜率 ${(w * 100).toFixed(1)}% · 期望 ${fmt(m)} · 全局净贡献 ${fmt(m - gm)}（触发频率 = 每 ${(globalAll.length / dates.length).toFixed(0)} 股日一次）`);
}
console.log(`\n全局基线: ${fmt(gm)}（胜率 ${(gw * 100).toFixed(1)}%）· n=${globalAll.length.toLocaleString()}`);
