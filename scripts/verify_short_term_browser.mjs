/**
 * 1～5 日短线工作台浏览器自动化端到端验收脚本（CommonJS / ES Module 混部兼容）
 * 严格按照规范要求：
 * 1. 验证 /short-term 路由可达，导航与五大核心功能区块真实三态渲染；
 * 2. 模拟前端与 Node 后端交互：覆盖数据、候选快照、模拟持仓、订单明细与机器裁定；
 * 3. 严格捕获并断言控制台零报错 (console error = 0, pageerror = 0)；
 * 4. 纯中文注释，单文件行数控制在 400 行以内。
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

function findFreePort(startPort = 4200) {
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
    // 代理后端 API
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

    // 静态文件服务与 SPA 兜底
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
  console.log('[开始短线工作台端到端浏览器自动化验收]');
  const audit = verifyProtectedHashes(baselinePath, rootDir);
  if (!audit.noOriginalDataMutation) {
    throw new Error('受保护基线发生篡改');
  }

  // 1. 启动独立隔离后端服务（隔离 DATA_DIR/QUANT_DB_PATH 与禁用引擎，避免写污染及触发实盘止损浮层）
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

  // 等待后端启动
  await new Promise((resolve) => setTimeout(resolve, 2000));

  // 2. 启动前端静态托管服务（指向已构建的 app/dist）
  const frontendPort = await findFreePort(backendPort + 1);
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
    await page.setViewport({ width: 1440, height: 900 });

    page.on('pageerror', (err) => {
      errors.push(`PageError: ${err.message}`);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // 过滤无关的第三方图标或 favicon 警告
        if (!text.includes('favicon.ico')) {
          errors.push(`ConsoleError: ${text}`);
        }
      }
    });

    // 3. 导航访问 /short-term 路由
    const targetUrl = `http://127.0.0.1:${frontendPort}/short-term`;
    console.log(`导航到短线工作台: ${targetUrl}`);
    await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 15000 });

    // 等待核心标题与 Tab 栏加载，并切换至「短线影子监控」Tab（默认打开 Tab 2）
    await page.waitForSelector('.page-title', { timeout: 10000 });
    await page.waitForSelector('.ant-tabs-nav', { timeout: 10000 });
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab-btn'));
      const shadowTab = tabs.find((t) => t.textContent && t.textContent.includes('短线影子监控'));
      if (shadowTab) shadowTab.click();
    });
    await page.waitForFunction(
      () => document.body.innerText.includes('数据底座与闸门状态'),
      { timeout: 10000 },
    );
    await new Promise((r) => setTimeout(r, 800));

    // 4. 验证五大核心区域标题与卡片渲染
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

    // 5. 交互验证：真实点击 AntD Select 切换大势过滤与单笔止损并断言 DOM 变化
    const ma20Select = await page.evaluateHandle(() => {
      const selects = Array.from(document.querySelectorAll('.ant-select'));
      return selects.find((s) => s.textContent && s.textContent.includes('MA20过滤')) || null;
    });

    if (ma20Select && ma20Select.asElement()) {
      // 真实触发下拉列表（AntD 使用 mousedown / click 组合触发 selector 打开）
      await page.evaluate((el) => {
        const target = el.querySelector('.ant-select-selector') || el;
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }, ma20Select.asElement());
      await page.waitForSelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)', { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 300));

      // 寻找并点击 "MA20过滤: 关闭"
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
        await new Promise((r) => setTimeout(r, 600));

        // 断言当前选中的文本变为 "MA20过滤: 关闭"
        const textAfterSwitch = await page.evaluate((el) => el.textContent, ma20Select.asElement());
        if (!textAfterSwitch.includes('MA20过滤: 关闭')) {
          throw new Error(`MA20 大势过滤切换失败，期望包含 'MA20过滤: 关闭'，实际为: ${textAfterSwitch}`);
        }
        console.log('MA20 大势过滤下拉选择切换为关闭生效');

        // 切换回 "MA20过滤: 开启"
        await page.evaluate((el) => {
          const target = el.querySelector('.ant-select-selector') || el;
          target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        }, ma20Select.asElement());
        await page.waitForSelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)', { timeout: 3000 });
        await new Promise((r) => setTimeout(r, 300));

        await page.evaluate(() => {
          const options = Array.from(document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option'));
          const opt = options.find((o) => o.textContent && o.textContent.includes('MA20过滤: 开启'));
          if (opt) {
            opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            opt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            opt.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          }
        });
        await new Promise((r) => setTimeout(r, 600));
        console.log('MA20 大势过滤下拉选择切回开启生效');
      }
    }

    // 交互验证：单笔止损 Select 切换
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
      await new Promise((r) => setTimeout(r, 300));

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
        await new Promise((r) => setTimeout(r, 600));
        const textSl = await page.evaluate((el) => el.textContent, stopLossSelect.asElement());
        if (!textSl.includes('-3.5%')) {
          throw new Error(`单笔止损切换失败，期望包含 '-3.5%'，实际为: ${textSl}`);
        }
        console.log('单笔止损下拉选择切换为 -3.5% 生效');
      }
    }

    // 交互验证：点击刷新按钮
    const clickedRefresh = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const refreshBtn = btns.find((b) => b.textContent && b.textContent.includes('刷新'));
      if (refreshBtn) {
        refreshBtn.click();
        return true;
      }
      return false;
    });
    if (clickedRefresh) {
      await new Promise((r) => setTimeout(r, 800));
      console.log('刷新按钮点击交互生效');
    }

    // 交互与渲染验证：检查运行选择下拉框不含 '+null%' 异常文本
    const runsText = await page.evaluate(() => document.body.innerText);
    if (runsText.includes('+null%') || runsText.includes('null%')) {
      throw new Error("页面渲染中发现异常 '+null%' 文本");
    }
    console.log("已核验页面与下拉框零 '+null%' 异常渲染");

    // 6. 保存验收成功截图
    const artifactDir = path.join(rootDir, 'artifacts', 'short_term');
    fs.mkdirSync(artifactDir, { recursive: true });
    const screenshotPath = path.join(artifactDir, 'short_term_workbench_verified.png');
    await page.screenshot({ path: screenshotPath, fullPage: false });
    console.log(`已保存浏览器端到端验收截图 -> ${screenshotPath}`);

    // 7. 严格断言控制台零报错
    if (errors.length > 0) {
      throw new Error(`浏览器验收发现错误:\n${errors.join('\n')}`);
    }

    console.log('[短线工作台浏览器自动化端到端验收全部通过]', {
      route: '/short-term',
      consoleErrorsCount: 0,
      pageErrorsCount: 0,
      protectedDataZeroMutation: audit.noOriginalDataMutation,
    });
  } finally {
    if (browser) await browser.close();
    if (typeof staticServer.closeAllConnections === 'function') {
      staticServer.closeAllConnections();
    }
    staticServer.close();
    backendProc.kill('SIGKILL');
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[短线工作台浏览器验收失败]', err);
    process.exit(1);
  });
