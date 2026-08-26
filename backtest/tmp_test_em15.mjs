const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=1.600036&klt=101&fqt=2&beg=20100101&end=20260826&lmt=1000000&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58';
const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://quote.eastmoney.com/' } });
console.log('HTTP', res.status);
const j = await res.json();
const kl = j?.data?.klines || [];
console.log('bars:', kl.length, ' name:', j?.data?.name);
if (kl.length) { console.log('first:', kl[0]); console.log('mid:', kl[Math.floor(kl.length / 2)]); console.log('last:', kl.at(-1)); }
