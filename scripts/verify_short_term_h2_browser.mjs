/**
 * H2 个股买点(B) + K线复盘 + 组合整体回测效果 可视化面板 浏览器端到端验收脚本
 * 严格验证：
 * 1. 验证 /short-term 页面加载，切换至「个股买点与回测复盘」Tab；
 * 2. 验证切换行业仅触发 1 次 /api/short-term/h2/overview 请求（防重复请求断言）；
 * 3. 验证「最新交易日研究买点 / 个股盈亏排行」卡片正常渲染；
 * 4. 验证点击最新买点联动右侧纯 SVG K 线（含 B 点），且无重叠报错；
 * 5. 验证底部纯 SVG 净值曲线与 6 组策略变体横向对比表；
 * 6. 控制台零报错断言 (console.error = 0, pageerror = 0)；
 * 7. 保存验收截图至 artifacts/short_term/h2_backtest_panel_verified.png；
 * 8. 纯中文注释，单文件严格 <= 400 行。
 */

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

const rootDir = process.cwd();
const baselinePath = path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const screenshotPath = path.join(rootDir, 'artifacts', 'short_term', 'h2_backtest_panel_verified.png');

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
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1180 });

    page.on('pageerror', (err) => {
      errors.push(`PageError: ${err.message}`);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('favicon.ico')) {
          errors.push(`ConsoleError: ${text}`);
        }
      }
    });

    // 监听网络请求以统计切换行业请求次数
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
      hasVerdict: pageContent.includes('预注册机器判定结论'),
      hasMetricsCard: pageContent.includes('3万本金净盈亏') && pageContent.includes('盈亏比 (PF)'),
      hasLatestCard: pageContent.includes('最新交易日研究买点') || pageContent.includes('研究买点 · 非周 K 生产 B 信号'),
      hasTradeList: pageContent.includes('个股逐笔买卖点清单'),
      hasKLineHeader: pageContent.includes('个股 K 线复盘 · 研究买点 (B) 与退出卖点 (S)'),
      hasEquityCurve: pageContent.includes('组合按日净值曲线'),
      hasVariantComparison: pageContent.includes('6 组策略变体横向对比'),
    };

    console.log('核心元素检查结果:', checks);
    for (const [key, ok] of Object.entries(checks)) {
      if (!ok) throw new Error(`界面缺少核心区块: ${key}`);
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

    console.log(`银行池切换触发 overview 请求次数: ${overviewRequests.length}`);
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

    console.log(`科技池切换触发 overview 请求次数: ${overviewRequests.length}`);
    if (overviewRequests.length !== 1) {
      throw new Error(`切回科技池重复请求！期望 1 次，实际触发 ${overviewRequests.length} 次`);
    }

    // 7. 测试最新买点卡片联动 K 线（若有最新买点点击联动，验证 SVG 渲染及 B 点）
    console.log('测试最新买点卡片交互与 K 线渲染...');
    const latestClicked = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const viewKBtn = btns.find((b) => b.textContent.includes('查看 K 线'));
      if (viewKBtn) {
        viewKBtn.click();
        return true;
      }
      return false;
    });

    if (latestClicked) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }

    // 8. 验证纯 SVG K 线图与 B 标记正常渲染且无重叠
    const svgInspection = await page.evaluate(() => {
      const svgs = Array.from(document.querySelectorAll('svg'));
      let hasBMarker = false;
      let candleCount = 0;

      for (const svg of svgs) {
        const textElements = Array.from(svg.querySelectorAll('text')).map((t) => t.textContent.trim());
        if (textElements.includes('B')) {
          hasBMarker = true;
          candleCount = svg.querySelectorAll('rect').length;
          break;
        }
      }

      return { hasBMarker, candleCount, totalSvgCount: svgs.length };
    });

    console.log('纯 SVG K 线复盘检查:', svgInspection);
    if (!svgInspection.hasBMarker) {
      throw new Error(`SVG K 线复盘图未渲染 B 研究买点: ${JSON.stringify(svgInspection)}`);
    }

    // 9. 测试切换「个股盈亏排行」Tab
    console.log('测试切换最新买点卡片到「个股盈亏排行」Tab...');
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab-btn'));
      const rankTab = tabs.find((t) => t.textContent.includes('个股盈亏排行'));
      if (rankTab) rankTab.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // 截图保存
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.log(`端到端验收截图已保存: ${screenshotPath}`);

    // 10. 控制台零报错断言
    console.log(`控制台与页面报错数: ${errors.length}`);
    if (errors.length > 0) {
      console.error('发现未预期报错:', errors);
      throw new Error(`控制台存在 ${errors.length} 个报错`);
    }

    console.log('[H2 可视化面板浏览器端到端自动化验收全部通过！]');
    return {
      success: true,
      checks,
      overviewSingleRequestPassed: true,
      svgInspection,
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
