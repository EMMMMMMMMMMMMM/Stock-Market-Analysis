/**
 * 拉取风格条件变量研究的科技/银行 ETF 日线缓存（BS信号计算逻辑.md 第 15 条 ① 前置，data15fund 式）
 * 载体选择（探针实测 2026-09-04）：
 *   银行 1.512800 银行ETF华宝   2017-08-03 起——纯银行载体中最早（对可用样本的硬约束）
 *   科技 0.159915 创业板ETF易方达 2011-12-09 起——成长/科技载体中最早，与 512800 重叠约 9 年（主载体）
 *   备选 1.512480 半导体ETF国联安 2019-06-12 起 / 1.515000 科技ETF华宝 2019-08-16 起（窄基科技稳健性复验）
 *   （3P 节实盘窗口用的 0.159142 为 2025-12 上市，仅 177 根，无法承载逐笔回测）
 * 口径：东财 push2his 日K（klt=101、fqt=2 后复权——历史值不随未来分红漂移，缓存自洽且可增量复拉），
 *       YYYYMMDD beg/end + UA/Referer 过 WAF（与 research_style_ctx.mjs 同款）；只存 {date, close}，
 *       动量/年度收益均只用收盘价
 * 输出：backtest/data15style/{code}_{name}.json  [{date, close}]
 * 用法：node backtest/fetch_style_etf.mjs（已存在文件 SKIP，重拉删文件即可）
 */
import fs from 'node:fs';
import path from 'node:path';

const OUT_DIR = path.resolve('backtest/data15style');
const ETFS = [
  { secid: '1.512800', code: '512800', name: '银行ETF华宝' },
  { secid: '0.159915', code: '159915', name: '创业板ETF易方达' },
  { secid: '1.512480', code: '512480', name: '半导体ETF国联安' },
  { secid: '1.515000', code: '515000', name: '科技ETF华宝' },
];
const H = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Referer: 'https://quote.eastmoney.com/' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(OUT_DIR, { recursive: true });
const END = new Date().toISOString().slice(0, 10).replaceAll('-', '');

for (const etf of ETFS) {
  const outFile = path.join(OUT_DIR, `${etf.code}_${etf.name}.json`);
  if (fs.existsSync(outFile)) { console.log(`SKIP ${etf.code} ${etf.name}`); continue; }
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${etf.secid}&fields1=f1,f2,f3&fields2=f51,f53&klt=101&fqt=2&beg=20000101&end=${END}`;
  let klines = null;
  for (let a = 1; a <= 4; a++) {
    try {
      const res = await fetch(url, { headers: H });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      klines = j?.data?.klines;
      if (!klines?.length) throw new Error('无klines');
      break;
    } catch (e) {
      if (a === 4) { console.log(`FAIL ${etf.code} ${etf.name}: ${e.message}`); klines = null; }
      else await sleep(3000 * a);
    }
  }
  if (!klines) continue;
  const bars = klines.map((s) => { const [d, c] = s.split(','); return { date: d, close: +c }; });
  fs.writeFileSync(outFile, JSON.stringify(bars), 'utf8');
  console.log(`OK   ${etf.code} ${etf.name}  ${bars.length}根  ${bars[0].date} ~ ${bars.at(-1).date}`);
  await sleep(400);
}
console.log('\n完成（缓存目录 backtest/data15style/）');
