// 大样本卖点误报过滤回测：51 股 × 15 年日K（backtest/data15 后复权 CSV）
// 统计各上下文过滤条件下 S 信号（realSignals 同构触发逻辑）的误报率/有效率/平均前向收益
// 用法：node scripts/backtest_s_filters_pool.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const { macdSeries, kdjSeries, rsiSeries, MA } = await import('../app/src/core/indicators.ts');

const DIR = path.resolve(import.meta.dirname, '..', 'backtest', 'data15');
const files = fs.readdirSync(DIR).filter((f) => f.startsWith('d_') && f.endsWith('.csv'));

const rows = []; // { kdjOnly, maBull, shrinkVol, macdBull, ma20Up, above60, fwd3, fwd5, fwd10 }
for (const f of files) {
  const lines = fs.readFileSync(path.join(DIR, f), 'utf-8').trim().split('\n').slice(1);
  const items = lines.map((l) => {
    const [date, open, high, low, close, volume] = l.split(',');
    return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume };
  });
  if (items.length < 100) continue;
  const closes = items.map((i) => i.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items);
  const rsi = rsiSeries(closes);
  const ma5 = MA(closes, 5), ma10 = MA(closes, 10), ma20 = MA(closes, 20), ma60 = MA(closes, 60);

  for (let i = 34; i < items.length - 10; i++) {
    // S 触发源（与 realSignals 同构）
    const s = [];
    if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) s.push('MACD');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) s.push('KDJ');
    const pv = rsi[i - 1], cv = rsi[i];
    if (pv != null && cv != null && cv < 70 && pv >= 70) s.push('RSI');
    if (s.length === 0) continue;
    const vol5 = items.slice(i - 5, i).reduce((a, b) => a + b.volume, 0) / 5;
    rows.push({
      kdjOnly: s.length === 1 && s[0] === 'KDJ',
      maBull: ma5[i] > ma10[i] && ma10[i] > ma20[i],
      shrinkVol: items[i].volume < vol5 * 0.8,
      macdBull: dif[i] > dea[i],
      ma20Up: ma20[i] > ma20[i - 3],
      above60: items[i].close > ma60[i],
      multiSrc: s.length >= 2,
      srcs: s.join('+'),
      fwd3: (items[i + 3].close / items[i].close - 1) * 100,
      fwd5: (items[i + 5].close / items[i].close - 1) * 100,
      fwd10: (items[i + 10].close / items[i].close - 1) * 100,
    });
  }
}

console.log(`样本：${files.length} 股，S 信号共 ${rows.length} 条（realSignals 同构触发，未含冷却）`);

const stat = (list) => {
  const n = list.length;
  if (n === 0) return { n: 0, fp: '—', hit: '—', avg5: '—', med5: '—' };
  const fp = list.filter((r) => r.fwd5 > 0).length;
  const hit = list.filter((r) => r.fwd5 < -1).length; // 5 日跌超 1% 视为有效卖点
  const sorted = [...list].map((r) => r.fwd5).sort((a, b) => a - b);
  const med = sorted[Math.floor(n / 2)];
  return {
    n,
    fp: `${(fp / n * 100).toFixed(0)}%`,
    hit: `${(hit / n * 100).toFixed(0)}%`,
    avg5: `${(list.reduce((a, r) => a + r.fwd5, 0) / n).toFixed(2)}%`,
    med5: `${med.toFixed(2)}%`,
  };
};

const groups = [
  ['全部 S 信号（基线）', () => true],
  ['多源共振（≥2 源）', (r) => r.multiSrc],
  ['KDJ 单源（全部）', (r) => r.kdjOnly],
  ['KDJ单源 + 均线多头', (r) => r.kdjOnly && r.maBull],
  ['KDJ单源 + 缩量回调', (r) => r.kdjOnly && r.shrinkVol],
  ['KDJ单源 + MACD仍多头', (r) => r.kdjOnly && r.macdBull],
  ['KDJ单源 + MA20仍上行', (r) => r.kdjOnly && r.ma20Up],
  ['KDJ单源 + 均线多头 + MA20上行', (r) => r.kdjOnly && r.maBull && r.ma20Up],
  ['KDJ单源 + 多头 + 缩量 + MACD多头（8-28场景）', (r) => r.kdjOnly && r.maBull && r.shrinkVol && r.macdBull],
];
console.log('\n过滤条件 | 信号数 | 误报率(5日后仍涨) | 有效率(5日跌>1%) | 平均5日收益 | 中位5日收益');
for (const [name, fn] of groups) {
  const s = stat(rows.filter(fn));
  console.log(`${name} | ${s.n} | ${s.fp} | ${s.hit} | ${s.avg5} | ${s.med5}`);
}

// 被拦截信号中真卖点的比例（拦截代价）：被过滤掉的信号里有多少是"有效卖点"
const blocked = rows.filter((r) => r.kdjOnly && r.maBull && r.shrinkVol && r.macdBull);
const kept = rows.filter((r) => !(r.kdjOnly && r.maBull && r.shrinkVol && r.macdBull));
console.log(`\n组合过滤器拦截 ${blocked.length} 条，其中 5 日跌>1%（真卖点）仅 ${(blocked.filter((r) => r.fwd5 < -1).length / blocked.length * 100).toFixed(0)}%`);
console.log(`拦截信号的平均 5 日收益：${(blocked.reduce((a, r) => a + r.fwd5, 0) / blocked.length).toFixed(2)}%（负=卖出正确，正=踏空）`);
console.log(`保留信号 ${kept.length} 条，误报率 ${((kept.filter((r) => r.fwd5 > 0).length) / kept.length * 100).toFixed(0)}%`);
