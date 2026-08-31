/**
 * 压力位有效性回测（V4.2 P3 · 需求文档 5.3 节）：49 股 × 15 年日K 走前验证证
 * 核心问题：十路压力位来源的强度公式是拍脑袋定的，真实"守住率"到底是多少？
 * 方法（无未来函数）：
 *   每 10 个交易日采样一次，用截至当日的前 320 根日K计算压力位（与前端同口径），
 *   随后 60 个交易日内跟踪每条压力位的首次触及：
 *   - 突破 = 收盘价 > 压力位 × 1.01（压力失效）
 *   - 守住 = 自压力位回落 ≥ 2%（压力有效，先于突破发生）
 *   - 未决 = 60 根内两者皆未发生
 *   触及前的回落不算（价格从未到过压力位）；同一来源同一价位 120 根内冷却去重
 * 输出：分来源守住率 / 平均回落幅度 / 触及耗时，作为强度公式校准依据
 * 用法：node --import ./scripts/register-ts.mjs backtest/res_research15.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { resistanceLevels } from '../app/src/core/resistance.ts';

const DATA_DIR = path.resolve('backtest/data15');
const WINDOW = 320;       // 与前端详情页同口径：320 根日K
const STEP = 10;          // 采样间隔（降低样本相关性）
const FORWARD = 60;       // 触及后最多观察 60 个交易日（约一季度）
const BREAK_K = 1.01;     // 收盘 > 压力 × 1.01 判定突破
const REV_K = 0.02;       // 自压力回落 ≥ 2% 判定守住
const COOLDOWN = 120;     // 同来源同价位去重冷却（约半年）

/** ResLevel 名称 → 来源短名（含变体细分：MA 周期 / 斐波比例 / 前高触次 / 巨量倍数，
 *  与前端 resTagOf 同前缀映射口径，细分用于变体级强度校准） */
const sourceOf = (l) => {
  let m;
  if (l.name.startsWith('整数')) return '整数关口';
  if (l.name.startsWith('前高')) {
    m = l.name.match(/\((\d+)次\)/);
    return m && +m[1] >= 3 ? '前高·多触' : '前高·少触';
  }
  if (l.name.startsWith('未回补')) return '缺口';
  if (l.name.startsWith('MA')) return `均线${l.name.slice(2, l.name.indexOf('压'))}`;
  if (l.name.startsWith('布林')) return '布林上轨';
  if (l.name.startsWith('斐波')) return `斐波${l.name.match(/0\.\d+/)?.[0] ?? ''}`;
  if (l.name.startsWith('下降趋势')) return '趋势线';
  if (l.name.startsWith('巨量')) {
    m = l.name.match(/([\d.]+)倍量/);
    return m && +m[1] >= 3 ? '巨量·3x+' : '巨量·2-3x';
  }
  if (l.name.startsWith('持仓成本')) return '成本线';
  return '密集区';
};

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 6) continue;
    const b = { date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5] };
    if (b.open <= 0 || b.high <= 0 || b.low <= 0 || b.close <= 0) continue;
    bars.push(b);
  }
  return bars;
}

/** 单条压力位的前向评估：返回 null（未触及）或 {outcome, pullback, days} */
function evalLevel(bars, start, level) {
  const v = level.value;
  const end = Math.min(start + FORWARD, bars.length);
  let touched = -1;
  let maxPull = 0;
  for (let j = start; j < end; j++) {
    const b = bars[j];
    if (touched < 0) {
      if (b.high < v) continue;               // 尚未触及
      touched = j;                            // 首次触及（当根即开始判定）
    }
    if (b.close > v * BREAK_K) {
      return { outcome: 'break', pullback: maxPull, days: j - touched + 1 };
    }
    const pull = (v - b.low) / v;
    if (pull > maxPull) maxPull = pull;
    if (pull >= REV_K) {
      return { outcome: 'rev', pullback: maxPull, days: j - touched + 1 };
    }
  }
  if (touched < 0) return null;               // 前向窗口内从未触及
  return { outcome: 'timeout', pullback: maxPull, days: end - touched };
}

// 聚合结构：source → {eval, touched, rev, brk, timeout, pullSum, pullN, daySum}
const stat = new Map();
const bump = (src) => {
  if (!stat.has(src)) stat.set(src, { eval: 0, touched: 0, rev: 0, brk: 0, timeout: 0, pullSum: 0, pullN: 0, daySum: 0 });
  return stat.get(src);
};

const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_后复权\.csv$/.test(f));
let totalEval = 0, totalTouched = 0, totalRev = 0, totalBrk = 0;

files.forEach((file, fi) => {
  const bars = readCsv(file);
  const lastEval = new Map();                 // key → 上次评估的采样索引（冷却去重）
  for (let i = WINDOW; i + FORWARD <= bars.length; i += STEP) {
    const win = bars.slice(i - WINDOW, i);    // 截至前一日的数据 → 无未来函数
    const levels = resistanceLevels(win);
    for (const l of levels) {
      const src = sourceOf(l);
      const key = `${src}|${Math.round(l.value * 200)}`;   // 0.5% 价格桶
      const prev = lastEval.get(key);
      if (prev != null && i - prev < COOLDOWN) continue;
      lastEval.set(key, i);
      const s = bump(src);
      s.eval++; totalEval++;
      const r = evalLevel(bars, i, l);
      if (!r) continue;
      s.touched++; totalTouched++;
      s.pullSum += r.pullback; s.pullN++;
      s.daySum += r.days;
      if (r.outcome === 'rev') { s.rev++; totalRev++; }
      else if (r.outcome === 'break') { s.brk++; totalBrk++; }
      else s.timeout++;
    }
  }
  if ((fi + 1) % 10 === 0) console.error(`  进度 ${fi + 1}/${files.length} 文件…`);
});

const pct = (v) => `${(v * 100).toFixed(1)}%`;
console.log(`\n压力位有效性回测（${files.length} 股 · 样本 ${totalEval} 条 · 触及 ${totalTouched} 次 · 守住 ${totalRev} / 突破 ${totalBrk}）`);
console.log('守住所 = 触及后先回落≥2%；突破 = 先收盘越过+1%；未决 = 60根内无结论\n');
console.log('来源       样本    触及    守住    突破   未决   守住率   平均回落   触及耗时');
const rows = [...stat.entries()].sort((a, b) => {
  const ra = a[1].rev / Math.max(1, a[1].rev + a[1].brk);
  const rb = b[1].rev / Math.max(1, b[1].rev + b[1].brk);
  return rb - ra;
});
for (const [src, s] of rows) {
  const hold = s.rev + s.brk;
  const rr = hold > 0 ? s.rev / hold : 0;
  const avgPull = s.pullN > 0 ? s.pullSum / s.pullN : 0;
  const avgDay = s.pullN > 0 ? s.daySum / s.pullN : 0;
  console.log(
    `${src.padEnd(6)} ${String(s.eval).padStart(6)} ${String(s.touched).padStart(7)} ${String(s.rev).padStart(7)} ${String(s.brk).padStart(7)} ${String(s.timeout).padStart(6)} ${pct(rr).padStart(7)} ${pct(avgPull).padStart(9)} ${avgDay.toFixed(0).padStart(7)}根`,
  );
}
const hold = totalRev + totalBrk;
console.log(`\n总体：守住率 ${pct(totalRev / Math.max(1, hold))} · 触及率 ${pct(totalTouched / Math.max(1, totalEval))}（60根内）`);
