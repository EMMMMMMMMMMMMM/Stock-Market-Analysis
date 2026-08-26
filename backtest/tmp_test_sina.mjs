const url = 'https://vip.stock.finance.sina.com.cn/corp/go.php/vISSUE_ShareBonus/stockid/601012.phtml';
const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
console.log('HTTP', res.status);
const html = await res.text();
console.log('len:', html.length);
// 提取表格行
const rows = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || [];
console.log('tr rows:', rows.length);
const strip = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
for (const r of rows) {
  const tds = r.match(/<td[^>]*>[\s\S]*?<\/td>/g) || [];
  if (tds.length >= 4) {
    const vals = tds.map(strip);
    if (vals.some((v) => /\d/.test(v))) console.log(vals.join(' | '));
  }
}
