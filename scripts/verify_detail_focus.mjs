/** 简洁详情页受控浏览器验收；业务接口只读拦截，禁止写入用户数据。 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';
import { sellSignalBars, verifySignalPanels } from './verify_detail_signal_layout.mjs';
const appUrl = process.env.STOCK_APP_URL || 'http://127.0.0.1:5173';
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true, args: ['--no-sandbox', '--disable-gpu'] });
const errors = [];
const pendingRequests = [];
const minuteRows = [...Array.from({ length: 121 }, (_, i) => 570 + i), ...Array.from({ length: 121 }, (_, i) => 780 + i)].map((m, i) => `${String(Math.floor(m / 60)).padStart(2, '0')}${String(m % 60).padStart(2, '0')} ${10 + i / 1000} ${i + 1} ${(i + 1) * 1000}`);
const bars = Array.from({ length: 120 }, (_, i) => [new Date(Date.UTC(2026, 4, 20 + i)).toISOString().slice(0, 10), '10', '10.1', '10.2', '9.9', '10000']);
const items = Array.from({ length: 12 }, (_, i) => ({ code: i === 0 ? '300502' : String(600000 + i), name: i === 0 ? '受控新易盛' : `受控持仓${i}`, secid: `${i === 0 ? 0 : 1}.${i === 0 ? '300502' : String(600000 + i)}`, route: i === 0 ? '300502' : String(600000 + i), weight: 10 - i / 2 }));
const names = { fund: '资金动态', pressure: '压力位提示', news: '消息与事件', etf: 'ETF 成分与披露持仓' };
const panel = key => `[aria-label="${names[key]}"]`;

async function open(code = '601398', mode = 'ok') {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  const control = { mode, pending: [], counts: {} };
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', e => { if (e.type() === 'error') errors.push(e.text()); });
  await page.evaluateOnNewDocument(() => {
    const RealDate = Date;
    globalThis.Date = class extends RealDate { constructor(...args) { if (!args.length) super('2026-09-30T07:30:00Z'); else super(...args); } static now() { return RealDate.now(); } };
    localStorage.clear();
  });
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    const send = body => request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    const respond = (key, produce) => {
      control.counts[key] = (control.counts[key] || 0) + 1;
      if (control.mode === 'loading') { const finish = () => send(produce()); control.pending.push(finish); pendingRequests.push(finish); return; }
      return send(produce());
    };
    if (control.mode === 'liveDetail' && (url.pathname === '/api/market/sources' || url.pathname === '/api/market/quotes' || url.pathname.startsWith('/api/market/fund-flow/') || url.pathname.startsWith('/api/announcements/'))) return request.continue();
    if (control.mode === 'liveEtf' && (/\/api\/etf\/\d+\/holdings$/.test(url.pathname) || url.pathname === '/api/etf/holding-quotes')) return request.continue();
    if (control.mode === 'liveAnnouncements' && url.pathname.startsWith('/api/announcements/')) return request.continue();
    if (url.pathname === '/api/market/sources') return respond('sources', () => control.mode === 'statusFail' ? {} : { startedAt: '2026-09-30T00:00:00Z', threshold: 3, version: 1, channels: { quotes: {active:control.mode === 'isolated' ? 'eastmoney':'tencent', providers:[{id:'tencent',label:'腾讯行情',failures:control.mode === 'isolated' ? 3:0,isolated:control.mode === 'isolated'},{id:'eastmoney',label:'东方财富',failures:0,isolated:false}]}, funds:{active:'eastmoney-history',providers:[{id:'eastmoney-history',label:'东方财富历史资金',failures:0,isolated:false},{id:'sina',label:'新浪历史成交分布',failures:0,isolated:false}]}} });
    if (url.pathname.startsWith('/api/announcements/')) return respond('announcements', () => {
      const pageNumber = Number(url.searchParams.get('page') || 1);
      const titles = ['受控公司半年度报告', '受控公司股息派发公告', '受控公司拟回购公告', '受控公司收到监管处罚', '受控公司中标合同', '受控公司董事会决议', '受控公司年度报告', '受控公司分红实施'];
      const announcementCode = url.pathname.split('/').at(-1);
      const announcementItems = control.mode === 'emptyAnnouncements' ? [] : titles.map((title, i) => ({ id: `AN${pageNumber}${i}`, title, time: pageNumber === 1 ? '2026-09-29 16:00' : '2026-08-28 16:00', publishedAt: pageNumber === 1 ? '2026-09-29 16:00' : null, noticeDate: '2026-09-30', kind: 'announcement', topics: [], sentiment: 'neutral', source: '受控公司公告', url: `https://data.eastmoney.com/notices/detail/${announcementCode}/AN${pageNumber}${i}.html` }));
      return control.mode === 'announcementsFail' || control.mode === 'moreFail' && pageNumber > 1 ? {} : { code: announcementCode, page: pageNumber, pageSize: 100, total: control.mode === 'emptyAnnouncements' ? 0 : 201, items: announcementItems, source: '受控公告库', fetchedAt: '' };
    });
    if (/\/api\/etf\/\d+\/holdings$/.test(url.pathname)) return respond('etf', () => control.mode === 'fail' ? {} : control.mode === 'empty' ? { code, items: [], asOf: null, sourceUrl: 'https://fundf10.eastmoney.com/ccmx_515050.html' } : { code, asOf: '2026-06-30', items, scope: '受控最新已披露持仓，共12只（不代表实时全部成分）', source: '受控基金档案', sourceUrl: 'https://fundf10.eastmoney.com/ccmx_515050.html', fetchedAt: '2026-09-30T07:30:00Z' });
    if (url.pathname === '/appstock/app/fqkline/get') return respond('pressure', () => { const [symbol, period] = url.searchParams.get('param').split(','); return control.mode === 'fail' ? {} : { data: { [symbol]: { [`qfq${period}`]: control.mode === 'sellSignal' ? sellSignalBars : bars } } }; });
    if (url.pathname === '/appstock/app/minute/query') { const symbol = url.searchParams.get('code'); const qt = Array(40).fill(''); qt[4] = '10'; return send({ data: { [symbol]: { data: { date: '20260930', data: minuteRows }, qt: { [symbol]: qt } } } }); }
    if (url.hostname === 'qt.gtimg.cn') {
      const fields = Array(60).fill(''); fields[1] = 'Controlled'; fields[3] = '10'; fields[4] = '9.9';
      for (let i = 0; i < 5; i++) { fields[9 + i * 2] = String(10 - i * .01); fields[10 + i * 2] = String(100 + i * 10); fields[19 + i * 2] = String(10.01 + i * .01); fields[20 + i * 2] = String(150 + i * 10); }
      return request.respond({ status: 200, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' }, body: `v_controlled="${fields.join('~')}";` });
    }
    if (url.pathname === '/api/market/quotes' || url.pathname === '/api/qt/ulist.np/get' || url.pathname === '/api/etf/holding-quotes') {
      const isHolding = url.pathname === '/api/etf/holding-quotes' || url.searchParams.get('fltt') === '2';
      const ids = (url.searchParams.get('secids') || '').split(',');
      if (control.mode === 'sourceFail' && url.searchParams.get('source') === 'eastmoney') return send({status:'unavailable'});
      return send({ data: { diff: (isHolding && control.mode === 'quoteFail') || (!isHolding && control.mode === 'mainQuoteFail') ? [] : ids.filter((_, i) => !isHolding || i !== 11).map((secid, i) => { const [market, code] = secid.split('.'); return { f12: code, f13: Number(market), f14: '受控标的', sourceId: url.searchParams.get('source') === 'eastmoney' ? 'eastmoney' : 'tencent', source: url.searchParams.get('source') === 'eastmoney' ? '东方财富' : '腾讯行情', f2: url.pathname === '/api/market/quotes' ? url.searchParams.get('source') === 'eastmoney' ? 11.25 : 10 : 1000, f3: isHolding ? i === 0 ? 3.2 : -i / 10 : 1, f6: 320000000, f8: 1, f10: 1, f17: 9.9, f22: 0, f124: 1790751600 }; }) } });
    }
    if (url.pathname.startsWith('/api/market/fund-flow/')) return respond('fund', () => {
      const sina = url.searchParams.get('source') === 'sina'; const sourceId = url.searchParams.get('source') || 'auto';
      return control.mode === 'fail' || control.mode === 'sourceFail' && sourceId === 'eastmoney' ? {status:'unavailable'} : { code: url.pathname.split('/').at(-1), sourceId, basis: sina ? 'sina':'eastmoney', source: sina ? '受控新浪历史资金':'受控东方财富', sourceUrl: sina ? 'https://vip.stock.finance.sina.com.cn/moneyflow/' : 'https://data.eastmoney.com/', mainLabel: sina ? '大额净流入':'主力净流入', definition: sina ? '受控新浪独立分档':'受控东财分档', labels: sina ? ['超大单（新浪）','大单（新浪）','小单（新浪）','散单（新浪）']:['超大单','大单','中单','小单'], data: Array.from({ length: control.mode === 'short' ? 2 : 8 }, (_, i) => ({ date: '2026-09-' + (23 + i), main: i % 2 ? -10 : 20, mainPct: 2, breakdown: [0,0,0,0] })) };
    });
    if (url.pathname.includes('/fflow/daykline/get')) return respond('fund', () => ({ data: { klines: control.mode === 'fail' ? [] : Array.from({ length: control.mode === 'short' ? 2 : 8 }, (_, i) => `2026-09-${23 + i},${i % 2 ? -100000 : 200000},0,0,0,0,2,0`) } }));
    if (url.pathname.includes('/comm/web/getListInfo') || url.pathname.startsWith('/api/news/')) return respond('news', () => ({ data: { list: control.mode === 'fail' ? [] : Array.from({ length: 8 }, (_, i) => ({ Art_Code: String(i), Art_ShowTime: '2026-09-30 15:00:00', Art_Title: i === 0 ? '拟回购股份受控公告' : `受控相关新闻 ${i}`, Art_OriginUrl: `https://stock.eastmoney.com/a/${i}.html` })) } }));
    if (url.pathname === '/api/account') return send({ accounts: [], trades: [] });
    if (url.pathname === '/api/watchlist') return send({ stocks: [], groups: [] });
    if (url.pathname === '/api/workbench') return send({ plans: [], diaries: [], notes: [] });
    if (url.pathname === '/api/alerts') return send({ rules: [], events: [] });
    if (url.pathname === '/api/engine/status') return send({ persisted: { closeScanDate: '2026-09-30' } });
    if (url.origin !== appUrl || url.pathname.startsWith('/api/') || url.pathname === '/favicon.ico') return send({});
    request.continue();
  });
  await page.goto(`${appUrl}/stock/${code}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(panel('fund'));
  return { page, control };
}
async function waitText(page, selector, text) { await page.waitForFunction((s, t) => document.querySelector(s)?.textContent.includes(t), {}, selector, text); }
async function click(page, selector, text) {
  const found = await page.$$(selector);
  for (const node of found) if ((await node.evaluate(n => n.textContent)).includes(text)) { await node.evaluate(n => n.scrollIntoView({ block: 'center' })); await node.click(); return; }
  throw Error(`未找到按钮 ${text}`);
}
async function selectSource(page, label, option) {
  await page.click('[aria-label="' + label + '"]');
  // 精确命中已展开且可见的选项，排除上一选择器收起动画中的旧弹层。
  const target = await page.waitForFunction(text => [...document.querySelectorAll('.ant-select-dropdown .ant-select-item-option')].find(n => n.textContent.trim() === text && n.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && n.getBoundingClientRect().height > 0), {}, option);
  await target.asElement().click();
  await page.waitForFunction(name => document.querySelector('[aria-label="' + name + '"]')?.getAttribute('aria-expanded') === 'false', {}, label);
  await page.waitForFunction(() => [...document.querySelectorAll('.ant-select-dropdown')].every(n => !n.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })));
}
async function verifyLayout(page, paired = true) {
  await page.waitForSelector('.detail-chart-panel .ob-row');
  // 等待视口变化后的尺寸观测与SVG重绘，不使用切屏首帧判定排版。
  await page.waitForFunction(() => {
    const nodes = [...document.querySelectorAll('.detail-chart-panel .intraday-axis-tick')];
    const svg = nodes[0]?.closest('svg');
    const measured = svg && Math.abs(Number(svg.getAttribute('width')) - svg.parentElement.clientWidth) <= 1;
    const ticks = nodes.map(n => n.getBoundingClientRect());
    return measured && ticks.length >= 2 && ticks.every((r, i) => !i || r.left >= ticks[i - 1].right);
  }, { timeout: 5000 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const layout = await page.evaluate(() => {
    const rect = selector => { const { x, y, width, height, right, bottom } = document.querySelector(selector).getBoundingClientRect(); return { x, y, width, height, right, bottom }; };
    return { chart: rect('.kline-chart-area'), book: rect('.kline-ob-side'), chartPanel: rect('.detail-chart-panel'), fund: rect('[aria-label="资金动态"]'), pressure: rect('[aria-label="压力位提示"]'), hiddenBook: !!document.querySelector('.detail-more .kline-ob-side') };
  });
  assert(!layout.hiddenBook, '买卖盘不能进入更多分析');
  assert(layout.book.x >= layout.chart.right && Math.abs(layout.book.y - layout.chart.y) < 2, '买卖盘必须在图表右侧');
  assert(layout.chart.width > 120, '窄屏图表宽度不足');
  assert(layout.fund.y >= layout.chartPanel.bottom - 1, '资金区必须位于图表下方');
  if (paired) {
    assert(Math.abs(layout.fund.y - layout.pressure.y) < 1, '重点卡片顶边未对齐');
    assert(Math.abs(layout.fund.width - layout.pressure.width) < 1, '重点卡片不等宽');
    assert(Math.abs(layout.fund.height - layout.pressure.height) < 1, '重点卡片不等高');
  } else assert(layout.pressure.y >= layout.fund.bottom, '窄屏重点卡片未顺序排列');
  const ticks = await page.$$eval('.detail-chart-panel .intraday-axis-tick', nodes => nodes.map(n => { const { left, right } = n.getBoundingClientRect(); return { left, right }; }));
  assert(ticks.length >= 2, '分时时间轴缺少起止刻度');
  for (let i = 1; i < ticks.length; i++) assert(ticks[i].left >= ticks[i - 1].right, '分时时间刻度文字重叠');
}
try {
  await verifySignalPanels({ open, waitText, click, verifyLayout });
  const { page } = await open();
  await waitText(page, panel('fund'), '近 5 日合计');
  await waitText(page, panel('news'), '已加载 8 条公司公告');
  assert.equal(await page.$eval('.detail-news-sources button:first-child', n => n.getAttribute('aria-pressed')), 'true');
  await click(page, `${panel('news')} .detail-news-filters button`, '业绩');
  assert.equal(await page.$$eval('.detail-news-list li', rows => rows.length), 2);
  await click(page, `${panel('news')} .detail-news-filters button`, '分红与融资');
  assert.equal(await page.$$eval('.detail-news-list li', rows => rows.length), 2);
  await click(page, '.detail-news-sources button', '相关新闻');
  await waitText(page, panel('news'), '拟回购');
  assert.equal(await page.$('.detail-more').then(n => n.evaluate(n => n.open)), false);
  assert.equal(await page.$(panel('etf')), null);
  assert.equal(await page.$$eval('.detail-news-list li', rows => rows.length), 5);
  await click(page, `${panel('news')} button`, '查看全部');
  assert.equal(await page.$$eval('.detail-news-list li', rows => rows.length), 8);
  await click(page, `${panel('news')} button`, '股东与回购');
  assert.equal(await page.$$eval('.detail-news-list li', rows => rows.length), 1);
  await click(page, `${panel('fund')} button`, '查看资金明细');
  assert.equal(await page.$$eval(`${panel('fund')} tbody tr`, rows => rows.length), 8);
  const pressureCount = await page.$$eval('.detail-res-row', rows => rows.length);
  assert(pressureCount <= 3);
  for (const period of ['日K', '周K', '月K', '年K', '分时']) {
    await click(page, '.period-tabs button', period);
    await page.waitForFunction(() => !!document.querySelector('.kline-chart-area svg'));
  }
  assert(await page.$('button[aria-label="收盘后分时播放动效"]'));
  await page.click('.detail-more > summary');
  await waitText(page, '.detail-more', '技术指标解读');
  assert.equal(await page.$('.detail-more').then(n => n.evaluate(n => n.open)), true);
  await click(page, '.detail-head button', 'AI量化分析');
  await page.waitForSelector('.ant-drawer', { visible: true });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.ant-drawer-content-wrapper', { hidden: true });
  await page.click('.detail-more > summary');
  assert.equal(await page.$('.detail-more').then(n => n.evaluate(n => n.open)), false);
  await click(page, `${panel('fund')} button`, '收起资金明细');
  await click(page, `${panel('news')} button`, '全部');
  await click(page, '.period-tabs button', '强弱对比');
  await page.waitForSelector('.ant-modal', { visible: true });
  await page.click('.ant-modal-close');
  await page.waitForSelector('.ant-modal', { hidden: true });
  await page.evaluate(() => scrollTo(0, 0));
  await page.setViewport({ width: 1440, height: 1000 });
  await verifyLayout(page);
  mkdirSync('artifacts/detail-focus', { recursive: true });
  await page.screenshot({ path: 'artifacts/detail-focus/stock-wide.png', fullPage: true });
  await page.setViewport({ width: 390, height: 844 });
  await verifyLayout(page, false);
  await page.screenshot({ path: 'artifacts/detail-focus/stock-narrow.png', fullPage: true });
  const overflow = await page.evaluate(() => [...document.querySelectorAll('body *')].map(n => ({ tag: n.tagName, cls: n.className?.baseVal ?? n.className, right: n.getBoundingClientRect().right })).filter(n => n.right > innerWidth + 1).slice(0, 12));
  if (overflow.length) console.log('窄屏溢出定位', overflow);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '窄屏出现页面横向溢出');
  await page.screenshot({ path: 'artifacts/detail-focus/stock-narrow.png', fullPage: true });
  await page.close();

  const switched = await open('601086');
  await waitText(switched.page, '.detail-source-selector', '本次服务自动优先');
  await waitText(switched.page, '.detail-price', '10.00');
  const chartReads = switched.control.counts.pressure;
  await selectSource(switched.page, '报价来源', '东方财富');
  await waitText(switched.page, '.detail-price', '11.25');
  await waitText(switched.page, '.detail-head', '东方财富');
  await selectSource(switched.page, '资金来源', '新浪历史成交分布');
  await waitText(switched.page, panel('fund'), '受控新浪历史资金');
  await click(switched.page, panel('fund') + ' button', '查看资金明细');
  await waitText(switched.page, panel('fund'), '散单（新浪）');
  assert.equal(switched.control.counts.pressure, chartReads, '切换来源不能重拉图表');
  switched.control.mode = 'sourceFail';
  await selectSource(switched.page, '报价来源', '腾讯行情'); await waitText(switched.page, '.detail-price', '10.00');
  await selectSource(switched.page, '报价来源', '东方财富'); await waitText(switched.page, '.detail-price', '现价拉取失败');
  await selectSource(switched.page, '报价来源', '自动切换'); await waitText(switched.page, '.detail-price', '10.00');
  await selectSource(switched.page, '资金来源', '东方财富资金'); await waitText(switched.page, panel('fund'), '资金数据获取失败');
  await selectSource(switched.page, '资金来源', '自动切换'); await waitText(switched.page, panel('fund'), '受控东方财富');
  await switched.page.setViewport({width:390,height:844}); await verifyLayout(switched.page,false);
  await switched.page.screenshot({path:'artifacts/detail-focus/sources-narrow.png',fullPage:true});
  assert(await switched.page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1)); await switched.page.close();
  const isolated = await open('601086','isolated'); await waitText(isolated.page,'.detail-source-selector','已隔离 报价：腾讯行情'); await isolated.page.close();
  const statusFail = await open('601086','statusFail'); await waitText(statusFail.page,'.detail-source-selector','来源状态获取失败'); statusFail.control.mode='ok'; await click(statusFail.page,'.detail-source-selector button','重试状态'); await waitText(statusFail.page,'.detail-source-selector','本次服务自动优先'); await statusFail.page.close();
  const short = await open('601398', 'short');
  await waitText(short.page, panel('fund'), '已获取 2／5 日合计');
  await short.page.close();
  const index = await open('sh000001');
  await waitText(index.page, panel('fund'), '此品种暂不支持资金数据');
  assert(await index.page.$eval('[aria-label="资金来源"]', n => !!n.closest('.ant-select-disabled')));
  assert.equal(index.control.counts.fund ?? 0, 0, '指数不应请求个股资金源'); await index.page.close();
  const etf = await open('515050');
  await waitText(etf.page, panel('etf'), '有效行情 11／12');
  await selectSource(etf.page, '报价来源', '东方财富');
  await waitText(etf.page, '.detail-price', '11.250');
  await etf.page.click('[aria-label="资金来源"]');
  await etf.page.waitForFunction(() => [...document.querySelectorAll('.ant-select-item-option-disabled')].some(n => n.textContent.includes('新浪历史成交分布') && n.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })));
  await etf.page.keyboard.press('Escape');
  await etf.page.waitForFunction(() => [...document.querySelectorAll('.ant-select-dropdown')].every(n => !n.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })));
  assert.equal(await etf.page.$$eval(`${panel('etf')} tbody tr`, rows => rows.length), 10);
  await click(etf.page, `${panel('etf')} button`, '查看全部');
  assert.equal(await etf.page.$$eval(`${panel('etf')} tbody tr`, rows => rows.length), 12);
  await click(etf.page, `${panel('etf')} .ant-segmented-item`, '跌幅');
  await etf.page.waitForFunction(s => document.querySelector(`${s} tbody tr td:nth-child(3)`)?.textContent === '-1.00%', {}, panel('etf'));
  await etf.page.$eval('[aria-label="搜索 ETF 持仓"]', n => n.scrollIntoView({ block: 'center' }));
  await etf.page.click('[aria-label="搜索 ETF 持仓"]'); await etf.page.type('[aria-label="搜索 ETF 持仓"]', '300502');
  await etf.page.waitForFunction(s => document.querySelector('[aria-label="搜索 ETF 持仓"]').value === '300502' && document.querySelectorAll(`${s} tbody tr`).length === 1, {}, panel('etf'));
  assert.equal(await etf.page.$$eval(`${panel('etf')} tbody tr`, rows => rows.length), 1);
  await etf.page.screenshot({ path: 'artifacts/detail-focus/etf-wide.png', fullPage: true });
  await etf.page.$eval(`${panel('etf')} tbody a`, n => n.scrollIntoView({ block: 'center' }));
  await etf.page.click(`${panel('etf')} tbody a`);
  await etf.page.waitForFunction(() => location.pathname === '/stock/300502');
  await etf.page.waitForSelector(panel('etf'), { hidden: true });
  assert.equal(await etf.page.$(panel('etf')), null); await etf.page.close();

  const loading = await open('515050', 'loading');
  for (const key of ['fund', 'pressure', 'news', 'etf']) assert(await loading.page.$(`${panel(key)} [aria-label="数据加载中"]`), `${key} 缺少骨架`);
  loading.control.mode = 'ok'; await Promise.all(loading.control.pending.splice(0).map(f => f()));
  await waitText(loading.page, panel('fund'), '近 5 日合计'); await waitText(loading.page, panel('etf'), '有效行情 11／12'); await loading.page.close();
  const failure = await open('515050', 'fail');
  for (const key of ['fund', 'pressure', 'news', 'etf']) await failure.page.waitForSelector(`${panel(key)} .data-fail button`);
  const previous = { ...failure.control.counts }; failure.control.mode = 'ok';
  await failure.page.evaluate(selectors => { const buttons = selectors.map(s => document.querySelector(`${s} .data-fail button`)); for (const button of buttons) button.click(); }, ['fund', 'pressure', 'news', 'etf'].map(panel));
  await waitText(failure.page, panel('fund'), '近 5 日合计'); await waitText(failure.page, panel('etf'), '有效行情 11／12'); await waitText(failure.page, panel('news'), '拟回购');
  for (const key of ['fund', 'pressure', 'news', 'etf']) assert(failure.control.counts[key] > previous[key], `${key} 重试没有重新请求`);
  await failure.page.close();
  const quoteFail = await open('515050', 'quoteFail');
  await waitText(quoteFail.page, panel('etf'), '行情获取失败');
  assert.equal(await quoteFail.page.$eval(`${panel('etf')} tbody tr td:nth-child(3)`, n => n.textContent), '—');
  quoteFail.control.mode = 'ok'; await click(quoteFail.page, `${panel('etf')} button`, '重试行情');
  await waitText(quoteFail.page, panel('etf'), '有效行情 11／12'); await quoteFail.page.close();
  const empty = await open('511010', 'empty'); await waitText(empty.page, panel('etf'), '暂无披露股票持仓'); await empty.page.close();
  const annFailure = await open('601398', 'announcementsFail');
  await waitText(annFailure.page, panel('news'), '公司公告获取失败');
  await click(annFailure.page, '.detail-news-sources button', '相关新闻'); await waitText(annFailure.page, panel('news'), '拟回购');
  await click(annFailure.page, '.detail-news-sources button', '公司公告'); annFailure.control.mode = 'ok';
  await click(annFailure.page, `${panel('news')} .data-fail button`, '重新拉取'); await waitText(annFailure.page, panel('news'), '已加载 8 条公司公告'); await annFailure.page.close();
  const moreFailure = await open('601398', 'moreFail');
  await waitText(moreFailure.page, panel('news'), '已加载 8 条公司公告');
  await click(moreFailure.page, `${panel('news')} button`, '加载更早公告'); await waitText(moreFailure.page, panel('news'), '更早公告获取失败');
  assert.equal(await moreFailure.page.$$eval('.detail-news-list li', rows => rows.length), 5);
  moreFailure.control.mode = 'ok'; await click(moreFailure.page, `${panel('news')} button`, '重试加载更早公告'); await waitText(moreFailure.page, panel('news'), '已加载 16 条公司公告'); await moreFailure.page.close();
  const noAnnouncements = await open('601398', 'emptyAnnouncements'); await waitText(noAnnouncements.page, panel('news'), '公告源当前未返回本公司的公告'); await noAnnouncements.page.close();
  const annLoading = await open('601398', 'loading');
  assert(await annLoading.page.$(`${panel('news')} [aria-label="数据加载中"]`));
  annLoading.control.mode = 'ok'; await Promise.all(annLoading.control.pending.splice(0).map(f => f()));
  await waitText(annLoading.page, panel('news'), '已加载 8 条公司公告'); await annLoading.page.close();
  if (process.env.DETAIL_REAL_MARKET === '1') {
    for (const code of ['601086', '601398', '515050']) {
      const live = await open(code, 'liveDetail');
      await live.page.waitForFunction(() => !!document.querySelector('.detail-price')?.textContent.match(/[0-9]+\.[0-9]+/), { timeout: 25000 });
      if (code !== '515050') {
        await waitText(live.page, panel('fund'), '新浪财经历史成交分布');
        await waitText(live.page, panel('fund'), '2026-09-30');
        await click(live.page, panel('fund') + ' button', '查看资金明细');
        assert((await live.page.$eval(panel('fund'), n => n.textContent)).includes('散单（新浪）'));
      } else await waitText(live.page, panel('fund'), '资金数据获取失败');
      if (code === '601086') {
        await waitText(live.page, '.detail-risk-notice', '股票交易异常波动公告');
        await click(live.page, '.detail-news-filters button', '监管与风险');
        await waitText(live.page, '.detail-news-list', '股票交易异常波动公告');
        assert((await live.page.$eval('.detail-risk-notice a', n => n.href)).includes('/601086/AN'));
        const original = await browser.newPage();
        await original.goto(await live.page.$eval('.detail-risk-notice a', n => n.href), { waitUntil: 'domcontentloaded', timeout: 20000 });
        await original.waitForFunction(() => document.body.textContent.includes('股票交易异常波动公告'), { timeout: 15000 });
        console.log('风险原文可达', await original.title()); await original.close();
        await waitText(live.page, '.detail-source-selector', '新浪历史成交分布');
        await selectSource(live.page, '资金来源', '新浪历史成交分布');
        await waitText(live.page, panel('fund'), '新浪财经历史成交分布');
        await selectSource(live.page, '报价来源', '东方财富');
        await waitText(live.page, '.detail-price', '现价拉取失败');
        await selectSource(live.page, '报价来源', '自动切换');
        await waitText(live.page, '.detail-price', '13.33');
      }
      await verifyLayout(live.page);
      console.log('真实重点数据', code, await live.page.$eval('.detail-price', n => n.textContent), await live.page.$eval(panel('fund'), n => n.textContent), code === '601086' ? await live.page.$eval('.detail-risk-notice', n => n.textContent) : '');
      await live.page.screenshot({ path: 'artifacts/detail-focus/market-' + code + '.png', fullPage: true });
      if (code === '601086') await (await live.page.$('.detail-head')).screenshot({ path: 'artifacts/detail-focus/sources-head.png' });
      await live.page.setViewport({ width: 390, height: 844 });
      await live.page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth + 1, { timeout: 5000 });
      await verifyLayout(live.page, false);
      await live.page.close();
    }
  }
  if (process.env.DETAIL_REAL_ANNOUNCEMENTS === '1') {
    const live = await open('601398', 'liveAnnouncements');
    await waitText(live.page, panel('news'), '已加载 100 条公司公告');
    await click(live.page, '.detail-news-filters button', '业绩'); await waitText(live.page, '.detail-news-list', '半年度报告');
    await click(live.page, '.detail-news-filters button', '分红与融资'); await waitText(live.page, '.detail-news-list', '股息');
    assert(await live.page.$eval('.detail-news-list a', n => n.href.startsWith('https://data.eastmoney.com/notices/detail/601398/AN')));
    console.log('601398真实公司公告', await live.page.$eval(panel('news'), n => n.textContent));
    await live.page.evaluate(() => scrollTo(0, 0));
    await live.page.screenshot({ path: 'artifacts/detail-focus/icbc-announcements.png', fullPage: true });
    await (await live.page.$(panel('news'))).screenshot({ path: 'artifacts/detail-focus/icbc-messages.png' });
    await live.page.setViewport({ width: 390, height: 844 });
    await live.page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth + 1, { timeout: 5000 });
    assert(await live.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await live.page.evaluate(() => scrollTo(0, 0));
    await live.page.screenshot({ path: 'artifacts/detail-focus/icbc-announcements-narrow.png', fullPage: true });
    await click(live.page, `${panel('news')} button`, '加载更早公告'); await live.page.waitForFunction(() => Number(document.querySelector('.detail-news-scope')?.textContent.match(/已加载 (\d+)/)?.[1]) > 100);
    console.log('601398真实历史追加', await live.page.$eval('.detail-news-scope', n => n.textContent)); await live.page.close();
  }
  if (process.env.DETAIL_REAL_ETF === '1') {
    const live = await open('515050', 'liveEtf');
    await live.page.waitForFunction(s => [...document.querySelectorAll(`${s} tbody td:nth-child(3)`)].some(n => n.textContent !== '—'), { timeout: 25000 }, panel('etf'));
    console.log('真实ETF链路', await live.page.$eval(panel('etf'), n => n.textContent));
    await live.page.screenshot({ path: 'artifacts/detail-focus/etf-real-holdings.png', fullPage: true });
    await live.page.close();
  }
  assert.deepEqual(errors, []);
  console.log('PASS：宽窄屏买卖盘位于图表右侧、资金压力卡片等宽等高、个股／ETF路由、折叠、消息分类与展开、资金明细、周期切换、AI入口、无横向溢出、重点四区三态与恢复、ETF搜索和跳转、顶部报价和资金独立选源与分档兼容、指定源失败及切回自动恢复、隔离状态和状态重试；Console Error = 0');
} finally { await browser.close(); }
