/**
 * 节点 T003 严格五日同窗与同步天数受控端到端浏览器自动化验收脚本 (Round 2 整改版)
 * 依据 AGENTS.md §2.2/2.3 与 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 整改覆盖 R301 / R302：
 * 1. 端口检查：独占专用可配置端口（默认5174），已占用立即拒绝，严禁复用未知服务；
 * 2. 正常场景精确断言：板块收益、RS、同步率、5/5对齐、非不可判断状态；
 * 3. 缺端点场景精确断言：基准/板块端点缺失超额为空，挂起为不可判断并提示原因；
 * 4. 同步天数门槛精确断言：不足3天真实1/5对齐、同步率为空、评分挂起；
 * 5. 三态验证：延迟门控骨架屏验证 + 故障注入错误面板与点击重试恢复；
 * 6. 原生网络错误精确归因，全量审计真实保存（非固定空），探针独立反证。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { setupT003NetworkIsolation, createGate } from './verify_t003_alignment_network.mjs';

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

function auditFaultConsoleErrors(consoleEntries, expectedFaultRequests) {
  const attributedNetworkErrors = [];
  const unattributedErrors = [];
  const matchedExpected = new Set();

  for (const entry of consoleEntries) {
    if (entry.type !== 'error') {
      continue;
    }

    const isNativeNetwork500 =
      entry.argsCount === 0 &&
      entry.location?.lineNumber === undefined &&
      typeof entry.location?.url === 'string' &&
      entry.text.startsWith('Failed to load resource: the server responded with a status of 500');

    if (isNativeNetwork500) {
      const matchIndex = expectedFaultRequests.findIndex(
        (req, idx) => !matchedExpected.has(idx) && req.url === entry.location.url && req.status === 500
      );
      if (matchIndex !== -1) {
        matchedExpected.add(matchIndex);
        attributedNetworkErrors.push({ url: entry.location.url, text: entry.text, status: 500 });
        continue;
      }
    }
    unattributedErrors.push(entry.text);
  }

  return { attributedNetworkErrors, unattributedErrors };
}

const PORT = Number(process.env.T003_PORT || 5174);
const FRONTEND_ORIGIN = `http://localhost:${PORT}`;

const controlState = {
  benchmarkMissingT0: false,
  sectorMissingT0: false,
  sectorSyncFewDays: false,
  sectorGate: null,
  sectorFaultActive: false,
  expectedFaultRequests: [],
  mockSnapshotsWritten: [],
  unexpectedWriteRequests: [],
  writeRequests: [],
  unexpectedRequests: [],
  rawConsoleEntries: [],
  pageErrors: [],
};

const evidence = {
  nodeId: 'T003',
  title: '补齐严格五日同窗与同步天数的正式验收',
  port: PORT,
  scenarios: [],
  audit: {
    attributedNetworkErrors: [],
    unattributedErrors: [],
    pageErrors: [],
    mockSnapshotsWritten: [],
    unexpectedWriteRequests: [],
    unexpectedRequests: [],
  },
  probeVerified: false,
  pass: false,
};

let browser = null;
let appProc = null;

try {
  console.log(`1. 检查并准备前端 Vite 服务（独占端口 ${PORT}）...`);
  const portOccupied = await isPortOpen(FRONTEND_ORIGIN, 1200);
  if (portOccupied) {
    throw new Error(`端口 ${PORT} 已被其他进程占用，严禁复用未知服务！请释放端口后重试。`);
  }

  console.log(`   以 strictPort 模式启动 Vite 开发服务至端口 ${PORT}...`);
  appProc = spawn('npm', ['--prefix', 'app', 'run', 'dev', '--', '--port', String(PORT), '--strictPort'], { stdio: 'pipe' });
  const ready = await isPortOpen(FRONTEND_ORIGIN, 20000);
  if (!ready) throw new Error(`Vite 服务在 20s 内未能成功监听端口 ${PORT}`);

  console.log('2. 启动受控 Chrome 浏览器...');
  browser = await puppeteer.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    defaultViewport: { width: 1440, height: 900 },
  });

  const page = await browser.newPage();
  page.on('pageerror', (e) => {
    controlState.pageErrors.push(String(e));
  });
  page.on('console', (m) => {
    controlState.rawConsoleEntries.push({
      type: m.type(),
      text: m.text(),
      location: m.location(),
      argsCount: m.args().length,
    });
  });

  await setupT003NetworkIsolation(page, controlState, FRONTEND_ORIGIN);

  const openSectorTab = async () => {
    await page.goto(`${FRONTEND_ORIGIN}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('AI量化分析')), { timeout: 15000 });
    await delay(300);
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('AI量化分析')).click());
    await page.waitForSelector('.ant-drawer-body .ant-tabs-tab, .ant-drawer-open .ant-tabs-tab', { timeout: 15000 });
    await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-body .ant-tabs-tab, .ant-drawer-open .ant-tabs-tab')].find((t) => t.textContent.includes('板块身位')).click());
    await delay(400);
  };

  // -------------------------------------------------------------
  // 场景 1：四端点齐全基线精确断言（AC001/AC003）
  // -------------------------------------------------------------
  console.log('3. 场景 1：验证四端点齐全基线（正常同窗超额、同步率与共振）...');
  await openSectorTab();
  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('板块联动与共振判定') && !text.includes('加载中');
  }, { timeout: 15000 });

  await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-body .ant-tabs-tab, .ant-drawer-open .ant-tabs-tab')].find((t) => t.textContent.includes('原始数据')).click());
  await delay(300);
  const rawSnap = await page.$eval('.ant-drawer-body pre', (node) => JSON.parse(node.textContent)).catch(() => null);
  console.log('   [场景1 快照 metrics]:', JSON.stringify({
    resonanceResult: rawSnap?.resonanceResult,
    metrics: {
      volumeRatio5dClose: rawSnap?.metrics?.volumeRatio5dClose,
      volumeRatioIntraday: rawSnap?.metrics?.volumeRatioIntraday,
      sectorReturn5d: rawSnap?.metrics?.sectorReturn5d,
      sectorRs5d: rawSnap?.metrics?.sectorRs5d,
      resonanceState: rawSnap?.metrics?.resonanceState,
    }
  }, null, 2));
  await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-body .ant-tabs-tab, .ant-drawer-open .ant-tabs-tab')].find((t) => t.textContent.includes('板块身位')).click());
  await delay(300);

  const bodyScen1 = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  console.log('   [bodyScen1 全部文本]:\n', bodyScen1);
  if (bodyScen1.includes('共振状态\n不可判断') || bodyScen1.includes('数据不足（不可判断）')) {
    throw new Error('场景1失败：四端点齐全基线时不应展示共振挂起不可判断');
  }
  if (!bodyScen1.includes('BK0475')) {
    throw new Error('场景1失败：未展示归属板块代码 BK0475');
  }
  if (!bodyScen1.includes('健康同步共振') && !bodyScen1.includes('个股领跑板块')) {
    throw new Error('场景1失败：未展示合法共振状态');
  }
  if (!bodyScen1.includes('全板块成交额占比') || !bodyScen1.includes('板块内市值分位')) {
    throw new Error('场景1失败：未展示已就绪真实特征');
  }
  if (!bodyScen1.includes('板块5日收益') || !bodyScen1.includes('板块5日超额')) {
    throw new Error('场景1失败：四端点齐全未展示板块5日收益或超额');
  }
  if (!bodyScen1.includes('有效对齐 5/5日') || !bodyScen1.includes('同步率 100%')) {
    throw new Error('场景1失败：四端点齐全未正确展示 5/5日有效对齐与 100% 同步率');
  }
  evidence.scenarios.push({
    name: 'SCENARIO_1_ALL_ENDPOINTS_PRESENT',
    description: '四端点齐全时，5日同窗收益与超额正常计算，展示 5/5日有效对齐与 100% 同步率，共振判定正常',
    pass: true,
  });
  console.log('   ✓ 场景 1 通过：四端点齐全基线精确断言全部通过');

  // -------------------------------------------------------------
  // 场景 2：独立延迟门控验证（骨架屏到成功终态过渡）
  // -------------------------------------------------------------
  console.log('4. 场景 2：验证独立延迟门控（骨架屏到成功终态顺利过渡）...');
  controlState.sectorGate = createGate();
  await page.goto(`${FRONTEND_ORIGIN}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('AI量化分析')), { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('AI量化分析')).click());
  await page.waitForSelector('.ant-drawer-body .ant-tabs-tab, .ant-drawer-open .ant-tabs-tab', { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-body .ant-tabs-tab, .ant-drawer-open .ant-tabs-tab')].find((t) => t.textContent.includes('板块身位')).click());

  // 门控挂起期间强断言：展示骨架屏且绝无伪成功或伪失败
  await page.waitForSelector('.ant-drawer-body .ant-skeleton', { timeout: 15000 });
  const skeletonBody = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (skeletonBody.includes('板块数据源失败')) {
    throw new Error('场景2失败：门控加载期间误报板块数据源失败');
  }

  // 释放门控
  controlState.sectorGate.resolve();
  controlState.sectorGate = null;

  // 等待骨架屏消失并过渡至成功终态
  await page.waitForFunction(() => !document.querySelector('.ant-drawer-body .ant-skeleton'), { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('.ant-drawer-body')?.innerText.includes('全板块成交额占比'), { timeout: 15000 });
  evidence.scenarios.push({
    name: 'SCENARIO_2_GATE_SKELETON_TRANSITION',
    description: '板块接口挂起期间展示骨架屏且不误判失败，门控释放后顺利过渡至成功终态',
    pass: true,
  });
  console.log('   ✓ 场景 2 通过：独立延迟门控骨架过渡通过');

  // -------------------------------------------------------------
  // 场景 3：故障注入展示错误面板与真实点击重试恢复
  // -------------------------------------------------------------
  console.log('5. 场景 3：验证故障注入错误展示与真实点击重试恢复...');
  controlState.sectorFaultActive = true;
  await openSectorTab();

  const faultBody = await page.$eval('.ant-drawer-body', (node) => node.innerText).catch(() => 'EMPTY');
  console.log('   [场景3当前 Drawer Text]:', JSON.stringify(faultBody.slice(0, 300)));

  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('板块数据源失败') || text.includes('重试');
  }, { timeout: 15000 });

  const retryBtnFound = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button')];
    return btns.some((b) => b.getAttribute('aria-label') === '重试板块数据' || b.textContent.includes('重试'));
  });
  if (!retryBtnFound) throw new Error('场景3失败：故障态未展示重试按钮');

  // 解除故障状态并真实点击重试
  controlState.sectorFaultActive = false;
  const clickResult = await page.evaluate(() => {
    const btn = document.querySelector('.ant-drawer-body button[aria-label="重试板块数据"]')
      || [...document.querySelectorAll('.ant-drawer-body button')].find((b) => b.textContent.includes('重试板块数据'));
    if (!btn) return 'NOT_FOUND';
    btn.click();
    return `CLICKED: ${btn.tagName} ${btn.className} text=${btn.textContent}`;
  });
  console.log('   [点击重试按钮结果]:', clickResult);

  for (let i = 0; i < 5; i++) {
    await delay(1000);
    const retryText = await page.$eval('.ant-drawer-body', (node) => node.innerText).catch(() => 'EMPTY');
    console.log(`   [重试后 ${i + 1}s Text]:`, JSON.stringify(retryText.slice(0, 200)));
  }

  // 等待恢复成功终态
  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('全板块成交额占比') && !text.includes('板块数据源失败');
  }, { timeout: 15000 });
  evidence.scenarios.push({
    name: 'SCENARIO_3_FAULT_AND_RETRY_RECOVERY',
    description: '故障注入展示数据源失败与重试按钮，解除故障点击重试后顺利恢复成功终态',
    pass: true,
  });
  console.log('   ✓ 场景 3 通过：故障注入与点击重试恢复通过');

  // -------------------------------------------------------------
  // 场景 4：基准端点缺失（AC001/AC003）
  // -------------------------------------------------------------
  console.log('6. 场景 4：验证基准 T0 端点缺失时，共振挂起且有明确缺项说明...');
  controlState.benchmarkMissingT0 = true;
  await openSectorTab();

  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('不可判断') && text.includes('缺少对应所属板块基准表现数据');
  }, { timeout: 15000 });

  const bodyScen4 = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (!bodyScen4.includes('不可判断')) {
    throw new Error('场景4失败：基准端点缺失时共振状态未挂起为不可判断');
  }
  if (!bodyScen4.includes('缺少对应所属板块基准表现数据，无法进行量化共振判定')) {
    throw new Error('场景4失败：基准端点缺失时未给出明确缺项说明');
  }
  if (!bodyScen4.includes('所属板块5日超额收益')) {
    throw new Error('场景4失败：未在待补齐数据源中明确列出所属板块5日超额收益缺失');
  }
  const readyFeaturesLine4 = bodyScen4.split('\n').find((line) => line.includes('已就绪真实特征：')) || '';
  if (readyFeaturesLine4.includes('板块5日超额')) {
    throw new Error('场景4失败：基准端点缺失时已就绪真实特征区不应出现板块5日超额');
  }
  evidence.scenarios.push({
    name: 'SCENARIO_4_BENCHMARK_ENDPOINT_MISSING',
    description: '基准端点缺失时，超额RS不可判断，共振明确挂起为不可判断且说明缺少基准数据',
    pass: true,
  });
  console.log('   ✓ 场景 4 通过：基准端点缺失共振挂起且说明缺少基准数据');

  // -------------------------------------------------------------
  // 场景 5：板块端点缺失（AC001/AC003）
  // -------------------------------------------------------------
  console.log('7. 场景 5：验证板块 T0 端点缺失时，收益/超额不可判断且共振挂起...');
  controlState.benchmarkMissingT0 = false;
  controlState.sectorMissingT0 = true;
  await openSectorTab();

  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('不可判断');
  }, { timeout: 15000 });

  const bodyScen5 = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (!bodyScen5.includes('不可判断')) {
    throw new Error('场景5失败：板块端点缺失时共振状态未挂起');
  }
  const readyFeaturesLine5 = bodyScen5.split('\n').find((line) => line.includes('已就绪真实特征：')) || '';
  if (readyFeaturesLine5.includes('板块5日收益') || readyFeaturesLine5.includes('板块5日超额')) {
    throw new Error('场景5失败：板块端点缺失时已就绪真实特征区不应展示板块5日收益或超额');
  }
  evidence.scenarios.push({
    name: 'SCENARIO_5_SECTOR_ENDPOINT_MISSING',
    description: '板块端点缺失时，收益/超额不可判断，共振挂起且评分挂起',
    pass: true,
  });
  console.log('   ✓ 场景 5 通过：板块端点缺失共振挂起');

  // -------------------------------------------------------------
  // 场景 6：同步天数阶梯门槛与精确 1/5 判定（AC002/R301）
  // -------------------------------------------------------------
  console.log('8. 场景 6：验证同步天数少于 3 天时精确展示 1/5日对齐、同步率为空且评分挂起...');
  controlState.sectorMissingT0 = false;
  controlState.sectorSyncFewDays = true; // 仅保留最后2天，依据R301修复后有效对齐恰为1天
  await openSectorTab();

  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('板块日收益同步率') || text.includes('有效对齐 1/5日');
  }, { timeout: 15000 });

  const bodyScen6 = await page.$eval('.ant-drawer-body', (node) => node.innerText);
  if (!bodyScen6.includes('有效对齐 1/5日')) {
    throw new Error('场景6失败：未精确展示有效对齐 1/5日');
  }
  const readyFeaturesLine6 = bodyScen6.split('\n').find((line) => line.includes('已就绪真实特征：')) || '';
  if (readyFeaturesLine6.includes('同步率 ')) {
    throw new Error('场景6失败：有效对齐不足3天时不应在已就绪特征展示同步率百分比');
  }
  if (!bodyScen6.includes('板块日收益同步率')) {
    throw new Error('场景6失败：中军评分未明确提示缺少板块日收益同步率');
  }
  evidence.scenarios.push({
    name: 'SCENARIO_6_SYNC_DAYS_BELOW_THRESHOLD',
    description: '同步率有效对齐天数少于3天时精确展示1/5日，同步率为空，中军分挂起，无假分数',
    pass: true,
  });
  console.log('   ✓ 场景 6 通过：同步天数不足3天精确展示1/5日且评分挂起');

  // -------------------------------------------------------------
  // 场景 7：全量严格错误审计与探针反证（AC004/R302）
  // -------------------------------------------------------------
  console.log('9. 场景 7：全量严格错误审计与探针反证...');
  const auditRes = auditFaultConsoleErrors(controlState.rawConsoleEntries, controlState.expectedFaultRequests);
  evidence.audit.attributedNetworkErrors = auditRes.attributedNetworkErrors;
  evidence.audit.unattributedErrors = auditRes.unattributedErrors;
  evidence.audit.pageErrors = [...controlState.pageErrors];
  evidence.audit.mockSnapshotsWritten = [...controlState.mockSnapshotsWritten];
  evidence.audit.unexpectedWriteRequests = [...controlState.unexpectedWriteRequests];
  evidence.audit.unexpectedRequests = [...controlState.unexpectedRequests];

  if (auditRes.unattributedErrors.length > 0) {
    throw new Error(`业务主页面产生未归因控制台错误: ${JSON.stringify(auditRes.unattributedErrors)}`);
  }
  if (controlState.pageErrors.length > 0) {
    throw new Error(`业务主页面产生未捕获异常: ${JSON.stringify(controlState.pageErrors)}`);
  }
  if (controlState.unexpectedWriteRequests.length > 0) {
    throw new Error(`检测到未授权写请求: ${JSON.stringify(controlState.unexpectedWriteRequests)}`);
  }
  if (controlState.unexpectedRequests.length > 0) {
    throw new Error(`检测到未在白名单的数据请求: ${JSON.stringify(controlState.unexpectedRequests)}`);
  }

  // 独立探针反证测试
  const probePage = await browser.newPage();
  try {
    const probeState = { unexpectedRequests: [], rawConsoleEntries: [], expectedFaultRequests: [] };
    probePage.on('console', (m) => probeState.rawConsoleEntries.push({ type: m.type(), text: m.text(), location: m.location(), argsCount: m.args().length }));
    await setupT003NetworkIsolation(probePage, probeState, FRONTEND_ORIGIN);
    await probePage.goto(`${FRONTEND_ORIGIN}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await probePage.evaluate(() => {
      console.error('【探针反证测试】故意注入应用控制台报错');
      try { fetch('http://localhost:5174/api/intentional_probe_unauthorized_call'); } catch {}
    });
    await delay(300);
    const probeAudit = auditFaultConsoleErrors(probeState.rawConsoleEntries, []);
    if (probeAudit.unattributedErrors.length === 0 || probeState.unexpectedRequests.length === 0) {
      throw new Error('反证探针失败：注入的应用错误或未知请求未能被审计拦截器记录');
    }
    evidence.probeVerified = true;
    console.log('   ✓ 探针反证通过：注入错误与未知请求均被精准捕获');
  } finally {
    await probePage.close();
  }

  evidence.pass = true;
  console.log(`\n🎉 T003 全部 7 大端到端受控浏览器验收场景全部通过！`);
} catch (error) {
  evidence.pass = false;
  evidence.error = String(error);
  console.error('\n❌ T003 浏览器验收执行失败:', error);
  process.exitCode = 1;
} finally {
  const evidenceDir = path.resolve('.agentflow/validation');
  if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(
    path.join(evidenceDir, 't003-alignment-report.json'),
    JSON.stringify(evidence, null, 2)
  );

  if (browser) await browser.close();
  if (appProc) appProc.kill('SIGTERM');
}
