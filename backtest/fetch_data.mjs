/**
 * 拉取 9 只样本股前复权日K（东方财富公开接口，无依赖）
 * 输出 CSV：日期,开,高,低,收,成交量(股),成交额(元) —— 与 bs_backtest_v31.mjs 读取格式一致
 * 用法：node backtest/fetch_data.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const STOCKS = [
  { secid: '1.600519', code: '600519', name: '贵州茅台' },
  { secid: '1.600900', code: '600900', name: '长江电力' },
  { secid: '0.300059', code: '300059', name: '东方财富' },
  { secid: '1.600036', code: '600036', name: '招商银行' },
  { secid: '1.601398', code: '601398', name: '工商银行' },
  { secid: '0.000858', code: '000858', name: '五粮液' },
  { secid: '0.300750', code: '300750', name: '宁德时代' },
  { secid: '1.601318', code: '601318', name: '中国平安' },
  { secid: '1.601288', code: '601288', name: '农业银行' },
];

const BEG = '20230801';   // 多拉暖机余量：研究区间 2023-08 起 3 年
const END = '20260826';
const OUT_DIR = path.resolve('backtest/data');

const URL = (secid) =>
  `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1` +
  `&beg=${BEG}&end=${END}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61`;

async function fetchOne(stock) {
  const res = await fetch(URL(stock.secid), { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const klines = json?.data?.klines || [];
  if (!klines.length) throw new Error('空数据');
  const rows = ['date,open,high,low,close,volume,amount'];
  for (const line of klines) {
    const p = line.split(',');
    // p: 日期,开,收,高,低,量(手),额,振幅,涨跌幅,涨跌额,换手率
    rows.push([p[0], p[1], p[3], p[4], p[2], Math.round(+p[5] * 100), p[6]].join(','));
  }
  const file = path.join(OUT_DIR, `d_${stock.code}_${stock.name}_日K_前复权.csv`);
  fs.writeFileSync(file, rows.join('\n'), 'utf8');
  return { code: stock.code, name: stock.name, bars: klines.length, first: klines[0]?.split(',')[0], last: klines.at(-1)?.split(',')[0] };
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const s of STOCKS) {
  try {
    const r = await fetchOne(s);
    console.log(`OK  ${r.code} ${r.name}  ${r.bars}根  ${r.first} ~ ${r.last}`);
  } catch (e) {
    console.log(`FAIL ${s.code} ${s.name}: ${e.message}`);
  }
}
