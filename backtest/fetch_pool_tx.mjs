/**
 * 腾讯行情接口备选源：拉取东财限流失败股票的前复权日K + 指数日K
 * 接口：https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={code},day,{begin},{end},640,qfq
 * 数据格式 [日期,开,收,高,低,量(手)] → 转 CSV：date,open,high,low,close,volume(股),amount(近似)
 * 单次上限 640 根，按 3 段拉取 2021-08 ~ 2026-08
 * 用法：node backtest/fetch_pool_tx.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const TARGETS = [
  { code: '002049', name: '紫光国微' },
  { code: '688981', name: '中芯国际' },
  { code: '000725', name: '京东方A' },
  { code: '601088', name: '中国神华' },
  { code: '600028', name: '中国石化' },
  { code: '601857', name: '中国石油' },
  { code: '601899', name: '紫金矿业' },
  { code: '600362', name: '江西铜业' },
  { code: '603993', name: '洛阳钼业' },
  { code: '000333', name: '美的集团' },
  { code: '000651', name: '格力电器' },
  { code: '600690', name: '海尔智家' },
  { code: '600066', name: '宇通客车' },
  { code: '600048', name: '保利发展' },
  { code: '600585', name: '海螺水泥' },
  { code: '601668', name: '中国建筑' },
  { code: '600009', name: '上海机场' },
  { code: '601021', name: '春秋航空' },
  { code: '002352', name: '顺丰控股' },
  { code: '600309', name: '万华化学' },
  { code: '000338', name: '潍柴动力' },
  { code: '600150', name: '中国船舶' },
  { code: '601888', name: '中国中免' },
  { code: '300015', name: '爱尔眼科' },
  { code: '601111', name: '中国国航' },
];
const INDICES = [
  // 注意：指数必须带市场前缀 sh，否则 sz000001 会被解析成平安银行（曾导致上证指数文件被污染）
  { code: '000001', name: '上证指数', tx: 'sh000001' },
  { code: '000300', name: '沪深300', tx: 'sh000300' },
];
const SEGMENTS = [['2021-08-01', '2023-04-30'], ['2023-05-01', '2024-12-31'], ['2025-01-01', '2026-08-26']];
const OUT_DIR = path.resolve('backtest/data');

const txCode = (code) => (code.startsWith('6') ? 'sh' : 'sz') + code;

async function fetchSeg(tx, begin, end) {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tx},day,${begin},${end},640,qfq`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const d = json?.data?.[tx];
  return d?.qfqday || d?.day || [];
}

async function fetchOne(item, prefix) {
  const tx = item.tx || txCode(item.code);
  const seen = new Map();
  for (const [b, e] of SEGMENTS) {
    for (const row of await fetchSeg(tx, b, e)) seen.set(row[0], row);
    await new Promise((r) => setTimeout(r, 300));
  }
  const bars = [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]);
  if (bars.length < 1000) throw new Error(`仅 ${bars.length} 根`);
  const rows = ['date,open,high,low,close,volume,amount'];
  for (const x of bars) {
    // x: [日期, 开, 收, 高, 低, 量(手)]
    const open = +x[1], close = +x[2], high = +x[3], low = +x[4], vol = Math.round(+x[5] * 100);
    rows.push([x[0], open, high, low, close, vol, Math.round(close * vol)].join(','));
  }
  const file = path.join(OUT_DIR, `${prefix}_${item.code}_${item.name}_日K_前复权.csv`);
  fs.writeFileSync(file, rows.join('\n'), 'utf8');
  return { code: item.code, name: item.name, bars: bars.length, first: bars[0][0], last: bars.at(-1)[0] };
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const s of TARGETS) {
  const exist = path.join(OUT_DIR, `d_${s.code}_${s.name}_日K_前复权.csv`);
  if (fs.existsSync(exist)) { console.log(`SKIP ${s.code} ${s.name}`); continue; }
  let done = false;
  for (let attempt = 1; attempt <= 3 && !done; attempt++) {
    try {
      const r = await fetchOne(s, 'd');
      console.log(`OK  ${r.code} ${r.name}  ${r.bars}根  ${r.first} ~ ${r.last}`);
      done = true;
    } catch (e) {
      if (attempt === 3) console.log(`FAIL ${s.code} ${s.name}: ${e.message}`);
      else await new Promise((r2) => setTimeout(r2, 3000));
    }
  }
}
for (const s of INDICES) {
  const exist = path.join(OUT_DIR, `idx_${s.code}_${s.name}_日K_前复权.csv`);
  if (fs.existsSync(exist)) { console.log(`SKIP idx ${s.code} ${s.name}`); continue; }
  try {
    const r = await fetchOne(s, 'idx');
    console.log(`OK  idx ${r.code} ${r.name}  ${r.bars}根  ${r.first} ~ ${r.last}`);
  } catch (e) {
    console.log(`FAIL idx ${s.code} ${s.name}: ${e.message}`);
  }
}
console.log('done');
