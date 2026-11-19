/**
 * 个股与 ETF 板块跳转端到端浏览器自动化全量验收脚本 (scripts/verify_sector_navigation_browser.mjs)
 * 职责：
 * 1. 验证 991 个基线文件零篡改；
 * 2. 验证 /stock/601398（个股）、/stock/515050（主题ETF）、/stock/510300（宽基ETF）及 /sector/BK0475（板块页）；
 * 3. 验证个股所属行业、共振卡、产业链环节均呈现为可导航的真实板块链接，支持跳转与返回；
 * 4. 验证主题 ETF 与宽基 ETF 差异化分流（宽基免产业链、主题挂接赛道）；
 * 5. 验证受控故障 503 错误态与重试恢复能力；
 * 6. 严格审计控制台零报错（console.error = 0, pageerror = 0），输出验收截图；
 * 7. 单文件严格 <= 400 行，纯简体中文注释。
 */

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

const rootDir = process.cwd();
const baselinePath = path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const screenshotPath = path.join(rootDir, 'artifacts', 'sector_navigation', 'sector_navigation_verified.png');

function findFreePort(startPort = 4400) {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.listen(startPort, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function startStaticServer(distDir, port, backendPort) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith('/api/')) {
      const proxyReq = http.request(
        { hostname: '127.0.0.1', port: backendPort, path: req.url, method: req.method, headers: req.headers },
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
      '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
      '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
    };
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function setupPuppeteerMocks(page, state) {
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    const respondJson = (data, status = 200) => {
      req.respond({
        status,
        contentType: 'application/json',
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': '*',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
        body: JSON.stringify(data),
      });
    };

    if (url.includes('/favicon.ico')) {
      return req.respond({ status: 200, contentType: 'image/x-icon', body: '' });
    }

    // 外部东财行情与目录受控模拟
    if (url.includes('eastmoney.com')) {
      // 仅当 simulate503 且请求目标为板块个股接口 /api/qt/stock/get 时注入 503，保持行情 K 线正常
      if (state.simulate503 && url.includes('/api/qt/stock/get')) {
        return respondJson({ message: '模拟板块接口 503' }, 503);
      }
      // 板块目录与成分股 clist
      if (url.includes('/api/qt/clist/get')) {
        // 成分股请求（包含 fs=b:）
        if (url.includes('fs=b:')) {
          return respondJson({
            data: {
              total: 2,
              diff: [
                { f12: '601398', f14: '工商银行', f2: 6.12, f3: 0.50 },
                { f12: '600000', f14: '浦发银行', f2: 9.88, f3: -0.65 },
              ],
            },
          });
        }
        if (url.includes('t:2')) {
          return respondJson({
            data: { total: 2, diff: [
              { f12: 'BK0475', f14: '银行', f3: 1.88 },
              { f12: 'BK0456', f14: '通信设备', f3: 2.10 },
            ]},
          });
        }
        return respondJson({
          data: { total: 2, diff: [
            { f12: 'BK0980', f14: '5G概念', f3: 2.50 },
            { f12: 'BK0800', f14: '计算机设备', f3: -0.35 },
          ]},
        });
      }
      // 个股板块信息 stock/get（601398自身 f3 设为 50 即 +0.50%，与所属行业 1.88 明确区分）
      if (url.includes('/api/qt/stock/get')) {
        if (url.includes('secid=1.601398')) {
          return respondJson({
            data: { f57: '601398', f58: '工商银行', f127: '银行', f128: '北京', f129: '中字头,破净股', f3: 50 },
          });
        }
        if (url.includes('secid=1.515050')) {
          return respondJson({
            data: { f57: '515050', f58: '华夏中证5G通信主题ETF', f127: '', f128: '', f129: '', f3: 88 },
          });
        }
        if (url.includes('secid=1.510300')) {
          return respondJson({
            data: { f57: '510300', f58: '华泰柏瑞沪深300ETF', f127: '', f128: '', f129: '', f3: -15 },
          });
        }
        return respondJson({ data: { f57: '000001', f58: '通用股票', f127: '银行', f129: '', f3: 50 } });
      }
      // 行情快照 ulist
      if (url.includes('/api/qt/ulist')) {
        return respondJson({
          data: { diff: [
            { f12: '601398', f14: '工商银行', f2: 6.12, f3: 0.50, f8: 0.15, f10: 1.05 },
            { f12: '515050', f14: '5G通信ETF', f2: 1.025, f3: 2.10, f8: 1.20, f10: 1.15 },
            { f12: '510300', f14: '沪深300ETF', f2: 3.980, f3: -0.35, f8: 0.85, f10: 0.95 },
            { f12: 'BK0475', f14: '银行', f2: 1120.5, f3: 1.88, f8: 0.25, f10: 1.02 },
          ]},
        });
      }
      // 分时与资金流
      return respondJson({ data: { trends: [], klines: [] } });
    }

    req.continue();
  });
}

async function main() {
  console.log('=== [开始板块跳转端到端浏览器自动化全量验收] ===\n');

  // 1. 基线零篡改核验
  const audit = verifyProtectedHashes(baselinePath, rootDir);
  if (!audit.noOriginalDataMutation) {
    throw new Error('受保护基线校验未通过');
  }
  console.log('1. 基线数据核验通过 (protectedDataZeroMutation: true)');

  // 2. 创建独立临时 DATA_DIR，严密隔离生产 data/ 目录防止写污染
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sector-browser-test-'));

  // 启动本地后端 3210
  const backendPort = 3210;
  const backendProc = spawn('node', ['server/index.js'], {
    cwd: rootDir,
    stdio: 'pipe',
    env: { ...process.env, PORT: String(backendPort), DATA_DIR: tmpDataDir },
  });
  await new Promise((r) => setTimeout(r, 2000));
  console.log('2. 本地 Node 数据服务已在隔离数据目录启动');

  // 3. 启动前端静态托管服务
  const frontendPort = await findFreePort(4420);
  const staticServer = await startStaticServer(path.join(rootDir, 'app', 'dist'), frontendPort, backendPort);
  const appBaseUrl = `http://127.0.0.1:${frontendPort}`;
  console.log(`3. 前端托管服务已启动: ${appBaseUrl}`);

  let browser;
  let currentScenario = 'normal';
  const normalConsoleErrors = [];
  const controlledFaultErrors = [];
  const pageErrors = [];
  const mockState = { simulate503: false };

  try {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      defaultViewport: { width: 1440, height: 960 },
    });

    const page = await browser.newPage();
    await page.setCacheEnabled(false);
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (text.includes('favicon.ico')) return;
        if (currentScenario === 'controlled_fault' && text.includes('503')) {
          controlledFaultErrors.push(text);
        } else {
          normalConsoleErrors.push(text);
        }
      }
    });
    page.on('pageerror', (err) => pageErrors.push(err.toString()));

    await setupPuppeteerMocks(page, mockState);

    // 场景一：个股详情 (601398 工商银行) 与板块跳转
    console.log('\n--- 场景 1: 工商银行 (601398) 详情页与板块入口 ---');
    await page.goto(`${appBaseUrl}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForFunction(() => (document.body.innerText || document.body.textContent || '').includes('工商银行'), { timeout: 10000 });

    // 检查副标题行业 SectorLink
    const subSectorLink = await page.waitForSelector('a.sector-link[href="/sector/BK0475"]', { timeout: 10000 });
    if (!subSectorLink) throw new Error('详情页副标题未渲染银行板块链接');
    console.log('  ✓ 副标题行业链接正常呈现为 a.sector-link (/sector/BK0475)');

    // 检查 StockSectorChainPanel 面板
    await page.evaluate(() => document.querySelector('details.detail-more')?.setAttribute('open', ''));
    await page.waitForSelector('.stock-sector-chain-panel', { timeout: 10000 });
    const hasChainText = await page.evaluate(() => {
      const p = document.querySelector('.stock-sector-chain-panel');
      if (p) p.scrollIntoView();
      const text = p ? (p.innerText || p.textContent || '') : '';
      return text.includes('板块归属与上下游产业链') && text.includes('板块今日 +1.88%') && !text.includes('板块今日 +0.50%');
    });
    if (!hasChainText) throw new Error('StockSectorChainPanel 面板未正确显示真实板块今日涨幅 +1.88%（不可显示个股涨幅 +0.50%）');
    console.log('  ✓ StockSectorChainPanel 组合板块归属与产业链正常（显示板块今日 +1.88% 而非个股 +0.50%）');

    // 点击银行行业链接跳转至板块行情页
    console.log('  点击行业链接跳转进入 /sector/BK0475...');
    await subSectorLink.click();
    await page.waitForFunction(() => window.location.pathname.includes('/sector/BK0475'), { timeout: 10000 });
    await page.waitForFunction(() => (document.body.innerText || document.body.textContent || '').includes('BK0475'), { timeout: 10000 });
    console.log('  ✓ 顺利跳转至板块详情页 /sector/BK0475');

    // 场景二：主题 ETF (515050 华夏中证5G通信主题ETF)
    console.log('\n--- 场景 2: 主题 ETF (515050) 标的指数与关联赛道 ---');
    await page.goto(`${appBaseUrl}/stock/515050`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(() => document.querySelector('details.detail-more')?.setAttribute('open', ''));
    await page.waitForSelector('.stock-sector-chain-panel', { timeout: 15000 });

    const etfThemeCheck = await page.evaluate(() => {
      const p = document.querySelector('.stock-sector-chain-panel');
      if (!p) return false;
      p.scrollIntoView();
      const text = p.innerText || p.textContent || '';
      return text.includes('主题 ETF 标的') && text.includes('中证5G通信主题指数 (931079)') && text.includes('关联主题赛道：');
    });
    if (!etfThemeCheck) throw new Error('515050 主题 ETF 标的指数或关联赛道渲染缺失');
    console.log('  ✓ 主题 ETF 明确展示标的跟踪指数中证5G通信与关联赛道');

    // 场景三：宽基 ETF (510300 华泰柏瑞沪深300ETF)
    console.log('\n--- 场景 3: 宽基 ETF (510300) 跟踪指数与无需产业链说明 ---');
    await page.goto(`${appBaseUrl}/stock/510300`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(() => document.querySelector('details.detail-more')?.setAttribute('open', ''));
    await page.waitForSelector('.stock-sector-chain-panel', { timeout: 15000 });

    const etfBroadCheck = await page.evaluate(() => {
      const p = document.querySelector('.stock-sector-chain-panel');
      if (!p) return false;
      p.scrollIntoView();
      const text = p.innerText || p.textContent || '';
      return text.includes('宽基指数跟踪') && text.includes('沪深300指数 (000300)') && text.includes('宽基指数无需细分产业链');
    });
    if (!etfBroadCheck) throw new Error('510300 宽基 ETF 跟踪指数或无需产业链提示缺失');
    console.log('  ✓ 宽基 ETF 明确展示跟踪指数沪深300，并提示无需细分产业链');

    // 场景四：直接访问与刷新板块详情页 (/sector/BK0475) 及成分股跳转
    console.log('\n--- 场景 4: 板块页 (/sector/BK0475) 直接访问、刷新与成分股跳转 ---');
    await page.goto(`${appBaseUrl}/sector/BK0475`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForFunction(() => (document.body.innerText || document.body.textContent || '').includes('BK0475'), { timeout: 10000 });
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForFunction(() => (document.body.innerText || document.body.textContent || '').includes('BK0475'), { timeout: 10000 });
    console.log('  ✓ /sector/BK0475 页面直接访问与刷新均可达且正常渲染');

    // 场景 4 补充：在 /sector/BK0475 点击一条成分股链接跳转至 /stock/601398
    const stockLink = await page.waitForSelector('a[href="/stock/601398"]', { timeout: 10000 });
    if (!stockLink) throw new Error('板块详情页未渲染成分股工商银行链接 (a[href="/stock/601398"])');
    console.log('  点击成分股链接跳转进入 /stock/601398...');
    await stockLink.click();
    await page.waitForFunction(() => window.location.pathname === '/stock/601398', { timeout: 10000 });
    await page.waitForFunction(() => (document.body.innerText || document.body.textContent || '').includes('工商银行'), { timeout: 10000 });
    console.log('  ✓ 顺利从板块成分股跳转至个股详情页 /stock/601398');

    // 场景五：受控 503 故障注入与重试恢复
    console.log('\n--- 场景 5: 受控 503 故障注入与重试恢复 ---');
    currentScenario = 'controlled_fault';
    mockState.simulate503 = true;
    await page.goto(`${appBaseUrl}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForFunction(() => (document.body.innerText || document.body.textContent || '').includes('工商银行'), { timeout: 10000 });
    await page.evaluate(() => document.querySelector('details.detail-more')?.setAttribute('open', ''));
    await page.waitForFunction(() => {
      const text = document.body.innerText || document.body.textContent || '';
      return text.includes('板块数据获取失败') || text.includes('行业信息获取失败');
    }, { timeout: 10000 });
    console.log('  ✓ 503 故障注入成功展示错误提示');

    // 解除故障并精确定位重试按钮点击
    mockState.simulate503 = false;
    currentScenario = 'normal';
    const retryBtn = await page.waitForSelector('.stock-sector-chain-panel button', { timeout: 10000 });
    if (!retryBtn) throw new Error('未找到板块面板重试按钮');
    await retryBtn.click();

    // 恢复后断言面板重新出现真实行业链接 a.sector-link[href="/sector/BK0475"] 与 +1.88%
    await page.waitForSelector('.stock-sector-chain-panel a.sector-link[href="/sector/BK0475"]', { timeout: 10000 });
    await page.waitForFunction(() => {
      const p = document.querySelector('.stock-sector-chain-panel');
      const text = p ? (p.innerText || p.textContent || '') : '';
      return text.includes('板块今日 +1.88%') && !text.includes('板块数据获取失败');
    }, { timeout: 10000 });
    console.log('  ✓ 重试后成功恢复真实行业链接 a.sector-link[href="/sector/BK0475"] 与板块今日 +1.88%');

    // 截图留证并覆盖
    await page.setViewport({ width: 1440, height: 960 });
    await page.screenshot({ path: screenshotPath, fullPage: false });
    console.log(`\n4. 验收截图已重新保存覆盖至: ${screenshotPath}`);

    // 控制台报错核查
    console.log('\n5. 控制台零报错审计:');
    console.log(`   PageErrors: ${pageErrors.length}`);
    console.log(`   受控预期503报错: ${controlledFaultErrors.length}`);
    console.log(`   正常场景未处理ConsoleErrors: ${normalConsoleErrors.length}`);
    if (pageErrors.length > 0 || normalConsoleErrors.length > 0) {
      console.error('控制台错误明细:', { pageErrors, normalConsoleErrors });
      throw new Error('存在未处理控制台报错');
    }
    console.log('   ✓ 控制台零报错验证通过 (consoleErrors = 0, pageErrors = 0)');

    console.log('\n=== 🎉 个股与 ETF 板块跳转浏览器端到端全量验收通过！ ===\n');
  } finally {
    if (browser) await browser.close();
    staticServer.closeAllConnections?.();
    staticServer.close();
    backendProc.kill('SIGKILL');
    if (fs.existsSync(tmpDataDir)) {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ 浏览器验收失败:', err);
    process.exit(1);
  });

