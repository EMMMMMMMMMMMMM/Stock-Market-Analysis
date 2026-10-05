/** 独立播放按钮的受控浏览器验收；拦截业务接口，不写入用户数据。 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
});
const label = '收盘后分时播放动效';
const selector = `button[aria-label="${label}"]`;
const errors = [];
const minutes = [...Array.from({ length: 121 }, (_, i) => 570 + i), ...Array.from({ length: 121 }, (_, i) => 780 + i)]
  .map((minute, i) => `${String(Math.floor(minute / 60)).padStart(2, '0')}${String(minute % 60).padStart(2, '0')} ${10 + i / 1000} ${i + 1} ${(i + 1) * 1000}`);
const bars = Array.from({ length: 120 }, (_, i) => [new Date(Date.UTC(2026, 5, 3 + i)).toISOString().slice(0, 10), '10', '10.1', '10.2', '9.9', '10000']);

async function fixturePage(mode = 'ok') {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const control = { mode, pending: [] };
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error') errors.push(entry.text()); });
  await page.evaluateOnNewDocument(() => {
    const RealDate = Date;
    window.__playbackTime = '2026-09-30T06:59:00Z';
    globalThis.Date = class extends RealDate {
      constructor(...args) { if (!args.length) super(window.__playbackTime); else super(...args); }
      static now() { return RealDate.now(); }
    };
    localStorage.setItem('stock-chart-layer-settings-v1', JSON.stringify({ intraday: { playback: true, insight: true } }));
  });
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const url = new URL(request.url());
    const respond = (body) => request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (url.pathname === '/appstock/app/minute/query') {
      const finish = () => {
        const symbol = url.searchParams.get('code');
        const qt = Array(40).fill(''); qt[4] = '10';
        const rows = control.mode === 'empty' ? ['1510 10 1 1000'] : control.mode === 'incomplete' ? minutes.slice(0, 40) : minutes;
        return respond(control.mode === 'fail' ? {} : { data: { [symbol]: { data: { date: '20260930', data: rows }, qt: { [symbol]: qt } } } });
      };
      if (control.mode === 'loading') return control.pending.push(finish);
      return finish();
    }
    if (url.pathname === '/appstock/app/fqkline/get') {
      const [symbol, period] = url.searchParams.get('param').split(',');
      return respond({ data: { [symbol]: { [`qfq${period}`]: bars } } });
    }
    if (url.pathname === '/api/market/quotes') return respond({ data: { diff: (url.searchParams.get('secids') || '').split(',').map((secid) => {
      const [market, code] = secid.split('.');
      return { f12: code, f13: Number(market), f14: '受控基金', f2: 10, f3: 1, f8: 1, f10: 1, f17: 9.9, f22: 0 };
    }) } });
    if (url.pathname === '/api/account') return respond({ accounts: [], trades: [] });
    if (url.pathname === '/api/watchlist') return respond({ stocks: [], groups: [] });
    if (url.pathname === '/api/workbench') return respond({ plans: [], diaries: [], notes: [] });
    if (url.pathname === '/api/alerts') return respond({ rules: [], events: [] });
    if (url.pathname === '/api/engine/status') return respond({ persisted: { closeScanDate: '2026-09-30' } });
    if (url.port !== '5173' || url.pathname.startsWith('/api/') || url.pathname === '/favicon.ico') return respond({});
    request.continue();
  });
  await page.goto('http://127.0.0.1:5173/stock/515050', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(selector);
  return { page, control };
}

async function clickText(page, text) {
  await page.evaluate((text) => {
    const button = [...document.querySelectorAll('button')].find((button) => button.textContent.replace(/\s+/g, '') === text.replace(/\s+/g, ''));
    if (!button) throw new Error(`按钮不存在：${text}`);
    button.click();
  }, text);
}
async function playing(page, expected, text = '暂停') {
  try {
    await page.waitForFunction((expected, text) => [...document.querySelectorAll('.kline-chart-area button')].some((button) => button.textContent.replace(/\s+/g, '') === text) === expected, { timeout: 6_000 }, expected, text);
  } catch (error) {
    console.error(await page.evaluate(() => {
      const button = document.querySelector('button[aria-label="收盘后分时播放动效"]');
      const box = button?.getBoundingClientRect();
      return { clock: new Date().toISOString(), disabled: button?.disabled, box: box?.toJSON(), hit: box && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.outerHTML, chart: document.querySelector('.kline-chart-area')?.textContent.slice(-500) };
    }));
    throw error;
  }
}
async function setClock(page, clock) { await page.evaluate((clock) => { window.__playbackTime = `2026-09-30T${clock}Z`; }, clock); }

try {
  const { page } = await fixturePage();
  await page.waitForSelector('.kline-chart-area svg');
  assert.equal(await page.$eval(selector, (button) => button.disabled), true);
  await page.click(selector);
  await playing(page, false);
  const button = await page.$(selector);
  const wrapper = await button.evaluateHandle((element) => element.parentElement);
  await wrapper.asElement().hover();
  await page.waitForFunction(() => [...document.querySelectorAll('[role="tooltip"]')].some((element) => element.textContent === '收盘后分时播放动效'));
  await clickText(page, '图表标注筛选');
  await page.waitForSelector('.ant-popover');
  assert.equal(await page.$eval('.ant-popover', (element) => element.textContent.includes('收盘后分时')), false);
  assert.equal(await page.$eval('.ant-popover input', (element) => element.checked), true);
  await clickText(page, '恢复默认');
  assert.equal(await page.$eval('.ant-popover', (element) => [...element.querySelectorAll('label')].find((label) => label.textContent.includes('最高/最低'))?.querySelector('input').checked), false);
  await page.mouse.click(20, 20);

  // 时间跨越收盘，不刷新页面也必须启用。
  await setClock(page, '07:00:00');
  await page.waitForFunction((selector) => !document.querySelector(selector).disabled, {}, selector);
  assert.equal(await page.evaluate((selector) => {
    const play = document.querySelector(selector).getBoundingClientRect();
    const filter = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === '图表标注筛选').getBoundingClientRect();
    return play.left >= filter.right && Math.abs(play.top - filter.top) < 3;
  }, selector), true);
  await page.click('.kline-chart-area svg');
  await playing(page, false);
  const fullLine = await page.$eval('.kline-chart-area polyline', (line) => line.getAttribute('points'));
  await page.click(selector);
  await playing(page, true);
  await clickText(page, '暂停');
  await playing(page, true, '继续');
  const pausedLine = await page.$eval('.kline-chart-area polyline', (line) => line.getAttribute('points'));
  assert.notEqual(pausedLine, fullLine, '播放从部分分时点开始');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await page.$eval('.kline-chart-area polyline', (line) => line.getAttribute('points')), pausedLine, '暂停时曲线不前进');
  await clickText(page, '继续');
  await playing(page, true);
  await page.waitForFunction((pausedLine) => document.querySelector('.kline-chart-area polyline')?.getAttribute('points') !== pausedLine, {}, pausedLine);
  await clickText(page, '停止');
  await playing(page, false);
  assert.equal(await page.$eval('.kline-chart-area polyline', (line) => line.getAttribute('points')), fullLine, '停止恢复完整分时图');
  await page.click(selector);
  await playing(page, true);
  await clickText(page, '日K');
  await page.waitForSelector('.kline-chart-area svg');
  assert.equal(await page.$(selector), null);
  await clickText(page, '分时');
  await page.waitForSelector(selector);
  await playing(page, false);
  await page.click(selector);
  await playing(page, true);
  await page.goto('http://127.0.0.1:5173/stock/515051', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.kline-chart-area svg');
  await playing(page, false);
  await page.setViewport({ width: 768, height: 1024 });
  assert.equal(await page.$eval(selector, (button) => button.getBoundingClientRect().right < innerWidth), true);
  await page.close();

  // 独立验证加载、失败、空数据与不完整数据，避免旧成功数据掩盖禁用状态。
  for (const mode of ['loading', 'fail', 'empty', 'incomplete']) {
    const { page, control } = await fixturePage(mode);
    await setClock(page, '07:01:00');
    if (mode === 'loading') await page.waitForSelector('.kline-chart-area .chart-skeleton');
    if (mode === 'fail') await page.waitForSelector('.kline-chart-area .data-fail button');
    if (mode === 'empty') await page.waitForFunction(() => document.querySelector('.kline-chart-area')?.textContent.includes('今日暂无分时成交'));
    if (mode === 'incomplete') await page.waitForSelector('.kline-chart-area svg');
    assert.equal(await page.$eval(selector, (button) => button.disabled), true, `${mode} 时禁用`);
    if (mode === 'loading' || mode === 'fail') {
      control.mode = 'ok';
      if (mode === 'loading') { await page.waitForFunction(() => document.querySelector('.chart-skeleton')); control.pending.splice(0).forEach((finish) => finish()); }
      else await page.click('.kline-chart-area .data-fail button');
      await page.waitForSelector('.kline-chart-area svg');
      await page.waitForFunction((selector) => !document.querySelector(selector).disabled, {}, selector);
      await page.click(selector);
      await playing(page, true);
    }
    await page.close();
  }
  assert.deepEqual(errors, [], '运行时及控制台不得有报错');
  console.log(JSON.stringify({ route: '/stock/515050', checks: ['筛选旁图标与提示', '旧偏好不自动播放', '未收盘禁用及跨收盘启用', '直接播放/暂停/继续/停止', '切周期/换股不重播', '三态与数据边界', '失败重试恢复', '窄屏可见'], errors }));
} finally { await browser.close(); }
