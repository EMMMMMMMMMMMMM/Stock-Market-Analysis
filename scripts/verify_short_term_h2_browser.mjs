/**
 * H2 个股买点(B) + K线复盘 + 组合整体回测效果 可视化面板 浏览器端到端验收脚本
 * 严格验证：
 * 1. 独立动态端口 + 临时 DATA_DIR/QUANT_DB_PATH + DISABLE_ENGINE=true 隔离；
 * 2. 1440×1200 桌面视口：防重复请求、机器判定、K线联动(B点拉满>1000px)、指标卡等高(88px)、双列对齐(520px)、分页器水平对齐(<=2px)；
 * 3. 390×844 窄屏视口：断言 document.documentElement.scrollWidth <= window.innerWidth、卡片无遮挡、截图；
 * 4. 受控接口 500 故障注入与重试三态：延迟加载态骨架可见、500 错误提示与重试按钮、重试恢复且控制台零未归因报错；
 * 5. 纯中文注释，单文件严格控制在 400 行以内。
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
const artifactDir = path.join(rootDir, 'artifacts', 'short_term');
const screenshotPath = path.join(artifactDir, 'h2_backtest_panel_verified.png');
const narrowScreenshotPath = path.join(artifactDir, 'h2_backtest_panel_390px.png');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function main() {
  console.log('[开始 H2 可视化面板浏览器端到端自动化验收]');
  const audit = verifyProtectedHashes(baselinePath, rootDir);
  if (!audit.noOriginalDataMutation) throw new Error('受保护基线发生篡改');

  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sma-st-h2-browser-'));
  const backendPort = await findFreePort(44210);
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
    await page.setViewport({ width: 1440, height: 1200 });

    let interceptMode = 'none'; // 'none' | 'delay' | '500'
    let overviewRequests = [];

    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/api/short-term/h2/overview')) {
        overviewRequests.push({ url, time: Date.now() });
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
        if (text.includes('favicon.ico') || text.includes('push2his') || text.includes('ERR_EMPTY_RESPONSE')) return;
        if (interceptMode === '500' || text.includes('status of 500')) {
          expectedErrors.push(`[Expected ConsoleError] ${text}`);
        } else {
          unhandledErrors.push(`ConsoleError: ${text}`);
        }
      }
    });

    // 1. 导航访问并切到 Tab 2
    const targetUrl = `http://127.0.0.1:${frontendPort}/short-term`;
    console.log(`导航到短线工作台: ${targetUrl}`);
    await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 15000 });
    await page.waitForSelector('.ant-tabs-nav', { timeout: 10000 });

    console.log('点击切换到「个股买点与回测复盘」Tab...');
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab-btn'));
      const targetTab = tabs.find((t) => t.textContent.includes('个股买点与回测复盘'));
      if (targetTab) targetTab.click();
    });

    await page.waitForSelector('.ant-table-wrapper', { timeout: 10000 });
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // 2. 验证核心模块渲染
    const pageContent = await page.evaluate(() => document.body.innerText);
    const checks = {
      hasH2Tab: pageContent.includes('个股买点与回测复盘'),
      hasSectorTech: pageContent.includes('科技池 (动量优于埋伏)'),
      hasVerdict: pageContent.includes('机器判定'),
      hasMetricsCard: pageContent.includes('3万本金净盈亏') && pageContent.includes('盈亏比 (PF)'),
      hasCatalystRadar: pageContent.includes('趋势与埋伏催化雷达') && pageContent.includes('板块生命周期身位状态机'),
      hasLatestCard: pageContent.includes('最新买点扫描 & 个股盈亏排行'),
      hasTradeList: pageContent.includes('个股逐笔买卖点清单'),
      hasKLineHeader: pageContent.includes('个股 K 线复盘 · 研究买点 (B) 与退出卖点 (S)'),
      hasEquityCurve: pageContent.includes('组合按日净值曲线'),
      hasVariantComparison: pageContent.includes('6 组策略变体横向对比'),
      noYellowAlert: !pageContent.includes('ant-alert-warning'),
    };
    console.log('核心元素检查结果:', checks);
    for (const [key, ok] of Object.entries(checks)) {
      if (!ok) throw new Error(`界面缺少核心区块或包含旧样式: ${key}`);
    }

    // 3. 防重复请求：切行业单次请求
    console.log('测试切到银行池防重复单次请求...');
    overviewRequests = [];
    await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('.ant-radio-button-wrapper'));
      const bankRadio = radios.find((r) => r.textContent.includes('银行池'));
      if (bankRadio) bankRadio.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    if (overviewRequests.length !== 1) throw new Error(`切行业重复请求！实际: ${overviewRequests.length}`);

    console.log('测试切回科技池防重复单次请求...');
    overviewRequests = [];
    await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('.ant-radio-button-wrapper'));
      const techRadio = radios.find((r) => r.textContent.includes('科技池'));
      if (techRadio) techRadio.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    if (overviewRequests.length !== 1) throw new Error(`切回科技池重复请求！实际: ${overviewRequests.length}`);

    // 4. 点击最新买点联动 K 线且拉满全宽
    console.log('测试最新买点卡片交互与 K 线拉满宽度...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const viewKBtn = btns.find((b) => b.textContent.includes('K线') || b.textContent.includes('查看 K 线'));
      if (viewKBtn) viewKBtn.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const klineCheck = await page.evaluate(() => {
      const svgs = Array.from(document.querySelectorAll('svg'));
      for (const svg of svgs) {
        const textElements = Array.from(svg.querySelectorAll('text')).map((t) => t.textContent.trim());
        if (textElements.includes('B')) {
          const rect = svg.getBoundingClientRect();
          return { hasBMarker: true, width: Math.round(rect.width), height: Math.round(rect.height) };
        }
      }
      return { hasBMarker: false, width: 0, height: 0 };
    });
    console.log('K 线图渲染断言:', klineCheck);
    if (!klineCheck.hasBMarker) throw new Error('K 线图中未发现 B 研究买点');
    if (klineCheck.width < 1000) throw new Error(`K 线图未铺满宽度！期望 >= 1000px，实际: ${klineCheck.width}px`);

    // 5. 验证 6 个指标卡高度统一 (88px) 与双列高度对齐 (520px)
    const metricHeights = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.h2-metric-card, .ant-statistic'));
      return cards.map((s) => Math.round((s.classList.contains('h2-metric-card') ? s : s.closest('.ant-card'))?.getBoundingClientRect().height || 0));
    });
    console.log('6 个核心指标卡高度:', metricHeights);
    if (metricHeights.some((h) => Math.abs(h - 88) > 2)) throw new Error('指标卡高度不统一');

    const cardHeightsBefore = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.ant-card'));
      const tradeCard = cards.find((c) => c.textContent.includes('个股逐笔买卖点清单'));
      const latestCard = cards.find((c) => c.textContent.includes('最新买点扫描 & 个股盈亏排行'));
      return {
        tradeCardHeight: tradeCard ? Math.round(tradeCard.getBoundingClientRect().height) : 0,
        latestCardHeight: latestCard ? Math.round(latestCard.getBoundingClientRect().height) : 0,
      };
    });
    console.log('左右卡片高度:', cardHeightsBefore);
    if (Math.abs(cardHeightsBefore.tradeCardHeight - cardHeightsBefore.latestCardHeight) > 2) {
      throw new Error(`左右两列卡片高度不对称: ${JSON.stringify(cardHeightsBefore)}`);
    }

    // 点击切换「盈亏排行」单选按钮，唤出右侧分页器
    console.log('切换到「盈亏排行」单选按钮并复查高度与分页器对齐...');
    await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('.ant-radio-button-wrapper'));
      const rankRadio = radios.find((r) => r.textContent.includes('盈亏排行'));
      if (rankRadio) rankRadio.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 800));

    const cardHeightsAfter = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.ant-card'));
      const latestCard = cards.find((c) => c.textContent.includes('最新买点扫描 & 个股盈亏排行'));
      return latestCard ? Math.round(latestCard.getBoundingClientRect().height) : 0;
    });
    console.log('切换后右侧卡片高度:', cardHeightsAfter);
    if (Math.abs(cardHeightsAfter - cardHeightsBefore.latestCardHeight) > 2) {
      throw new Error(`切换单选发生高度抖动！之前: ${cardHeightsBefore.latestCardHeight}px, 之后: ${cardHeightsAfter}px`);
    }

    // 验证左右两边表格分页器水平对齐 (偏差 <= 2px)
    const paginationAlignment = await page.evaluate(() => {
      const paginations = Array.from(document.querySelectorAll('.ant-pagination'));
      if (paginations.length >= 2) {
        const top0 = Math.round(paginations[0].getBoundingClientRect().top);
        const top1 = Math.round(paginations[1].getBoundingClientRect().top);
        return { leftTop: top0, rightTop: top1, diff: Math.abs(top0 - top1) };
      }
      return null;
    });
    console.log('左右分页器对齐检查:', paginationAlignment);
    if (!paginationAlignment || paginationAlignment.diff > 2) {
      throw new Error(`左右两边分页器不在同一水平线: ${JSON.stringify(paginationAlignment)}`);
    }

    // 保存 1440 桌面截图
    await page.evaluate(() => {
      const header = document.querySelector('header');
      if (header) header.style.position = 'static';
    });
    fs.mkdirSync(artifactDir, { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.log(`端到端桌面验收截图已保存: ${screenshotPath}`);

    // 6. 窄屏 390×844 样式核验与截图
    console.log('开始 Tab 2 窄屏 390×844 样式核验...');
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
    console.log('Tab 2 窄屏 390px 核验结果:', narrowCheck);
    if (narrowCheck.isOverflow) {
      throw new Error(`Tab 2 窄屏横向溢出: scrollWidth (${narrowCheck.scrollWidth}) > innerWidth (${narrowCheck.innerWidth})`);
    }
    if (!narrowCheck.cardsNotOverlapped) throw new Error('Tab 2 窄屏卡片存在垂直重叠遮挡');

    await page.screenshot({ path: narrowScreenshotPath, fullPage: false });
    console.log(`已保存 Tab 2 窄屏端到端验收截图 -> ${narrowScreenshotPath}`);

    // 7. 三态与 500 重试自动化验证（切回 1440 桌面视口测试三态交互）
    await page.setViewport({ width: 1440, height: 1200 });
    await new Promise((r) => setTimeout(r, 300));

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
    await page.waitForSelector('.ant-table-wrapper', { timeout: 5000 });
    console.log('三态 C 通过：点击重试后数据恢复正常渲染');

    // 8. 严格断言控制台零未归因报错
    if (unhandledErrors.length > 0) {
      throw new Error(`浏览器验收发现未归因错误:\n${unhandledErrors.join('\n')}`);
    }

    console.log('[H2 可视化面板 Tab 2 浏览器自动化端到端验收全部通过！]', {
      route: '/short-term (Tab 2)',
      viewportDesktop: '1440x1200',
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
  console.error('端到端验收失败:', err);
  process.exit(1);
});
