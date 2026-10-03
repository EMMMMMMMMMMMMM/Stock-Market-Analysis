/** 受控验证自选股报价、板块失败与重试，不读取或写入用户数据。 */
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
  let sectorCalls = 0;
  let recoverSector = false;
  let recoverQuote = false;
  let missingRatioPhase = false;
  await page.exposeFunction('getSectorCallsForTest', () => sectorCalls);
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error') consoleErrors.push(entry.text()); });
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
    const parsed = new URL(request.url());
    const respond = (body) => request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (parsed.pathname === '/api/watchlist') return respond({ stocks: [{ code: '600519', name: '贵州茅台', group: '', signal: null }], groups: [] });
    if (parsed.pathname === '/api/account') return respond({ accounts: [], trades: [] });
    if (parsed.pathname === '/api/workbench') return respond({ plans: [], diaries: [], notes: [] });
    if (parsed.pathname === '/api/alerts') return respond({ rules: [], events: [] });
    if (parsed.pathname === '/api/qt/ulist.np/get' && parsed.searchParams.get('secids') === '1.600519') {
      quoteCalls++;
      return respond({ data: { diff: quoteCalls <= 2 || recoverQuote ? [{ f12: '600519', f13: 1, f14: '贵州茅台', f2: 125862, f3: missingRatioPhase ? 180 + quoteCalls : 180, f8: 120, f10: missingRatioPhase ? 0 : 150, f17: 124000, f22: 0 }] : [] } });
    }
    if (parsed.pathname === '/api/qt/stock/get' && parsed.searchParams.get('secid') === '1.600519') {
      sectorCalls++;
      return respond(recoverSector ? { data: { f58: '贵州茅台', f127: '' } } : {});
    }
    if (parsed.port !== '5173' || parsed.pathname.startsWith('/api/') || parsed.pathname === '/favicon.ico') return respond({});
    request.continue();
  });

  await page.goto('http://127.0.0.1:5173/stock', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent?.includes('1258.62'));
  try { await page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent?.includes('板块数据失败')); }
  catch (error) {
    console.error(JSON.stringify({ quoteCalls, sectorCalls, row: await page.$eval('.stock-table tbody tr', (row) => row.textContent), runtimeErrors, consoleErrors }));
    throw error;
  }
  recoverSector = true;
  await page.evaluate(() => [...document.querySelectorAll('.stock-table tbody tr button')].find((button) => button.textContent?.trim() === '重试')?.click());
  try { await page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent?.includes('未关联行业')); }
  catch (error) {
    console.error(JSON.stringify({ quoteCalls, sectorCalls, row: await page.$eval('.stock-table tbody tr', (row) => row.textContent), runtimeErrors, consoleErrors }));
    throw error;
  }
  try { await page.waitForFunction(() => {
    const row = document.querySelector('.stock-table tbody tr');
    return row?.children[3]?.textContent?.trim() === '—' && !row?.textContent?.includes('1258.62') && !row?.textContent?.includes('健康同步');
  }, { timeout: 20_000 }); } catch (error) {
    console.error(JSON.stringify({ quoteCalls, sectorCalls, row: await page.$eval('.stock-table tbody tr', (row) => row.textContent), runtimeErrors, consoleErrors }));
    throw error;
  }
  recoverQuote = true;
  await page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent?.includes('1258.62'), { timeout: 20_000 });
  const sectorBeforeMissingRatio = sectorCalls;
  missingRatioPhase = true;
  await page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.children[7]?.textContent?.trim() === '0.00', { timeout: 10_000 });
  await page.waitForFunction(async (baseline) => (await globalThis.getSectorCallsForTest()) > baseline, { timeout: 10_000 }, sectorBeforeMissingRatio);
  const sectorCallsAtMissingRatio = sectorCalls;
  await page.waitForFunction(async (baseline) => (await globalThis.getSectorCallsForTest()) > baseline, { timeout: 36_000 }, sectorCallsAtMissingRatio);
  if (sectorCalls > sectorCallsAtMissingRatio + 2) throw new Error(`量比缺失时请求过密：${sectorCallsAtMissingRatio} → ${sectorCalls}`);
  const rowAfterRefresh = await page.$eval('.stock-table tbody tr', (row) => row.textContent);
  if (rowAfterRefresh.includes('健康同步') || !rowAfterRefresh.includes('不适用')) throw new Error(`缺量比后共振误判：${rowAfterRefresh}`);
  if (runtimeErrors.length || consoleErrors.length) throw new Error(JSON.stringify({ runtimeErrors, consoleErrors }));
  console.log(JSON.stringify({ route: '/stock', quoteCalls, sectorCalls, states: ['报价成功', '板块失败', '重试后无行业', '报价失效', '自动恢复', '缺量比持续变动后节流刷新'], runtimeErrors, consoleErrors }));
} finally {
  await browser.close();
}
