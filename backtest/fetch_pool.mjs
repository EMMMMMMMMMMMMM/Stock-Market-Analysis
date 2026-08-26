/**
 * 拉取 50 只股票池 + 2 只指数的前复权日K（东方财富公开接口，与 fetch_data.mjs 同格式）
 * 股票命名 d_{code}_{name}_日K_前复权.csv（与现有 9 只兼容）
 * 指数命名 idx_{code}_{name}_日K_前复权.csv（不匹配股票池正则，供市场状态因子使用）
 * 用法：node backtest/fetch_pool.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const POOL = [
  // 金融
  { secid: '1.600036', code: '600036', name: '招商银行' },
  { secid: '1.601398', code: '601398', name: '工商银行' },
  { secid: '1.601288', code: '601288', name: '农业银行' },
  { secid: '1.601318', code: '601318', name: '中国平安' },
  { secid: '1.600030', code: '600030', name: '中信证券' },
  { secid: '0.300059', code: '300059', name: '东方财富' },
  // 白酒食品
  { secid: '1.600519', code: '600519', name: '贵州茅台' },
  { secid: '0.000858', code: '000858', name: '五粮液' },
  { secid: '0.000568', code: '000568', name: '泸州老窖' },
  { secid: '0.002304', code: '002304', name: '洋河股份' },
  { secid: '1.600887', code: '600887', name: '伊利股份' },
  { secid: '1.603288', code: '603288', name: '海天味业' },
  // 医药
  { secid: '1.600276', code: '600276', name: '恒瑞医药' },
  { secid: '0.300760', code: '300760', name: '迈瑞医疗' },
  { secid: '0.000538', code: '000538', name: '云南白药' },
  { secid: '0.002044', code: '002044', name: '美年健康' },
  // 新能源
  { secid: '0.300750', code: '300750', name: '宁德时代' },
  { secid: '0.002594', code: '002594', name: '比亚迪' },
  { secid: '1.601012', code: '601012', name: '隆基绿能' },
  { secid: '1.600438', code: '600438', name: '通威股份' },
  // 科技
  { secid: '0.002415', code: '002415', name: '海康威视' },
  { secid: '0.002230', code: '002230', name: '科大讯飞' },
  { secid: '0.000063', code: '000063', name: '中兴通讯' },
  { secid: '0.002049', code: '002049', name: '紫光国微' },
  { secid: '1.688981', code: '688981', name: '中芯国际' },
  { secid: '0.000725', code: '000725', name: '京东方A' },
  // 能源公用
  { secid: '1.600900', code: '600900', name: '长江电力' },
  { secid: '1.601088', code: '601088', name: '中国神华' },
  { secid: '1.600028', code: '600028', name: '中国石化' },
  { secid: '1.601857', code: '601857', name: '中国石油' },
  // 有色
  { secid: '1.601899', code: '601899', name: '紫金矿业' },
  { secid: '1.600362', code: '600362', name: '江西铜业' },
  { secid: '1.603993', code: '603993', name: '洛阳钼业' },
  // 家电汽车
  { secid: '0.000333', code: '000333', name: '美的集团' },
  { secid: '0.000651', code: '000651', name: '格力电器' },
  { secid: '1.600690', code: '600690', name: '海尔智家' },
  { secid: '1.600066', code: '600066', name: '宇通客车' },
  // 地产建材
  { secid: '1.600048', code: '600048', name: '保利发展' },
  { secid: '1.600585', code: '600585', name: '海螺水泥' },
  { secid: '1.601668', code: '601668', name: '中国建筑' },
  // 交运物流
  { secid: '1.600009', code: '600009', name: '上海机场' },
  { secid: '1.601021', code: '601021', name: '春秋航空' },
  { secid: '0.002352', code: '002352', name: '顺丰控股' },
  // 化工机械
  { secid: '1.600309', code: '600309', name: '万华化学' },
  { secid: '0.000338', code: '000338', name: '潍柴动力' },
  { secid: '1.600150', code: '600150', name: '中国船舶' },
  // 消费零售
  { secid: '1.601888', code: '601888', name: '中国中免' },
  { secid: '0.300015', code: '300015', name: '爱尔眼科' },
  { secid: '1.601111', code: '601111', name: '中国国航' },
];

const INDICES = [
  { secid: '1.000001', code: '000001', name: '上证指数' },
  { secid: '1.000300', code: '000300', name: '沪深300' },
];

const BEG = '20210801';
const END = '20260826';
const OUT_DIR = path.resolve('backtest/data');

const URL = (secid) =>
  `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1` +
  `&beg=${BEG}&end=${END}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61`;

async function fetchOne(item, prefix) {
  const res = await fetch(URL(item.secid), { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const klines = json?.data?.klines || [];
  if (!klines.length) throw new Error('空数据');
  const rows = ['date,open,high,low,close,volume,amount'];
  for (const line of klines) {
    const p = line.split(',');
    rows.push([p[0], p[1], p[3], p[4], p[2], Math.round(+p[5] * 100), p[6]].join(','));
  }
  const file = path.join(OUT_DIR, `${prefix}_${item.code}_${item.name}_日K_前复权.csv`);
  fs.writeFileSync(file, rows.join('\n'), 'utf8');
  return { code: item.code, name: item.name, bars: klines.length, first: klines[0]?.split(',')[0], last: klines.at(-1)?.split(',')[0] };
}

fs.mkdirSync(OUT_DIR, { recursive: true });
let ok = 0, fail = 0;
for (const s of POOL) {
  const exist = path.join(OUT_DIR, `d_${s.code}_${s.name}_日K_前复权.csv`);
  if (fs.existsSync(exist)) { console.log(`SKIP ${s.code} ${s.name}（已存在）`); continue; }
  let done = false;
  for (let attempt = 1; attempt <= 3 && !done; attempt++) {
    try {
      const r = await fetchOne(s, 'd');
      ok++;
      console.log(`OK  ${r.code} ${r.name}  ${r.bars}根  ${r.first} ~ ${r.last}`);
      done = true;
    } catch (e) {
      if (attempt === 3) { fail++; console.log(`FAIL ${s.code} ${s.name}: ${e.message}`); }
      else await new Promise((r2) => setTimeout(r2, 2000 * attempt));
    }
  }
  await new Promise((r) => setTimeout(r, 400));
}
for (const s of INDICES) {
  const exist = path.join(OUT_DIR, `idx_${s.code}_${s.name}_日K_前复权.csv`);
  if (fs.existsSync(exist)) { console.log(`SKIP idx ${s.code} ${s.name}（已存在）`); continue; }
  try {
    const r = await fetchOne(s, 'idx');
    console.log(`OK  idx ${r.code} ${r.name}  ${r.bars}根  ${r.first} ~ ${r.last}`);
  } catch (e) {
    console.log(`FAIL idx ${s.code} ${s.name}: ${e.message}`);
  }
  await new Promise((r) => setTimeout(r, 400));
}
console.log(`\n完成: 新增 ${ok} 失败 ${fail}`);
