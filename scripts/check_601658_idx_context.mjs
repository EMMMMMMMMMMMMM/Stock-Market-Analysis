// 8-28 场景核查：上证指数环境状态 + 601658 相对强弱（RS20）+ 信号日前后逐日对照
// 用法：node scripts/check_601658_idx_context.mjs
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
const kUrl = (secid) => `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&lmt=80&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`;
const load = async (secid) => {
  const j = await (await fetchRetry(kUrl(secid))).json();
  return (j.data?.klines ?? []).map((r) => {
    const [d, o, c] = r.split(',');
    return { date: d, close: +c };
  });
};

const idx = await load('1.000001');
const stk = await load('1.601658');
const di = idx.findIndex((x) => x.date === '2026-08-28');
const ds = stk.findIndex((x) => x.date === '2026-08-28');

const ma20 = (arr, i) => arr.slice(i - 19, i + 1).reduce((a, b) => a + b.close, 0) / 20;
console.log('=== 8-28 上证指数状态 ===');
console.log(`收盘 ${idx[di].close.toFixed(2)} | MA20 ${ma20(idx, di).toFixed(2)} | MA20上方: ${idx[di].close > ma20(idx, di)}`);
const mom20 = (idx[di].close / idx[di - 20].close - 1) * 100;
console.log(`指数20日动量: ${mom20.toFixed(2)}%`);

console.log('\n=== 8-28 601658 相对强弱 ===');
const smom = (stk[ds].close / stk[ds - 20].close - 1) * 100;
const rs20 = smom - mom20;
console.log(`个股20日动量: ${smom.toFixed(2)}% | RS20: ${rs20.toFixed(2)}% ${rs20 > 0 ? '(跑赢指数)' : '(跑输指数)'}`);

console.log('\n=== 8-26 ~ 9-02 指数 vs 601658 逐日 ===');
const prevClose = (arr, date) => {
  const i = arr.findIndex((x) => x.date === date);
  return i > 0 ? arr[i - 1].close : null;
};
for (let i = di - 2; i <= di + 3 && i < idx.length; i++) {
  const s = stk.find((x) => x.date === idx[i].date);
  if (!s) continue;
  const ic = ((idx[i].close / idx[i - 1].close - 1) * 100).toFixed(2);
  const sp = prevClose(stk, s.date);
  const sc = sp ? ((s.close / sp - 1) * 100).toFixed(2) : '—';
  console.log(`${idx[i].date}  上证 ${(ic > 0 ? '+' : '') + ic}%  邮储 ${(sc > 0 ? '+' : '') + sc}%  收 ${s.close.toFixed(2)}`);
}

// 指数 8-31 是否为普涨日（beta 日验证）
console.log('\n=== 8-28 至 9-02 指数三日累计 ===');
const i2 = idx.findIndex((x) => x.date === '2026-09-02');
if (i2 > 0) console.log(`上证 8-28 收 ${idx[di].close.toFixed(2)} → 9-02 收 ${idx[i2].close.toFixed(2)}（${((idx[i2].close / idx[di].close - 1) * 100).toFixed(2)}%）`);
