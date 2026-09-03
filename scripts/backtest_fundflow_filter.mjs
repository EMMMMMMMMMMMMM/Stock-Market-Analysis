// 资金流过滤回测：49 股近 120 日 S 信号 × 主力/散户资金流状态分组（东财资金流接口上限 120 天）
// 验证两件事：① 卖点触发时的资金流状态能否区分误报（过滤器）；② S 后主力大幅回流作为回补触发的历史表现（纠错器）
// 用法：node scripts/backtest_fundflow_filter.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const DIR = path.resolve(import.meta.dirname, '..', 'backtest', 'data15');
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
console.log(`回测股票 ${stocks.length} 只，K线取近160日、资金流取近120日`);

const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');

const rows = [];
const failed = [];
for (let b = 0; b < stocks.length; b += 6) {
  const batch = stocks.slice(b, b + 6);
  const results = await Promise.all(batch.map(async (st) => {
    try {
      const [kj, fj] = await Promise.all([(await fetchRetry(kUrl(st.secid))).json(), (await fetchRetry(ffUrl(st.secid))).json()]);
      const items = (kj.data?.klines ?? []).map((r) => {
        const [d, o, c, h, l, v] = r.split(',');
        return { date: d, open: +o, close: +c, high: +h, low: +l, volume: +v };
      });
      const ff = new Map((fj.data?.klines ?? []).map((r) => {
        const p = r.split(',');
        return [p[0], { main: +p[1], small: +p[2], mainPct: +p[6] }];
      }));
      return { st, items, ff };
    } catch (e) {
      return { st, err: e };
    }
  }));
  for (const r of results) {
    if (r.err) { failed.push(r.st.name); continue; }
    const { items, ff } = r;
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

      // 资金流窗口：信号日及前4日（收盘可知）
      const win = [];
      for (let j = i - 4; j <= i; j++) win.push(ff.get(items[j].date));
      if (win.some((w) => !w)) continue;
      const ff5Main = win.reduce((a, w) => a + w.main, 0);
      const ff5Small = win.reduce((a, w) => a + w.small, 0);

      // 回补触发：S 后 3 个交易日内出现单日主力净流入占比 > 5%
      let reentryIdx = null;
      for (let j = i + 1; j <= Math.min(i + 3, items.length - 1); j++) {
        const w = ff.get(items[j].date);
        if (w && w.mainPct > 5) { reentryIdx = j; break; }
      }
      rows.push({
        name: r.st.name, date: items[i].date,
        kdjOnly: srcs.length === 1 && srcs[0] === 'KDJ',
        ff5Main, ff5Small, mainPct1: win.at(-1).mainPct,
        reentry: reentryIdx != null,
        reentryFwd5: reentryIdx != null && reentryIdx + 5 < items.length
          ? (items[reentryIdx + 5].close / items[reentryIdx].close - 1) * 100 : null,
        fwd5: (items[i + 5].close / items[i].close - 1) * 100,
        fwd10: i + 10 < items.length ? (items[i + 10].close / items[i].close - 1) * 100 : null,
      });
    }
  }
}
if (failed.length) console.log(`抓取失败 ${failed.length} 只：${failed.join('、')}`);
console.log(`S 信号 ${rows.length} 条（资金流窗口对齐后）`);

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

console.log('\n=== 过滤器检验：卖点触发时资金流状态 × 误报率（KDJ 单源 S）===');
console.log('分组 | 信号数 | 误报率(5日涨) | 有效率(5日跌>1%) | 平均5日 | 平均10日');
const kdj = rows.filter((r) => r.kdjOnly);
stat(kdj, 'KDJ单源（全部）');
stat(kdj.filter((r) => r.ff5Main > 0), '前5日主力净流入>0（主力仍在买）');
stat(kdj.filter((r) => r.ff5Main < 0), '前5日主力净流入<0（主力在撤）');
stat(kdj.filter((r) => r.ff5Main > 0 && r.ff5Small < 0), '主力买+散户撤（吸筹形态）');
stat(kdj.filter((r) => r.ff5Main < 0 && r.ff5Small > 0), '主力撤+散户接（出货形态）');
stat(kdj.filter((r) => r.mainPct1 > 5), '信号日主力占比>5%（单日异动买）');
stat(kdj.filter((r) => r.mainPct1 < -5), '信号日主力占比<-5%（单日异动卖）');

console.log('\n=== 基线：全部 S 信号 ===');
stat(rows, '全部 S（不分源）');

console.log('\n=== 纠错器检验：S 后 3 日内主力回流(mainPct>5%) 的分组 ===');
const withRe = rows.filter((r) => r.reentry);
const noRe = rows.filter((r) => !r.reentry);
stat(withRe, '有回流（信号日视角 fwd5）');
stat(noRe, '无回流（信号日视角 fwd5）');
const reFwd = withRe.filter((r) => r.reentryFwd5 != null);
if (reFwd.length) {
  const avg = reFwd.reduce((a, r) => a + r.reentryFwd5, 0) / reFwd.length;
  const win5 = reFwd.filter((r) => r.reentryFwd5 > 0).length;
  console.log(`回补日视角：回补后5日平均 ${avg.toFixed(2)}% | 上涨占比 ${(win5 / reFwd.length * 100).toFixed(0)}% | n=${reFwd.length}`);
}
