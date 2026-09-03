// 组合协议总评：各层过滤器/熔断器叠加后，S 信号的胜率与每笔价值是否提升
// A 部分（15年稳健层）：轮动门控 → 银行/科技股 S 信号胜率与均值的前后对比
// B 部分（120天层）：「卖1/3 + 3日主力回流观察」协议 vs 全卖 vs 持有 的逐信号模拟
// C 部分（组合）：轮动门控 × 资金流协议（小样本，方向性参考）
// 用法：node scripts/backtest_protocol_composite.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const DIR = path.resolve(import.meta.dirname, '..', 'backtest', 'data15');
const loadCsv = (name) => {
  const f = fs.readdirSync(DIR).find((x) => x.includes(name) && x.startsWith('d_'));
  if (!f) return null;
  return fs.readFileSync(path.join(DIR, f), 'utf-8').trim().split('\n').slice(1).map((l) => {
    const [date, open, high, low, close, volume] = l.split(',');
    return { date, open: +open, high: +high, low: +low, close: +close, volume: +volume };
  });
};
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

const BANKS = ['农业银行', '工商银行', '招商银行'];
const TECH = ['中芯国际', '紫光国微', '科大讯飞', '中兴通讯', '海康威视', '京东方A', '宁德时代', '通威股份', '隆基绿能'];
const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');

const genSigs = (names) => {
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
      sigs.push({ name: n, date: items[i].date, fwd5: (items[i + 5].close / items[i].close - 1) * 100 });
    }
  }
  return sigs;
};

// 篮子逐日收益 → 20日动量差（轮动状态）
const basketRets = (names) => {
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
const mkRot = (bankR, techR) => {
  const dates = [...new Set([...bankR.keys(), ...techR.keys()])].filter((d) => (bankR.get(d)?.length ?? 0) >= 2 && (techR.get(d)?.length ?? 0) >= 3).sort();
  const out = new Map();
  for (let i = 20; i < dates.length; i++) {
    let cb = 1, ct = 1;
    for (let j = i - 19; j <= i; j++) { cb *= 1 + mean(bankR.get(dates[j])); ct *= 1 + mean(techR.get(dates[j])); }
    out.set(dates[i], (cb - ct) * 100);
  }
  return out;
};
const rot = mkRot(basketRets(BANKS), basketRets(TECH));

// ---------- A 部分：15年轮动门控前后对比 ----------
const statA = (list, label) => {
  const n = list.length;
  if (!n) { console.log(`${label} | 0 | — | — | — | —`); return; }
  const win = list.filter((r) => r.fwd5 < 0).length;
  const fp = list.filter((r) => r.fwd5 > 0).length;
  const avg = mean(list.map((r) => r.fwd5));
  console.log(`${label} | ${n} | ${(win / n * 100).toFixed(1)}% | ${(fp / n * 100).toFixed(1)}% | ${avg.toFixed(2)}% | ${(-avg).toFixed(2)}%`);
};
console.log('=== A：15年轮动门控 前后对比（胜率=卖后5日下跌）===');
console.log('分组 | 信号数 | 胜率 | 卖飞率 | 卖后5日均值 | 每笔卖出相对持有价值');
const techSigs = genSigs(TECH).map((s) => ({ ...s, rot: rot.get(s.date) })).filter((s) => s.rot != null);
const bankSigs = genSigs(BANKS).map((s) => ({ ...s, rot: rot.get(s.date) })).filter((s) => s.rot != null);
statA(techSigs, '科技S·门控前（全部）');
statA(techSigs.filter((s) => s.rot > 0), '科技S·门控后（轮动银行侧才卖）');
statA(techSigs.filter((s) => s.rot <= 0), '科技S·被跳过（轮动科技侧）');
console.log('---');
statA(bankSigs, '银行S·门控前（全部）');
statA(bankSigs.filter((s) => s.rot < 0), '银行S·门控后（轮动科技侧才卖）');
statA(bankSigs.filter((s) => s.rot >= 0), '银行S·被跳过（轮动银行侧）');

// ---------- B 部分：120天 资金流协议逐信号模拟 ----------
console.log('\n=== B：120天「卖1/3+3日回流观察」协议模拟 ===');
const cache = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'backtest', 'fundflow_cache.json'), 'utf-8'));
const rows = [];
for (const { name, items, ff } of cache.stocks) {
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
    if (!srcs.length) continue;
    // 数据覆盖：T-4..T 的资金流（吸筹判定）+ T+1..T+3 的资金流（回流判定）
    let ok = true;
    for (let j = i - 4; j <= i + 3; j++) if (j >= 0 && j < items.length && !ff[items[j].date]) ok = false;
    if (!ok) continue;

    const main5 = [i - 4, i - 3, i - 2, i - 1, i].reduce((a, j) => a + ff[items[j].date].main, 0);
    const small5 = [i - 4, i - 3, i - 2, i - 1, i].reduce((a, j) => a + ff[items[j].date].small, 0);
    let amount5 = 0;
    for (let j = i - 4; j <= i; j++) amount5 += items[j].amount;
    const acc = amount5 > 0 && main5 / amount5 > 0 && small5 / amount5 < 0; // 吸筹（份额口径）

    let reflow = false;
    for (let j = i + 1; j <= i + 3; j++) if (ff[items[j].date]?.mainPct > 5) reflow = true;

    const fwd3 = (items[i + 3].close / items[i].close - 1) * 100;
    const fwd5 = (items[i + 5].close / items[i].close - 1) * 100;
    // 协议：T收盘卖1/3；3日内回流→保留2/3（按T+5计价）；无回流→T+3收盘清掉剩余2/3
    const protoRet = (2 / 3) * (reflow ? fwd5 : fwd3);
    rows.push({ name, acc, reflow, fwd3, fwd5, protoRet });
  }
}
console.log(`模拟信号 ${rows.length} 条（协议收益按5日窗口计价；全卖=0；持有=fwd5）`);
const statB = (list, label) => {
  const n = list.length;
  if (!n) { console.log(`${label} | 0 | — | — | — | — | —`); return; }
  const win = list.filter((r) => r.fwd5 < 0).length;
  console.log(`${label} | ${n} | ${(win / n * 100).toFixed(0)}% | ${mean(list.map((r) => r.fwd5)).toFixed(2)}% | ${mean(list.map((r) => r.protoRet)).toFixed(2)}% | ${(list.filter((r) => r.protoRet > 0).length / n * 100).toFixed(0)}% | ${(list.filter((r) => r.protoRet > r.fwd5).length / n * 100).toFixed(0)}%`);
};
console.log('分组 | n | 信号胜率 | 持有均值 | 协议均值 | 协议>全卖占比 | 协议>持有占比');
statB(rows, '全部信号');
statB(rows.filter((r) => r.reflow), '有回流（熔断：停卖保底仓）');
statB(rows.filter((r) => !r.reflow), '无回流（T+3清仓）');
console.log('--- 吸筹 × 回流 四格（协议均值） ---');
statB(rows.filter((r) => r.acc && r.reflow), '吸筹+有回流');
statB(rows.filter((r) => r.acc && !r.reflow), '吸筹+无回流');
statB(rows.filter((r) => !r.acc && r.reflow), '无吸筹+有回流');
statB(rows.filter((r) => !r.acc && !r.reflow), '无吸筹+无回流');

// ---------- C 部分：轮动门控 × 资金流协议（120天组合） ----------
console.log('\n=== C：120天 轮动门控 × 资金流协议组合（小样本）===');
// 用缓存K线构建近120天轮动序列
const bankR2 = new Map(), techR2 = new Map();
for (const s of cache.stocks) {
  const g = BANKS.includes(s.name) ? bankR2 : TECH.includes(s.name) ? techR2 : null;
  if (!g) continue;
  for (let i = 1; i < s.items.length; i++) {
    const r = s.items[i].close / s.items[i - 1].close - 1;
    if (!g.has(s.items[i].date)) g.set(s.items[i].date, []);
    g.get(s.items[i].date).push(r);
  }
}
const rot2 = mkRot(bankR2, techR2);
const rowsC = [];
for (const { name, items, ff } of cache.stocks) {
  const isBank = BANKS.includes(name), isTech = TECH.includes(name);
  if (!isBank && !isTech) continue;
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
    if (!srcs.length) continue;
    let ok = true;
    for (let j = Math.max(0, i - 4); j <= i + 3; j++) if (j < items.length && !ff[items[j].date]) ok = false;
    if (!ok) continue;
    const rv = rot2.get(items[i].date);
    if (rv == null) continue;
    let reflow = false;
    for (let j = i + 1; j <= i + 3; j++) if (ff[items[j].date]?.mainPct > 5) reflow = true;
    const fwd5 = (items[i + 5].close / items[i].close - 1) * 100;
    const fwd3 = (items[i + 3].close / items[i].close - 1) * 100;
    rowsC.push({ name, isBank, isTech, rot: rv, fwd5, fwd3, protoRet: (2 / 3) * (reflow ? fwd5 : fwd3) });
  }
}
console.log('分组 | n | 信号胜率 | 持有均值 | 协议均值 | 协议>全卖占比 | 协议>持有占比');
const gated = rowsC.filter((r) => (r.isTech && r.rot > 0) || (r.isBank && r.rot < 0));
const skipped = rowsC.filter((r) => !((r.isTech && r.rot > 0) || (r.isBank && r.rot < 0)));
statB(rowsC, '银行/科技S·门控前');
statB(gated, '门控后（轮动同意才执行）');
statB(skipped, '被门控跳过');
