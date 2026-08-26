const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    const res = await fetch('https://vip.stock.finance.sina.com.cn/corp/go.php/vISSUE_ShareBonus/stockid/600036.phtml', {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' },
    });
    const html = await res.text();
    console.log('状态', res.status, '长度', html.length);
    // 提取表格部分
    const m = html.match(/<table[^>]*id="sharebonus_1"[^>]*>[\s\S]*?<\/table>/i) || html.match(/<table[\s\S]*?除权除息日[\s\S]*?<\/table>/i);
    if (m) {
      const rows = m[0].match(/<tr[\s\S]*?<\/tr>/g) || [];
      console.log('行数', rows.length);
      for (const r of rows.slice(0, 12)) {
        const cells = (r.match(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g) || []).map((c) => c.replace(/<[^>]+>/g, '').trim());
        console.log(cells.join(' | '));
      }
    } else {
      console.log('未找到表格，输出前2000字符:');
      console.log(html.slice(0, 2000));
    }
  } catch (e) {
    console.log('失败:', e.message);
  }
})();
