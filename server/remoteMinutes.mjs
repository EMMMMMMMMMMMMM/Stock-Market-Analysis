/** 分时洞察与既有分钟地基共用的第三方分钟解析；本模块只请求网络，不接触本地文件。 */
const bareCode = (code) => String(code).replace(/^(sh|sz|bj)(?=\d{6}$)/i, '');
function marketOf(code) {
  if (/^(sh|sz|bj)\d{6}$/i.test(code)) return code.slice(0, 2).toLowerCase();
  const c = bareCode(code);
  return /^92/.test(c) ? 'bj' : /^[569]/.test(c) ? 'sh' : /^[023]/.test(c) || /^1[568]/.test(c) ? 'sz' : 'bj';
}
async function fetchJson(url, timeout = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const response = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  } finally { clearTimeout(timer); }
}

export async function fetchMinute(code) {
  const bare = bareCode(code);
  const sym = `${marketOf(code)}${bare}`;
  const json = await fetchJson(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${sym}`);
  const rows = json?.data?.[sym]?.data?.data;
  const prevClose = +json?.data?.[sym]?.qt?.[sym]?.[4];
  if (!Array.isArray(rows) || !rows.length || !Number.isFinite(prevClose) || prevClose <= 0) throw new Error('分时数据为空');
  const isStar = /^68[89]/.test(bare);
  let previousVolume = 0;
  let cumulativePV = 0;
  const items = rows.filter((row) => row.slice(0, 4) <= '1500').map((row) => {
    const [time, rawPrice, rawVolume, rawAmount] = row.split(' ');
    const price = +rawPrice;
    const totalVolume = +rawVolume;
    const volume = Math.max(0, totalVolume - previousVolume);
    previousVolume = totalVolume;
    const amount = +rawAmount;
    let avg;
    if (totalVolume > 0 && Number.isFinite(amount) && amount > 0) avg = amount / (totalVolume * (isStar ? 1 : 100));
    else { cumulativePV += price * volume; avg = totalVolume > 0 ? cumulativePV / totalVolume : price; }
    return { time: `${time.slice(0, 2)}:${time.slice(2)}`, price, avg: +avg.toFixed(3), volume };
  });
  return { prevClose, items };
}

export async function fetchMinuteKLine(code) {
  const secid = `${marketOf(code) === 'sh' ? 1 : 0}.${bareCode(code)}`;
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57&klt=5&fqt=0&end=20500101&lmt=100000`;
  const json = await fetchJson(url, 15000);
  const klines = json?.data?.klines;
  if (!Array.isArray(klines) || !klines.length) throw new Error('分钟K数据为空');
  return klines;
}

export function klt5ToDayItems(code, klines) {
  const isStar = /^68[89]/.test(bareCode(code));
  const days = new Map();
  for (const line of klines) {
    const parts = String(line).split(',');
    const [day, hm] = parts[0].split(' ');
    if (!day || !hm) continue;
    const close = +parts[2];
    const volume = +parts[5];
    const amount = +parts[6];
    let record = days.get(day);
    if (!record) { record = { items: [], cumVol: 0, cumAmt: 0, close }; days.set(day, record); }
    record.cumVol += volume;
    record.cumAmt += amount;
    record.close = close;
    record.items.push({ time: hm, price: close, avg: +(record.cumAmt / (record.cumVol * 100)).toFixed(3), volume: Math.round(volume * (isStar ? 100 : 1)) });
  }
  return days;
}
