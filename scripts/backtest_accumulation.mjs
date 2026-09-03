// 吸筹状态回测：6 种吸筹口径 × S 信号误报区分度 + 吸筹状态自身的预测力 + 强度分位数 + 与主力回流的交互
// 数据：49 股近160日K线 + 近120日资金流（首次抓取后写本地缓存，当日重复实验不重抓）
// 用法：node scripts/backtest_accumulation.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const DIR = path.resolve(import.meta.dirname, '..', 'backtest', 'data15');
const CACHE_FILE = path.resolve(import.meta.dirname, '..', 'backtest', 'fundflow_cache.json');
const TODAY = new Date().toISOString().slice(0, 10);

const fetchRetry = async (url, tries = 5) => {
  for (let i = 1; i <= tries; i++) {
    try {
      return await fetch(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
    } catch (e) {
      if (i === tries) throw e;
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
};
const kUrl = (secid) => `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&lmt=160&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`;
const ffUrl = (secid) => `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?lmt=0&klt=101&secid=${secid}&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65`;

const files = fs.readdirSync(DIR).filter((f) => /^d_\d{6}_.+_日K_后复权\.csv$/.test(f));
const stocks = files.map((f) => {
  const m = f.match(/^d_(\d{6})_(.+)_日K_后复权\.csv$/);
  return { code: m[1], name: m[2], secid: (m[1][0] === '6' ? '1.' : '0.') + m[1] };
});

// 数据加载（含缓存，增量补抓缺失股票，逐只串行避免限流）
const cachedByName = new Map();
try {
  const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
  if (c.date === TODAY) {
    for (const s of c.stocks ?? []) cachedByName.set(s.name, s);
    console.log(`当日缓存命中 ${cachedByName.size} 只`);
  }
} catch { /* 无缓存则全部抓取 */ }

const fetchOne = async (st) => {
  const [kj, fj] = await Promise.all([(await fetchRetry(kUrl(st.secid))).json(), (await fetchRetry(ffUrl(st.secid))).json()]);
  const items = (kj.data?.klines ?? []).map((r) => {
    const [d, o, c, h, l, v, a] = r.split(',');
    return { date: d, open: +o, close: +c, high: +h, low: +l, volume: +v, amount: +a };
  });
  const ff = {};
  for (const r of (fj.data?.klines ?? [])) {
    const p = r.split(',');
    ff[p[0]] = { main: +p[1], small: +p[2], mid: +p[3], big: +p[4], huge: +p[5], mainPct: +p[6] };
  }
  return { name: st.name, items, ff };
};

const data = [];
const missing = [];
for (const st of stocks) {
  if (cachedByName.has(st.name)) data.push(cachedByName.get(st.name));
  else missing.push(st);
}
const failed = [];
for (const st of missing) {
  try {
    data.push(await fetchOne(st));
    await new Promise((r) => setTimeout(r, 400)); // 串行 + 间隔，降低限流概率
  } catch (e) {
    failed.push(st.name);
  }
}
if (failed.length) console.log(`补抓仍失败 ${failed.length} 只：${failed.join('、')}`);
fs.writeFileSync(CACHE_FILE, JSON.stringify({ date: TODAY, stocks: data }));
console.log(`数据就绪：${data.length}/${stocks.length} 只（缓存已更新）`);

const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');

// 逐股逐日：吸筹状态（5日窗口，含当日）+ S 信号 + 前瞻收益
const sigs = [];
const alldays = [];
for (const { items, ff } of data) {
  if (items.length < 60) continue;
  const closes = items.map((i) => i.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items);
  const rsi = rsiSeries(closes);
  for (let i = 34; i < items.length - 6; i++) {
    // 资金流窗口 i-4..i 全部有数据才纳入
    const win = [];
    let ok = true;
    for (let j = i - 4; j <= i; j++) {
      const w = ff[items[j].date];
      if (!w) { ok = false; break; }
      win.push(w);
    }
    if (!ok) continue;

    const main5 = win.reduce((a, w) => a + w.main, 0);
    const small5 = win.reduce((a, w) => a + w.small, 0);
    const huge5 = win.reduce((a, w) => a + w.huge, 0);
    let amount5 = 0;
    for (let j = i - 4; j <= i; j++) amount5 += items[j].amount;
    // 成交额归一化份额（%）：跨市值可比，避免大市值股票额度偏大
    const netMainPct = amount5 > 0 ? (main5 / amount5) * 100 : 0;
    const netSmallPct = amount5 > 0 ? (small5 / amount5) * 100 : 0;
    const chg5 = (closes[i] / closes[i - 4] - 1) * 100; // 窗口内涨跌

    // 六种吸筹口径
    const state = {
      a1: main5 > 0 && small5 < 0,                                     // 额度吸筹（上轮口径）
      a2: netMainPct > 0 && netSmallPct < 0,                           // 份额吸筹（归一化）
      a3: netMainPct > 5 && netSmallPct < 0,                           // 强吸筹（份额>5%）
      a4: netMainPct > 0 && netSmallPct < 0 && chg5 <= 2,              // 隐蔽吸筹（钱进价平）
      a5: netMainPct > 0 && netSmallPct < 0 && chg5 < 0,               // 逆势吸筹（钱进价跌）
      a6: huge5 > 0 && small5 < 0,                                     // 超大单吸筹（机构单主导）
      netMainPct,
    };

    const day = {
      fwd5: (items[i + 5].close / items[i].close - 1) * 100,
      fwd10: i + 10 < items.length ? (items[i + 10].close / items[i].close - 1) * 100 : null,
      state,
    };
    alldays.push(day);

    // S 信号判定（与前几轮回测同构）
    const srcs = [];
    if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) srcs.push('MACD');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) srcs.push('KDJ');
    const pv = rsi[i - 1], cv = rsi[i];
    if (pv != null && cv != null && cv < 70 && pv >= 70) srcs.push('RSI');
    if (srcs.length === 0) continue;

    // 存 S 后 3 日逐日主力占比，供回流阈值扫描
    const afterPcts = [];
    for (let j = i + 1; j <= Math.min(i + 3, items.length - 1); j++) {
      const w = ff[items[j].date];
      afterPcts.push(w ? w.mainPct : null);
    }
    sigs.push({ ...day, kdjOnly: srcs.length === 1 && srcs[0] === 'KDJ', afterPcts });
  }
}
console.log(`交易日样本 ${alldays.length} 个 | S 信号 ${sigs.length} 条`);

const stat = (list, label) => {
  const n = list.length;
  if (n === 0) { console.log(`${label} | 0 | — | — | — | —`); return; }
  const fp = list.filter((r) => r.fwd5 > 0).length;
  const hit = list.filter((r) => r.fwd5 < -1).length;
  const avg5 = list.reduce((a, r) => a + r.fwd5, 0) / n;
  const has10 = list.filter((r) => r.fwd10 != null);
  const avg10 = has10.length ? has10.reduce((a, r) => a + r.fwd10, 0) / has10.length : NaN;
  console.log(`${label} | ${n} | ${(fp / n * 100).toFixed(0)}% | ${(hit / n * 100).toFixed(0)}% | ${avg5.toFixed(2)}% | ${avg10.toFixed(2)}%`);
};
const statDay = (list, label) => {
  const n = list.length;
  if (n === 0) { console.log(`${label} | 0 | — | — | —`); return; }
  const up = list.filter((r) => r.fwd5 > 0).length;
  const avg5 = list.reduce((a, r) => a + r.fwd5, 0) / n;
  const has10 = list.filter((r) => r.fwd10 != null);
  const avg10 = has10.length ? has10.reduce((a, r) => a + r.fwd10, 0) / has10.length : NaN;
  console.log(`${label} | ${n} | ${(up / n * 100).toFixed(0)}% | ${avg5.toFixed(2)}% | ${avg10.toFixed(2)}%`);
};

console.log('\n=== 检验一：信号日吸筹状态 × S 信号误报率 ===');
console.log('分组 | 信号数 | 误报率(5日涨) | 有效率(5日跌>1%) | 平均5日 | 平均10日');
for (const key of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) {
  stat(sigs.filter((s) => s.state[key]), `全部S + ${key}`);
}
console.log('--- KDJ 单源子集 ---');
stat(sigs, '全部S（基线）');
const kdj = sigs.filter((s) => s.kdjOnly);
stat(kdj, 'KDJ单源（基线）');
for (const key of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) {
  stat(kdj.filter((s) => s.state[key]), `KDJ单源 + ${key}`);
}

console.log('\n=== 检验二：吸筹状态本身的预测力（全部交易日，非仅信号日）===');
console.log('分组 | 天数 | 5日后上涨占比 | 平均5日 | 平均10日');
statDay(alldays, '全部交易日（基线）');
const names = { a1: '额度吸筹', a2: '份额吸筹', a3: '强吸筹>5%', a4: '隐蔽吸筹(价平)', a5: '逆势吸筹(价跌)', a6: '超大单吸筹' };
for (const key of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) {
  statDay(alldays.filter((d) => d.state[key]), names[key]);
}

console.log('\n=== 检验三：吸筹强度分位数（netMainPct 四分位 → 前瞻收益单调性）===');
const sorted = [...alldays].sort((a, b) => a.state.netMainPct - b.state.netMainPct);
const q = Math.floor(sorted.length / 4);
console.log('分位 | 天数 | 5日后上涨占比 | 平均5日 | 平均10日');
for (let i = 0; i < 4; i++) {
  const seg = sorted.slice(i * q, i === 3 ? sorted.length : (i + 1) * q);
  const lo = seg[0]?.state.netMainPct, hi = seg.at(-1)?.state.netMainPct;
  statDay(seg, `Q${i + 1}(${lo.toFixed(1)}%~${hi.toFixed(1)}%)`);
}

console.log('\n=== 检验四：吸筹状态 × S后主力回流 交互（全部S，回流阈值5%）===');
console.log('分组 | 信号数 | 误报率(5日涨) | 有效率(5日跌>1%) | 平均5日 | 平均10日');
const hasReflow = (s, th) => (s.afterPcts ?? []).some((v) => v != null && v > th);
stat(sigs.filter((s) => s.state.a2 && hasReflow(s, 5)), '份额吸筹 + 有回流');
stat(sigs.filter((s) => s.state.a2 && !hasReflow(s, 5)), '份额吸筹 + 无回流');
stat(sigs.filter((s) => !s.state.a2 && hasReflow(s, 5)), '无吸筹 + 有回流');
stat(sigs.filter((s) => !s.state.a2 && !hasReflow(s, 5)), '无吸筹 + 无回流');

console.log('\n=== 检验五：交互效应的回流阈值稳健性扫描 ===');
console.log('阈值 | 吸筹+有回流 FP/均值 | 吸筹+无回流 FP/均值 | 无吸筹+有回流 FP/均值 | 无吸筹+无回流 FP/均值');
for (const th of [3, 5, 8, 10]) {
  const cells = [
    sigs.filter((s) => s.state.a2 && hasReflow(s, th)),
    sigs.filter((s) => s.state.a2 && !hasReflow(s, th)),
    sigs.filter((s) => !s.state.a2 && hasReflow(s, th)),
    sigs.filter((s) => !s.state.a2 && !hasReflow(s, th)),
  ];
  const cell = (l) => {
    if (!l.length) return 'n=0';
    const fp = (l.filter((r) => r.fwd5 > 0).length / l.length * 100).toFixed(0);
    const avg = (l.reduce((a, r) => a + r.fwd5, 0) / l.length).toFixed(2);
    return `${fp}%/${avg}% (n=${l.length})`;
  };
  console.log(`${th}% | ${cell(cells[0])} | ${cell(cells[1])} | ${cell(cells[2])} | ${cell(cells[3])}`);
}
