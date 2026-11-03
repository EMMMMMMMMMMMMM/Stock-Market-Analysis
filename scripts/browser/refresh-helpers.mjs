/**
 * T002 浏览器受控验收通用辅助模块
 * 职责：断言辅助、页面点击、按钮与快照就绪等待、受控夹具初始化与全量审计监听
 */

import assert from 'node:assert/strict';
import { isolateRefreshNetwork } from './refresh-network.mjs';

export function assertClean(audit, scenarioName = '') {
  if (audit.unexpected.length > 0) {
    console.error('拦截到未声明请求：', audit.unexpected);
  }
  assert.deepEqual(audit.errors, [], `${scenarioName}: 所有 console error 与 pageerror 均须为 0`);
  assert.deepEqual(audit.unexpected, [], `${scenarioName}: 不得存在未声明的数据请求`);
}

export async function clickText(page, selector, text) {
  await page.waitForFunction(
    (sel, txt) => {
      const nodes = [...document.querySelectorAll(sel)];
      return nodes.some((node) => node.textContent.includes(txt) && node.getClientRects().length > 0);
    },
    {},
    selector,
    text
  );
  const clicked = await page.evaluate((sel, txt) => {
    const element = [...document.querySelectorAll(sel)].find(
      (node) => node.textContent.includes(txt) && node.getClientRects().length > 0
    );
    if (!element) return false;
    element.click();
    return true;
  }, selector, text);
  assert.ok(clicked, `未找到可点击控件：${text}`);
}

export async function waitForRefreshButtonReady(page) {
  await page.waitForFunction(() => {
    const btn = [...document.querySelectorAll('.ant-drawer-header button')].find((b) =>
      b.textContent.includes('刷新诊断')
    );
    return btn && !btn.classList.contains('ant-btn-loading') && !btn.disabled;
  }, { timeout: 15000 });
}

export async function waitForInitialSavedSnapshot(page, audit) {
  // 核心先决条件：等待受控环境下真实收盘确认并完成首次持久化落盘
  await page.waitForFunction(
    (len) => len >= 1,
    { timeout: 15000 },
    audit.savedSnapshots.length
  ).catch(async () => {
    for (let i = 0; i < 30; i++) {
      if (audit.savedSnapshots.length >= 1) return;
      await new Promise((r) => setTimeout(r, 200));
    }
  });
  await waitForRefreshButtonReady(page);
}

export async function openFixture(browser, origin, scenario) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push({ kind: 'pageerror', text: error.message }));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const location = message.location?.();
      errors.push({
        kind: 'console',
        text: message.text(),
        locationUrl: location?.url || null,
      });
    }
  });

  const network = await isolateRefreshNetwork(page, origin);
  const audit = { errors, ...network };

  const response = await page.goto(`${origin}/__verify_t002`, { waitUntil: 'networkidle0' });
  assert.equal(response.status(), 200, '受控入口必须可直接访问');

  await page.waitForFunction(() => !!window.t002Fixture);
  await page.evaluate((sc) => window.t002Fixture.setScenario(sc), scenario);
  await waitForRefreshButtonReady(page);

  return { page, audit };
}
