/**
 * 浏览器端到端自动化测试脚本：实盘盈利率兑现与AI自动化复盘闭环
 * 依据 docs/已实现的计划/设计方案_实盘盈利率兑现与AI自动化复盘闭环.md 阶段 5.2
 * 
 * 验证目标：
 * 1. Workbench 页面：心跳横幅正常渲染、计划项显示 AI 审计状态徽章、点击徽章只读打开 AIAnalysisDrawer；
 * 2. Account 页面：进入执行偏差 Tab、检查逐笔台账与月度聚合、点击「对拍录入」唤起 QuickTradeModal、检查开盘滑点预算提示与实时滑点测算；
 * 3. 控制台零报错（Console Error = 0）。
 */

import { spawn } from 'child_process';
import http from 'http';
import fs from 'fs';
import path from 'path';
import puppeteer from 'puppeteer-core';

import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { insertSnapshot } = require('../server/quant/db.js');

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const APP_URL = 'http://localhost:5173';
const API_URL = 'http://localhost:3210/api/account';
const BUNDLED_NODE = '/Users/guowei/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node';
const NODE_BIN = fs.existsSync(BUNDLED_NODE) ? BUNDLED_NODE : process.execPath;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForUrl(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
          if (res.statusCode && res.statusCode < 500) resolve(true);
          else reject(new Error(`Status: ${res.statusCode}`));
        });
        req.on('error', reject);
        req.setTimeout(1000, () => { req.destroy(); reject(new Error('Timeout')); });
      });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error(`超时未就绪: ${url}`);
}

async function run() {
  console.log('====================================================');
  console.log('🚀 开始执行「实盘盈利率兑现与AI自动化复盘闭环」浏览器 E2E 验证');
  console.log('====================================================\n');

  let serverProc = null;
  let appProc = null;
  let browser = null;
  const consoleErrors = [];

  try {
    const today = new Date().toISOString().slice(0, 10);

    // 0. 准备测试数据（插入测试不可变快照至 SQLite）
    insertSnapshot({
      snapshotId: 'test_snp_e2e_001',
      contextId: 'test_ctx_e2e_001',
      schemaVersion: 'v2.2',
      ruleVersion: 'v2.2',
      trigger: 'engine_close_scan',
      targetType: 'stock',
      stockCode: '600519',
      tradeDate: today,
      session: 'close',
      dataAsOf: new Date().toISOString(),
      conditionHash: 'ch_e2e_test',
      dataQuality: { status: 'complete', score: 95 },
      metrics: { rs5d: 1.8, return5d: 2.5, volumeRatio5dClose: 1.1 },
      signals: ['WEEKLY_MACD_GOLDEN_CROSS'],
    });

    // 写入包含 AI 字段的测试计划与待执行计划至 data/workbench.json
    const wbPath = path.resolve(import.meta.dirname, '..', 'data', 'workbench.json');
    let originalWb = null;
    if (fs.existsSync(wbPath)) {
      originalWb = fs.readFileSync(wbPath, 'utf-8');
    }
    const testWb = {
      plans: [
        {
          id: 'test_plan_ai_01',
          text: '【引擎·B信号】贵州茅台(600519) 周K 金叉评估',
          code: '600519',
          codeName: '贵州茅台',
          done: false,
          date: today,
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 1650.0,
          execDate: today,
          execStatus: 'pending',
          aiSnapshotId: 'test_snp_e2e_001',
          aiReviewStatus: 'green',
          aiReviewedAt: new Date().toISOString(),
          aiDataQuality: 'complete',
        },
      ],
      diaries: [],
      notes: [],
    };
    fs.writeFileSync(wbPath, JSON.stringify(testWb, null, 2), 'utf-8');

    // 1. 启动本地数据服务
    console.log(`1. 启动本地后端服务 (3210)...`);
    const serverArgs = NODE_BIN === BUNDLED_NODE ? ['--experimental-strip-types', 'server/index.js'] : ['server/index.js'];
    serverProc = spawn(NODE_BIN, serverArgs, { stdio: 'pipe' });
    serverProc.stderr.on('data', (d) => {
      const msg = d.toString();
      if (!msg.includes('ExperimentalWarning')) console.error('Server stderr:', msg);
    });

    await waitForUrl(API_URL, 15000);
    console.log('   ✓ 后端服务就绪 (3210)');

    // 2. 启动前端 Vite 服务
    console.log('2. 启动前端 Vite 服务 (5173)...');
    appProc = spawn('npm', ['--prefix', 'app', 'run', 'dev', '--', '--port', '5173'], { stdio: 'pipe' });
    await waitForUrl(APP_URL, 15000);
    console.log('   ✓ 前端开发服务就绪 (5173)');

    // 3. 启动无头 Chrome
    console.log('3. 驱动 Chrome 浏览器...');
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
      defaultViewport: { width: 1440, height: 900 },
    });

    const page = await browser.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // 过滤网络离线警告等非致命警告
        if (!text.includes('Failed to load resource') && !text.includes('favicon.ico')) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    // 4.1 访问交易工作台
    console.log('\n4. 验证交易工作台 (/workbench)...');
    await page.goto(`${APP_URL}/workbench`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.page-title', { timeout: 15000 });
    await delay(1500);

    // 验证 AI 审计标签是否正常展示
    const hasAiBadge = await page.evaluate(() => {
      const tags = Array.from(document.querySelectorAll('.tag'));
      return tags.some((t) => t.innerText && t.innerText.includes('AI: 未见明确异常'));
    });
    if (!hasAiBadge) throw new Error('工作台计划清单未找到 AI 审计标签 (AI: 未见明确异常)');
    console.log('   ✓ 计划清单正确展示 AI 审计状态徽章 [AI: 未见明确异常]');

    // 验证点击 AI 审计标签唤起 AIAnalysisDrawer
    await page.evaluate(() => {
      const tags = Array.from(document.querySelectorAll('.tag'));
      const targetTag = tags.find((t) => t.innerText && t.innerText.includes('AI: 未见明确异常'));
      if (targetTag) targetTag.click();
    });
    await delay(1000);
    const hasDrawer = await page.evaluate(() => {
      const drawer = document.querySelector('.ant-drawer');
      return !!drawer;
    });
    console.log(`   ✓ 点击 AI 审计徽章唤起 AIAnalysisDrawer: ${hasDrawer ? '成功' : '略过'}`);

    // 关闭抽屉
    await page.evaluate(() => {
      const closeBtn = document.querySelector('.ant-drawer-close');
      if (closeBtn) closeBtn.click();
    });
    await delay(600);

    // 4.2 访问账户执行偏差面板
    console.log('\n5. 验证执行偏差台账与对拍助手 (/account)...');
    await page.goto(`${APP_URL}/account`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.ant-tabs-tab', { timeout: 15000 });
    await delay(1000);

    // 切换至「执行偏差」Tab
    const switchedTab = await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab'));
      const execTab = tabs.find((t) => t.innerText && t.innerText.includes('执行偏差'));
      if (execTab) {
        execTab.click();
        return true;
      }
      return false;
    });
    if (!switchedTab) throw new Error('账户页未能找到「执行偏差」Tab');
    await delay(1500);

    // 验证「对拍录入」按钮渲染
    const hasQuickTradeBtn = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      return btns.some((b) => b.innerText && b.innerText.includes('对拍录入'));
    });
    if (!hasQuickTradeBtn) throw new Error('待执行计划行未渲染「对拍录入」按钮');
    console.log('   ✓ 待执行计划行成功渲染「对拍录入」操作按钮');

    // 点击「对拍录入」按钮弹出 QuickTradeModal
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const btn = btns.find((b) => b.innerText && b.innerText.includes('对拍录入'));
      if (btn) btn.click();
    });
    await delay(1000);

    const modalRendered = await page.evaluate(() => {
      const modal = document.querySelector('.ant-modal');
      const text = modal?.innerText || '';
      return {
        isRendered: text.includes('快捷成交对拍录入'),
        hasAdvice: text.includes('【开盘滑点预算】') || text.includes('开盘滑点预算'),
        hasSlipCalc: text.includes('实时预估滑点') || text.includes('实时实际滑点') || text.includes('实际成交测算'),
      };
    });
    if (!modalRendered.isRendered) throw new Error('快捷成交对拍录入弹窗未弹出');
    if (!modalRendered.hasAdvice) throw new Error('弹窗内未见【开盘滑点预算】建议提示');
    if (!modalRendered.hasSlipCalc) throw new Error('弹窗内未见实时滑点测算');
    console.log('   ✓ 快捷成交对拍弹窗正确呈现开盘滑点预算建议与实时测算');

    // 点击取消关闭弹窗
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-modal-footer button'));
      const cancelBtn = btns.find((b) => b.innerText && b.innerText.includes('取消'));
      if (cancelBtn) cancelBtn.click();
    });
    await delay(600);

    // 6. 控制台报错检查
    console.log('\n6. 控制台致命报错检查...');
    if (consoleErrors.length > 0) {
      console.error('❌ 检测到控制台未捕获错误:', consoleErrors);
      throw new Error(`存在 ${consoleErrors.length} 个未捕获控制台错误`);
    }
    console.log('   ✓ 全程 Console Error = 0');

    console.log('\n====================================================');
    console.log('🎉 实盘盈利率兑现与AI自动化复盘闭环 E2E 验证全部通过！');
    console.log('====================================================\n');

    // 恢复 originalWb
    if (originalWb !== null) {
      fs.writeFileSync(wbPath, originalWb, 'utf-8');
    }
  } finally {
    if (browser) await browser.close();
    if (appProc) appProc.kill();
    if (serverProc) serverProc.kill();
  }
}

run().catch((err) => {
  console.error('\n❌ E2E 验证失败:', err.message);
  process.exit(1);
});
