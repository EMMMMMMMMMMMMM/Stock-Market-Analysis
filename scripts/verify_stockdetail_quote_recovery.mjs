/** 验证详情页报价成功、失效、重试恢复三态，不写入用户数据。 */
import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
});

try {
  const page = await browser.newPage();
  const runtimeErrors = [];
  const consoleErrors = [];
  let quoteCalls = 0;
  let recover = false;
  page.on('pageerror', (error) => runtimeErrors.push(error.stack || error.message));
  page.on('console', (entry) => {
    if (entry.type() === 'error') consoleErrors.push(entry.text());
  });
  await page.evaluateOnNewDocument(() => {
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) {
        if (args.length === 0) super('2026-10-02T02:00:00Z');
        else super(...args);
      }
      static now() { return RealDate.now(); }
    };
  });
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const url = request.url();
    if (url.includes('/api/qt/ulist.np/get') && new URL(url).searchParams.get('secids') === '1.600519') {
      quoteCalls++;
      const valid = recover || quoteCalls <= 2;
      request.respond({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ data: { diff: valid
          ? [{ f12: '600519', f13: 1, f14: '贵州茅台', f2: 125862, f3: 180, f8: 120, f10: 150, f17: 124000, f22: 0 }]
          : [] } }),
      });
      return;
    }
    if (url.includes('/appstock/app/fqkline/get')) {
      const parsed = new URL(url);
      const [symbol, period] = parsed.searchParams.get('param').split(',');
      const rows = Array.from({ length: 120 }, (_, i) => {
        const date = new Date(Date.UTC(2026, 5, 5 + i)).toISOString().slice(0, 10);
        return [date, '1200', '1200', '1210', '1190', '10000'];
      });
      request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ data: { [symbol]: { [`qfq${period}`]: rows } } }) });
      return;
    }
    if (new URL(url).port !== '5173' || new URL(url).pathname.startsWith('/api/') || url.endsWith('/favicon.ico')) {
      const path = new URL(url).pathname;
      const body = path === '/api/account'
        ? { accounts: [{ id: 'test', name: '受控账户', total: 100000, available: 100000, frozen: 0 }], trades: [{ id: 'test-buy', accountId: 'test', code: '600519', name: '贵州茅台', direction: 'buy', price: 1200, qty: 100, time: '2026-09-30 10:00' }] }
        : path === '/api/workbench' ? { plans: [], diaries: [], notes: [] }
          : path === '/api/watchlist' ? { stocks: [], groups: [] }
            : path === '/api/alerts' ? { rules: [], events: [] } : {};
      request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
      return;
    }
    request.continue();
  });

  await page.goto('http://127.0.0.1:5173/stock/600519', { waitUntil: 'domcontentloaded' });
  try {
    await page.waitForFunction(() => document.querySelector('.detail-price')?.textContent?.includes('1258.62'), { timeout: 25_000 });
  } catch (error) {
    console.error(JSON.stringify({ quoteCalls, title: await page.title(), body: (await page.$eval('body', (body) => body.textContent)).slice(0, 800), runtimeErrors, consoleErrors }));
    throw error;
  }
  await page.waitForFunction(() => [...document.querySelectorAll('.sizer-field')].some((field) => field.textContent?.includes('入场价') && field.querySelector('input')?.value === '1258.62')
    && document.querySelector('.pos-bar')?.textContent?.includes('现价 1258.62')
    && document.querySelector('.pos-bar')?.textContent?.includes('浮动盈亏'));
  await page.evaluate(() => [...document.querySelectorAll('.period-tab')].find((tab) => tab.textContent === '日K')?.click());
  await page.waitForSelector('.kline-chart-area svg');
  try { await page.waitForFunction(() => {
    const price = document.querySelector('.detail-price');
    const entry = [...document.querySelectorAll('.sizer-field')].find((field) => field.textContent?.includes('入场价'))?.querySelector('input');
    const holding = document.querySelector('.pos-bar')?.textContent ?? '';
    return price?.textContent?.includes('现价拉取失败') && !price?.textContent?.includes('1258.62') && !!price.querySelector('button') && entry?.value === ''
      && holding.includes('持有 100 股') && holding.includes('报价失败，暂不可计算') && !holding.includes('现价 1258.62')
      && document.querySelector('.t-status')?.textContent?.includes('实时报价不可用')
      && document.querySelector('.res-period-hint')?.textContent?.includes('最近日 K 收盘价')
      && !!document.querySelector('.kline-chart-area svg');
  }, { timeout: 25_000 }); } catch (error) {
    console.error(JSON.stringify({ quoteCalls, price: await page.$eval('.detail-price', (el) => el.textContent), holding: await page.$eval('.pos-bar', (el) => el.textContent), tStatus: await page.$eval('.t-status', (el) => el.textContent), chart: await page.$eval('.kline-chart-area', (el) => el.textContent?.slice(0, 300)), runtimeErrors, consoleErrors }));
    throw error;
  }
  recover = true;
  await page.click('.detail-price button');
  await page.waitForFunction(() => document.querySelector('.detail-price')?.textContent?.includes('1258.62')
    && [...document.querySelectorAll('.sizer-field')].some((field) => field.textContent?.includes('入场价') && field.querySelector('input')?.value === '1258.62')
    && document.querySelector('.pos-bar')?.textContent?.includes('现价 1258.62'), { timeout: 25_000 });
  if (runtimeErrors.length) throw new Error(`运行时错误：${runtimeErrors.join('；')}`);
  if (consoleErrors.length) throw new Error(`控制台错误：${consoleErrors.join('；')}`);
  console.log(JSON.stringify({ route: '/stock/600519', quoteCalls, states: ['成功', '失败且旧价格撤销', '重试恢复'], runtimeErrors, consoleErrors }));
} finally {
  await browser.close();
}
