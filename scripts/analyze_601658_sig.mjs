// 601658 8-28 卖点信号复盘脚本：拉取东财日K（与前端同源），复现 realSignals 与关键指标状态
// 用法：node scripts/analyze_601658_sig.mjs
const CODE = '601658';
const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.${CODE}&klt=101&fqt=1&lmt=320&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`;

const resp = await fetch(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
const j = await resp.json();
const rows = j.data?.klines ?? [];
if (rows.length === 0) { console.error('K线数据为空'); process.exit(1); }
const items = rows.map((r) => {
  const [date, open, close, high, low, volume] = r.split(',');
  return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume };
});

const { realSignals, macdSeries, kdjSeries, rsiSeries, MA, atrSeries } = await import('../app/src/core/indicators.ts');

const closes = items.map((i) => i.close);
const { dif, dea } = macdSeries(closes);
const { k, d } = kdjSeries(items);
const rsi = rsiSeries(closes);
const ma5 = MA(closes, 5), ma10 = MA(closes, 10), ma20 = MA(closes, 20), ma60 = MA(closes, 60);

const idxOf = (date) => items.findIndex((i) => i.date === date);
const sigs = realSignals(items);
const sigRecent = sigs.filter((s) => s.date >= '2026-08-01');

console.log('=== 8月以来的日K信号 ===');
for (const s of sigRecent) console.log(`${s.date}  ${s.type}  ${s.reason}  | ${s.detail}`);

const t = '2026-08-28';
const i = idxOf(t);
console.log(`\n=== 8-28 前后逐日指标明细（i=${i}）===`);
console.log('日期        开盘   收盘   最高   最低   涨跌%     DIF      DEA     K      D     RSI    MA5     MA10    MA20    MA60');
for (let x = i - 6; x <= Math.min(items.length - 1, i + 5); x++) {
  const it = items[x];
  const chg = ((it.close - items[x - 1].close) / items[x - 1].close * 100).toFixed(2).padStart(6);
  const f = (v, w = 8, p = 2) => (v == null ? '-'.padStart(w) : v.toFixed(p).padStart(w));
  console.log(`${it.date} ${it.open.toFixed(2).padStart(6)} ${it.close.toFixed(2).padStart(7)} ${it.high.toFixed(2).padStart(7)} ${it.low.toFixed(2).padStart(7)} ${chg} ${f(dif[x], 9, 3)} ${f(dea[x], 9, 3)} ${f(k[x], 7, 1)} ${f(d[x], 7, 1)} ${f(rsi[x], 7, 1)} ${f(ma5[x])} ${f(ma10[x])} ${f(ma20[x])} ${f(ma60[x])}`);
}

console.log('\n=== 8-28 信号触发源判定 ===');
console.log(`MACD死叉: 前日DIF>=DEA? ${dif[i - 1] >= dea[i - 1]}，当日DIF<DEA? ${dif[i] < dea[i]}`);
console.log(`KDJ高位死叉: 前K=${k[i - 1].toFixed(1)} (>65?) ${k[i - 1] > 65}，K下穿D? ${k[i] < d[i] && k[i - 1] >= d[i - 1]}`);
console.log(`RSI超买回落: 前RSI=${rsi[i - 1]?.toFixed(1)} (>=70?) ${rsi[i - 1] >= 70} → 当日 ${rsi[i]?.toFixed(1)}`);

const atr = atrSeries(items, 14);
console.log('\n=== 趋势与波动背景（8-28）===');
console.log(`MA5=${ma5[i]?.toFixed(3)} MA10=${ma10[i]?.toFixed(3)} MA20=${ma20[i]?.toFixed(3)} MA60=${ma60[i]?.toFixed(3)}`);
console.log(`多头排列(MA5>MA10>MA20): ${ma5[i] > ma10[i] && ma10[i] > ma20[i]}`);
console.log(`价格在MA20上方: ${items[i].close > ma20[i]}`);
console.log(`价格在MA60上方: ${items[i].close > ma60[i]}`);
console.log(`ATR14=${atr[i]?.toFixed(3)} ATR/close=${(atr[i] / items[i].close * 100).toFixed(2)}%`);
const vol5 = items.slice(i - 5, i).reduce((a, b) => a + b.volume, 0) / 5;
console.log(`8-28量/5日均量 = ${(items[i].volume / vol5).toFixed(2)}`);

console.log('\n=== 信号后走势（误报代价）===');
for (let x = i; x <= Math.min(items.length - 1, i + 6); x++) {
  const it = items[x];
  const chg = ((it.close - items[x - 1].close) / items[x - 1].close * 100).toFixed(2);
  console.log(`${it.date}  收 ${it.close.toFixed(2)}  ${chg}%`);
}
const maxAfter = Math.max(...items.slice(i + 1).map((it) => it.high));
console.log(`信号日收盘 ${items[i].close.toFixed(2)}，其后最高 ${maxAfter.toFixed(2)}（+${((maxAfter - items[i].close) / items[i].close * 100).toFixed(2)}%）`);
