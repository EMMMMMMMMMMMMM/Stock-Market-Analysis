/**
 * 拉取 49 股池全部季度财报记录（东财 datacenter RPT_LICO_FN_CPD，1999 起完整）
 * 关键字段：REPORTDATE 报告期 / NOTICE_DATE 公告日（无未来函数标注的锚）
 *           WEIGHTAVG_ROE 加权ROE(年初累计，需年化或同比) / SJLTZ 净利同比% / YSTZ 营收同比%
 *           PARENT_NETPROFIT 归母净利 / TOTAL_OPERATE_INCOME 营收
 * 输出：backtest/data15fund/{code}_{name}.json  [{qdate, reportDate, noticeDate, roe, npYoY, revYoY, np, rev}]
 * 探针实测（2026-08-31）：招行 1999Q4~2026Q2 共 102 条，NOTICE_DATE 齐全
 * 用法：node backtest/fetch_fund15.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('backtest/data15tr');
const OUT_DIR = path.resolve('backtest/data15fund');
const SUFFIX = '_日K_总回报.csv';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const URL = (code) =>
  'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_LICO_FN_CPD&columns=ALL' +
  `&filter=(SECURITY_CODE%3D%22${code}%22)&pageNumber=1&pageSize=200&sortColumns=REPORTDATE&sortTypes=1`;

fs.mkdirSync(OUT_DIR, { recursive: true });
const files = fs.readdirSync(DATA_DIR).filter((f) => f.startsWith('d_') && f.endsWith(SUFFIX));
console.log(`开始：${files.length} 只股票的季度财报记录`);
let ok = 0, fail = 0;
const failed = [];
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
      if (j?.success === false && j?.code === 9201) { rows = []; break; }
      rows = j?.result?.data;
      if (rows == null) throw new Error('无data');
      break;
    } catch (e) {
      if (a === 4) throw e;
      await sleep(3000 * a);
    }
  }
  const recs = rows.map((r) => ({
    qdate: r.QDATE,
    reportDate: String(r.REPORTDATE).slice(0, 10),
    noticeDate: r.NOTICE_DATE ? String(r.NOTICE_DATE).slice(0, 10) : null,
    roe: r.WEIGHTAVG_ROE,
    npYoY: r.SJLTZ,
    revYoY: r.YSTZ,
    np: r.PARENT_NETPROFIT,
    rev: r.TOTAL_OPERATE_INCOME,
  })).filter((r) => r.reportDate >= '2008-01-01'); // 引擎从 2010 起，多留 2 年供同比/动量计算
  const noNotice = recs.filter((r) => !r.noticeDate).length;
  const since2010 = recs.filter((r) => r.reportDate >= '2010-01-01').length;
  fs.writeFileSync(outFile, JSON.stringify(recs), 'utf8');
  ok++;
  console.log(`OK  ${code} ${name}  ${recs.length}条(2008起)  2010后${since2010}  无公告日${noNotice}`);
  await sleep(400);
}
console.log(`\n完成: 成功 ${ok} 失败 ${fail}`);
if (failed.length) console.log(`失败清单: ${failed.join(', ')}`);
