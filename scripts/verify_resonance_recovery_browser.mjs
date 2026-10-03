/** 共振缺项恢复、目标交易日保护和相同日K主动诊断的受控浏览器验收，隔离用户数据。 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
});
const allErrors = [];
const days = Array.from({ length: 180 }, (_, i) => new Date(Date.UTC(2026, 3, 4 + i)))
  .filter((date) => date.getUTCDay() > 0 && date.getUTCDay() < 6).slice(-120);
const bars = days.map((date, i) => [date.toISOString().slice(0, 10), String(100 + i), String(101 + i), String(102 + i), String(99 + i), '10000']);
assert.equal(bars.at(-1)[0], '2026-09-30');
const minutes = Array.from({ length: 40 }, (_, i) => ({
  time: `${String(9 + Math.floor((30 + i) / 60)).padStart(2, '0')}:${String((30 + i) % 60).padStart(2, '0')}`,
  price: 1200 + i + i % 2,
}));

async function fixturePage({ oldMinutes = false, missingBenchmark = false, hangSector = false, hangBenchmark = false } = {}) {
  const page = await browser.newPage();
  const control = { oldMinutes, missingBenchmark, hangSector, hangBenchmark, newsFailed: true, sectorCalls: 0, minuteCalls: 0, benchmarkCalls: 0, saved: [] };
  page.on('pageerror', (error) => allErrors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error') allErrors.push(entry.text()); });
  await page.evaluateOnNewDocument(() => {
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { if (args.length === 0) super('2026-09-30T08:00:00Z'); else super(...args); }
      static now() { return RealDate.now(); }
    };
  });
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const url = new URL(request.url());
    const respond = (body) => request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (url.pathname === '/api/watchlist') return respond({ stocks: [{ code: '600519', name: '贵州茅台', group: '', signal: null }], groups: [] });
    if (url.pathname === '/api/account') return respond({ accounts: [], trades: [] });
    if (url.pathname === '/api/workbench') return respond({ plans: [], diaries: [], notes: [] });
    if (url.pathname === '/api/alerts') return respond({ rules: [], events: [] });
    if (url.pathname === '/api/engine/status') return respond({ persisted: { closeScanDate: '2026-09-30' } });
    if (url.pathname.endsWith('/comm/web/getListInfo') || url.pathname.startsWith('/api/news/')) {
      return setTimeout(() => respond({ data: { list: control.newsFailed ? [] : [{
        Art_Code: 'controlled-news', Art_Title: '受控资讯恢复成功', Art_ShowTime: '2026-09-30 15:00:00',
        Art_OriginUrl: 'https://stock.eastmoney.com/controlled-news.html',
      }] } }), 500);
    }
    if (url.pathname === '/api/quant/snapshot' && request.method() === 'POST') {
      const snapshot = JSON.parse(request.postData());
      control.saved.push(snapshot);
      return respond({ ok: true, data: { snapshotId: snapshot.snapshotId } });
    }
    if (url.pathname === '/api/qt/ulist.np/get') {
      const secids = (url.searchParams.get('secids') || '').split(',');
      return respond({ data: { diff: secids.map((secid) => {
        const [market, code] = secid.split('.');
        return { f12: code, f13: Number(market), f14: code === '600519' ? '贵州茅台' : '受控基金', f2: 125862, f3: 180, f8: 120, f10: 150, f17: 124000, f22: 0 };
      }) } });
    }
    if (url.pathname === '/api/qt/stock/get') {
      if ((url.searchParams.get('secid') || '').startsWith('90.')) return respond({ data: { f3: 2, f104: 10, f105: 10 } });
      control.sectorCalls++;
      if (control.hangSector) return;
      return respond({ data: { f58: '贵州茅台', f127: '白酒' } });
    }
    if (url.pathname === '/api/qt/clist/get') {
      const members = (url.searchParams.get('fs') || '').startsWith('b:');
      return respond({ data: { total: 1, diff: members
        ? [{ f12: '600519', f14: '贵州茅台', f2: 1258.62, f3: 1.8, f6: 100000, f20: 10000000 }]
        : [{ f12: 'BK0475', f14: '白酒' }] } });
    }
    if (url.pathname === '/appstock/app/minute/query') {
      control.minuteCalls++;
      const symbol = url.searchParams.get('code');
      const qt = Array(40).fill(''); qt[4] = '1200';
      const date = control.oldMinutes ? '20260929' : '20260930';
      return respond({ data: { [symbol]: { data: { date, data: minutes.map((point, i) => `${point.time.replace(':', '')} ${point.price} ${i + 1} ${(i + 1) * point.price * 100}`) }, qt: { [symbol]: qt } } } });
    }
    if (url.pathname === '/api/qt/stock/trends2/get') {
      const date = control.oldMinutes ? '2026-09-29' : '2026-09-30';
      return respond({ data: { preClose: 1200, trends: minutes.map((point) => `${date} ${point.time},${point.price},1,,${point.price}`) } });
    }
    if (url.pathname === '/appstock/app/fqkline/get') {
      const [symbol, period] = url.searchParams.get('param').split(',');
      if (symbol === 'sh000300') control.benchmarkCalls++;
      if (symbol === 'sh000300' && control.hangBenchmark) return;
      return respond({ data: { [symbol]: { [`qfq${period}`]: symbol === 'sh000300' && control.missingBenchmark ? [] : bars } } });
    }
    if (url.port !== '5173' || url.pathname.startsWith('/api/') || url.pathname === '/favicon.ico') return respond({});
    request.continue();
  });
  return { page, control };
}

async function clickText(page, selector, text) {
  await page.evaluate(({ selector, text }) => {
    const item = [...document.querySelectorAll(selector)].find((node) => node.textContent.includes(text));
    if (!item) throw new Error(`未找到：${text}`);
    item.click();
  }, { selector, text });
}

try {
  const timeout = await fixturePage({ hangSector: true });
  await timeout.page.goto('http://127.0.0.1:5173/stock', { waitUntil: 'domcontentloaded' });
  await timeout.page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent.includes('板块测算中'));
  await timeout.page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent.includes('板块数据失败'), { timeout: 12_000 });
  timeout.control.hangSector = false;
  await timeout.page.evaluate(() => document.querySelector('.stock-table tbody tr button[title="重新拉取共振数据"]').click());
  await timeout.page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent.includes('健康同步'));
  assert.ok(timeout.page.url().endsWith('/stock'));
  await timeout.page.close();
  const list = await fixturePage({ oldMinutes: true });
  await list.page.goto('http://127.0.0.1:5173/stock', { waitUntil: 'domcontentloaded' });
  await list.page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent.includes('数据不足不可判断'));
  assert.equal(await list.page.$eval('.stock-table tbody tr', (row) => row.textContent.includes('健康同步')), false);
  await list.page.waitForFunction(() => [...document.querySelectorAll('.stock-table tbody tr button')].some((button) => button.textContent === '重试' && !button.disabled));
  const countBefore = list.control.minuteCalls;
  list.control.oldMinutes = false;
  await list.page.waitForFunction(() => document.querySelector('.stock-table tbody tr')?.textContent.includes('健康同步'), { timeout: 38_000 });
  assert.ok(list.control.minuteCalls > countBefore);
  assert.ok(list.page.url().endsWith('/stock'));
  await list.page.close();

  const detail = await fixturePage({ oldMinutes: true });
  await detail.page.goto('http://127.0.0.1:5173/stock/600519', { waitUntil: 'domcontentloaded' });
  await detail.page.waitForFunction(() => [...document.querySelectorAll('.panel.sec')].some((panel) => panel.textContent.includes('共振状态:') && panel.textContent.includes('数据不足不可判断')));
  detail.control.oldMinutes = false;
  // 人工重试须立即绕过旧分钟缓存，不能要求用户等待缓存到期
  await detail.page.evaluate(() => {
    const panel = [...document.querySelectorAll('.panel.sec')].find((node) => node.textContent.includes('共振状态:'));
    [...panel.querySelectorAll('button')].find((button) => button.textContent === '重试').click();
  });
  await detail.page.waitForFunction(() => [...document.querySelectorAll('.panel.sec')].some((panel) => panel.textContent.includes('共振状态:') && panel.textContent.includes('健康同步')));
  await detail.page.close();

  const diagnostic = await fixturePage({ hangBenchmark: true });
  await diagnostic.page.goto('http://127.0.0.1:5173/stock/159242', { waitUntil: 'domcontentloaded' });
  await diagnostic.page.waitForSelector('.detail-price');
  await clickText(diagnostic.page, 'button', 'AI量化');
  await diagnostic.page.waitForFunction(() => !!document.querySelector('.ant-drawer-body .ant-tabs-tab'));
  await clickText(diagnostic.page, '.ant-tabs-tab', '原始数据');
  const readSnapshot = () => diagnostic.page.$eval('.ant-drawer-body pre', (pre) => JSON.parse(pre.textContent));
  await diagnostic.page.waitForFunction(() => { const pre = document.querySelector('.ant-drawer-body pre'); return pre && JSON.parse(pre.textContent).metrics.dailyKCompletionStatus === 'complete_close_scan'; });
  const first = await readSnapshot();
  assert.equal(first.metrics.rs5d, null);
  const before = diagnostic.control.benchmarkCalls;
  diagnostic.control.hangBenchmark = false;
  diagnostic.control.missingBenchmark = false;
  await clickText(diagnostic.page, 'button', '刷新诊断');
  await diagnostic.page.waitForFunction(() => { const pre = document.querySelector('.ant-drawer-body pre'); return pre && typeof JSON.parse(pre.textContent).metrics.rs5d === 'number'; });
  const refreshed = await readSnapshot();
  assert.ok(diagnostic.control.benchmarkCalls > before);
  assert.notEqual(first.snapshotId, refreshed.snapshotId);
  assert.ok(diagnostic.control.saved.some((snapshot) => typeof snapshot.metrics.rs5d === 'number'));
  const savesBefore = diagnostic.control.saved.length;
  await clickText(diagnostic.page, 'button', '刷新诊断');
  await diagnostic.page.waitForFunction(() => [...document.querySelectorAll('button')].some((button) => button.textContent.includes('刷新诊断') && !button.disabled && !button.classList.contains('ant-btn-loading')));
  assert.equal(diagnostic.control.saved.length, savesBefore);
  const unchanged = await readSnapshot();
  assert.ok(diagnostic.control.saved.some((snapshot) => snapshot.snapshotId === unchanged.snapshotId));
  assert.notEqual(unchanged.contextId, refreshed.contextId);
  await clickText(diagnostic.page, '.ant-tabs-tab', '板块身位');
  await diagnostic.page.waitForFunction(() => document.querySelector('.ant-drawer-body')?.innerText.includes('ETF'));
  await clickText(diagnostic.page, '.ant-tabs-tab', '历史后验');
  await diagnostic.page.waitForFunction(() => document.querySelector('.ant-drawer-body')?.innerText.includes('快照后验数据排队收盘计算中'));
  await clickText(diagnostic.page, '.ant-tabs-tab', '关联资讯');
  await diagnostic.page.waitForSelector('.ant-drawer-body .ant-skeleton');
  await diagnostic.page.waitForFunction(() => document.querySelector('.ant-drawer-body')?.innerText.includes('财经快讯拉取失败'));
  diagnostic.control.newsFailed = false;
  await clickText(diagnostic.page, '.ant-drawer-body button', '重新加载资讯');
  await diagnostic.page.waitForFunction(() => document.querySelector('.ant-drawer-body')?.innerText.includes('受控资讯恢复成功'));
  await clickText(diagnostic.page, '.ant-tabs-tab', '诊断提问');
  await diagnostic.page.waitForSelector('.ant-drawer-body .ai-question-card-btn');
  assert.equal(await diagnostic.page.$eval('.ant-drawer-body .ai-question-card-btn', (button) => button.getAttribute('aria-expanded')), 'true');
  await diagnostic.page.click('.ant-drawer-body .ai-question-card-btn');
  await diagnostic.page.waitForFunction(() => document.querySelector('.ant-drawer-body .ai-question-card-btn')?.getAttribute('aria-expanded') === 'false');
  await diagnostic.page.click('.ant-drawer-body .ai-question-card-btn');
  await diagnostic.page.waitForFunction(() => document.querySelector('.ant-drawer-body .ai-question-card-btn')?.getAttribute('aria-expanded') === 'true');
  assert.equal(await diagnostic.page.$eval('.ant-drawer-body .ai-question-card-btn', (button) => button.getAttribute('aria-expanded')), 'true');
  assert.equal(allErrors.length, 0, allErrors.join('\n'));
  console.log(JSON.stringify({ routes: ['/stock', '/stock/600519', '/stock/159242'], states: ['行业超时失败与重试恢复', '旧交易日挂起', '恒定报价自动恢复', '人工重试恢复', '同日K基准恢复刷新', '相同内容保存去重'], runtimeAndConsoleErrors: allErrors }));
} finally {
  await browser.close();
}
