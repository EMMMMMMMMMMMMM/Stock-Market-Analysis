// 跷跷板与护盘检验：银行×科技轮动结构（15年）+ 对 S 信号误报的应用 + 8-31 案例拆解
// 假设来源：用户提出「拉银行稳指数、银行大涨对应科技跌」的结构关系，检验其存在性、护盘签名、延续性及信号价值
// 数据：backtest/data15 本地15年CSV（篮子构建）+ 当日 fundflow_cache（近期案例）
// 用法：node scripts/backtest_rotation_seesaw.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const DIR = path.resolve(import.meta.dirname, '..', 'backtest', 'data15');

const loadCsv = (name) => {
  const f = fs.readdirSync(DIR).find((x) => x.includes(name) && x.startsWith('d_'));
  if (!f) return null;
  const lines = fs.readFileSync(path.join(DIR, f), 'utf-8').trim().split('\n').slice(1);
  return lines.map((l) => {
    const [date, open, high, low, close, volume] = l.split(',');
    return { date, open: +open, high: +high, low: +low, close: +close, volume: +volume };
  });
};

// 分组（沿用板块映射，池内可用股票）
const BANKS = ['农业银行', '工商银行', '招商银行'];
const TECH = ['中芯国际', '紫光国微', '科大讯飞', '中兴通讯', '海康威视', '京东方A', '宁德时代', '通威股份', '隆基绿能'];
const CONSUME = ['贵州茅台', '五粮液', '泸州老窖', '洋河股份', '伊利股份', '海天味业', '中国中免', '美的集团', '格力电器', '海尔智家'];

const idxRaw = fs.readFileSync(path.join(DIR, 'idx_000001_上证指数_日K_后复权.csv'), 'utf-8').trim().split('\n').slice(1)
  .map((l) => { const [date, , , , close] = l.split(','); return { date, close: +close }; });
const idxByDate = new Map(idxRaw.map((x) => [x.date, x]));

const retSeries = (names) => {
  const out = new Map();
  for (const n of names) {
    const it = loadCsv(n);
    if (!it) continue;
    for (let i = 1; i < it.length; i++) {
      const r = it[i].close / it[i - 1].close - 1;
      if (!out.has(it[i].date)) out.set(it[i].date, []);
      out.get(it[i].date).push(r);
    }
  }
  return out;
};
const bankR = retSeries(BANKS);
const techR = retSeries(TECH);
const consR = retSeries(CONSUME);

// 对齐交易日（银行≥2只、科技≥3只、指数当日有值）
const days = idxRaw.map((x) => x.date).filter((d) => {
  const b = bankR.get(d), t = techR.get(d);
  return (b?.length ?? 0) >= 2 && (t?.length ?? 0) >= 3;
});
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const rows = days.map((d) => ({
  date: d,
  bank: mean(bankR.get(d)),
  tech: mean(techR.get(d)),
  cons: consR.get(d)?.length ? mean(consR.get(d)) : null,
  idx: idxByDate.get(d).close,
}));

console.log(`对齐交易日 ${rows.length} 天（${rows[0].date} ~ ${rows.at(-1).date}）| 银行篮子${BANKS.length}只 科技篮子${TECH.length}只`);

// ---------- 检验一：跷跷板存在性 ----------
const corr = (xs, ys) => {
  const n = xs.length, mx = mean(xs), my = mean(ys);
  let c = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) { c += (xs[i] - mx) * (ys[i] - my); vx += (xs[i] - mx) ** 2; vy += (ys[i] - my) ** 2; }
  return c / Math.sqrt(vx * vy);
};
const bankXs = rows.map((r) => r.bank * 100);
const techXs = rows.map((r) => r.tech * 100);
const idxXs = rows.map((r) => (r.idx / rows[rows.indexOf(r) - 1]?.idx - 1) * 100);
console.log('\n=== 检验一：跷跷板存在性（15年日频）===');
console.log(`corr(银行, 科技) = ${corr(bankXs, techXs).toFixed(3)}`);
console.log(`corr(银行, 上证) = ${corr(bankXs.slice(1), idxXs.slice(1)).toFixed(3)} | corr(科技, 上证) = ${corr(techXs.slice(1), idxXs.slice(1)).toFixed(3)}`);

const condStat = (list, label) => {
  const n = list.length;
  const avg = mean(list);
  const downPct = (list.filter((v) => v < 0).length / n * 100).toFixed(0);
  console.log(`${label} | 天数=${n} | 科技均值=${avg.toFixed(2)}% | 科技下跌占比=${downPct}%`);
};
console.log('\n条件检验（银行大涨/大跌日的科技表现）：');
condStat(techXs, '全部交易日（基线）');
condStat(techXs.filter((_, i) => bankXs[i] > 1), '银行篮子涨幅>1% 日的科技');
condStat(techXs.filter((_, i) => bankXs[i] > 2), '银行篮子涨幅>2% 日的科技');
condStat(techXs.filter((_, i) => bankXs[i] < -1), '银行篮子跌幅>1% 日的科技');

// ---------- 检验二：护盘签名 ----------
console.log('\n=== 检验二：护盘签名（指数弱时银行是否超额）===');
const withIdx = rows.slice(1).map((r, i) => ({ ...r, idxR: idxXs[i + 1] }));
const excess = withIdx.map((r) => (r.bank - r.idxR / 100) * 100);
const idxDown = withIdx.filter((r) => r.idxR < 0);
const idxUp = withIdx.filter((r) => r.idxR >= 0);
const bankEx = (l) => mean(l.map((r) => (r.bank - r.idxR / 100) * 100));
console.log(`指数下跌日（n=${idxDown.length}）：银行相对指数超额 ${bankEx(idxDown).toFixed(2)}%`);
console.log(`指数上涨日（n=${idxUp.length}）：银行相对指数超额 ${bankEx(idxUp).toFixed(2)}%`);
const deepDown = withIdx.filter((r) => r.idxR < -1);
console.log(`指数大跌日(<-1%, n=${deepDown.length})：银行相对超额 ${bankEx(deepDown).toFixed(2)}% | 银行上涨占比 ${(deepDown.filter((r) => r.bank > 0).length / deepDown.length * 100).toFixed(0)}%`);

// 护盘日定义：指数跌>0.3% 且银行篮子上涨
const defendDays = withIdx.filter((r) => r.idxR < -0.3 && r.bank > 0);
console.log(`\n护盘日（指数跌>0.3%且银行涨）：${defendDays.length} 天，占全部 ${withIdx.length} 天的 ${(defendDays.length / withIdx.length * 100).toFixed(1)}%`);

// ---------- 检验三：护盘延续性 ----------
console.log('\n=== 检验三：护盘延续性（护盘日后银行篮子5日收益）===');
const fwd5Bank = (d) => {
  const i = rows.findIndex((r) => r.date === d);
  if (i < 0 || i + 5 >= rows.length) return null;
  let cum = 1;
  for (let j = i + 1; j <= i + 5; j++) cum *= 1 + rows[j].bank;
  return (cum - 1) * 100;
};
const base5 = [];
for (let i = 0; i + 5 < rows.length; i++) {
  let cum = 1;
  for (let j = i + 1; j <= i + 5; j++) cum *= 1 + rows[j].bank;
  base5.push(cum - 1);
}
const d5 = defendDays.map((r) => fwd5Bank(r.date)).filter((v) => v != null);
if (d5.length) {
  console.log(`护盘日后5日银行篮子均值 ${mean(d5).toFixed(2)}% | 上涨占比 ${(d5.filter((v) => v > 0).length / d5.length * 100).toFixed(0)}% (n=${d5.length})`);
  console.log(`全部日期后5日银行篮子均值 ${(mean(base5) * 100).toFixed(2)}% | 上涨占比 ${(base5.filter((v) => v > 0).length / base5.length * 100).toFixed(0)}% (n=${base5.length})`);
}

// ---------- 检验四：轮动状态 × S 信号误报（银行股与科技股） ----------
console.log('\n=== 检验四：轮动状态(银行20日动量−科技20日动量) × S 信号误报（15年）===');
// 逐日轮动状态
const mom20 = (key) => {
  const out = new Map();
  for (let i = 20; i < rows.length; i++) {
    let cb = 1, ct = 1;
    for (let j = i - 19; j <= i; j++) { cb *= 1 + rows[j].bank; ct *= 1 + rows[j].tech; }
    out.set(rows[i].date, (cb - ct) * 100);
  }
  return out;
};
const rot = mom20();
const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');

const stat = (list, label) => {
  const n = list.length;
  if (!n) { console.log(`${label} | 0 | — | — | —`); return; }
  const fp = list.filter((r) => r.fwd5 > 0).length;
  const hit = list.filter((r) => r.fwd5 < -1).length;
  console.log(`${label} | ${n} | ${(fp / n * 100).toFixed(0)}% | ${(hit / n * 100).toFixed(0)}% | ${(mean(list.map((r) => r.fwd5))).toFixed(2)}%`);
};

const runSignals = (names, tag) => {
  const sigs = [];
  for (const n of names) {
    const items = loadCsv(n);
    if (!items || items.length < 100) continue;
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
      if (!srcs.length) continue;
      const rv = rot.get(items[i].date);
      if (rv == null) continue;
      sigs.push({ fwd5: (items[i + 5].close / items[i].close - 1) * 100, rot: rv, kdjOnly: srcs.length === 1 && srcs[0] === 'KDJ' });
    }
  }
  console.log(`\n--- ${tag}：S 信号 ${sigs.length} 条 ---`);
  console.log('分组 | 信号数 | 误报率(5日涨) | 有效率(5日跌>1%) | 平均5日');
  stat(sigs, `${tag} 全部`);
  stat(sigs.filter((s) => s.rot > 0), '轮动在银行侧(银行20日动量>科技)');
  stat(sigs.filter((s) => s.rot <= 0), '轮动在科技侧(银行<科技)');
  stat(sigs.filter((s) => s.rot > 3), '银行侧强势(动量差>3%)');
  stat(sigs.filter((s) => s.rot < -3), '科技侧强势(动量差<-3%)');
  return sigs;
};
const bankSigs = runSignals(BANKS, '银行股 S');
const techSigs = runSignals(TECH, '科技股 S');

// ---------- 检验五：8-28~9-02 案例拆解（当日缓存） ----------
console.log('\n=== 检验五：8-28~9-02 案例拆解（银行 vs 科技 vs 消费 当日表现）===');
const cache = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'backtest', 'fundflow_cache.json'), 'utf-8'));
const pool = cache.stocks;
let yc = null;
try {
  const ex = JSON.parse(fs.readFileSync('/tmp/global_extra.json', 'utf-8'));
  if (ex.yc) yc = { name: '邮储银行', items: ex.yc.map((r) => { const [d, o, c] = r.split(','); return { date: d, close: +c }; }) };
} catch { /* 无兜底 */ }
const all = [...pool.map((s) => ({ name: s.name, items: s.items })), ...(yc ? [yc] : [])];

const groupRet = (d) => {
  const g = { 银行: [], 科技: [], 消费: [], 其他: [] };
  for (const { name, items } of all) {
    const i = items.findIndex((x) => x.date === d);
    if (i <= 0) continue;
    const r = (items[i].close / items[i - 1].close - 1) * 100;
    if (name === '邮储银行' || BANKS.includes(name)) g.银行.push(r);
    else if (TECH.includes(name)) g.科技.push(r);
    else if (CONSUME.includes(name)) g.消费.push(r);
    else g.其他.push(r);
  }
  return g;
};
// 指数当日涨跌幅（当日东财限流，用晨间已核实的数值）
const IDX_CHG = { '2026-08-28': -0.11, '2026-08-31': 0.86, '2026-09-01': -0.16, '2026-09-02': -0.97 };
console.log('日期 | 上证 | 银行组均值 | 科技组均值 | 消费组均值 | 科技下跌占比');
for (const d of ['2026-08-28', '2026-08-31', '2026-09-01', '2026-09-02']) {
  const g = groupRet(d);
  const tDown = (g.科技.filter((v) => v < 0).length / g.科技.length * 100).toFixed(0);
  console.log(`${d} | ${IDX_CHG[d] ?? '—'}% | ${mean(g.银行).toFixed(2)}% | ${mean(g.科技).toFixed(2)}% | ${g.消费.length ? mean(g.消费).toFixed(2) + '%' : '—'} | ${tDown}%`);
}
console.log(`（银行组含邮储共 ${groupRet('2026-08-31').银行.length} 只，科技组 ${groupRet('2026-08-31').科技.length} 只，消费组 ${groupRet('2026-08-31').消费.length} 只）`);
