/**
 * 拉取 12 只 ETF（2 宽基 + 10 行业）+ 沪深300 指数的 15 年日K（2010-01-01 ~ 今）
 * 用途：V4.0 行业中性化验证——回答"动量收益来自个股特质还是行业β"
 * 接口：复用 fetch_pool15.mjs 的腾讯 proxy 网关（分段 640 根 + hfq）
 * 注意：
 *   1. ETF 多为 2013 年后上市，前段数据空缺属正常，校验门槛从 ≥1200 根放宽至 ≥400 根
 *   2. 无分红 ETF 腾讯不生成 hfq 数据，fallback 到不复权 day 序列（无除权事件时两者等价），
 *      每个标的实际使用的数据链会打印到日志，便于报告注明
 *   3. 沪深300 指数分段拉取需 ~1200ms 延迟，否则返回空（历史踩坑记录）
 *   4. 半导体/新能源车/酒/光伏 ETF 为 2019~2020 年上市，OOS 段（~2021-07）样本天然偏短
 * 输出：backtest/etf15/{etf,idx}_{code}_{name}_日K_后复权.csv
 * 用法：node backtest/fetch_etf15.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ETFS = [
  ['510300', '沪深300ETF', '宽基'],
  ['510500', '中证500ETF', '宽基'],
  ['512880', '证券ETF', '证券'],
  ['512010', '医药ETF', '医药'],
  ['515030', '新能源车ETF', '新能源车'],
  ['512480', '半导体ETF', '半导体'],
  ['512690', '酒ETF', '酒'],
  ['512800', '银行ETF', '银行'],
  ['512400', '有色ETF', '有色'],
  ['512200', '房地产ETF', '房地产'],
  ['159928', '消费ETF', '消费'],
  ['515790', '光伏ETF', '光伏'],
];
const INDICES = [['sh000300', '沪深300']];
const SEGMENTS = [
  ['2010-01-01', '2012-06-30'], ['2012-07-01', '2014-12-31'], ['2015-01-01', '2017-06-30'],
  ['2017-07-01', '2019-12-31'], ['2020-01-01', '2022-06-30'], ['2022-07-01', '2024-12-31'],
  ['2025-01-01', '2026-08-27'],
];
const OUT_DIR = path.resolve('backtest/etf15');
const SUFFIX = '_日K_后复权.csv';
// ETF 代码前缀：5 开头为沪市（51x/56x/58x），15/16/18 开头为深市
const txCode = (code) => (code.startsWith('5') ? 'sh' : 'sz') + code;
// 指数段间延迟更长，避免腾讯网关返回空
const segDelay = (isIdx) => (isIdx ? 1200 : 350);

async function fetchSeg(tx, begin, end) {
  const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${tx},day,${begin},${end},640,hfq`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const d = json?.data?.[tx];
  if (d?.hfqday) return { rows: d.hfqday, chain: 'hfqday' };
  if (d?.qfqday) return { rows: d.qfqday, chain: 'qfqday' };
  return { rows: d?.day || [], chain: 'day' };
}

async function fetchOne(tx, code, name, prefix, isIdx) {
  const seen = new Map();
  let chain = '';
  for (const [b, e] of SEGMENTS) {
    const r = await fetchSeg(tx, b, e);
    if (r.rows.length) {
      if (!chain) chain = r.chain;
      // 同一标的不同段可能返回不同数据链（无分红 ETF 后期生成 hfq），以先出现的为准去重
      for (const row of r.rows) if (!seen.has(row[0])) seen.set(row[0], row);
    }
    await new Promise((r) => setTimeout(r, segDelay(isIdx)));
  }
  const bars = [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]);
  // ETF 校验放宽：周K 引擎需 64 周预热，400 根日K ≈ 83 周，低于此数无回测意义
  if (bars.length < 400) throw new Error(`仅 ${bars.length} 根（上市晚或接口异常）`);
  const rows = ['date,open,high,low,close,volume,amount'];
  for (const x of bars) {
    const open = +x[1], close = +x[2], high = +x[3], low = +x[4], vol = Math.round(+x[5] * 100);
    rows.push([x[0], open, high, low, close, vol, Math.round(close * vol)].join(','));
  }
  fs.writeFileSync(path.join(OUT_DIR, `${prefix}_${code}_${name}${SUFFIX}`), rows.join('\n'), 'utf8');
  return { code, name, bars: bars.length, first: bars[0][0], last: bars.at(-1)[0], chain };
}

fs.mkdirSync(OUT_DIR, { recursive: true });
let ok = 0, fail = 0;
const failed = [];
const targets = [
  ...ETFS.map(([c, n, g]) => [txCode(c), c, n, 'etf', g, false]),
  ...INDICES.map(([t, n]) => [t, t.replace(/^(sh|sz)/, ''), n, 'idx', '指数', true]),
];
for (const [tx, code, name, prefix, group, isIdx] of targets) {
  if (fs.existsSync(path.join(OUT_DIR, `${prefix}_${code}_${name}${SUFFIX}`))) { console.log(`SKIP ${code} ${name}`); continue; }
  let done = false;
  for (let attempt = 1; attempt <= 2 && !done; attempt++) {
    try {
      const r = await fetchOne(tx, code, name, prefix, isIdx);
      ok++;
      console.log(`OK  [${group}] ${r.code} ${r.name}  ${r.bars}根  ${r.first} ~ ${r.last}  数据链:${r.chain}`);
      done = true;
    } catch (e) {
      if (attempt === 2) { fail++; failed.push(`${code} ${name}`); console.log(`FAIL ${code} ${name}: ${e.message}`); }
      else await new Promise((r2) => setTimeout(r2, 5000));
    }
  }
}
console.log(`\n完成: 成功 ${ok} 失败 ${fail}`);
if (failed.length) console.log(`失败清单: ${failed.join(', ')}`);
