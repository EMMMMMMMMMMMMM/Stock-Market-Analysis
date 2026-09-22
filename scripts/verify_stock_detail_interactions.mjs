/** 个股详情新增交互浏览器冒烟；要求先启动前端 5173 与数据服务 3210。 */
import puppeteer from 'puppeteer-core';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const browserPath = process.env.CHROME_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const base = process.env.STOCK_APP_URL || 'http://127.0.0.1:5173';
const browser = await puppeteer.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox'], defaultViewport: { width: 1440, height: 900 } });
const page = await browser.newPage();
const errors = [];
const networkErrors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() !== 'error') return;
  if (message.text().startsWith('Failed to load resource:')) networkErrors.push(message.text());
  else errors.push(message.text());
});

async function clickButton(label) {
  const buttons = await page.$$('button');
  for (const button of buttons) {
    const text = await button.evaluate((el) => el.textContent?.trim() || '');
    if (text === label || text.startsWith(label)) {
      try {
        await button.click();
      } catch {
        await button.evaluate((el) => el.click());
      }
      return;
    }
  }
  throw new Error(`按钮不可达：${label}`);
}

async function waitText(text) {
  await page.waitForFunction((value) => document.body.innerText.includes(value), { timeout: 12000 }, text);
}

async function checkboxChecked(label) {
  return await page.evaluate((target) => {
    const labels = [...document.querySelectorAll('label')];
    const node = labels.find((el) => el.textContent?.includes(target));
    const input = node?.querySelector('input[type="checkbox"]');
    if (!input) throw new Error(`复选框不可达：${target}`);
    return input.checked;
  }, label);
}

async function clickCheckbox(label) {
  const ok = await page.evaluate((target) => {
    const labels = [...document.querySelectorAll('label')];
    const node = labels.find((el) => el.textContent?.includes(target));
    if (!node) return false;
    node.click();
    return true;
  }, label);
  if (!ok) throw new Error(`复选框不可点击：${label}`);
}

async function closeVisibleModal() {
  const buttons = await page.$$('.ant-modal-close');
  for (const button of buttons.reverse()) {
    if (await button.isIntersectingViewport()) { await button.click(); break; }
  }
  await page.waitForFunction(() => ![...document.querySelectorAll('.ant-modal-wrap')].some((el) => getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden'));
}

try {
  await page.goto(`${base}/stock/600519`, { waitUntil: 'domcontentloaded' });
  await waitText('分时走势');
  await page.waitForSelector('.kline-chart-area svg', { timeout: 15000 });
  await page.evaluate(() => localStorage.removeItem('stock-chart-layer-settings-v1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitText('分时走势');
  await clickButton('图表标注筛选');
  await waitText('收盘后分时动效播放');
  assert.equal(await checkboxChecked('B/S 标记'), true, 'B/S 标记首次应默认开启');
  assert.equal(await checkboxChecked('最高/最低、量峰与均价线'), false, '结构洞察首次应默认关闭');
  assert.equal(await checkboxChecked('收盘后分时动效播放'), false, '收盘后动效首次应默认关闭');
  await clickCheckbox('最高/最低、量峰与均价线');
  await clickCheckbox('收盘后分时动效播放');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitText('分时走势');
  await clickButton('图表标注筛选');
  await waitText('收盘后分时动效播放');
  assert.equal(await checkboxChecked('最高/最低、量峰与均价线'), true, '结构洞察偏好应在刷新后保留');
  assert.equal(await checkboxChecked('收盘后分时动效播放'), true, '动效偏好应在刷新后保留');
  await clickButton('恢复默认');
  assert.equal(await checkboxChecked('B/S 标记'), true, '恢复默认后 B/S 应开启');
  assert.equal(await checkboxChecked('最高/最低、量峰与均价线'), false, '恢复默认后结构洞察应关闭');
  assert.equal(await checkboxChecked('收盘后分时动效播放'), false, '恢复默认后动效应关闭');
  await page.screenshot({ path: join(tmpdir(), 'stock-detail-intraday.png') });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitText('分时走势');
  await clickButton('强弱对比');
  await waitText('强弱反差透视');
  await page.locator('input[aria-label="B 侧股票代码"]').fill('601012');
  await page.locator('input[aria-label="对比基准日"]').fill('2026-09-01');
  await clickButton('运行对比');
  await page.waitForFunction(() => document.body.innerText.includes('末日相对强度') || document.querySelector('.ant-alert-error'), { timeout: 18000 });
  if (await page.evaluate(() => document.body.innerText.includes('末日相对强度'))) {
    await page.waitForSelector('svg[aria-label="承接力对比雷达"]', { timeout: 5000 });
  }
  await page.screenshot({ path: join(tmpdir(), 'stock-detail-contrast.png') });
  await closeVisibleModal();
  await clickButton('日K');
  await waitText('K 线走势');
  await page.waitForSelector('.kline-chart-area svg');
  let chart = await page.$('.kline-chart-area svg');
  let box = await chart.boundingBox();
  const beforeWheel = await page.$eval('.k-ctrl-reset', (el) => el.parentElement?.innerText || '');
  await page.mouse.move(box.x + box.width * 0.15, box.y + box.height * 0.35);
  await page.mouse.wheel({ deltaY: -240 });
  await page.waitForFunction((before) => {
    const text = document.querySelector('.k-ctrl-reset')?.parentElement?.innerText || '';
    return text && text !== before;
  }, { timeout: 5000 }, beforeWheel);
  await new Promise((resolve) => setTimeout(resolve, 420));
  chart = await page.$('.kline-chart-area svg');
  box = await chart.boundingBox();
  await page.mouse.click(box.x + box.width * 0.92, box.y + box.height * 0.3);
  await waitText('分时总结 ·');
  await clickButton('分时总结 ·');
  await page.waitForFunction(() => document.body.innerText.includes('5分钟') || document.querySelector('.ant-alert-error'), { timeout: 18000 });
  await closeVisibleModal();
  for (const period of ['周K', '月K', '年K']) {
    await clickButton(period);
    await page.waitForSelector('.kline-chart-area svg');
    const visible = await page.$eval('.k-ctrl-reset', (el) => el.parentElement?.innerText || '');
    assert.ok(visible.includes('/'));
  }
  await page.goto(`${base}/stock/688256`, { waitUntil: 'domcontentloaded' });
  await clickButton('AI量化分析');
  await page.waitForSelector('.ant-drawer-open .ant-tabs-tab', { visible: true });
  const tabs = await page.$$('.ant-drawer-open .ant-tabs-tab');
  for (const tab of tabs) if ((await tab.evaluate((el) => el.textContent))?.includes('产业链')) { await tab.evaluate((el) => el.click()); break; }
  await page.waitForFunction(() => document.body.innerText.includes('GPU与ASIC芯片设计') || document.body.innerText.includes('产业链拓扑加载失败'), { timeout: 12000 });
  assert.equal(errors.length, 0, errors.join('\n'));
  console.log(`个股详情交互冒烟通过；应用运行时错误 0；上游资源失败 ${networkErrors.length} 条；截图位于系统临时目录。`);
} catch (error) {
  console.error('验收停在：', await page.evaluate(() => ({ title: document.querySelector('.kline-head')?.textContent, entry: document.body.innerText.includes('分时总结 ·'), modals: [...document.querySelectorAll('.ant-modal-title')].map((el) => el.textContent) })));
  await page.screenshot({ path: join(tmpdir(), 'stock-detail-verification-failed.png') });
  throw error;
} finally { await browser.close(); }
