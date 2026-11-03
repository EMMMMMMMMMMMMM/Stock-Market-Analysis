import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { startQuestionsServer } from './browser/questions-server.mjs';
import { isolateQuestionsNetwork } from './browser/questions-network.mjs';
import { verifyAiRequests } from './browser/questions-ai.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const evidenceDir = process.env.T001_EVIDENCE_DIR || path.join(root, '.agentflow/validation/t001-questions');
const report = { scope: '真实诊断组件的独立受控入口', backendStarted: false, scenarios: [] };
const oldAnswer = '隔离验收专用旧AI答案';
const lackText = '数据不足，无法判断量价健康度';

async function clickText(page, selector, text) {
  await page.waitForFunction((selector, text) => [...document.querySelectorAll(selector)]
    .some(node => node.textContent.includes(text) && node.getClientRects().length > 0), {}, selector, text);
  const clicked = await page.evaluate((selector, text) => {
    const element = [...document.querySelectorAll(selector)].find(node => node.textContent.includes(text) && node.getClientRects().length > 0);
    if (!element) return false;
    element.click(); return true;
  }, selector, text);
  assert.ok(clicked, `未找到可点击控件：${text}`);
}

async function rawSnapshot(page, expectedId) {
  await clickText(page, '[role=tab]', '原始数据');
  await page.waitForFunction(expected => {
    const pre = document.querySelector('.ant-drawer-body pre');
    return pre && (!expected || JSON.parse(pre.textContent).snapshotId.includes(expected));
  }, {}, expectedId);
  return page.$eval('.ant-drawer-body pre', node => JSON.parse(node.textContent));
}

function assertClean(audit) {
  assert.deepEqual(audit.errors, [], '所有console error与pageerror均须为0');
  assert.deepEqual(audit.unexpected, [], '不得存在未声明的数据请求');
}

async function openFixture(browser, origin, scenario) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push({ kind: 'pageerror', text: error.message }));
  page.on('console', message => {
    if (message.type() === 'error') errors.push({ kind: 'console', text: message.text() });
  });
  const network = await isolateQuestionsNetwork(page, origin);
  const audit = { errors, ...network };
  const response = await page.goto(`${origin}/__verify_t001`, { waitUntil: 'networkidle0' });
  assert.equal(response.status(), 200, '受控入口必须可直接访问');
  await page.waitForFunction(() => !!window.t001Fixture);
  if (scenario !== 'known-close') await page.evaluate(scenario => window.t001Fixture.setScenario(scenario), scenario);
  await page.waitForFunction(scenario => document.querySelector('h1')?.innerText.endsWith(scenario), {}, scenario);
  return { page, audit };
}

async function verifyQuestions(browser, origin, scenario) {
  const { page, audit } = await openFixture(browser, origin, scenario);
  try {
    const snapshot = await rawSnapshot(page, `fixture_${scenario}_`);
    assert.equal(snapshot.targetType, 'stock');
    assert.equal(snapshot.targetId, '600519');
    assert.equal(snapshot.sectorCode, 'BK0475');
    assert.ok(Number.isFinite(snapshot.metrics.return5d));
    assert.ok(Number.isFinite(snapshot.metrics.rs5d));
    assert.ok(Number.isFinite(snapshot.metrics.sectorReturn5d));
    assert.ok(Number.isFinite(snapshot.metrics.sectorRs5d));
    assert.equal(snapshot.stage, scenario === 'unknown' ? 'unknown' : 'strengthening');
    assert.equal(snapshot.session, scenario.endsWith('intraday') ? 'intraday' : 'close');
    assert.equal(snapshot.metrics.volumeRatio5dClose, scenario === 'cross-intraday' ? 2.2 : null);
    assert.equal(snapshot.metrics.volumeRatioIntraday, scenario === 'cross-close' ? 1.8 : null);
    await clickText(page, '[role=tab]', '诊断提问');
    await page.$$eval('.ai-question-card-btn[aria-expanded="false"]', buttons => buttons.forEach(button => button.click()));
    const body = await page.$eval('.ant-drawer-body', node => node.innerText);
    for (const fake of ['健康同步共振', '量价表现常态中性', '常态震荡区间']) assert.ok(!body.includes(fake), `${scenario}出现${fake}`);
    assert.ok(body.includes('数据不足') || body.includes('未定型'));

    // 自定义提问必须在同一张卡片中给出缺项含义。
    const input = await page.$('.ant-drawer-body input');
    await input.type('现在量价健康吗');
    await input.press('Enter');
    await page.waitForFunction(text => [...document.querySelectorAll('.ant-card')].some(card =>
      card.innerText.includes('现在量价健康吗') && card.innerText.includes(text)), {}, lackText);

    if (scenario === 'known-close') {
      await page.evaluate(() => {
        const card = [...document.querySelectorAll('.ant-drawer-body .ant-card')]
          .find(card => card.innerText.includes('现在量价健康吗'));
        [...card.querySelectorAll('button')].find(button => button.innerText.includes('获取大模型')).click();
      });
      await page.waitForFunction(text => document.querySelector('.ant-drawer-body').innerText.includes(text), {}, oldAnswer);
      await clickText(page, '.ant-drawer-header button', '刷新诊断');
      await page.waitForFunction(text => !document.querySelector('.ant-drawer-body').innerText.includes(text)
        && !document.querySelector('.ant-drawer-header .ant-btn-loading'), {}, oldAnswer);
      const after = await rawSnapshot(page, `fixture_${scenario}_`);
      assert.notEqual(after.snapshotId, snapshot.snapshotId);
      await clickText(page, '[role=tab]', '诊断提问');
      assert.notEqual(after.contextId, snapshot.contextId);
      assert.equal(after.stage, 'strengthening');
      assert.equal(after.metrics.volumeRatio5dClose, null);
      assert.equal(after.metrics.volumeRatioIntraday, null);
      const card = await page.evaluate(() => {
        const node = [...document.querySelectorAll('.ant-drawer-body .ant-card')]
          .find(card => card.innerText.includes('现在量价健康吗'));
        const button = [...node.querySelectorAll('button')].find(button => button.innerText.includes('获取大模型'));
        return { text: node.innerText, canRequestAgain: !!button && !button.disabled };
      });
      assert.ok(card.text.includes(lackText));
      assert.ok(!card.text.includes(oldAnswer));
      assert.ok(card.canRequestAgain, '新快照必须恢复AI请求按钮');
      await page.screenshot({ path: path.join(evidenceDir, 'known-stage-refresh.png'), fullPage: true });
      await page.reload({ waitUntil: 'networkidle0' });
      await rawSnapshot(page, 'fixture_known-close_0');
    }
    await page.waitForNetworkIdle({ idleTime: 150 });
    assertClean(audit);
    report.scenarios.push({ scenario, status: 'PASS', snapshot, ...audit });
  } catch (error) {
    await page.screenshot({ path: path.join(evidenceDir, 'failed-scenario.png'), fullPage: true });
    const visible = await page.$eval('.ant-drawer-body', node => node.innerText).catch(() => '');
    report.scenarios.push({ scenario, status: 'FAIL', error: error.message, visible: visible.slice(0, 1500), ...audit });
    throw error;
  } finally { await page.close(); }
}

async function verifyValidData(browser, origin, scenario) {
  const { page, audit } = await openFixture(browser, origin, scenario);
  try {
    const snapshot = await rawSnapshot(page, `fixture_${scenario}_`);
    const isIntraday = scenario === 'valid-intraday';
    assert.equal(snapshot.metrics[isIntraday ? 'volumeRatioIntraday' : 'volumeRatio5dClose'], 1.35);
    await clickText(page, '[role=tab]', '诊断提问');
    await page.$$eval('.ai-question-card-btn[aria-expanded="false"]', buttons => buttons.forEach(button => button.click()));
    const body = await page.$eval('.ant-drawer-body', node => node.innerText);
    assert.ok(body.includes('健康同步共振'), '有效数据必须保留原有正常判断');
    assert.ok(body.includes('1.35'), '标题与解答使用当前时段有效值');
    assertClean(audit);
    report.scenarios.push({ scenario, status: 'PASS', ...audit });
  } finally { await page.close(); }
}

async function verifyThreeStates(browser, origin) {
  const loading = await openFixture(browser, origin, 'loading');
  try {
    await loading.page.waitForSelector('.ant-drawer-body .ant-skeleton');
    assert.equal(await loading.page.$('.ant-drawer-body .ant-tabs'), null);
    await loading.page.evaluate(() => window.t001Fixture.setScenario('known-close'));
    await rawSnapshot(loading.page, 'fixture_known-close_');
    assertClean(loading.audit);
    report.scenarios.push({ scenario: '骨架转正常', status: 'PASS', ...loading.audit });
  } finally { await loading.page.close(); }

  const failure = await openFixture(browser, origin, 'error');
  try {
    await failure.page.waitForFunction(() => document.querySelector('.ant-drawer-body')?.innerText.includes('未获取到有效历史日K线数据'));
    assert.equal(await failure.page.$('.ant-drawer-body .ant-tabs'), null);
    await failure.page.evaluate(() => window.t001Fixture.prepareRetry());
    await clickText(failure.page, '.ant-drawer-body button', '重新加载');
    await failure.page.waitForSelector('.ant-drawer-body .ant-tabs');
    const snapshot = await rawSnapshot(failure.page);
    assert.equal(snapshot.targetId, '600519');
    assert.ok(failure.audit.requests.some(request => request.path === '/appstock/app/fqkline/get'));
    assertClean(failure.audit);
    await failure.page.screenshot({ path: path.join(evidenceDir, 'error-retry-recovered.png'), fullPage: true });
    report.scenarios.push({ scenario: '失败提示与真实重试恢复', status: 'PASS', ...failure.audit });
  } catch (error) {
    report.scenarios.push({ scenario: '失败重试', status: 'FAIL', error: error.message, ...failure.audit });
    throw error;
  } finally { await failure.page.close(); }
}

async function verifyAuditGuards(browser, origin) {
  const { page, audit } = await openFixture(browser, origin, 'known-close');
  try {
    await page.evaluate(async () => {
      console.error('Failed to load resource: 隔离审计哨兵');
      setTimeout(() => { throw new Error('运行时审计哨兵'); }, 0);
      await fetch('/api/__undeclared_probe');
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(audit.errors.length, 2);
    assert.ok(audit.errors.some(error => error.kind === 'console' && error.text.includes('Failed to load resource')));
    assert.ok(audit.errors.some(error => error.kind === 'pageerror' && error.text.includes('运行时审计哨兵')));
    assert.equal(audit.unexpected.length, 1);
    assert.equal(audit.unexpected[0].path, '/api/__undeclared_probe');
    assert.throws(() => assertClean({ ...audit, errors: [] }), '未知请求必须独立阻止PASS');
    assert.throws(() => assertClean({ ...audit, unexpected: [] }), '控制台与运行时错误必须独立阻止PASS');
    report.scenarios.push({ scenario: '审计反证：意外错误与未知请求必须拒绝', status: 'PASS', expectedErrors: audit.errors, blockedRequests: audit.unexpected });
  } finally { await page.close(); }
}

await fs.mkdir(evidenceDir, { recursive: true });
let browser;
let server;
try {
  const started = await startQuestionsServer(root);
  server = started.server;
  report.origin = started.origin;
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, defaultViewport: { width: 1440, height: 1000 },
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });
  for (const scenario of ['known-close', 'known-intraday', 'cross-close', 'cross-intraday', 'unknown']) {
    await verifyQuestions(browser, started.origin, scenario);
    console.log(`通过：${scenario}，快照条件已核实，全部控制台／运行时错误为0`);
  }
  await verifyThreeStates(browser, started.origin);
  for (const scenario of ['valid-close', 'valid-intraday']) await verifyValidData(browser, started.origin, scenario);
  await verifyAiRequests({ browser, origin: started.origin, openFixture, rawSnapshot, clickText, assertClean, report, evidenceDir });
  await verifyAuditGuards(browser, started.origin);
  report.status = 'PASS';
  console.log(`通过：三态、真实重试、审计反证；证据 ${evidenceDir}`);
} catch (error) {
  report.status = 'FAIL'; report.error = error.message;
  console.error(error);
  process.exitCode = 1;
} finally {
  await fs.writeFile(path.join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2));
  if (browser) await browser.close();
  if (server) await server.close();
  process.exit(process.exitCode || 0);
}
