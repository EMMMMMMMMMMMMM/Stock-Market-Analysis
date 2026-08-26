/**
 * 拉取 49 股池 + 2 指数的 15 年后复权日K（2010-01-01 ~ 今）
 * 接口：https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param={code},day,{begin},{end},640,hfq
 * 为什么用后复权：前复权在 15 年跨度上会把高分红股票历史价格调成负数（如中国神华），
 *               且各分段基准不一致；后复权锚定上市价，恒为正且跨段连续。
 * 输出：backtest/data15/{d,idx}_{code}_{name}_日K_后复权.csv
 * 用法：node backtest/fetch_pool15.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const POOL = [
  ['600036', '招商银行'], ['601398', '工商银行'], ['601288', '农业银行'], ['601318', '中国平安'], ['600030', '中信证券'], ['300059', '东方财富'],
  ['600519', '贵州茅台'], ['000858', '五粮液'], ['000568', '泸州老窖'], ['002304', '洋河股份'], ['600887', '伊利股份'], ['603288', '海天味业'],
  ['600276', '恒瑞医药'], ['300760', '迈瑞医疗'], ['000538', '云南白药'], ['002044', '美年健康'],
  ['300750', '宁德时代'], ['002594', '比亚迪'], ['601012', '隆基绿能'], ['600438', '通威股份'],
  ['002415', '海康威视'], ['002230', '科大讯飞'], ['000063', '中兴通讯'], ['002049', '紫光国微'], ['688981', '中芯国际'], ['000725', '京东方A'],
  ['600900', '长江电力'], ['601088', '中国神华'], ['600028', '中国石化'], ['601857', '中国石油'],
  ['601899', '紫金矿业'], ['600362', '江西铜业'], ['603993', '洛阳钼业'],
  ['000333', '美的集团'], ['000651', '格力电器'], ['600690', '海尔智家'], ['600066', '宇通客车'],
  ['600048', '保利发展'], ['600585', '海螺水泥'], ['601668', '中国建筑'],
  ['600009', '上海机场'], ['601021', '春秋航空'], ['002352', '顺丰控股'],
  ['600309', '万华化学'], ['000338', '潍柴动力'], ['600150', '中国船舶'],
  ['601888', '中国中免'], ['300015', '爱尔眼科'], ['601111', '中国国航'],
];
const INDICES = [['sh000001', '上证指数'], ['sh000300', '沪深300']];
const SEGMENTS = [
  ['2010-01-01', '2012-06-30'], ['2012-07-01', '2014-12-31'], ['2015-01-01', '2017-06-30'],
  ['2017-07-01', '2019-12-31'], ['2020-01-01', '2022-06-30'], ['2022-07-01', '2024-12-31'],
  ['2025-01-01', '2026-08-26'],
];
const OUT_DIR = path.resolve('backtest/data15');
const SUFFIX = '_日K_后复权.csv';
const txCode = (code) => (code.startsWith('6') ? 'sh' : 'sz') + code;

async function fetchSeg(tx, begin, end) {
  const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${tx},day,${begin},${end},640,hfq`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const d = json?.data?.[tx];
  return d?.hfqday || d?.qfqday || d?.day || [];
}

async function fetchOne(tx, code, name, prefix) {
  const seen = new Map();
  for (const [b, e] of SEGMENTS) {
    for (const row of await fetchSeg(tx, b, e)) seen.set(row[0], row);
    await new Promise((r) => setTimeout(r, 350));
  }
  const bars = [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]);
  if (bars.length < 1200) throw new Error(`仅 ${bars.length} 根（上市晚或接口异常）`);
  const rows = ['date,open,high,low,close,volume,amount'];
  for (const x of bars) {
    const open = +x[1], close = +x[2], high = +x[3], low = +x[4], vol = Math.round(+x[5] * 100);
    rows.push([x[0], open, high, low, close, vol, Math.round(close * vol)].join(','));
  }
  fs.writeFileSync(path.join(OUT_DIR, `${prefix}_${code}_${name}${SUFFIX}`), rows.join('\n'), 'utf8');
  return { code, name, bars: bars.length, first: bars[0][0], last: bars.at(-1)[0] };
}

fs.mkdirSync(OUT_DIR, { recursive: true });
let ok = 0, fail = 0;
const failed = [];
for (const s of [...POOL.map(([c, n]) => [txCode(c), c, n, 'd']), ...INDICES.map(([t, n]) => [t, t.replace(/^(sh|sz)/, ''), n, 'idx'])]) {
  const [tx, code, name, prefix] = s;
  if (fs.existsSync(path.join(OUT_DIR, `${prefix}_${code}_${name}${SUFFIX}`))) { console.log(`SKIP ${code} ${name}`); continue; }
  let done = false;
  for (let attempt = 1; attempt <= 2 && !done; attempt++) {
    try {
      const r = await fetchOne(tx, code, name, prefix);
      ok++;
      console.log(`OK  ${prefix === 'd' ? '' : 'idx '}${r.code} ${r.name}  ${r.bars}根  ${r.first} ~ ${r.last}`);
      done = true;
    } catch (e) {
      if (attempt === 2) { fail++; failed.push(`${code} ${name}`); console.log(`FAIL ${code} ${name}: ${e.message}`); }
      else await new Promise((r2) => setTimeout(r2, 5000));
    }
  }
}
console.log(`\n完成: 成功 ${ok} 失败 ${fail}`);
if (failed.length) console.log(`失败清单: ${failed.join(', ')}`);
