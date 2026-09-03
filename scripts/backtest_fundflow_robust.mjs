// 稳健性检验：S 后主力回流判别器的阈值扫描 + KDJ 单源子样本 + 回补规则变体
// 用法：node scripts/backtest_fundflow_robust.mjs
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
const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');

// 每条信号：信号日收盘 + 后续 1~5 日逐日主力占比与收盘价
const rows = [];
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
        return [p[0], { mainPct: +p[6] }];
      }));
      return { st, items, ff };
    } catch (e) {
      return { st, err: e };
    }
  }));
  for (const r of results) {
    if (r.err) continue;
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
      // 存到 i+8：回补最晚发生在 i+3，其 +5 日收益需要 i+8
      let ffOk = true;
      for (let j = i; j <= Math.min(i + 8, items.length - 1); j++) if (!ff.has(items[j].date)) ffOk = false;
      if (!ffOk) continue;
      const after = [];
      for (let j = i + 1; j <= Math.min(i + 8, items.length - 1); j++) {
        after.push({ idx: j, mainPct: ff.get(items[j].date).mainPct, close: items[j].close });
      }
      rows.push({
        name: r.st.name, date: items[i].date,
        kdjOnly: srcs.length === 1 && srcs[0] === 'KDJ',
        sigClose: items[i].close, after,
        fwd5: (items[i + 5].close / items[i].close - 1) * 100,
      });
    }
  }
}
console.log(`信号 ${rows.length} 条`);

const line = (re, noRe, tag) => {
  const f = (l) => l.length ? `${(l.filter(r => r.fwd5 > 0).length / l.length * 100).toFixed(0)}%` : '—';
  const a = (l) => l.length ? (l.reduce((s, r) => s + r.fwd5, 0) / l.length).toFixed(2) + '%' : '—';
  console.log(`${tag} | 有回流: n=${re.length} 误报率${f(re)} 均值${a(re)} || 无回流: n=${noRe.length} 误报率${f(noRe)} 均值${a(noRe)}`);
};

console.log('\n=== 阈值扫描：S 后 3 日内单日主力占比 > X%（全部信号）===');
for (const th of [3, 5, 8, 10, 15]) {
  const set = new Set(rows.filter((r) => r.after.slice(0, 3).some((a) => a.mainPct > th)));
  line([...set], rows.filter((r) => !set.has(r)), `阈值${th}%`);
}

console.log('\n=== KDJ 单源子样本（阈值5%）===');
const kdj = rows.filter((r) => r.kdjOnly);
const reSet = new Set(kdj.filter((r) => r.after.slice(0, 3).some((a) => a.mainPct > 5)));
line([...reSet], kdj.filter((r) => !reSet.has(r)), 'KDJ单源');

console.log('\n=== 回补规则变体（阈值5%，全部信号，回补后5日收益）===');
const variants = { 立即回补_当日收盘: [], 次日收盘回补: [], 限价回补_不高于卖出价: [] };
for (const r of rows) {
  const j = r.after.slice(0, 3).find((a) => a.mainPct > 5);
  if (!j) continue;
  const closeAt = (idx) => idx === j.idx ? j.close : (r.after.find((a) => a.idx === idx)?.close ?? null);
  const buys = [
    { k: '立即回补_当日收盘', idx: j.idx },
    { k: '次日收盘回补', idx: j.idx + 1 },
    { k: '限价回补_不高于卖出价', idx: j.close <= r.sigClose ? j.idx : (r.after.find((a) => a.idx > j.idx && a.close <= r.sigClose)?.idx ?? -1) },
  ];
  for (const b of buys) {
    if (b.idx < 0) continue;
    const base = closeAt(b.idx);
    const c5 = r.after.find((a) => a.idx === b.idx + 5);
    if (base == null || !c5) continue;
    variants[b.k].push((c5.close / base - 1) * 100);
  }
}
for (const [k, arr] of Object.entries(variants)) {
  if (!arr.length) { console.log(`${k} | n=0`); continue; }
  console.log(`${k} | n=${arr.length} | 回补后5日均值 ${(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)}% | 上涨占比 ${(arr.filter(v => v > 0).length / arr.length * 100).toFixed(0)}%`);
}
