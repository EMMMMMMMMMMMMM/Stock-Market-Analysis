/**
 * TR 序列三重验证：
 *  A) 指数：data15(腾讯) vs data(东财5年) 收盘价应逐日一致（指数无复权）
 *  B) TR vs 腾讯hfq：全期收益差（量化 hfq 压缩）、周收益相关、周收益差>2%的周数（事件日口径差异）
 *  C) TR vs 东财qfq(5年重叠段)：周收益相关、最大周差——策略原始开发数据源的对齐检验
 *  D) 抽查招行 2026-01-16（10派10.13）事件因子
 * 用法：node backtest/validate_tr.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { isoWeekKey } from './weekKey.mjs';

const DIR_TR = path.resolve('backtest/data15tr');
const DIR_HFQ = path.resolve('backtest/data15');
const DIR_EM5 = path.resolve('backtest/data');

function readCsv(dir, file) {
  const raw = fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    bars.push({ date: p[0], close: +p[4] });
  }
  return bars;
}
function weeklyRets(bars) {
  // 以ISO自然周聚合（周一为界），返回 [{date, r}]
  const wk = [];
  let cur = null, curKey = null;
  for (const b of bars) {
    const key = isoWeekKey(b.date);
    if (key !== curKey) { if (cur) wk.push(cur); cur = { date: b.date, close: b.close, prev: cur ? cur.close : null }; curKey = key; }
    else cur.close = b.close;
  }
  if (cur) wk.push(cur);
  return wk.filter((w) => w.prev != null).map((w) => ({ date: w.date, r: w.close / w.prev - 1 }));
}
const corr = (a, b) => {
  const n = Math.min(a.length, b.length);
  if (n < 10) return null;
  const ma = a.reduce((x, y) => x + y, 0) / a.length, mb = b.reduce((x, y) => x + y, 0) / b.length;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return da && db ? num / Math.sqrt(da * db) : null;
};

const trFiles = fs.readdirSync(DIR_TR).filter((f) => /^d_\d{6}_.*_日K_总回报\.csv$/.test(f));
console.log(`===== B/C) ${trFiles.length} 只股票 TR vs hfq(15年) vs 东财qfq(5年重叠) =====`);
console.log('代码 名称          | 全期TR    全期hfq   差    | 周corr(TR,hfq) 差>2%周 | 周corr(TR,东财) 最大周差');
const summary = { trHfqBigGap: 0, emMaxBig: 0 };
for (const f of trFiles) {
  const m = f.match(/^d_(\d{6})_(.+)_日K_/);
  const [, code, name] = m;
  const tr = readCsv(DIR_TR, f);
  const hfqFile = fs.readdirSync(DIR_HFQ).find((x) => x.startsWith(`d_${code}_`) && x.endsWith('_日K_后复权.csv'));
  const emFile = fs.existsSync(DIR_EM5) ? fs.readdirSync(DIR_EM5).find((x) => x.startsWith(`d_${code}_`) && x.endsWith('_日K_前复权.csv')) : null;
  const hfq = hfqFile ? readCsv(DIR_HFQ, hfqFile) : [];
  const em = emFile ? readCsv(DIR_EM5, emFile) : [];
  const trRet = tr.at(-1).close / tr[0].close - 1;
  const hfqRet = hfq.length ? hfq.at(-1).close / hfq[0].close - 1 : null;

  // 周收益对齐（按周结束日期匹配）
  const trW = weeklyRets(tr), hfqW = weeklyRets(hfq), emW = weeklyRets(em);
  const trMap = new Map(trW.map((w) => [w.date, w.r]));
  const hfqMap = new Map(hfqW.map((w) => [w.r != null ? w.date : w.date, w.r]));
  const emMap = new Map(emW.map((w) => [w.date, w.r]));
  const a1 = [], b1 = [], d1 = [];
  for (const [d, r] of trMap) {
    const h = hfqMap.get(d);
    if (h != null) { a1.push(r); b1.push(h); if (Math.abs(r - h) > 0.02) d1.push(d); }
  }
  const a2 = [], b2 = [];
  let maxDiffEm = 0, maxDiffEmDate = '';
  for (const [d, r] of trMap) {
    const e = emMap.get(d);
    if (e != null) { a2.push(r); b2.push(e); if (Math.abs(r - e) > Math.abs(maxDiffEm)) { maxDiffEm = r - e; maxDiffEmDate = d; } }
  }
  const c1 = corr(a1, b1), c2 = corr(a2, b2);
  if (hfqRet != null && Math.abs(trRet - hfqRet) > 0.5) summary.trHfqBigGap++;
  if (Math.abs(maxDiffEm) > 0.03) summary.emMaxBig++;
  console.log(
    `${code} ${name.padEnd(6, '　')} | ${(trRet * 100).toFixed(0).padStart(4)}% ${hfqRet == null ? '    -' : (hfqRet * 100).toFixed(0).padStart(4) + '%'} ${(hfqRet == null ? '    -' : ((trRet - hfqRet) * 100).toFixed(0).padStart(4) + 'pt')} | ${(c1 ?? 0).toFixed(4)} ${String(d1.length).padStart(3)}周 | ${(c2 ?? 0).toFixed(4)} ${maxDiffEmDate} ${(maxDiffEm * 100).toFixed(1)}%`
  );
}
console.log(`\nTR-hfq全期差>50pt: ${summary.trHfqBigGap}只；TR-东财最大周差>3%: ${summary.emMaxBig}只`);

// ---- A) 指数逐日对齐 ----
console.log('\n===== A) 指数：腾讯 data15 vs 东财 data（收盘价应一致）=====');
for (const code of ['000001', '000300']) {
  const f1 = fs.readdirSync(DIR_HFQ).find((x) => x.startsWith(`idx_${code}_`) && x.endsWith('_日K_后复权.csv'));
  const f2 = fs.existsSync(DIR_EM5) ? fs.readdirSync(DIR_EM5).find((x) => x.startsWith(`idx_${code}_`) && x.endsWith('_日K_前复权.csv')) : null;
  if (!f1 || !f2) { console.log(`${code}: 缺文件（${!f1 ? '腾讯' : '东财'}数据）`); continue; }
  const m1 = new Map(readCsv(DIR_HFQ, f1).map((b) => [b.date, b.close]));
  const m2 = new Map(readCsv(DIR_EM5, f2).map((b) => [b.date, b.close]));
  let same = 0, diff = 0, maxRel = 0;
  for (const [d, c] of m2) {
    const c1 = m1.get(d);
    if (c1 == null) continue;
    if (Math.abs(c1 - c) < 0.01) same++;
    else { diff++; maxRel = Math.max(maxRel, Math.abs(c1 / c - 1)); }
  }
  console.log(`${code}: 一致${same}日 不一致${diff}日 最大相对差${(maxRel * 100).toFixed(3)}%`);
}

// ---- D) 招行 2026-01-16 事件抽查 ----
console.log('\n===== D) 招行 2026-01-16（10派10.13）事件因子抽查 =====');
const zstr = readCsv(DIR_TR, fs.readdirSync(DIR_TR).find((f) => f.startsWith('d_600036_')));
const zraw = JSON.parse(fs.readFileSync(path.resolve('backtest/data15raw/d_600036_招商银行_raw.json'), 'utf8'));
const rawMap = new Map(zraw.map((x) => [x[0], +x[2]]));
for (const d of ['2026-01-15', '2026-01-16']) {
  const t = zstr.find((b) => b.date === d), r = rawMap.get(d);
  console.log(`${d}: raw_close=${r} TR_close=${t.close.toFixed(2)} 比值=${(t.close / r).toFixed(6)}`);
}
const trPrev = zstr.find((b) => b.date === '2026-01-15').close;
const trEx = zstr.find((b) => b.date === '2026-01-16').close;
const rPrev = rawMap.get('2026-01-15'), rEx = rawMap.get('2026-01-16');
console.log(`事件日 TR收益=${((trEx / trPrev - 1) * 100).toFixed(2)}%  raw收益=${((rEx / rPrev - 1) * 100).toFixed(2)}%  差=${(((trEx / trPrev) / (rEx / rPrev) - 1) * 100).toFixed(2)}%（应≈1.013/收盘×100）`);
