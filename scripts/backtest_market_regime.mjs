// 市场环境过滤回测：49 股 × 15 年 S 信号，叠加「上证指数环境」与「个股相对指数强弱 RS」两个维度
// 验证：指数趋势状态 / 个股跑赢跑输指数，能否区分 S 信号的误报
// 用法：node scripts/backtest_market_regime.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const DIR = path.resolve(import.meta.dirname, '..', 'backtest', 'data15');

// 加载 CSV（date,open,high,low,close,volume,amount）
const loadCsv = (file) => {
  const lines = fs.readFileSync(path.join(DIR, file), 'utf-8').trim().split('\n').slice(1);
  return lines.map((l) => {
    const [date, open, high, low, close, volume] = l.split(',');
    return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume };
  });
};

const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');

// 第一步：上证指数环境状态（逐日：MA20 上方？MACD 多头？20日动量）
const idx = loadCsv('idx_000001_上证指数_日K_后复权.csv');
const idxCloses = idx.map((i) => i.close);
const { dif: idxDif, dea: idxDea } = macdSeries(idxCloses);
const idxMa20 = new Array(idx.length).fill(null);
let sum = 0;
for (let i = 0; i < idx.length; i++) {
  sum += idxCloses[i];
  if (i >= 20) sum -= idxCloses[i - 20];
  if (i >= 19) idxMa20[i] = sum / 20;
}
const idxState = new Map(); // 日期 → { up20, macdBull, mom20 }
for (let i = 0; i < idx.length; i++) {
  idxState.set(idx[i].date, {
    up20: idxMa20[i] != null ? idxCloses[i] > idxMa20[i] : null,
    macdBull: i >= 33 ? idxDif[i] > idxDea[i] : null,
    mom20: i >= 20 ? idxCloses[i] / idxCloses[i - 20] - 1 : null,
  });
}
console.log(`上证指数 ${idx.length} 根（${idx[0].date} ~ ${idx.at(-1).date}）`);

// 第二步：逐股复现 S 信号（realSignals 同构），叠加指数环境与 RS20
const files = fs.readdirSync(DIR).filter((f) => f.startsWith('d_') && f.endsWith('.csv'));
const rows = [];
for (const f of files) {
  const items = loadCsv(f);
  if (items.length < 100) continue;
  const closes = items.map((i) => i.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items);
  const rsi = rsiSeries(closes);

  for (let i = 34; i < items.length - 10; i++) {
    const srcs = [];
    if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) srcs.push('MACD');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) srcs.push('KDJ');
    const pv = rsi[i - 1], cv = rsi[i];
    if (pv != null && cv != null && cv < 70 && pv >= 70) srcs.push('RSI');
    if (srcs.length === 0) continue;

    const st = idxState.get(items[i].date);
    if (!st || st.up20 == null || st.mom20 == null) continue;
    // RS20：个股20日动量 − 指数20日动量（>0 = 跑赢指数）
    const stockMom20 = closes[i] / closes[i - 20] - 1;
    rows.push({
      kdjOnly: srcs.length === 1 && srcs[0] === 'KDJ',
      multiSrc: srcs.length >= 2,
      idxUp: st.up20,
      idxMacdBull: st.macdBull,
      idxMom20: st.mom20 * 100,
      rs20: (stockMom20 - st.mom20) * 100,
      fwd5: (items[i + 5].close / items[i].close - 1) * 100,
      fwd10: (items[i + 10].close / items[i].close - 1) * 100,
    });
  }
}
console.log(`49 股 S 信号 ${rows.length} 条（对齐指数日期后）`);

const stat = (list, label) => {
  const n = list.length;
  if (n === 0) { console.log(`${label} | 0 | — | — | — | —`); return; }
  const fp = list.filter((r) => r.fwd5 > 0).length;
  const hit = list.filter((r) => r.fwd5 < -1).length;
  const avg5 = list.reduce((a, r) => a + r.fwd5, 0) / n;
  const avg10 = list.reduce((a, r) => a + r.fwd10, 0) / n;
  console.log(`${label} | ${n} | ${(fp / n * 100).toFixed(0)}% | ${(hit / n * 100).toFixed(0)}% | ${avg5.toFixed(2)}% | ${avg10.toFixed(2)}%`);
};

console.log('\n=== 维度一：上证指数环境 × KDJ 单源 S ===');
console.log('分组 | 信号数 | 误报率(5日涨) | 有效率(5日跌>1%) | 平均5日 | 平均10日');
const kdj = rows.filter((r) => r.kdjOnly);
stat(kdj, 'KDJ单源（全部）');
stat(kdj.filter((r) => r.idxUp === true), 'KDJ单源 + 指数MA20上方(多头市)');
stat(kdj.filter((r) => r.idxUp === false), 'KDJ单源 + 指数MA20下方(空头市)');
stat(kdj.filter((r) => r.idxMacdBull === true), 'KDJ单源 + 指数MACD多头');
stat(kdj.filter((r) => r.idxMacdBull === false), 'KDJ单源 + 指数MACD空头');
stat(kdj.filter((r) => r.idxMom20 > 3), 'KDJ单源 + 指数20日涨幅>3%(急涨市)');
stat(kdj.filter((r) => r.idxMom20 < -3), 'KDJ单源 + 指数20日跌幅>3%(急跌市)');

console.log('\n=== 维度二：相对指数强弱 RS20 × KDJ 单源 S ===');
stat(kdj.filter((r) => r.rs20 > 0), 'KDJ单源 + 跑赢指数(RS20>0)');
stat(kdj.filter((r) => r.rs20 <= 0), 'KDJ单源 + 跑输指数(RS20≤0)');
// RS20 四分位（在 KDJ 单源内部排序）
const rsSorted = [...kdj].sort((a, b) => a.rs20 - b.rs20);
const q = Math.floor(rsSorted.length / 4);
const q1 = new Set(rsSorted.slice(0, q));
const q4 = new Set(rsSorted.slice(-q));
stat(kdj.filter((r) => q4.has(r)), 'KDJ单源 + RS20最强25%分位');
stat(kdj.filter((r) => q1.has(r)), 'KDJ单源 + RS20最弱25%分位');
stat(kdj.filter((r) => r.rs20 > 5), 'KDJ单源 + RS20>5%(显著跑赢)');
stat(kdj.filter((r) => r.rs20 < -5), 'KDJ单源 + RS20<-5%(显著跑输)');

console.log('\n=== 组合：指数环境 × 相对强弱（KDJ 单源）===');
stat(kdj.filter((r) => r.idxUp && r.rs20 > 5), 'KDJ单源 + 指数多头 + 显著跑赢');
stat(kdj.filter((r) => !r.idxUp && r.rs20 < -5), 'KDJ单源 + 指数空头 + 显著跑输');
stat(kdj.filter((r) => !r.idxUp && r.idxMacdBull === false && r.rs20 <= 0), 'KDJ单源 + 指数双空头 + 跑输');

console.log('\n=== 对照：多源共振 S × 指数环境 ===');
const multi = rows.filter((r) => r.multiSrc);
stat(multi, '多源共振（全部）');
stat(multi.filter((r) => r.idxUp === false), '多源 + 指数MA20下方');
stat(multi.filter((r) => r.rs20 <= 0), '多源 + 跑输指数');

console.log('\n=== 全部信号基线 ===');
stat(rows, '全部 S');
