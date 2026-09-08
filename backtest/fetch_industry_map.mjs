/**
 * 东财 f127 行业名抓取 · V4.2 批次 2(P2 行业暴露)行业映射复核
 * 源:push2 → push2delay 回退,单股接口 fields=f57,f127(与 server/sellProtocol.mjs fetchIndustry 同源)
 * 输出:output_portfolio/industry_f127.json(带 meta 溯源);与 industryMap.mjs 初版映射对比打印差异
 * 规范化口径:去末尾罗马数字级别后缀(Ⅰ~Ⅴ)与「行业」后缀(与 sellProtocol normIndustry 同款)
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './portfolio/signals.mjs';
import { INDUSTRY_MAP } from './portfolio/industryMap.mjs';

const HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];
const normIndustry = (name) => name.replace(/[ⅠⅡⅢⅣⅤ]+$/, '').replace(/行业$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchOne(code) {
  const secid = `${/^6/.test(code) ? 1 : 0}.${code}`;
  for (const host of HOSTS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch(`${host}/api/qt/stock/get?secid=${secid}&fields=f57,f127`, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' },
      });
      clearTimeout(timer);
      if (!r.ok) continue;
      const j = await r.json();
      const ind = j?.data?.f127;
      if (typeof ind === 'string' && ind) return { raw: ind, norm: normIndustry(ind) };
    } catch { /* 换主机重试 */ }
  }
  return null;
}

const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_/.test(f)).sort();
console.log(`东财 f127 行业抓取:${files.length} 只(data15tr 池)\n`);
const rows = [];
for (const f of files) {
  const code = f.match(/^d_(\d{6})_/)[1];
  const name = f.match(/^d_\d{6}_(.+)_日K_/)[1];
  const r = await fetchOne(code);
  rows.push({ code, name, raw: r?.raw ?? null, industry: r?.norm ?? null, prev: INDUSTRY_MAP[code] ?? '(无)' });
  process.stdout.write(`\r  ${rows.length}/${files.length}  ${code} ${r?.raw ?? '抓取失败'}`);
  await sleep(150);
}
console.log('\n');

const failed = rows.filter((r) => !r.industry);
const changed = rows.filter((r) => r.industry && r.industry !== r.prev);
console.log(`【与初版映射差异】${changed.length} 只:`);
for (const r of changed) console.log(`  ${r.code} ${r.name}: 初版「${r.prev}」→ f127「${r.raw}」→ 规范化「${r.industry}」`);
if (failed.length) {
  console.log(`\n【抓取失败】${failed.length} 只(保留初版值):`);
  failed.forEach((r) => console.log(`  ${r.code} ${r.name} → 保留「${r.prev}」`));
}

const outDir = path.resolve('backtest/output_portfolio');
fs.mkdirSync(outDir, { recursive: true });
const payload = {
  meta: {
    source: '东财 push2/push2delay 单股接口 f127(push2 主机当日返回空体,push2delay 全部成功)',
    fetchedAt: new Date().toISOString(),
    pool: 'backtest/data15tr 49 股(索引文件除外)',
    规范化: '去末尾罗马数字后缀(Ⅰ~Ⅴ)与「行业」后缀;失败保留 industryMap.mjs 初版值',
    用途: 'V4.2 批次 2(P2 行业暴露)映射复核,正式映射写回 backtest/portfolio/industryMap.mjs',
  },
  rows,
};
const outPath = path.join(outDir, 'industry_f127.json');
fs.writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8');
console.log(`\n【落盘】${outPath}(${Math.round(fs.statSync(outPath).size / 1024)} KB)`);
