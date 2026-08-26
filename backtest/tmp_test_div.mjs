const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET&columns=ALL&filter=(SECURITY_CODE%3D%22600036%22)&pageNumber=1&pageSize=200&sortColumns=EX_DIVIDEND_DATE&sortTypes=1';
const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Referer': 'https://data.eastmoney.com/' } });
console.log('HTTP', res.status);
const j = await res.json();
const rows = j?.result?.data || [];
console.log('rows:', rows.length);
if (rows.length) {
  const k = Object.keys(rows[0]).filter((x) => /DATE|RATIO|BONUS|ALLOT|PLAN|DIVIDEND/i.test(x));
  console.log('fields:', k.join(','));
  for (const r of rows.slice(0, 3)) {
    console.log(JSON.stringify(Object.fromEntries(Object.entries(r).filter(([x]) => k.includes(x)))));
  }
  console.log('...');
  for (const r of rows.slice(-2)) {
    console.log(JSON.stringify(Object.fromEntries(Object.entries(r).filter(([x]) => k.includes(x)))));
  }
}
