// 资金流核查：601658 主力/超大单/大单/中单/小单日史 —— 8-28 卖点前有无主力吸筹迹象 + 数据历史深度
// 用法：node scripts/check_601658_fundflow.mjs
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

// 东财资金流日线：f51日期 f52主力 f53小单 f54中单 f55大单 f56超大单 f57主力占比 f62收盘 f63涨跌幅
const ffUrl = (secid) => `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?lmt=0&klt=101&secid=${secid}&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65`;

const load = async (secid) => {
  const j = await (await fetchRetry(ffUrl(secid))).json();
  return (j.data?.klines ?? []).map((r) => {
    const p = r.split(',');
    return {
      date: p[0], main: +p[1], small: +p[2], mid: +p[3], big: +p[4], huge: +p[5],
      mainPct: +p[6], close: +p[11], pct: +p[12],
    };
  });
};

const rows = await load('1.601658');
console.log(`601658 资金流日史：${rows.length} 天（${rows[0]?.date} ~ ${rows.at(-1)?.date}）`);
console.log('样例(最后一天)：', JSON.stringify(rows.at(-1)));

console.log('\n=== 8-18 ~ 9-02 逐日资金流（万元）===');
console.log('日期        收盘  涨跌%   主力净流入   超大单     大单      中单      小单    主力占比%');
const i0 = rows.findIndex((r) => r.date >= '2026-08-18');
const i1 = rows.findIndex((r) => r.date > '2026-09-02');
for (const r of rows.slice(i0, i1 === -1 ? undefined : i1)) {
  const f = (v) => (v > 0 ? '+' : '') + v.toFixed(0).padStart(8);
  console.log(`${r.date}  ${r.close.toFixed(2).padStart(5)}  ${r.pct.toFixed(2).padStart(6)}  ${f(r.main / 1e4)}  ${f(r.huge / 1e4)}  ${f(r.big / 1e4)}  ${f(r.mid / 1e4)}  ${f(r.small / 1e4)}  ${r.mainPct.toFixed(1).padStart(7)}`);
}

// 信号日前 5 日 / 10 日主力累计净流入：判断「卖点触发时主力是否仍在加仓」
const cum = (endDate, n) => {
  const i = rows.findIndex((r) => r.date === endDate);
  if (i < 0) return null;
  const win = rows.slice(Math.max(0, i - n + 1), i + 1);
  const s = (key) => win.reduce((a, r) => a + r[key], 0);
  return { main: s('main'), huge: s('huge'), small: s('small'), days: win.length };
};
for (const d of ['2026-08-27', '2026-08-28']) {
  const c5 = cum(d, 5), c10 = cum(d, 10);
  if (c5) console.log(`\n${d} 前5日累计: 主力 ${(c5.main / 1e8).toFixed(2)}亿 超大单 ${(c5.huge / 1e8).toFixed(2)}亿 小单 ${(c5.small / 1e8).toFixed(2)}亿`);
  if (c10) console.log(`${d} 前10日累计: 主力 ${(c10.main / 1e8).toFixed(2)}亿 超大单 ${(c10.huge / 1e8).toFixed(2)}亿 小单 ${(c10.small / 1e8).toFixed(2)}亿`);
}
