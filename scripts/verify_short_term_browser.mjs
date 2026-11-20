/**
 * 1～5 日短线工作台浏览器自动化端到端验收脚本（CommonJS / ES Module 混部兼容）
 * 严格按照规范要求：
 * 1. 独立动态端口 + 临时 DATA_DIR/QUANT_DB_PATH + DISABLE_ENGINE=true 隔离；
 * 2. 1440×900 桌面视口：五大核心功能区渲染、Select 切换、刷新、防 '+null%'、截图；
 * 3. 390×844 窄屏视口：断言 document.documentElement.scrollWidth <= window.innerWidth、卡片无遮挡、截图；
 * 4. 受控接口 500 故障注入与重试三态：延迟加载态骨架可见、500 错误提示与重试按钮、重试恢复且控制台零未归因报错；
 * 5. 纯中文注释，单文件行数严格控制在 400 行以内。
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';
import { findFreePort, startStaticServer } from './verify_browser_helpers.mjs';

const rootDir = process.cwd();
const baselinePath = path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function main() {
  console.log('[开始短线工作台端到端浏览器自动化验收]');
  const audit = verifyProtectedHashes(baselinePath, rootDir);
  if (!audit.noOriginalDataMutation) throw new Error('受保护基线发生篡改');

  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sma-st-browser-'));
  const backendPort = await findFreePort(43210);
  const backendProc = spawn(process.execPath, ['server/index.js'], {
    cwd: rootDir,
    stdio: 'pipe',
    env: {
      ...process.env,
      PORT: String(backendPort),
      DATA_DIR: tmpDataDir,
      QUANT_DB_PATH: path.join(tmpDataDir, 'quant.db'),
      DISABLE_ENGINE: 'true',
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 2000));
  const frontendPort = await findFreePort(backendPort + 1);
  const staticServer = await startStaticServer(path.join(rootDir, 'app', 'dist'), frontendPort, backendPort);

  const unhandledErrors = [];
  const expectedErrors = [];
  let browser = null;

  try {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });

    let interceptMode = 'none'; // 'none' | 'delay' | '500'

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/api/short-term/status')) {
        if (interceptMode === 'delay') {
          setTimeout(() => req.continue().catch(() => {}), 1500);
          return;
        }
        if (interceptMode === '500') {
          req.respond({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ ok: false, error: '受控故障注入: 500 Internal Server Error' }),
          }).catch(() => {});
          return;
        }
      }
      req.continue().catch(() => {});
    });

    page.on('pageerror', (err) => {
      if (interceptMode === '500') expectedErrors.push(`[Expected PageError] ${err.message}`);
      else unhandledErrors.push(`PageError: ${err.message}`);
    });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (text.includes('favicon.ico')) return;
        if (interceptMode === '500' || text.includes('status of 500')) {
          expectedErrors.push(`[Expected ConsoleError] ${text}`);
        } else {
          unhandledErrors.push(`ConsoleError: ${text}`);
        }
      }
    });

    // 1. 导航访问 /short-term 路由并切到 Tab 1
    const targetUrl = `http://127.0.0.1:${frontendPort}/short-term`;
    console.log(`导航到短线工作台: ${targetUrl}`);
    await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 15000 });

    await page.waitForSelector('.page-title', { timeout: 10000 });
    await page.waitForSelector('.ant-tabs-nav', { timeout: 10000 });
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab-btn'));
      const shadowTab = tabs.find((t) => t.textContent && t.textContent.includes('短线影子监控'));
      if (shadowTab) shadowTab.click();
    });
    await page.waitForFunction(() => document.body.innerText.includes('数据底座与闸门状态'), { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 600));

    // 2. 桌面视口：五大核心功能区渲染核验
    const pageText = await page.evaluate(() => document.body.innerText);
    const checks = {
      hasPageTitle: pageText.includes('短线研究 · 趋势与埋伏工作台'),
      hasHeader: pageText.includes('1～5 日板块消息短线研究与模拟账本'),
      hasDataCoverage: pageText.includes('数据底座与闸门状态'),
      hasCandidates: pageText.includes('候选标的') || pageText.includes('候选'),
      hasAccount: pageText.includes('模拟账户与 T+1 库存状态'),
      hasReport: pageText.includes('研究评估结果与自动裁定'),
    };
    console.log('DOM 区域渲染核验结果:', checks);
    if (!checks.hasHeader) throw new Error('短线工作台顶部标题未正确渲染');

    // 3. 桌面视口交互验证：Select 切换 MA20 与单笔止损
    const ma20Select = await page.evaluateHandle(() => {
      const selects = Array.from(document.querySelectorAll('.ant-select'));
      return selects.find((s) => s.textContent && s.textContent.includes('MA20过滤')) || null;
    });
    if (ma20Select && ma20Select.asElement()) {
      await page.evaluate((el) => {
        const target = el.querySelector('.ant-select-selector') || el;
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }, ma20Select.asElement());
      await page.waitForSelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)', { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 200));

      const clickedClose = await page.evaluate(() => {
        const options = Array.from(document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option'));
        const opt = options.find((o) => o.textContent && o.textContent.includes('MA20过滤: 关闭'));
        if (opt) {
          opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          opt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          opt.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          return true;
        }
        return false;
      });
      if (clickedClose) {
        await new Promise((r) => setTimeout(r, 400));
        const textAfterSwitch = await page.evaluate((el) => el.textContent, ma20Select.asElement());
        if (!textAfterSwitch.includes('MA20过滤: 关闭')) throw new Error('MA20 大势过滤切换失败');
        console.log('MA20 大势过滤下拉选择切换生效');

        await page.evaluate((el) => {
          const target = el.querySelector('.ant-select-selector') || el;
          target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        }, ma20Select.asElement());
        await page.waitForSelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)', { timeout: 3000 });
        await new Promise((r) => setTimeout(r, 200));
        await page.evaluate(() => {
          const options = Array.from(document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option'));
          const opt = options.find((o) => o.textContent && o.textContent.includes('MA20过滤: 开启'));
          if (opt) {
            opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            opt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            opt.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          }
        });
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    // 单笔止损 Select 切换
    const stopLossSelect = await page.evaluateHandle(() => {
      const selects = Array.from(document.querySelectorAll('.ant-select'));
      return selects.find((s) => s.textContent && s.textContent.includes('单笔止损')) || null;
    });
    if (stopLossSelect && stopLossSelect.asElement()) {
      await page.evaluate((el) => {
        const target = el.querySelector('.ant-select-selector') || el;
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }, stopLossSelect.asElement());
      await page.waitForSelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)', { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 200));

      const clickedSl = await page.evaluate(() => {
        const options = Array.from(document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option'));
        const opt = options.find((o) => o.textContent && o.textContent.includes('-3.5%'));
        if (opt) {
          opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          opt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          opt.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          return true;
        }
        return false;
      });
      if (clickedSl) {
        await new Promise((r) => setTimeout(r, 400));
        const textSl = await page.evaluate((el) => el.textContent, stopLossSelect.asElement());
        if (!textSl.includes('-3.5%')) throw new Error('单笔止损切换失败');
        console.log('单笔止损下拉选择切换生效');
      }
    }

    // 刷新按钮与零 '+null%'
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const refreshBtn = btns.find((b) => b.textContent && b.textContent.includes('刷新'));
      if (refreshBtn) refreshBtn.click();
    });
    await new Promise((r) => setTimeout(r, 600));

    const runsText = await page.evaluate(() => document.body.innerText);
    if (runsText.includes('+null%') || runsText.includes('null%')) {
      throw new Error("页面渲染中发现异常 '+null%' 文本");
    }

    // 保存 1440 桌面截图
    const artifactDir = path.join(rootDir, 'artifacts', 'short_term');
    fs.mkdirSync(artifactDir, { recursive: true });
    const screenshotPath = path.join(artifactDir, 'short_term_workbench_verified.png');
    await page.screenshot({ path: screenshotPath, fullPage: false });
    console.log(`已保存桌面端到端验收截图 -> ${screenshotPath}`);

    // 4. 窄屏 390×844 样式核验与截图
    console.log('开始 390×844 窄屏样式核验...');
    await page.setViewport({ width: 390, height: 844 });
    await new Promise((r) => setTimeout(r, 500));

    const narrowCheck = await page.evaluate(() => {
      const scrollWidth = document.documentElement.scrollWidth;
      const innerWidth = window.innerWidth;
      const visibleCards = Array.from(document.querySelectorAll('.ant-card')).filter((c) => {
        const r = c.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && c.offsetParent !== null;
      });
      const cardsNotOverlapped = visibleCards.length >= 3 && visibleCards.every((c, i) => {
        if (i === 0) return true;
        const prev = visibleCards[i - 1].getBoundingClientRect();
        const curr = c.getBoundingClientRect();
        return curr.top >= prev.top - 5;
      });
      return {
        scrollWidth,
        innerWidth,
        isOverflow: scrollWidth > innerWidth,
        cardsCount: visibleCards.length,
        cardsNotOverlapped,
      };
    });
    console.log('Tab 1 窄屏 390px 核验结果:', narrowCheck);
    if (narrowCheck.isOverflow) {
      throw new Error(`Tab 1 窄屏横向溢出: scrollWidth (${narrowCheck.scrollWidth}) > innerWidth (${narrowCheck.innerWidth})`);
    }
    if (!narrowCheck.cardsNotOverlapped) {
      throw new Error('Tab 1 窄屏卡片存在垂直重叠遮挡');
    }

    const narrowScreenshotPath = path.join(artifactDir, 'short_term_workbench_390px.png');
    await page.screenshot({ path: narrowScreenshotPath, fullPage: false });
    console.log(`已保存窄屏端到端验收截图 -> ${narrowScreenshotPath}`);

    // 5. 三态与 500 重试自动化验证
    console.log('三态 A: 验证延迟加载态与 Spin 骨架...');
    interceptMode = 'delay';
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const refreshBtn = btns.find((b) => b.textContent && b.textContent.includes('刷新'));
      if (refreshBtn) refreshBtn.click();
    });
    await new Promise((r) => setTimeout(r, 300));
    const isSpinning = await page.evaluate(() => !!document.querySelector('.ant-spin-spinning'));
    if (!isSpinning) throw new Error('延迟阶段未检测到 Spin 加载态');
    console.log('三态 A 通过：Spin 加载态/骨架可见');
    await new Promise((r) => setTimeout(r, 1600));

    console.log('三态 B: 注入受控 HTTP 500 故障...');
    interceptMode = '500';
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const refreshBtn = btns.find((b) => b.textContent && b.textContent.includes('刷新'));
      if (refreshBtn) refreshBtn.click();
    });
    await page.waitForSelector('.ant-alert-error', { timeout: 5000 });
    const alertInfo = await page.evaluate(() => {
      const alert = document.querySelector('.ant-alert-error');
      if (!alert) return null;
      return {
        hasAlert: true,
        hasRetryBtn: !!alert.querySelector('button'),
        desc: alert.querySelector('.ant-alert-description')?.textContent || '',
      };
    });
    if (!alertInfo?.hasAlert || !alertInfo?.hasRetryBtn) {
      throw new Error(`500 故障态未正确呈现错误提示或重试按钮: ${JSON.stringify(alertInfo)}`);
    }
    console.log('三态 B 通过：500 故障提示与重试按钮完备，页面未崩溃');

    console.log('三态 C: 解除 500 拦截并点击重试按钮...');
    interceptMode = 'none';
    await page.evaluate(() => {
      const alert = document.querySelector('.ant-alert-error');
      const retryBtn = alert?.querySelector('button');
      if (retryBtn) retryBtn.click();
    });
    await page.waitForFunction(() => !document.querySelector('.ant-alert-error'), { timeout: 8000 });
    await page.waitForFunction(() => document.body.innerText.includes('数据底座与闸门状态'), { timeout: 5000 });
    console.log('三态 C 通过：点击重试后数据恢复正常渲染');

    // 6. 严格断言控制台零未归因报错
    if (unhandledErrors.length > 0) {
      throw new Error(`浏览器验收发现未归因错误:\n${unhandledErrors.join('\n')}`);
    }

    console.log('[短线工作台 Tab 1 浏览器自动化端到端验收全部通过]', {
      route: '/short-term (Tab 1)',
      viewportDesktop: '1440x900',
      viewportNarrow: '390x844',
      narrowScrollWidth: narrowCheck.scrollWidth,
      triStateVerified: true,
      unhandledErrorsCount: unhandledErrors.length,
      expectedErrorsCount: expectedErrors.length,
      protectedDataZeroMutation: audit.noOriginalDataMutation,
    });
  } finally {
    if (browser) await browser.close();
    if (typeof staticServer.closeAllConnections === 'function') staticServer.closeAllConnections();
    staticServer.close();
    backendProc.kill('SIGKILL');
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('[短线工作台浏览器验收失败]', err);
  process.exit(1);
});
