/**
 * 数据质量修复 v3：不复权原始价 + 显式除权事件（双源合并）→ 精确总回报(TR)序列
 * 背景：腾讯 hfq 系统性收益压缩+涨跌停日噪声；qfq 高分红股跳变污染；均不可用于回测。
 * 事件源（双源合并，取并集）：
 *   1) 东财 RPT_SHAREBONUS_DET（分红送配，缺特别/中期分红）
 *   2) 新浪 vISSUE_ShareBonus（分红+配股，含特别分红；个别记录缺失）
 *   合并规则：同日多记录求和；两源同日不一致取总额较大者（漏记比多记更伤 TR），并打印分歧清单
 * 因子公式：
 *   分红送转：f = 1 + (送+转)/10 + (派/10)/raw_close(除权日)
 *   配股：f = (1+v)/(1+v·P_r/P_cum)，v=配股比例/10，P_cum=除权日前收盘
 * 输出：backtest/data15tr/{d,idx}_{code}_{name}_日K_总回报.csv
 * 用法：node backtest/build_tr.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const SEGMENTS = [
  ['2010-01-01', '2012-06-30'], ['2012-07-01', '2014-12-31'], ['2015-01-01', '2017-06-30'],
  ['2017-07-01', '2019-12-31'], ['2020-01-01', '2022-06-30'], ['2022-07-01', '2024-12-31'],
  ['2025-01-01', '2026-08-26'],
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DIR15 = path.resolve('backtest/data15');
const RAW_DIR = path.resolve('backtest/data15raw');
const DIV_DIR = path.resolve('backtest/data15div');
const OUT_DIR = path.resolve('backtest/data15tr');

async function fetchSeg(tx, b, e) {
  const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${tx},day,${b},${e},640,`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const arr = j?.data?.[tx]?.day;
  if (arr == null) throw new Error('无day键');
  return arr;
}

async function fetchRawAll(tx, cacheFile) {
  if (fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  const seen = new Map();
  for (const [b, e] of SEGMENTS) {
    let ok = false;
    for (let a = 1; a <= 5 && !ok; a++) {
      try {
        for (const x of await fetchSeg(tx, b, e)) seen.set(x[0], x);
        ok = true;
      } catch (err) {
        if (a === 5) { /* 视为未上市/无数据区间 */ }
        else await sleep(2500 * a);
      }
    }
    await sleep(350);
  }
  if (seen.size < 1200) throw new Error(`仅 ${seen.size} 根`);
  const bars = [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((e) => e[1]);
  fs.writeFileSync(cacheFile, JSON.stringify(bars), 'utf8');
  return bars;
}

// 双源合并：同日求和；同日两源不一致取总额较大者
function mergeEvents(code, name, disagreements) {
  const em = JSON.parse(fs.readFileSync(path.join(DIV_DIR, `${code}_${name}.json`), 'utf8'));
  const sina = JSON.parse(fs.readFileSync(path.join(DIV_DIR, `${code}_${name}_sina.json`), 'utf8'));
  const sumBy = (list) => {
    const m = new Map();
    for (const e of list) {
      const k = m.get(e.date) ?? { d: 0, s: 0, z: 0 };
      k.d += e.d || 0; k.s += e.s || 0; k.z += e.z || 0;
      m.set(e.date, k);
    }
    return m;
  };
  const emM = sumBy(em), sinaM = sumBy(sina.dividends || []);
  const events = [];
  for (const [date, k] of emM) {
    const s2 = sinaM.get(date);
    if (s2 && (s2.d !== k.d || s2.s !== k.s || s2.z !== k.z)) {
      const emT = k.d + k.s + k.z, snT = s2.d + s2.s + s2.z;
      disagreements.push(`${code} ${name} ${date}: 东财(派${k.d}送${k.s}转${k.z}) vs 新浪(派${s2.d}送${s2.s}转${s2.z}) → 取${emT >= snT ? '东财' : '新浪'}`);
    }
    events.push(s2 && s2.d + s2.s + s2.z > k.d + k.s + k.z ? { date, ...s2 } : { date, ...k });
  }
  for (const [date, k] of sinaM) if (!emM.has(date)) events.push({ date, ...k });
  events.sort((a, b) => (a.date < b.date ? -1 : 1));
  return { events, placements: sina.placements || [] };
}

function buildTR(rawBars, divEvents, placements) {
  // 事件落到 ≥事件日 的第一根K线（停牌顺延），同K线多事件因子相乘
  const evByBar = new Map();
  const applyAt = (date, factorFn) => {
    let idx = rawBars.findIndex((x) => x[0] >= date);
    if (idx < 0) return;
    if (idx === 0 && rawBars[0][0] > date) return; // 早于数据起点，不影响窗口内收益
    const f = factorFn(idx);
    evByBar.set(idx, (evByBar.get(idx) || 1) * f);
  };
  for (const ev of divEvents) {
    applyAt(ev.date, (idx) => 1 + (ev.s + ev.z) / 10 + ev.d / 10 / +rawBars[idx][2]);
  }
  for (const ev of placements) {
    applyAt(ev.date, (idx) => {
      if (idx === 0) return 1; // 无前收盘可用
      const pCum = +rawBars[idx - 1][2], v = ev.ratio / 10;
      return (1 + v) / (1 + (v * ev.price) / pCum);
    });
  }
  const rows = ['date,open,high,low,close,volume,amount'];
  let factor = 1;
  for (let i = 0; i < rawBars.length; i++) {
    const f = evByBar.get(i);
    if (f != null) factor *= f;
    const x = rawBars[i];
    const open = +x[1] * factor, close = +x[2] * factor, high = +x[3] * factor, low = +x[4] * factor;
    const vol = Math.round(+x[5] * 100);
    rows.push([x[0], open.toFixed(4), high.toFixed(4), low.toFixed(4), close.toFixed(4), vol, Math.round(close * vol)].join(','));
  }
  return { rows, applied: evByBar.size };
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(RAW_DIR, { recursive: true });
const files = fs.readdirSync(DIR15).filter((f) => /^(d|idx)_\d{6}_.*_日K_后复权\.csv$/.test(f));
console.log(`开始：${files.length} 个标的，双源显式事件 TR 重建`);
const disagreements = [], mismatch = [];
for (const f of files) {
  const m = f.match(/^(\w+)_(\d{6})_(.+)_日K_/);
  const [, prefix, code, name] = m;
  const outFile = path.join(OUT_DIR, `${prefix}_${code}_${name}_日K_总回报.csv`);
  if (fs.existsSync(outFile)) { console.log(`SKIP ${code} ${name}`); continue; }
  const hfqLines = fs.readFileSync(path.join(DIR15, f), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const hfqCount = hfqLines.length - 1;
  try {
    if (prefix === 'idx') {
      fs.writeFileSync(outFile, hfqLines.join('\n'), 'utf8'); // 指数无除权，直接复制
      console.log(`OK  idx ${code} ${name}  ${hfqCount}根  复制`);
      continue;
    }
    const tx = (code.startsWith('6') ? 'sh' : 'sz') + code;
    const rawBars = await fetchRawAll(tx, path.join(RAW_DIR, `${prefix}_${code}_${name}_raw.json`));
    const { events, placements } = mergeEvents(code, name, disagreements);
    const r = buildTR(rawBars, events, placements);
    fs.writeFileSync(outFile, r.rows.join('\n'), 'utf8');
    const diff = Math.abs(rawBars.length - hfqCount);
    if (diff > 3) mismatch.push(`${code} ${name} raw=${rawBars.length} hfq=${hfqCount}`);
    const evIn = events.filter((e) => e.date >= rawBars[0][0] && e.date <= rawBars.at(-1)[0]).length;
    const pgIn = placements.filter((e) => e.date >= rawBars[0][0] && e.date <= rawBars.at(-1)[0]).length;
    console.log(`OK  ${code} ${name}  ${rawBars.length}根  事件${evIn}+配股${pgIn}/应用${r.applied}  ${diff > 3 ? 'MISMATCH(hfq=' + hfqCount + ')' : ''}`);
  } catch (e) {
    console.log(`FAIL ${code} ${name}: ${e.message}`);
  }
}
console.log(`\nK线数不一致(${mismatch.length}): ${mismatch.join('; ') || '无'}`);
if (disagreements.length) {
  console.log(`\n双源同日不一致(${disagreements.length}):`);
  disagreements.forEach((d) => console.log('  ' + d));
}
fs.writeFileSync(path.resolve('backtest/output_v33/tr_event_disagreements.json'), JSON.stringify(disagreements, null, 1));
