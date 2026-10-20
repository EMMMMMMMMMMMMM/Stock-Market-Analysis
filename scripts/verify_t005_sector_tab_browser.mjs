/**
 * 节点 T005 浏览器受控端到端验收脚本（纯净零报错与严格隔离验证版）
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 验证：
 * 1. 场景 1：ETF 不适用优先，身位卡片直接显示不适用，无骨架，无数据源失败；
 * 2. 场景 2：行业快/成分慢，门控释放前强断言骨架屏且无伪成功/失败，释放后顺利过渡至成功终态；
 * 3. 场景 3：行业慢/成分快，门控释放前强断言骨架屏且无误判失败，释放后顺利过渡至成功终态；
 * 4. 场景 4：故障注入展示数据源失败与重试按钮，点击重试恢复成功终态；
 * 5. 场景 5：模拟成分股数量不足（不完整），展示警告提示并挂起评分，保留已就绪真实特征；
 * 6. 场景 6：模拟标的确无所属行业，展示暂无板块身位数据，不误报为数据源失败；
 * 7. 场景 7：工作台历史快照回顾，验证保存的 78 分立显，无无限骨架，不补拉行情，快照不可变；
 * 8. 场景 8：网络隔离与异常拦截反证（独立环境验证，已知供应商未知POST/跨端口JSON/伪造域名100%拦截）；
 * 9. 全流程严格审计：业务主页面 consoleErrors=0、pageErrors=0、unexpectedRequests=0，不含任何文本过滤掩盖。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import {
  setupT005ControlledMock,
  createGate,
} from './verify_t005_mock_data.mjs';
import {
  auditFaultConsoleErrors,
  runScenario8IsolationProbe,
  runScenario9AuditProbe,
  runScenario7HistoricalReview,
  openStockDetailAndSwitchSectorTab,
} from './verify_t005_audit_helper.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const injectBusinessError = process.argv.includes('--inject-business-error');
const injectBusiness404 = process.argv.includes('--inject-business-404');
const injectFaultError = process.argv.includes('--inject-fault-error');
const injectFaultFakeResource = process.argv.includes('--inject-fault-fake-resource');
const injectFaultServiceFailure = process.argv.includes('--inject-fault-service-failure');
const injectFault404 = process.argv.includes('--inject-fault-404');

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

const controlState = {
  writeRequests: [],
  unexpectedRequests: [],
  continuedRequests: [],
  industryGate: null,
  constituentsGate: null,
  sectorDelayMs: 0,
  sectorFaultActive: false,
  incompleteConstituentsActive: false,
  noSectorStockActive: false,
};

const evidence = {
  scenarios: [],
  pageErrors: [],
  consoleErrors: [],
  writeRequests: [],
  unexpectedRequests: [],
  probeReport: null,
  pass: false,
};

let browser = null;
let appProc = null;

try {
  console.log('1. 检查并准备前端 Vite 服务...');
  const appRunning = await isPortOpen('http://localhost:5173', 1500);
  if (!appRunning) {
    console.log('  启动 Vite 开发服务...');
    appProc = spawn('npm', ['--prefix', 'app', 'run', 'dev'], { stdio: 'pipe' });
    const ready = await isPortOpen('http://localhost:5173', 20000);
    if (!ready) throw new Error('Vite 服务在 20s 内未就绪');
  }

  console.log('2. 启动受控 Chrome 浏览器...');
  browser = await puppeteer.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    defaultViewport: { width: 1440, height: 900 },
  });

  const page = await browser.newPage();
  page.on('pageerror', (e) => evidence.pageErrors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') {
      evidence.consoleErrors.push(m.text());
      console.log('  [业务页面 console.error]:', m.text());
    } else if (m.type() === 'warn') {
      console.log('  [业务页面 console.warn]:', m.text());
    }
  });

  await setupT005ControlledMock(page, controlState, 'http://localhost:5173');

  // -------------------------------------------------------------
  // 场景 1：ETF 标的身位评分不适用优先验证
  // -------------------------------------------------------------
  console.log('3. 场景 1：验证 ETF 标的（515050）身位评分不适用优先...');
  await openStockDetailAndSwitchSectorTab(page, '515050', 'http://localhost:5173');
  await page.waitForFunction(() => document.querySelector('.ant-drawer-body')?.innerText.includes('个股身位评分不适用'), { timeout: 15000 });

  const etfBody = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (!etfBody.includes('个股身位评分不适用') || !etfBody.includes('指数基金（不适用）')) {
    throw new Error('ETF 标的未展示身位不适用信息');
  }
  if (etfBody.includes('板块数据源失败')) {
    throw new Error('ETF 标的误报板块数据源失败');
  }
  evidence.scenarios.push({ name: 'ETF_NOT_APPLICABLE', pass: true });
  console.log('  ✓ 场景 1 通过：ETF 标的明确不适用身位评分，无骨架阻断');

  if (injectBusinessError) {
    console.log('  [故意注入]: 向业务页面触发 console.error 以测试非零退出...');
    await page.evaluate(() => console.error('【人工故意注入错误】业务页面控制台报错'));
  }
  if (injectBusiness404) {
    console.log('  [故意注入]: 向业务页面触发未知 404 请求以测试非零退出...');
    await page.evaluate(async () => {
      try { await fetch('http://localhost:5173/api/intentional_fault_404_probe'); } catch {}
    });
  }

  // -------------------------------------------------------------
  // 场景 2：普通股票行业快、成分慢（独立门控与强断言）
  // -------------------------------------------------------------
  console.log('4. 场景 2：普通股票（601398）行业快、成分慢，强断言骨架存在与过渡...');
  const constituentsGate = createGate();
  controlState.industryGate = null; // 行业接口立即返回
  controlState.constituentsGate = constituentsGate; // 成分股接口受控挂起
  controlState.sectorFaultActive = false;
  controlState.incompleteConstituentsActive = false;
  controlState.noSectorStockActive = false;

  await page.goto('http://localhost:5173/stock/601398', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('AI量化分析')), { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('AI量化分析')).click());

  // 先等待抽屉打开并出现标签页，切换至“板块身位”
  await page.waitForSelector('.ant-drawer-open .ant-tabs-tab', { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-open .ant-tabs-tab')].find((t) => t.textContent.includes('板块身位')).click());

  // 强断言：在成分门控释放前，必须观察到板块身位与共振卡片独立骨架屏！
  await page.waitForSelector('.ant-drawer-body [aria-label="板块身位数据加载中"]', { timeout: 8000 });
  await page.waitForSelector('.ant-drawer-body [aria-label="板块共振数据加载中"]', { timeout: 8000 });

  const textDuringConstDelay = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (textDuringConstDelay.includes('板块数据源失败')) {
    throw new Error('成分股延迟期间误报为板块数据源失败');
  }
  if (textDuringConstDelay.includes('已就绪真实特征') || textDuringConstDelay.includes('中军核心评分') || textDuringConstDelay.includes('78 / 100')) {
    throw new Error('成分股延迟期间未就绪却提前展示成功终态');
  }

  // 释放成分股门控
  constituentsGate.resolve();

  // 等待骨架消失进入成功终态
  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('中军核心评分') && text.includes('已就绪真实特征') && !document.querySelector('.ant-drawer-body .ant-skeleton');
  }, { timeout: 15000 });

  evidence.scenarios.push({
    name: 'INDUSTRY_FAST_CONSTITUENTS_SLOW',
    skeletonObserved: true,
    pass: true,
  });
  console.log('  ✓ 场景 2 通过：行业快/成分慢门控下强断言骨架存在，释放后顺利过渡至成功终态');

  // -------------------------------------------------------------
  // 场景 3：普通股票行业慢、成分快（避免无板块代码误判失败）
  // -------------------------------------------------------------
  console.log('5. 场景 3：普通股票（601398）行业慢、成分快，强断言骨架存在与防误判...');
  const industryGate = createGate();
  controlState.industryGate = industryGate; // 行业接口受控挂起
  controlState.constituentsGate = null; // 成分股接口立即返回
  controlState.sectorFaultActive = false;

  await page.goto('http://localhost:5173/stock/601398', { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('AI量化分析')), { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('AI量化分析')).click());
  await page.waitForSelector('.ant-drawer-open .ant-tabs-tab', { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-open .ant-tabs-tab')].find((t) => t.textContent.includes('板块身位')).click());

  // 强断言：在行业门控释放前，必须观察到骨架屏，绝不能误判为无所属板块
  await page.waitForSelector('.ant-drawer-body [aria-label="板块身位数据加载中"]', { timeout: 8000 });
  await page.waitForSelector('.ant-drawer-body [aria-label="板块共振数据加载中"]', { timeout: 8000 });

  const textDuringIndDelay = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (textDuringIndDelay.includes('暂无板块身位数据') || textDuringIndDelay.includes('未关联确定行业板块')) {
    throw new Error('行业延迟期间误判为无所属板块');
  }
  if (textDuringIndDelay.includes('板块数据源失败')) {
    throw new Error('行业延迟期间误判为数据源失败');
  }
  if (textDuringIndDelay.includes('已就绪真实特征') || textDuringIndDelay.includes('中军核心评分') || textDuringIndDelay.includes('78 / 100')) {
    throw new Error('行业延迟期间未就绪却提前展示成功终态');
  }

  // 释放行业门控
  industryGate.resolve();

  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('中军核心评分') && text.includes('已就绪真实特征') && !document.querySelector('.ant-drawer-body .ant-skeleton');
  }, { timeout: 15000 });

  evidence.scenarios.push({
    name: 'INDUSTRY_SLOW_CONSTITUENTS_FAST',
    skeletonObserved: true,
    pass: true,
  });
  console.log('  ✓ 场景 3 通过：行业慢/成分快门控下强断言骨架存在，避免无板块代码误判失败，释放后顺利过渡');

  // -------------------------------------------------------------
  // 场景 4：模拟板块数据源故障与重试交互（独立故障上下文与精确预期审计）
  // -------------------------------------------------------------
  console.log('6. 场景 4：模拟板块数据源故障，验证错误面板与重试交互（独立上下文与证据）...');
  const faultControlState = {
    writeRequests: [],
    unexpectedRequests: [],
    continuedRequests: [],
    expectedFaultRequests: [],
    industryGate: null,
    constituentsGate: null,
    sectorDelayMs: 0,
    sectorFaultActive: true,
    incompleteConstituentsActive: false,
    noSectorStockActive: false,
  };
  const faultEvidence = {
    consoleErrors: [],
    pageErrors: [],
    expected500Requests: [],
    unexpectedRequests: [],
    retryRecovered: false,
    recoveredScore: null,
    pass: false,
  };

  const faultConsoleEntries = [];
  const faultPage = await browser.newPage();
  faultPage.on('pageerror', (e) => faultEvidence.pageErrors.push(String(e)));
  faultPage.on('console', (m) => {
    if (m.type() === 'error') {
      faultEvidence.consoleErrors.push(m.text());
      faultConsoleEntries.push({
        text: m.text(),
        location: m.location(),
        argsCount: m.args().length,
        type: m.type(),
      });
    }
  });

  await setupT005ControlledMock(faultPage, faultControlState, 'http://localhost:5173');

  try {
    await faultPage.goto('http://localhost:5173/stock/601398', { waitUntil: 'domcontentloaded', timeout: 15000 });
    await faultPage.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('AI量化分析')), { timeout: 15000 });
    await faultPage.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('AI量化分析')).click());
    await faultPage.waitForSelector('.ant-drawer-body .ant-tabs-tab', { timeout: 15000 });
    await faultPage.evaluate(() => [...document.querySelectorAll('.ant-drawer-body .ant-tabs-tab')].find((t) => t.textContent.includes('板块身位')).click());

    if (injectFaultError) {
      console.log('  [故意注入]: 向故障页面触发 CODEX_UNRELATED_500_LOGIC_ERROR 以测试非零退出...');
      await faultPage.evaluate(() => console.error('CODEX_UNRELATED_500_LOGIC_ERROR'));
    }
    if (injectFaultFakeResource) {
      console.log('  [故意注入]: 向故障页面触发伪造 Failed to load resource 报错以测试非零退出...');
      await faultPage.evaluate(() => console.error('Failed to load resource: the server responded with a status of 500 (Internal Server Error)'));
    }
    if (injectFaultServiceFailure) {
      console.log('  [故意注入]: 向故障页面触发 Injected sector service failure 报错以测试非零退出...');
      await faultPage.evaluate(() => console.error('Injected sector service failure'));
    }
    if (injectFault404) {
      console.log('  [故意注入]: 向故障页面触发 404 文本报错以测试非零退出...');
      await faultPage.evaluate(() => console.error('404 (Not Found)'));
    }

    await faultPage.waitForFunction(() => {
      const text = document.querySelector('.ant-drawer-body')?.innerText || '';
      return text.includes('板块数据源失败') && Boolean(document.querySelector('button[aria-label="重试板块数据"]'));
    }, { timeout: 15000 });

    console.log('    错误面板已呈现，点击重试按钮...');
    faultControlState.sectorFaultActive = false; // 解除故障
    await faultPage.evaluate(() => document.querySelector('button[aria-label="重试板块数据"]').click());

    await faultPage.waitForFunction(() => {
      const text = document.querySelector('.ant-drawer-body')?.innerText || '';
      return (
        text.includes('中军核心评分') &&
        text.includes('已就绪真实特征') &&
        !text.includes('板块数据源失败') &&
        !document.querySelector('.ant-drawer-body .ant-skeleton')
      );
    }, { timeout: 12000 });

    const recoveredBodyText = await faultPage.evaluate(() => document.querySelector('.ant-drawer-body')?.innerText || '');
    const scoreMatch = recoveredBodyText.match(/中军核心评分[\s\S]*?(\d{1,3})\s*\/\s*100/);
    if (!scoreMatch) {
      throw new Error(`重试恢复后未解析到合法中军核心评分: ${recoveredBodyText.slice(0, 200)}`);
    }
    const scoreVal = parseInt(scoreMatch[1], 10);
    if (isNaN(scoreVal) || scoreVal < 0 || scoreVal > 100) {
      throw new Error(`重试恢复后评分不在合法区间 [0, 100]: ${scoreVal}`);
    }
    if (recoveredBodyText.includes('78 / 100')) {
      throw new Error('实时重试恢复错误显示了历史快照的固定 78 分');
    }

    faultEvidence.recoveredScore = `${scoreVal} / 100`;
    faultEvidence.expected500Requests = faultControlState.expectedFaultRequests;

    if (faultEvidence.pageErrors.length > 0) {
      throw new Error(`故障页面存在未捕获的 pageerror: ${JSON.stringify(faultEvidence.pageErrors)}`);
    }
    if (faultControlState.unexpectedRequests.length > 0) {
      throw new Error(`故障页面存在未授权的意外请求: ${JSON.stringify(faultControlState.unexpectedRequests)}`);
    }
    if (faultEvidence.expected500Requests.length === 0) {
      throw new Error('未观察到注入的预期 500 请求');
    }

    const faultAudit = auditFaultConsoleErrors(faultConsoleEntries, faultEvidence.expected500Requests);
    if (faultAudit.unattributedErrors.length > 0) {
      throw new Error(`故障页面存在非预期的控制台报错（无法精确归因于受控网络500）: ${JSON.stringify(faultAudit.unattributedErrors.map((e) => e.text))}`);
    }
    if (faultAudit.matchedExpectedRequestsCount === 0) {
      throw new Error('未观察到与受控 500 请求精确关联的浏览器底层网络错误');
    }

    faultEvidence.attributedErrorsCount = faultAudit.attributedNetworkErrors.length;
    faultEvidence.unattributedErrorsCount = faultAudit.unattributedErrors.length;

    faultEvidence.retryRecovered = true;
    faultEvidence.pass = true;
    evidence.faultScenario = faultEvidence;
    evidence.scenarios.push({
      name: 'SECTOR_FAULT_AND_RETRY',
      pass: true,
      recoveredScore: faultEvidence.recoveredScore,
      injected500RequestsCount: faultEvidence.expected500Requests.length,
      injectedConsoleErrorsCount: faultEvidence.consoleErrors.length,
      attributedNetworkErrorsCount: faultEvidence.attributedErrorsCount,
    });
    console.log(`  ✓ 场景 4 通过：数据源故障准确展示失败面板，点击重试恢复实时评分（${scoreVal}/100），独立故障审计通过`);
  } finally {
    await faultPage.close();
  }

  // -------------------------------------------------------------
  // 场景 5：模拟成分股数据不完整（数量不足挂起评分）
  // -------------------------------------------------------------
  console.log('7. 场景 5：模拟板块成分股数据不完整，验证评分挂起但保留真实特征...');
  controlState.sectorFaultActive = false;
  controlState.incompleteConstituentsActive = true;

  await page.goto('about:blank');
  await openStockDetailAndSwitchSectorTab(page, '601398', 'http://localhost:5173');

  try {
    await page.waitForFunction(() => {
      const text = document.querySelector('.ant-drawer-body')?.innerText || '';
      return text.includes('数据不足（暂不评分）') && (text.includes('成分股数量不足') || text.includes('不完整'));
    }, { timeout: 15000 });
  } catch (e) {
    const textNow = await page.evaluate(() => document.querySelector('.ant-drawer-body')?.innerText || '');
    console.log('  [调试: 场景5超时后的 innerText]:', textNow);
    throw e;
  }

  const incompleteBody = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (incompleteBody.includes('78 / 100')) {
    throw new Error('成分不完整时错误显示了中军评分');
  }
  evidence.scenarios.push({ name: 'INCOMPLETE_CONSTITUENTS_SUSPENDED', pass: true });
  console.log('  ✓ 场景 5 通过：成分不完整态评分挂起，明确提示数量不足');

  // -------------------------------------------------------------
  // 场景 6：模拟标的确无所属行业
  // -------------------------------------------------------------
  console.log('8. 场景 6：模拟标的确无所属行业，验证暂无数据且不误报失败...');
  controlState.incompleteConstituentsActive = false;
  controlState.noSectorStockActive = true;

  await page.goto('about:blank');
  await openStockDetailAndSwitchSectorTab(page, '601398', 'http://localhost:5173');

  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('暂无板块身位数据');
  }, { timeout: 15000 });

  const noIndustryBody = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (!noIndustryBody.includes('未关联确定行业板块') || noIndustryBody.includes('板块数据源失败')) {
    throw new Error('确无行业归属时误报或未正确提示');
  }
  evidence.scenarios.push({ name: 'NO_SECTOR_INFO', pass: true });
  console.log('  ✓ 场景 6 通过：确无行业标的准确展示暂无数据，防误报机制生效');

  // -------------------------------------------------------------
  // 场景 7：工作台历史快照回顾（I001 浏览器实地验证）
  // -------------------------------------------------------------
  console.log('9. 场景 7：工作台历史快照回顾，验证保存的评分立即呈现且无骨架屏...');
  await runScenario7HistoricalReview(page, evidence, controlState, 'http://localhost:5173');
  console.log('  ✓ 场景 7 通过：工作台历史快照入口成功打开，78分立显，骨架为0，只读不可变验证通过');

  // -------------------------------------------------------------
  // 场景 8：独立受控对象网络隔离与拦截反证（I004 & I003 隔离验证）
  // -------------------------------------------------------------
  console.log('10. 场景 8：受控网络隔离反证测试，验证已知供应商未知POST、跨端口GET、伪造域名拦截率 100%...');
  const validationDir = path.resolve('.agentflow/validation');
  await runScenario8IsolationProbe(evidence, validationDir, 'http://localhost:5173');
  console.log('  ✓ 场景 8 通过：网络隔离反证通过，未知请求 100% 被安全拦截且 continue 为 0');

  // -------------------------------------------------------------
  // 场景 9：独立隔离页面反证故障哨兵机制（验证 console.error 与未知请求确实能阻止 PASS）
  // -------------------------------------------------------------
  console.log('11. 场景 9：独立隔离页面验证故障哨兵机制（验证 console.error 与未知请求确实能阻止 PASS）...');
  await runScenario9AuditProbe(browser, evidence, 'http://localhost:5173');
  console.log('  ✓ 场景 9 通过：独立页面反证确认故意注入的错误与未知请求 100% 被捕获且被严格隔离');

  // -------------------------------------------------------------
  // 最终全量审计（业务页面零错误与零意外请求）
  // -------------------------------------------------------------
  console.log('12. 审计业务主页面控制台错误与网络写请求...');
  evidence.writeRequests = controlState.writeRequests;
  evidence.unexpectedRequests = controlState.unexpectedRequests;

  if (controlState.unexpectedRequests.length > 0) {
    throw new Error(`网络隔离审计失败，业务主流程存在非白名单未知请求: ${JSON.stringify(controlState.unexpectedRequests)}`);
  }
  if (evidence.pageErrors.length > 0) {
    throw new Error(`存在 pageerror: ${JSON.stringify(evidence.pageErrors)}`);
  }
  if (evidence.consoleErrors.length > 0) {
    throw new Error(`业务主流程存在 console.error: ${JSON.stringify(evidence.consoleErrors)}`);
  }
  if (!evidence.faultScenario?.pass) {
    throw new Error('故障注入与重试恢复场景未通过');
  }

  evidence.pass = true;
  console.log('🎉 全部 9 项受控浏览器验收场景圆满通过，控制台与页面零报错，网络审计零异常！');
} finally {
  evidence.writeRequests = controlState.writeRequests;
  evidence.unexpectedRequests = controlState.unexpectedRequests;
  if (controlState.unexpectedRequests.length > 0) {
    console.log('  [调试: 拦截到的 unexpectedRequests]:', JSON.stringify(controlState.unexpectedRequests, null, 2));
  }
  const logDir = path.resolve('.agentflow/validation');
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 't005-sector-tab-browser.log'),
    JSON.stringify(evidence, null, 2),
    'utf-8'
  );
  if (browser) await browser.close();
  if (appProc) appProc.kill();
}
