// 601658 卖点误报过滤条件回测：拉长历史日K，统计各过滤条件下 S 信号的精度与代价
// 用法：node scripts/backtest_s_filters_601658.mjs
const CODE = process.argv[2] || '601658';
const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.${CODE}&klt=101&fqt=1&lmt=1500&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`;

const resp = await fetch(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
const j = await resp.json();
const rows = j.data?.klines ?? [];
const items = rows.map((r) => {
  const [date, open, close, high, low, volume] = r.split(',');
  return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume };
});
console.log(`${CODE} 日K共 ${items.length} 根（${items[0].date} ~ ${items.at(-1).date}）`);

const { macdSeries, kdjSeries, rsiSeries, MA } = await import('../app/src/core/indicators.ts');
const closes = items.map((i) => i.close);
const { dif, dea } = macdSeries(closes);
const { k, d } = kdjSeries(items);
const rsi = rsiSeries(closes);
const ma5 = MA(closes, 5), ma10 = MA(closes, 10), ma20 = MA(closes, 20), ma60 = MA(closes, 60);

// 复刻 realSignals 的触发逻辑（逐根收集原始信号，不做冷却合并，便于统计）
const raw = [];
for (let i = 34; i < items.length; i++) {
  const s = [], sSrc = [];
  if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) { s.push('MACD'); sSrc.push('MACD'); }
  if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) { s.push('KDJ'); sSrc.push('KDJ'); }
  const pv = rsi[i - 1], cv = rsi[i];
  if (pv != null && cv != null && cv < 70 && pv >= 70) { s.push('RSI'); sSrc.push('RSI'); }
  if (s.length > 0) raw.push({ i, date: items[i].date, srcs: sSrc });
}
const sigS = raw.filter((r) => true); // 全部原始 S 触发（多源合并同根算一条）

// 上下文特征
const feat = (r) => {
  const i = r.i;
  const vol5 = items.slice(i - 5, i).reduce((a, b) => a + b.volume, 0) / 5;
  return {
    maBull: ma5[i] > ma10[i] && ma10[i] > ma20[i],
    above20: items[i].close > ma20[i],
    above60: items[i].close > ma60[i],
    macdBull: dif[i] > dea[i],
    shrinkVol: items[i].volume < vol5 * 0.8,
    kdjOnly: r.srcs.length === 1 && r.srcs[0] === 'KDJ',
    rsiBelow60: rsi[i] != null && rsi[i] < 60,
  };
};

// 前向收益：信号日收盘 → N 日后收盘
const fwd = (i, n) => (i + n < items.length ? (items[i + n].close / items[i].close - 1) * 100 : null);
// 误报口径：S 信号后 5 日收益 > 0 视为误报（卖了之后还在涨）
const stat = (list) => {
  const valid = list.map((r) => ({ r, f5: fwd(r.i, 5), f3: fwd(r.i, 3) })).filter((x) => x.f5 != null);
  if (valid.length === 0) return { n: 0, fp: '—', avg5: '—', maxCost: '—' };
  const fp = valid.filter((x) => x.f5 > 0).length;
  const avg5 = valid.reduce((a, x) => a + x.f5, 0) / valid.length;
  const maxCost = Math.max(...valid.map((x) => x.f5));
  return { n: valid.length, fp: `${fp}/${valid.length} = ${(fp / valid.length * 100).toFixed(0)}%`, avg5: `+${avg5.toFixed(2)}%`, maxCost: `+${maxCost.toFixed(2)}%` };
};

console.log(`\n原始 S 信号共 ${sigS.length} 条（含多源同根合并）`);

const groups = [
  ['全部 S 信号', sigS],
  ['KDJ 单源', sigS.filter((r) => feat(r).kdjOnly)],
  ['KDJ单源 + 均线多头排列', sigS.filter((r) => feat(r).kdjOnly && feat(r).maBull)],
  ['KDJ单源 + 缩量(<0.8×5日均量)', sigS.filter((r) => feat(r).kdjOnly && feat(r).shrinkVol)],
  ['KDJ单源 + MACD仍多头', sigS.filter((r) => feat(r).kdjOnly && feat(r).macdBull)],
  ['KDJ单源 + 均线多头 + 缩量', sigS.filter((r) => feat(r).kdjOnly && feat(r).maBull && feat(r).shrinkVol)],
  ['KDJ单源 + 多头 + 缩量 + MACD多头', sigS.filter((r) => { const f = feat(r); return f.kdjOnly && f.maBull && f.shrinkVol && f.macdBull; })],
];
console.log('\n过滤条件 | 信号数 | 5日后仍上涨(误报率) | 平均5日收益 | 最大踏空');
for (const [name, list] of groups) {
  const s = stat(list);
  console.log(`${name} | ${s.n} | ${s.fp} | ${s.avg5} | ${s.maxCost}`);
}

// 8-28 这条信号会被哪些过滤器拦截
console.log('\n=== 8-28 信号会被哪些条件拦截 ===');
const t = sigS.find((r) => r.date === '2026-08-28');
if (t) {
  const f = feat(t);
  console.log(`触发源: ${t.srcs.join('+')}`);
  console.log(`均线多头排列: ${f.maBull} → 拦截`);
  console.log(`缩量(<0.8×): ${f.shrinkVol} → 拦截`);
  console.log(`MACD仍多头: ${f.macdBull} → 拦截`);
  console.log(`RSI<60(未超买): ${f.rsiBelow60}`);
  console.log(`价格在MA20上方: ${f.above20} / MA60上方: ${f.above60}`);
}
