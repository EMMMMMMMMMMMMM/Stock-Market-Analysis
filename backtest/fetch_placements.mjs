/**
 * 拉取 49 股池的除权除息完整记录（新浪财经 vISSUE_ShareBonus 页，GBK）
 * 页面含两张表：
 *   分红表行：公告日|送(10)|转(10)|派(10)|进度|除权除息日|股权登记日|...
 *   配股表行：公告日|配股比例(10)|配股价|预计募资|除权日|股权登记日|缴款起|缴款止|上市日
 * 区分：分红行 tds[4]=进度文字；配股行 tds[4]=日期（除权日）
 * 背景：东财 RPT_SHAREBONUS_DET 漏记特别分红/中期分红（茅台 2022-12/2023-12 特别分红均缺失），
 *      新浪表经逐日比对为东财超集，故以新浪为主源、东财补充合并。
 * 输出：backtest/data15div/{code}_{name}_sina.json  {dividends:[{date,d,s,z}], placements:[{date,ratio,price}]}
 * 用法：node backtest/fetch_placements.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const DIR15 = path.resolve('backtest/data15');
const DIV_DIR = path.resolve('backtest/data15div');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);

fs.mkdirSync(DIV_DIR, { recursive: true });
const files = fs.readdirSync(DIR15).filter((f) => /^d_\d{6}_.*_日K_后复权\.csv$/.test(f));
console.log(`开始：${files.length} 只股票（新浪 分红+配股）`);
for (const f of files) {
  const m = f.match(/^d_(\d{6})_(.+)_日K_/);
  const [, code, name] = m;
  const outFile = path.join(DIV_DIR, `${code}_${name}_sina.json`);
  if (fs.existsSync(outFile)) { console.log(`SKIP ${code} ${name}`); continue; }
  let rows = null;
  for (let a = 1; a <= 4; a++) {
    try {
      const res = await fetch(`https://vip.stock.finance.sina.com.cn/corp/go.php/vISSUE_ShareBonus/stockid/${code}.phtml`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = new TextDecoder('gbk').decode(await res.arrayBuffer());
      rows = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || [];
      break;
    } catch (e) {
      if (a === 4) { console.log(`FAIL ${code} ${name}: ${e.message}`); }
      else await sleep(2000 * a);
    }
  }
  if (rows == null) continue;
  const dividends = [], placements = [];
  for (const r of rows) {
    const tds = (r.match(/<td[^>]*>[\s\S]*?<\/td>/g) || []).map(strip);
    if (tds.length < 6 || !isDate(tds[0])) continue;
    // 分红行：tds[4]=进度（非日期），tds[5]=除权除息日，仅取已实施
    if (!isDate(tds[4]) && isDate(tds[5]) && (+tds[1] > 0 || +tds[2] > 0 || +tds[3] > 0)) {
      dividends.push({ date: tds[5], d: +tds[3] || 0, s: +tds[1] || 0, z: +tds[2] || 0 });
    }
    // 配股行：tds[4]=除权日（日期）
    if (isDate(tds[4]) && +tds[1] > 0 && +tds[2] > 0) {
      placements.push({ date: tds[4], ratio: +tds[1], price: +tds[2] });
    }
  }
  fs.writeFileSync(outFile, JSON.stringify({ dividends, placements }, null, 1), 'utf8');
  const pg = placements.filter((p) => p.date >= '2010-01-01');
  console.log(`OK  ${code} ${name}  分红${dividends.length}个 配股${placements.length}个(窗内${pg.length}) ${pg.map((p) => `${p.date}10配${p.ratio}价${p.price}`).join(' ')}`);
  await sleep(600);
}
console.log('\n完成');
