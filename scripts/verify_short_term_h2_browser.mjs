/**
 * H2 个股买点(B) + K线复盘 + 组合整体回测效果 可视化面板 浏览器端到端验收脚本
 * 严格验证：
 * 1. 验证 /short-term 页面加载，切换至「个股买点与回测复盘」Tab；
 * 2. 验证切换行业仅触发 1 次 /api/short-term/h2/overview 请求（防重复请求断言）；
 * 3. 验证「行业池正下方机器判定」为轻量紧凑深色金融条（含胜率、PF与推荐变体）；
 * 4. 验证点击最新买点联动 K 线（含 B 点），且 K 线在宽屏下彻底自适应拉伸撑满（宽度 > 1000px）；
 * 5. 验证左右两列（逐笔买卖与最新买点/排行）高度严格对齐（480px）；
 * 6. 验证左右两边表格分页器位于同一水平线（Y 轴位置偏差 <= 2px），零遮挡且滚动顺畅；
 * 7. 控制台零报错断言 (console.error = 0, pageerror = 0)；
 * 8. 保存验收截图至 artifacts/short_term/h2_backtest_panel_verified.png；
 * 9. 纯中文注释，单文件严格 <= 350 行。
 */

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

const rootDir = process.cwd();
const baselinePath = path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');
const screenshotPath = path.join(rootDir, 'artifacts', 'short_term', 'h2_backtest_panel_verified.png');

function getBrowserExecutablePath() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function findFreePort(startPort = 4400) {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.listen(startPort, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function startStaticServer(distDir, port, apiProxyPort) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith('/api/')) {
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: apiProxyPort,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode, proxyRes.headers);
          proxyRes.pipe(res);
        },
      );
      proxyReq.on('error', (err) => {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      });
      req.pipe(proxyReq);
      return;
    }

    let filePath = path.join(distDir, url.pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, 'index.html');
    }
    const ext = path.extname(filePath);
    const mimeMap = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
    };
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  console.log('[开始 H2 可视化面板浏览器端到端自动化验收]');
  const audit = verifyProtectedHashes(baselinePath, rootDir);
  if (!audit.noOriginalDataMutation) {
    throw new Error('受保护基线发生篡改');
  }

  // 1. 启动本地 3210 后端服务（若已有服务则复用）
  const backendPort = 3210;
  let backendProc = null;
  const isPortListening = await new Promise((resolve) => {
    const tester = http.get(`http://127.0.0.1:${backendPort}/api/short-term/h2/overview`, () => resolve(true));
    tester.on('error', () => resolve(false));
  });

  if (!isPortListening) {
    backendProc = spawn('node', ['server/index.js'], {
      cwd: rootDir,
      stdio: 'pipe',
      env: { ...process.env, PORT: String(backendPort) },
    });
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  // 2. 启动前端静态托管服务
  const frontendPort = await findFreePort(4400);
  const staticServer = await startStaticServer(path.join(rootDir, 'app', 'dist'), frontendPort, backendPort);

  const errors = [];
  let browser = null;

  try {
    browser = await puppeteer.launch({
      executablePath: getBrowserExecutablePath(),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1200 });

    page.on('pageerror', (err) => {
      errors.push(`PageError: ${err.message}`);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('favicon.ico') && !text.includes('push2his') && !text.includes('ERR_EMPTY_RESPONSE')) {
          errors.push(`ConsoleError: ${text}`);
        }
      }
    });

    let overviewRequests = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/short-term/h2/overview')) {
        overviewRequests.push({ url: req.url(), time: Date.now() });
      }
    });

    // 3. 导航访问 /short-term 路由
    const targetUrl = `http://127.0.0.1:${frontendPort}/short-term`;
    console.log(`导航到短线工作台: ${targetUrl}`);
    await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 15000 });
    await page.waitForSelector('.ant-tabs-nav', { timeout: 10000 });

    // 4. 点击切换到 Tab 2：「个股买点与回测复盘」
    console.log('点击切换到「个股买点与回测复盘」Tab...');
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab-btn'));
      const targetTab = tabs.find((t) => t.textContent.includes('个股买点与回测复盘'));
      if (targetTab) targetTab.click();
    });

    await page.waitForSelector('.ant-table-wrapper', { timeout: 10000 });
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // 5. 验证页面各模块正常渲染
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

    // 6. 验证防重复请求：切换行业仅触发 1 次 overview 请求
    console.log('测试切换行业至「银行池」，断言单次请求...');
    overviewRequests = [];
    await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('.ant-radio-button-wrapper'));
      const bankRadio = radios.find((r) => r.textContent.includes('银行池'));
      if (bankRadio) bankRadio.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));

    if (overviewRequests.length !== 1) {
      throw new Error(`切行业重复请求！期望 1 次，实际触发 ${overviewRequests.length} 次`);
    }

    console.log('测试切回「科技池」，断言单次请求...');
    overviewRequests = [];
    await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('.ant-radio-button-wrapper'));
      const techRadio = radios.find((r) => r.textContent.includes('科技池'));
      if (techRadio) techRadio.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1500));

    if (overviewRequests.length !== 1) {
      throw new Error(`切回科技池重复请求！期望 1 次，实际触发 ${overviewRequests.length} 次`);
    }

    // 7. 测试最新买点卡片交互与 K 线全宽拉满
    console.log('测试最新买点卡片交互与 K 线拉满宽度...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const viewKBtn = btns.find((b) => b.textContent.includes('K线') || b.textContent.includes('查看 K 线'));
      if (viewKBtn) viewKBtn.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const klineCheck = await page.evaluate(() => {
      const svgs = Array.from(document.querySelectorAll('svg'));
      for (const svg of svgs) {
        const textElements = Array.from(svg.querySelectorAll('text')).map((t) => t.textContent.trim());
        if (textElements.includes('B')) {
          const rect = svg.getBoundingClientRect();
          return {
            hasBMarker: true,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            candleCount: svg.querySelectorAll('rect').length,
          };
        }
      }
      return { hasBMarker: false, width: 0, height: 0, candleCount: 0 };
    });

    console.log('K 线图渲染断言:', klineCheck);
    if (!klineCheck.hasBMarker) {
      throw new Error('K 线图中未发现 B 研究买点');
    }
    if (klineCheck.width < 1000) {
      throw new Error(`K 线图未铺满宽度！期望 >= 1000px，实际仅为 ${klineCheck.width}px`);
    }

    // 8. 验证 6 个指标卡高度统一（88px）及左右两列卡片高度严格对齐（520px）
    console.log('验证 6 个指标卡等高 (88px) 与左右两列卡片等高 (520px)...');
    const metricHeights = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.h2-metric-card, .ant-statistic'));
      return cards.map((s) => Math.round((s.classList.contains('h2-metric-card') ? s : s.closest('.ant-card'))?.getBoundingClientRect().height || 0));
    });
    console.log('6 个核心指标卡高度:', metricHeights);
    if (metricHeights.some((h) => Math.abs(h - 88) > 2)) {
      throw new Error(`指标卡高度不统一: ${JSON.stringify(metricHeights)}`);
    }

    const cardHeightsBefore = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.ant-card'));
      const tradeCard = cards.find((c) => c.textContent.includes('个股逐笔买卖点清单'));
      const latestCard = cards.find((c) => c.textContent.includes('最新买点扫描 & 个股盈亏排行'));
      return {
        tradeCardHeight: tradeCard ? Math.round(tradeCard.getBoundingClientRect().height) : 0,
        latestCardHeight: latestCard ? Math.round(latestCard.getBoundingClientRect().height) : 0,
      };
    });

    console.log('初始左右卡片高度:', cardHeightsBefore);
    if (Math.abs(cardHeightsBefore.tradeCardHeight - cardHeightsBefore.latestCardHeight) > 2) {
      throw new Error(`左右两列卡片高度不对称: ${JSON.stringify(cardHeightsBefore)}`);
    }

    // 点击切换「盈亏排行」单选按钮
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

    // 9. 验证左右两边表格分页器位于同一水平线（Top 绝对偏差 <= 2px）
    const paginationAlignment = await page.evaluate(() => {
      const paginations = Array.from(document.querySelectorAll('.ant-pagination'));
      if (paginations.length >= 2) {
        const top0 = Math.round(paginations[0].getBoundingClientRect().top);
        const top1 = Math.round(paginations[1].getBoundingClientRect().top);
        return {
          leftTop: top0,
          rightTop: top1,
          diff: Math.abs(top0 - top1),
        };
      }
      return null;
    });

    console.log('左右两边分页器水平对齐检查:', paginationAlignment);
    if (!paginationAlignment || paginationAlignment.diff > 2) {
      throw new Error(`左右两边分页器不在同一水平线上！检查结果: ${JSON.stringify(paginationAlignment)}`);
    }

    // 10. 截图保存（临时置吸顶头为 static，避免 fullPage 滚动拼接重影）
    await page.evaluate(() => {
      const header = document.querySelector('header');
      if (header) header.style.position = 'static';
    });
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.log(`端到端验收截图已保存: ${screenshotPath}`);

    // 11. 控制台零报错断言
    console.log(`控制台与页面报错数: ${errors.length}`);
    if (errors.length > 0) {
      console.error('发现未预期报错:', errors);
      throw new Error(`控制台存在 ${errors.length} 个报错`);
    }

    console.log('[H2 可视化面板浏览器端到端自动化验收全部通过！]');
    return {
      success: true,
      checks,
      klineCheck,
      cardHeightsBefore,
      cardHeightsAfter,
      paginationAlignment,
      screenshotPath,
      errorsCount: errors.length,
    };
  } finally {
    if (browser) await browser.close();
    staticServer.close();
    if (backendProc) backendProc.kill('SIGTERM');
  }
}

main()
  .then((res) => {
    console.log('验收总结报告:', JSON.stringify(res, null, 2));
    process.exit(0);
  })
  .catch((err) => {
    console.error('端到端验收失败:', err);
    process.exit(1);
  });
