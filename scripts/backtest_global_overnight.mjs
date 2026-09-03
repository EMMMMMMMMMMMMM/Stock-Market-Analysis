// 隔夜全球消息面回测：S 信号「收盘后→次日执行前」可获得的海外信息能否区分误报
// 数据：A股49股K线（本地缓存） + 美股标普/VIX（FRED CSV） + 日经/KOSPI开盘缺口、离岸人民币（东财，带重试兜底）
// 核心检验：隔夜美股涨跌、日韩开盘缺口、VIX 变动、CNH 变动 × S 信号误报率；另测「信息被开盘价消化」程度
// 用法：node scripts/backtest_global_overnight.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const CACHE_FILE = path.resolve(import.meta.dirname, '..', 'backtest', 'fundflow_cache.json');
const TODAY = new Date().toISOString().slice(0, 10);

// ---------- 数据加载 ----------
const cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
if (cache.date !== TODAY) { console.error('缓存非当日，请先跑 backtest_accumulation.mjs'); process.exit(1); }
const stocks = cache.stocks;
console.log(`A股缓存：${stocks.length} 只（${TODAY}）`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// FRED CSV → {date: close}（美股/VIX）
const loadFred = async (id) => {
  const t = await (await fetch(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
  const m = {};
  for (const line of t.trim().split('\n').slice(1)) {
    const [d, v] = line.split(',');
    if (v && v !== '.' && !v.startsWith('#')) m[d] = +v;
  }
  return m;
};
const spx = await loadFred('SP500');
const vix = await loadFred('VIXCLS');
const spxDates = Object.keys(spx).sort();
console.log(`FRED 标普500：${spxDates.length} 天（${spxDates[0]} ~ ${spxDates.at(-1)}）| VIX：${Object.keys(vix).length} 天`);

// 东财日线（带多主机+退避重试，失败返回 null）
const EM_HOSTS = ['https://push2his.eastmoney.com', 'https://push2delay.eastmoney.com'];
const loadEm = async (secid) => {
  for (let t = 1; t <= 6; t++) {
    for (const h of EM_HOSTS) {
      try {
        const j = await (await fetch(`${h}/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&lmt=200&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56`, { headers: { Referer: 'https://quote.eastmoney.com/' } })).json();
        const k = j.data?.klines ?? [];
        if (k.length) return k.map((r) => { const [d, o, c] = r.split(','); return { date: d, open: +o, close: +c }; });
      } catch { /* 换主机重试 */ }
    }
    await sleep(2000 * t);
  }
  return null;
};
let nikkei = await loadEm('100.N225');
let kospi = await loadEm('100.KS11');
const cnh = await loadEm('133.USDCNH');
// 兜底：东财限流时读取补抓脚本写入的 /tmp/global_extra.json
const parseBars = (k) => k.map((r) => { const [d, o, c] = r.split(','); return { date: d, open: +o, close: +c }; });
if (!nikkei || !kospi) {
  try {
    const ex = JSON.parse(fs.readFileSync('/tmp/global_extra.json', 'utf-8'));
    if (!nikkei && ex.nikkei) nikkei = parseBars(ex.nikkei);
    if (!kospi && ex.kospi) kospi = parseBars(ex.kospi);
  } catch { /* 无兜底文件 */ }
}
console.log(`日经：${nikkei ? nikkei.length + ' 天' : '拉取失败(跳过)'} | KOSPI：${kospi ? kospi.length + ' 天' : '拉取失败(跳过)'} | 离岸人民币：${cnh ? cnh.length + ' 天' : '拉取失败(跳过)'}`);

// ---------- 日期映射工具 ----------
// A股执行日 D 的隔夜美股 = 日历上严格早于 D 的最近一个美股交易日
const latestUsBefore = (d) => {
  let lo = 0, hi = spxDates.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (spxDates[mid] < d) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans >= 0 ? spxDates[ans] : null;
};
// 指数当日开盘缺口（需该指数恰有 D 日K线，且前收盘在 5 个自然日内）
const mkGap = (bars) => {
  if (!bars) return null;
  const byDate = new Map(bars.map((b) => [b.date, b]));
  const dates = bars.map((b) => b.date);
  return (d) => {
    const cur = byDate.get(d);
    if (!cur) return null;
    const i = dates.indexOf(d);
    if (i <= 0) return null;
    const prev = bars[i - 1];
    if ((new Date(d) - new Date(prev.date)) / 864e5 > 5) return null;
    return (cur.open / prev.close - 1) * 100;
  };
};
const nikkeiGap = mkGap(nikkei);
const kospiGap = mkGap(kospi);
const cnhRet = mkGap(cnh); // 用同口径近似：D 日开盘相对前收的变动

// ---------- 信号生成 + 隔夜信息标注 ----------
const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');
const sigs = [];
for (const { name, items } of stocks) {
  if (items.length < 60) continue;
  const closes = items.map((i) => i.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items);
  const rsi = rsiSeries(closes);
  for (let i = 34; i < items.length - 5; i++) {
    const srcs = [];
    if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) srcs.push('MACD');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) srcs.push('KDJ');
    const pv = rsi[i - 1], cv = rsi[i];
    if (pv != null && cv != null && cv < 70 && pv >= 70) srcs.push('RSI');
    if (srcs.length === 0) continue;

    const T = items[i], D = items[i + 1]; // T=信号日, D=执行日
    const usD = latestUsBefore(D.date);
    let usOvernight = null, vixChg = null;
    if (usD) {
      const iu = spxDates.indexOf(usD);
      if (iu > 0) {
        usOvernight = (spx[usD] / spx[spxDates[iu - 1]] - 1) * 100;
        const v0 = vix[spxDates[iu - 1]], v1 = vix[usD];
        if (v0 && v1) vixChg = (v1 / v0 - 1) * 100;
      }
    }
    sigs.push({
      name, date: T.date,
      kdjOnly: srcs.length === 1 && srcs[0] === 'KDJ',
      usOvernight, vixChg,
      nikkeiGap: nikkeiGap ? nikkeiGap(D.date) : null,
      kospiGap: kospiGap ? kospiGap(D.date) : null,
      cnhChg: cnhRet ? cnhRet(D.date) : null,
      gap: (D.open / T.close - 1) * 100,                                    // 执行日开盘缺口
      fwd1: (D.close / T.close - 1) * 100,                                  // 信号日收盘→执行日收盘
      fwd5: (items[i + 5].close / T.close - 1) * 100,
    });
  }
}
console.log(`S 信号 ${sigs.length} 条`);

// ---------- 统计 ----------
const stat = (list, label) => {
  const n = list.length;
  if (n === 0) { console.log(`${label} | 0 | — | — | —`); return; }
  const fp = list.filter((r) => r.fwd5 > 0).length;
  const hit = list.filter((r) => r.fwd5 < -1).length;
  const avg5 = list.reduce((a, r) => a + r.fwd5, 0) / n;
  console.log(`${label} | ${n} | ${(fp / n * 100).toFixed(0)}% | ${(hit / n * 100).toFixed(0)}% | ${avg5.toFixed(2)}%`);
};

console.log('\n=== 检验一：隔夜美股涨跌 × S 信号误报率 ===');
console.log('分组 | 信号数 | 误报率(5日涨) | 有效率(5日跌>1%) | 平均5日');
const usBuckets = [
  ['暴跌 ≤-1.5%', (v) => v <= -1.5],
  ['下跌 -1.5~-0.5%', (v) => v > -1.5 && v <= -0.5],
  ['平稳 -0.5~+0.5%', (v) => v > -0.5 && v <= 0.5],
  ['上涨 +0.5~+1.5%', (v) => v > 0.5 && v <= 1.5],
  ['大涨 >+1.5%', (v) => v > 1.5],
];
const withUs = sigs.filter((s) => s.usOvernight != null);
for (const [lb, f] of usBuckets) stat(withUs.filter((s) => f(s.usOvernight)), `全部S + 隔夜美股${lb}`);
const kdjUs = withUs.filter((s) => s.kdjOnly);
for (const [lb, f] of usBuckets) stat(kdjUs.filter((s) => f(s.usOvernight)), `KDJ单源 + 隔夜美股${lb}`);

console.log('\n=== 检验二：信息消化度——隔夜美股如何映射到 A股执行日开盘缺口 ===');
console.log('隔夜美股分组 | 信号数 | 平均开盘缺口 | 平均日内(开→收) | 平均fwd1 | 平均fwd5');
for (const [lb, f] of usBuckets) {
  const l = withUs.filter((s) => f(s.usOvernight));
  if (!l.length) { console.log(`${lb} | 0`); continue; }
  const m = (fn) => (l.reduce((a, r) => a + fn(r), 0) / l.length).toFixed(2);
  console.log(`${lb} | ${l.length} | ${m((r) => r.gap)}% | ${m((r) => r.fwd1 - r.gap)}% | ${m((r) => r.fwd1)}% | ${m((r) => r.fwd5)}%`);
}
// 相关系数：隔夜美股 vs 执行日开盘缺口
{
  const l = withUs.filter((s) => s.gap != null);
  const n = l.length;
  const mx = l.reduce((a, r) => a + r.usOvernight, 0) / n;
  const my = l.reduce((a, r) => a + r.gap, 0) / n;
  let cov = 0, vx = 0, vy = 0;
  for (const r of l) { cov += (r.usOvernight - mx) * (r.gap - my); vx += (r.usOvernight - mx) ** 2; vy += (r.gap - my) ** 2; }
  console.log(`corr(隔夜美股, 执行日开盘缺口) = ${(cov / Math.sqrt(vx * vy)).toFixed(3)} (n=${n})`);
}

if (nikkei && kospi) {
  console.log('\n=== 检验三：日韩开盘缺口 × S 信号误报率（全部S）===');
  console.log('分组 | 信号数 | 误报率 | 有效率 | 平均5日');
  const withNk = sigs.filter((s) => s.nikkeiGap != null && s.kospiGap != null);
  for (const [lb, f] of [
    ['日经&KOSPI双低开 ≤-0.5%', (s) => s.nikkeiGap <= -0.5 && s.kospiGap <= -0.5],
    ['其一低开', (s) => (s.nikkeiGap <= -0.5) !== (s.kospiGap <= -0.5)],
    ['双平开 -0.5~+0.5%', (s) => s.nikkeiGap > -0.5 && s.nikkeiGap <= 0.5 && s.kospiGap > -0.5 && s.kospiGap <= 0.5],
    ['其一高开', (s) => (s.nikkeiGap > 0.5) !== (s.kospiGap > 0.5)],
    ['双高开 >+0.5%', (s) => s.nikkeiGap > 0.5 && s.kospiGap > 0.5],
  ]) {
    stat(withNk.filter(f), lb);
  }
}

console.log('\n=== 检验四：VIX 隔夜变动 × S 信号误报率（全部S）===');
console.log('分组 | 信号数 | 误报率 | 有效率 | 平均5日');
const withVix = sigs.filter((s) => s.vixChg != null);
for (const [lb, f] of [
  ['VIX大降 ≤-5%', (s) => s.vixChg <= -5],
  ['VIX降 -5~0%', (s) => s.vixChg > -5 && s.vixChg <= 0],
  ['VIX升 0~+5%', (s) => s.vixChg > 0 && s.vixChg <= 5],
  ['VIX大升 >+5%', (s) => s.vixChg > 5],
]) {
  stat(withVix.filter(f), lb);
}

if (cnh) {
  console.log('\n=== 检验五：离岸人民币隔夜变动 × S 信号误报率（全部S）===');
  console.log('分组 | 信号数 | 误报率 | 有效率 | 平均5日');
  const withCnh = sigs.filter((s) => s.cnhChg != null);
  for (const [lb, f] of [
    ['人民币走强 ≤-0.1%', (s) => s.cnhChg <= -0.1],
    ['平稳', (s) => s.cnhChg > -0.1 && s.cnhChg < 0.1],
    ['人民币走弱 ≥+0.1%', (s) => s.cnhChg >= 0.1],
  ]) {
    stat(withCnh.filter(f), lb);
  }
}

console.log('\n=== 检验六：组合风险开关（隔夜美股+日韩缺口共振）× S 信号误报率 ===');
console.log('分组 | 信号数 | 误报率 | 有效率 | 平均5日');
const riskOff = (s) => s.usOvernight != null && s.usOvernight < -1 && ((s.nikkeiGap ?? 0) < -0.5 || (s.kospiGap ?? 0) < -0.5);
const riskOn = (s) => (s.usOvernight != null && s.usOvernight > 1) || (s.nikkeiGap != null && s.nikkeiGap > 0.5) || (s.kospiGap != null && s.kospiGap > 0.5);
stat(sigs.filter(riskOff), '风险关闭(美股<-1%且日韩低开)');
stat(sigs.filter((s) => !riskOff(s) && !riskOn(s)), '中性');
stat(sigs.filter((s) => riskOn(s) && !riskOff(s)), '风险开启(美股>1%或日韩高开)');

// ---------- 案例：8-28 邮储信号 ----------
console.log('\n=== 案例：8-28 邮储信号 → 8-31 执行日的隔夜全球环境 ===');
let yc = stocks.find((s) => s.name === '邮储银行');
if (!yc) {
  // 邮储不在 49 股池，用补抓的独立K线
  try {
    const ex = JSON.parse(fs.readFileSync('/tmp/global_extra.json', 'utf-8'));
    if (ex.yc) yc = { name: '邮储银行', items: ex.yc.map((r) => { const [d, o, c, h, l, v] = r.split(','); return { date: d, open: +o, close: +c, high: +h, low: +l, volume: +v }; }) };
  } catch { /* 无兜底 */ }
}
if (yc) {
  const i = yc.items.findIndex((x) => x.date === '2026-08-28');
  if (i > 0) {
    const D = yc.items[i + 1];
    const usD = latestUsBefore(D.date);
    const iu = usD ? spxDates.indexOf(usD) : -1;
    console.log(`执行日 ${D.date}：隔夜美股(${usD}) ${iu > 0 ? ((spx[usD] / spx[spxDates[iu - 1]] - 1) * 100).toFixed(2) + '%' : '—'}`);
    if (iu > 1) console.log(`再前一晚美股(${spxDates[iu - 1]})：${((spx[spxDates[iu - 1]] / spx[spxDates[iu - 2]] - 1) * 100).toFixed(2)}%`);
    if (iu > 0 && vix[spxDates[iu - 1]] && vix[usD]) console.log(`VIX ${spxDates[iu - 1]}→${usD}：${vix[spxDates[iu - 1]]} → ${vix[usD]}`);
    if (nikkeiGap) console.log(`日经 8-31 开盘缺口：${nikkeiGap('2026-08-31')?.toFixed(2) ?? '—'}%`);
    if (kospiGap) console.log(`KOSPI 8-31 开盘缺口：${kospiGap('2026-08-31')?.toFixed(2) ?? '—'}%`);
    console.log(`邮储 8-31 开盘缺口：${((D.open / yc.items[i].close - 1) * 100).toFixed(2)}% | 8-31 收盘涨幅：${((D.close / yc.items[i].close - 1) * 100).toFixed(2)}%`);
    for (let j = iu - 2; j <= iu + 1; j++) {
      if (j >= 0 && j < spxDates.length) console.log(`  美股 ${spxDates[j]} 收 ${spx[spxDates[j]]}${j > 0 ? '（' + ((spx[spxDates[j]] / spx[spxDates[j - 1]] - 1) * 100).toFixed(2) + '%）' : ''}`);
    }
  }
}
