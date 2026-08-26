/**
 * 拉取 49 股池的显式分红送配记录（东方财富数据中心，与 push2his 不同主机，稳定）
 * 接口：datacenter-web.eastmoney.com RPT_SHAREBONUS_DET
 * 字段：EX_DIVIDEND_DATE 除权除息日 / PRETAX_BONUS_RMB 每10股派息(税前)
 *       BONUS_RATIO 每10股送股 / IT_RATIO 每10股转增 / IMPL_PLAN_PROFILE 方案文本
 * 输出：backtest/data15div/{code}_{name}.json  [{date, d, s, z, profile}]
 * 用法：node backtest/fetch_dividends.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const DIR15 = path.resolve('backtest/data15');
const OUT_DIR = path.resolve('backtest/data15div');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const URL = (code) =>
  'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET&columns=ALL' +
  `&filter=(SECURITY_CODE%3D%22${code}%22)&pageNumber=1&pageSize=500&sortColumns=EX_DIVIDEND_DATE&sortTypes=1`;

fs.mkdirSync(OUT_DIR, { recursive: true });
const files = fs.readdirSync(DIR15).filter((f) => /^d_\d{6}_.*_日K_后复权\.csv$/.test(f));
console.log(`开始：${files.length} 只股票的分红送配记录`);
let ok = 0, fail = 0;
for (const f of files) {
  const m = f.match(/^d_(\d{6})_(.+)_日K_/);
  const [, code, name] = m;
  const outFile = path.join(OUT_DIR, `${code}_${name}.json`);
  if (fs.existsSync(outFile)) { console.log(`SKIP ${code} ${name}`); continue; }
  let rows = null;
  for (let a = 1; a <= 4; a++) {
    try {
      const res = await fetch(URL(code), {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Referer: 'https://data.eastmoney.com/' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (j?.success === false && j?.code === 9201) { rows = []; break; } // 无任何分红记录
      rows = j?.result?.data;
      if (rows == null) throw new Error('无data');
      break;
    } catch (e) {
      if (a === 4) { fail++; console.log(`FAIL ${code} ${name}: ${e.message}`); }
      else await sleep(2000 * a);
    }
  }
  if (rows == null) continue;
  // 只保留已实施（有除权除息日）且有实质内容的记录
  const events = rows
    .filter((r) => r.EX_DIVIDEND_DATE && (+r.PRETAX_BONUS_RMB > 0 || +r.BONUS_RATIO > 0 || +r.IT_RATIO > 0))
    .map((r) => ({
      date: r.EX_DIVIDEND_DATE.slice(0, 10),
      d: +r.PRETAX_BONUS_RMB || 0,
      s: +r.BONUS_RATIO || 0,
      z: +r.IT_RATIO || 0,
      profile: r.IMPL_PLAN_PROFILE || '',
    }));
  fs.writeFileSync(outFile, JSON.stringify(events, null, 1), 'utf8');
  ok++;
  const sample = events.slice(0, 2).map((e) => `${e.date} 10派${e.d}送${e.s}转${e.z}`).join(' | ');
  console.log(`OK  ${code} ${name}  事件${events.length}个  ${sample}`);
  await sleep(400);
}
console.log(`\n完成: 成功 ${ok} 失败 ${fail}`);
