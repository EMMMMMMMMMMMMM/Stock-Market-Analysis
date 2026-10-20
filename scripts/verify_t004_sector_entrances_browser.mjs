/**
 * 节点 T004 专用浏览器自动化端到端验收脚本 (主驱动模块)
 * 严格按照 AGENTS.md §2.3 硬门槛与任务 T004 验收准则 AC001 ~ AC005：
 * AC001: 新增或复用 SectorLink.tsx、StockSectorChainPanel.tsx、板块行情与成分组件，提供三态和交互。
 * AC002: StockDetail.tsx 只替换原区块与必要 props、事件挂接，不追加大段业务逻辑。
 * AC003: 详情页行业/概念、产业链环节匹配成功后使用路由链接，并支持键盘操作。
 * AC004: 股票列表 StockResonanceBadge 与详情顶部 ResonanceCard 的行业标签使用同一板块入口。
 * AC005: AI 抽屉 IndustryChainTab 复用同一板块链接组件，保留历史快照语义；实时板块行情明确标为当前数据，不写入或修改历史快照。
 */
import { spawn } from 'child_process';
import http from 'http';
import puppeteer from 'puppeteer-core';
import { setupControlledMockInterception } from './verify_t004_mock_data.mjs';
import {
  verifyDetailEntrancesAndKeyboard,
  verifyEtfBranches,
  verifyStockListResonanceBadge,
  verifyAiDrawerImmutableSnapshot,
  verifyControlledFaultAndRecovery,
} from './verify_t004_scenarios.mjs';

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const APP_URL = 'http://localhost:5173';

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
      await delay(400);
    }
  }
  throw new Error(`超时未就绪: ${url}`);
}

async function isPortOpen(url) {
  try {
    await waitForUrl(url, 1500);
    return true;
  } catch {
    return false;
  }
}

async function runBrowserVerification() {
  console.log('====================================================');
  console.log('🚀 开始执行节点 T004 详情页与列表板块入口端到端浏览器验收');
  console.log('====================================================\n');

  let appProc = null;
  let browser = null;
  let page = null;
  const normalScenarioErrors = [];
  const controlledFaultErrors = [];
  let currentScenario = 'normal'; // 'normal' | 'controlled_fault'
  let injectionVerified = false;

  const controlState = {
    simulateFault: false,
    faultDelayMs: 0,
    writeRequests: [],
  };

  try {
    // 1. 检查或启动前端 Vite 隔离服务 (不启动生产后端 server/index.js)
    const appRunning = await isPortOpen(APP_URL);
    if (!appRunning) {
      console.log('1. 启动前端 Vite 隔离服务 (5173)...');
      appProc = spawn('npm', ['--prefix', 'app', 'run', 'dev'], { stdio: 'pipe' });
      await waitForUrl(APP_URL, 15000);
      console.log('   前端 Vite 服务就绪');
    } else {
      console.log('1. 前端服务已在运行，复用已有实例');
    }

    // 2. 启动 Chrome 浏览器
    console.log('2. 启动 Chrome 浏览器...');
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
      defaultViewport: { width: 1440, height: 900 },
    });

    page = await browser.newPage();

    page.on('pageerror', (err) => {
      const msg = `[PageError] ${err.toString()}`;
      if (currentScenario === 'normal') {
        normalScenarioErrors.push(msg);
      } else {
        controlledFaultErrors.push(msg);
      }
    });

    page.on('console', (msg) => {
      const text = msg.text();
      if (msg.type() === 'error') {
        if (text.includes('__TEST_AUDIT_INJECTION__')) {
          injectionVerified = true;
          return;
        }
        const fullMsg = `[ConsoleError] ${text}`;
        if (currentScenario === 'normal') {
          normalScenarioErrors.push(fullMsg);
        } else {
          controlledFaultErrors.push(fullMsg);
        }
      }
      if (msg.type() === 'warning' && text.includes('Encountered two children with the same key')) {
        const fullMsg = `[ConsoleWarningKeyDuplicate] ${text}`;
        normalScenarioErrors.push(fullMsg);
      }
    });

    // 挂感受控 mock 数据拦截与写接口监听
    await setupControlledMockInterception(page, controlState);

    // 0. 控制台审计自检：主动注入非关键词 console.error，验证审计无漏网
    console.log('\n--- [审计核验] 验证控制台错误捕获敏感度 ---');
    await page.goto(`${APP_URL}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(() => {
      console.error('__TEST_AUDIT_INJECTION__ 自检探针');
    });
    if (!injectionVerified) {
      throw new Error('控制台错误审计探针未生效，监听器存在漏检缺陷');
    }
    console.log('  ✓ 控制台全量错误监听器就绪，无过滤盲区');

    // 执行各场景断言
    await verifyDetailEntrancesAndKeyboard(page, APP_URL);
    await verifyEtfBranches(page, APP_URL);
    await verifyStockListResonanceBadge(page, APP_URL);
    await verifyAiDrawerImmutableSnapshot(page, APP_URL, controlState);
    await verifyControlledFaultAndRecovery(page, APP_URL, controlState, (sc) => {
      currentScenario = sc;
    });

    // 8. 控制台零报错与未处理异常审计
    console.log('\n--- 最终控制台错误审计 ---');
    console.log(`  受控故障预期记录数: ${controlledFaultErrors.length}`);
    console.log(`  正常场景捕获未处理错误数: ${normalScenarioErrors.length}`);
    if (normalScenarioErrors.length > 0) {
      console.error('  正常场景异常明细:', normalScenarioErrors);
      throw new Error(`正常场景存在未处理控制台报错: ${normalScenarioErrors.join('; ')}`);
    }
    console.log('  ✓ 正常场景控制台零未处理报错 (Zero Console Errors)');

    console.log('\n====================================================');
    console.log('🎉 节点 T004 浏览器自动化端到端验收全部 PASS！');
    console.log('====================================================\n');
  } catch (err) {
    console.error('  [现场调试] 发生异常:', err.message);
    try {
      if (page) {
        const u = page.url();
        const snippet = await page.evaluate(() => document.body.innerText.slice(0, 300));
        console.error('  [现场调试] 页面 URL:', u);
        console.error('  [现场调试] 页面文本:', snippet);
      }
    } catch {}
    console.error('  [现场调试] 正常场景报错记录:', normalScenarioErrors);
    console.error('  [现场调试] 受控故障报错记录:', controlledFaultErrors);
    throw err;
  } finally {
    if (browser) await browser.close();
    if (appProc) appProc.kill();
  }
}

runBrowserVerification().catch(async (err) => {
  console.error('\n❌ 浏览器验收失败:', err.message);
  process.exit(1);
});
