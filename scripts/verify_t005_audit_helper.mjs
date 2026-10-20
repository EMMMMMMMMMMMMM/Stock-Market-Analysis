/**
 * 节点 T005 浏览器受控端到端审计与探针辅助模块
 * 依据 AGENTS.md §2.2 与 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 职责：
 * 1. 精确归因故障页面的浏览器底层原生网络 500 错误，严格区分原生错误与 JS console.error；
 * 2. 场景 8 受控网络隔离探针执行与日志落盘；
 * 3. 场景 9 独立隔离页面故障哨兵反证测试。
 */

import fs from 'node:fs';
import path from 'node:path';
import { runControlledIsolationProbe, setupT005ControlledMock } from './verify_t005_mock_data.mjs';

/**
 * 精确归因故障页面控制台错误
 * 规则：
 * - 只有浏览器底层原生的网络资源加载 500 错误且 URL 与 expectedFaultRequests 精确匹配才可被归因；
 * - 任何应用 JS console.error（无论文本是否包含 500 / 404 / Failed to load resource 等），一律归入 unattributedErrors；
 * - 非预期 URL 的 500 报错一律归入 unattributedErrors；
 * - 绝对不使用宽泛文本过滤。
 *
 * @param {Array<{ text: string, location?: { url?: string, lineNumber?: number }, argsCount: number, type: string }>} consoleEntries
 * @param {Array<{ url: string, method: string, status: number, timestamp: number }>} expectedFaultRequests
 */
export function auditFaultConsoleErrors(consoleEntries, expectedFaultRequests) {
  const attributedNetworkErrors = [];
  const unattributedErrors = [];
  const matchedExpected = new Set();

  for (const entry of consoleEntries) {
    const isNativeNetwork500 =
      entry.type === 'error' &&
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
        attributedNetworkErrors.push({
          url: entry.location.url,
          text: entry.text,
          status: 500,
        });
        continue;
      }
    }

    unattributedErrors.push(entry);
  }

  return {
    attributedNetworkErrors,
    unattributedErrors,
    matchedExpectedRequestsCount: matchedExpected.size,
  };
}

/**
 * 运行场景 8：受控网络隔离反证探针
 *
 * @param {object} evidence
 * @param {string} validationDir
 * @param {string} frontendOrigin
 */
export async function runScenario8IsolationProbe(evidence, validationDir, frontendOrigin = 'http://localhost:5173') {
  const probeReport = await runControlledIsolationProbe(frontendOrigin);
  evidence.probeReport = probeReport;

  if (!fs.existsSync(validationDir)) fs.mkdirSync(validationDir, { recursive: true });
  fs.writeFileSync(
    path.join(validationDir, 't005-unlimited-isolation-probe.json'),
    JSON.stringify({ scope: '受控隔离对象反证审计', ...probeReport }, null, 2),
    'utf-8'
  );

  if (!probeReport.allUnknownBlocked || !probeReport.validStaticContinued) {
    throw new Error(`网络隔离反证失败：存在未拦截的未知请求或合法静态资源未放行: ${JSON.stringify(probeReport)}`);
  }

  evidence.scenarios.push({
    name: 'NETWORK_ISOLATION_PROBE_CONFIRMED',
    probeResults: probeReport.probes,
    pass: true,
  });
}

/**
 * 运行场景 9：独立隔离页面验证故障哨兵机制
 *
 * @param {import('puppeteer-core').Browser} browser
 * @param {object} evidence
 * @param {string} frontendOrigin
 */
export async function runScenario9AuditProbe(browser, evidence, frontendOrigin = 'http://localhost:5173') {
  const probePage = await browser.newPage();
  const probeAudit = { consoleErrors: [], pageErrors: [] };
  const probeControlState = {
    writeRequests: [],
    unexpectedRequests: [],
    continuedRequests: [],
    industryGate: null,
    constituentsGate: null,
  };
  probePage.on('pageerror', (e) => probeAudit.pageErrors.push(String(e)));
  probePage.on('console', (m) => {
    if (m.type() === 'error') probeAudit.consoleErrors.push(m.text());
  });
  await setupT005ControlledMock(probePage, probeControlState, frontendOrigin);
  try {
    await probePage.goto(`${frontendOrigin}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await probePage.evaluate(async () => {
      console.error('【哨兵探针】故意注入控制台报错');
      try {
        await fetch('http://localhost:5173/api/probe_unknown_route');
      } catch {}
    });
    await new Promise((r) => setTimeout(r, 300));
    if (probeAudit.consoleErrors.length === 0) {
      throw new Error('反证测试失败：故意注入的 console.error 未被捕获');
    }
    if (probeControlState.unexpectedRequests.length === 0) {
      throw new Error('反证测试失败：故意发起的未知请求未被拦截');
    }
    evidence.scenarios.push({
      name: 'AUDIT_GUARD_PROBE_CONFIRMED',
      injectedErrorsObserved: probeAudit.consoleErrors.length,
      injectedUnexpectedObserved: probeControlState.unexpectedRequests.length,
      pass: true,
    });
  } finally {
    await probePage.close();
  }
}

/**
 * 通用导航至个股页、打开 AI 量化分析抽屉并切到“板块身位”
 *
 * @param {import('puppeteer-core').Page} page
 * @param {string} stockCode
 * @param {string} frontendOrigin
 */
export async function openStockDetailAndSwitchSectorTab(page, stockCode, frontendOrigin = 'http://localhost:5173') {
  await page.goto(`${frontendOrigin}/stock/${stockCode}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('AI量化分析')), { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('AI量化分析')).click());
  await page.waitForSelector('.ant-drawer-body .ant-tabs-tab, .ant-drawer-open .ant-tabs-tab', { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-body .ant-tabs-tab, .ant-drawer-open .ant-tabs-tab')].find((t) => t.textContent.includes('板块身位')).click());
}

/**
 * 运行场景 7：工作台历史快照回顾验证
 *
 * @param {import('puppeteer-core').Page} page
 * @param {object} evidence
 * @param {object} controlState
 * @param {string} frontendOrigin
 */
export async function runScenario7HistoricalReview(page, evidence, controlState, frontendOrigin = 'http://localhost:5173') {
  controlState.sectorFaultActive = false;
  controlState.incompleteConstituentsActive = false;
  controlState.noSectorStockActive = false;

  await page.goto('about:blank');
  await page.goto(`${frontendOrigin}/workbench`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('.wb-steps', { timeout: 15000 });

  await page.waitForSelector('.wb-plan-list, .ant-empty', { timeout: 15000 });
  let aiTagClicked = await page.evaluate(() => {
    const tags = [...document.querySelectorAll('.wb-plan-list span')];
    const aiTag = tags.find((t) => t.textContent?.includes('AI:') || t.textContent?.includes('未见明显排雷风险'));
    if (aiTag) {
      aiTag.click();
      return true;
    }
    return false;
  });

  if (!aiTagClicked) {
    const quantTab = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('.ant-tabs-tab')];
      const t = tabs.find((x) => x.textContent?.includes('量化复盘'));
      if (t) { t.click(); return true; }
      return false;
    });
    if (quantTab) {
      await page.waitForSelector('.ant-table-row button', { timeout: 15000 });
      await page.evaluate(() => {
        const btns = [...document.querySelectorAll('.ant-table-row button')];
        const btn = btns.find((b) => b.textContent?.includes('查看复盘'));
        if (btn) btn.click();
      });
      aiTagClicked = true;
    }
  }

  if (!aiTagClicked) throw new Error('工作台页面未成功触发 AI 历史快照抽屉打开');

  // 等待历史快照抽屉打开并切到板块身位
  await page.waitForSelector('.ant-drawer-open .ant-drawer-body', { timeout: 15000 });
  await page.waitForSelector('.ant-drawer-open .ant-tabs-tab', { timeout: 15000 });
  await page.evaluate(() => [...document.querySelectorAll('.ant-drawer-open .ant-tabs-tab')].find((t) => t.textContent.includes('板块身位')).click());

  // 强断言：历史快照打开后绝不能出现骨架屏！
  const historicalSkeleton = await page.evaluate(() => Boolean(document.querySelector('.ant-drawer-body .ant-skeleton')));
  if (historicalSkeleton) {
    throw new Error('【I001复现失败】历史快照打开后仍错误展示了骨架屏！');
  }

  // 断言保存的中军 78 分立即呈现
  await page.waitForFunction(() => {
    const text = document.querySelector('.ant-drawer-body')?.innerText || '';
    return text.includes('78 / 100') && text.includes('大容量中军 (Center)');
  }, { timeout: 15000 });

  // 历史快照视图不提供重试按钮
  const histRetryBtn = await page.evaluate(() => Boolean(document.querySelector('button[aria-label="重试板块数据"]')));
  if (histRetryBtn) throw new Error('历史快照只读视图不应出现重试按钮');

  evidence.scenarios.push({
    name: 'HISTORICAL_SNAPSHOT_NO_SKELETON',
    scoreObserved: '78 / 100',
    skeletonObserved: false,
    pass: true,
  });
}
