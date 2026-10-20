import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { setupControlledMockInterception } from './verify_t004_mock_data.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function isPortOpen(url, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ok = await new Promise((resolve) => {
        const req = http.get(url, (res) => resolve(Boolean(res.statusCode)));
        req.on('error', () => resolve(false));
        req.setTimeout(500, () => { req.destroy(); resolve(false); });
      });
      if (ok) return true;
    } catch {}
    await delay(200);
  }
  return false;
}

// 补验共享板块链接自身的目录失败重试，支持独立服务托管或复用 5173。
const state = { simulateFault: true, faultDelayMs: 0, writeRequests: [] };
const evidence = { pageErrors: [], expectedFaultErrors: [], normalErrors: [] };
let browser = null;
let appProc = null;
let fault = true;
try {
  const appRunning = await isPortOpen('http://localhost:5173', 1500);
  if (!appRunning) {
    appProc = spawn('npm', ['--prefix', 'app', 'run', 'dev'], { stdio: 'pipe' });
    const ready = await isPortOpen('http://localhost:5173', 15000);
    if (!ready) throw new Error('Vite 服务在 15s 内未就绪');
  }
  browser = await puppeteer.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true, args: ['--no-sandbox'],
    defaultViewport: { width: 1440, height: 900 },
  });
  const page = await browser.newPage();
  page.on('pageerror', e => evidence.pageErrors.push(String(e)));
  page.on('console', m => {
    if (m.type() === 'error') {
      (fault ? evidence.expectedFaultErrors : evidence.normalErrors).push(m.text());
    }
  });
  await setupControlledMockInterception(page, state);
  await page.goto('http://localhost:5173/stock/601398', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent.includes('AI量化分析')), { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('button')].find(b => b.textContent.includes('AI量化分析')).click());
  await page.waitForSelector('.ant-drawer-body .ant-tabs-tab', { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-body .ant-tabs-tab')].find(t => t.textContent.includes('产业链')).click());
  const retry = '.ant-drawer-body button[aria-label="重试检索板块 银行"]';
  await page.waitForSelector(retry, { timeout: 20000, visible: true });
  evidence.failureButton = true;
  state.simulateFault = false;
  await page.focus(retry);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ant-drawer-body a.sector-link[href="/sector/BK0475"]', { timeout: 15000 });
  evidence.recoveredLink = true;
  fault = false;
  await page.click('.ant-drawer-body a.sector-link[href="/sector/BK0475"]');
  await page.waitForFunction(() => location.pathname === '/sector/BK0475', { timeout: 15000 });
  await page.waitForFunction(() => document.body.innerText.includes('BK0475') && document.body.innerText.includes('银行'), { timeout: 15000 });
  evidence.route = page.url();
  evidence.writeRequests = state.writeRequests;
  if (evidence.pageErrors.length || evidence.normalErrors.length) throw Error('存在未处理异常');
  evidence.pass = true;
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  fs.writeFileSync('.agentflow/validation/t004-round3-link-retry-browser.log', JSON.stringify(evidence, null, 2));
  if (browser) await browser.close();
  if (appProc) appProc.kill();
}
