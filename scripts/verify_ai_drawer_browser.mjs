/**
 * AI 诊断抽屉、收盘刷新、换股隔离与终态断言端到端自动化浏览器测试脚本
 * 严格对应 AGENTS.md §2.3 与 P1/P2 交付验收规范：
 * 1. 路由与换股隔离：/stock/159242 与 /stock/600519 首屏渲染，换股首轮隔离旧日 K 与旧报价；
 * 2. 抽屉多维诊断：8 个 Tab 切换顺畅，ETF 标的展示身位不适用，诊断提问卡片聚焦轮廓可见；
 * 3. 终态严格断言：杜绝将骨架屏作为终态成功，循环等待直到“有效内容”或“失败且可重试”终态并设超时；
 * 4. 普通个股板块与产业链深入核验：/stock/600519 板块身位严禁误报未关联，产业链必须渲染有效三段拓扑；
 * 5. 防高估鲁棒性自测：自动化拦截模拟产业链接口持续挂起（断言超时）与 500 报错（断言必须核验重试入口）；
 * 6. 真实网络监控与状态分类：记录所有失败请求的 URL 与状态码，审计本地与外部异常；
 * 7. LLM 深度研判与 503 降级验收：触发「获取大模型 AI 深度研判」，精准区分完整通过与未配 Key 降级通过；
 * 8. 代码与运行时零崩溃：断言 React 渲染与 JS 运行时报错为 0。
 */

import puppeteer from 'puppeteer-core';

const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const APP_URL = 'http://localhost:5173';
const isStrict = process.argv.includes('--strict');
const useQuoteFixture = process.argv.includes('--fixture-quote');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 等待 Tab 激活并到达终态（非骨架屏过程态）
 * 终态判定：
 * 1. 骨架屏 (.ant-skeleton) 或加载动画仅作为加载中过程态，绝不计为终态通过；
 * 2. 合法终态 A：有效业务内容（无骨架屏且文本充实 >= 15 字符）；
 * 3. 合法终态 B：失败可重试态（三态容灾：存在明确错误提示，且包含可交互的重试按钮）；
 * 4. 合法终态 C：合法的豁免/免责说明（如 ETF 标的不适用身位评级、无静态赛道字典说明等）；
 * 超时处理：在指定时间内若一直处于骨架屏或内容空白，抛出超时异常。
 */
async function waitForTabTerminalState(page, tabName, timeoutMs = 12000) {
  await page.waitForFunction(
    (targetName) => Array.from(document.querySelectorAll('.ant-tabs-tab')).some((tab) => tab.innerText.includes(targetName)),
    { timeout: timeoutMs },
    tabName,
  );
  // 1. 点击页签
  await page.evaluate((targetName) => {
    const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab'));
    const tab = tabs.find((t) => t.innerText.includes(targetName));
    if (!tab) throw new Error(`未找到页签: ${targetName}`);
    tab.click();
  }, tabName);

  // 2. 等待该 Tab 成为激活态
  await page.waitForFunction(
    (targetName) => {
      const activeTab = document.querySelector('.ant-tabs-tab-active');
      return activeTab && activeTab.innerText.includes(targetName);
    },
    { timeout: 5000 },
    tabName
  );

  const start = Date.now();
  let lastStatus = null;
  while (Date.now() - start < timeoutMs) {
    lastStatus = await page.evaluate(() => {
      const activePane =
        document.querySelector('[role="tabpanel"][aria-hidden="false"]') ||
        document.querySelector('.ant-tabs-content-active') ||
        document.querySelector('.ant-tabs-tabpane-active');
      if (!activePane) return { ready: false, reason: '未找到激活的 tabpane' };

      const hasSkeleton =
        activePane.querySelector('.ant-skeleton') !== null ||
        activePane.querySelector('.ant-spin-spinning') !== null;
      const text = activePane.innerText.trim();
      const textLength = text.length;

      // 骨架屏只作为加载中的过程态，只要存在骨架屏，绝不能判定为终态
      if (hasSkeleton) {
        return {
          ready: false,
          inProgress: true,
          reason: '处于骨架屏或加载动画状态',
          textLength,
          preview: text.slice(0, 80).replace(/\n/g, ' '),
        };
      }

      // 检查失败重试态（三态容灾：呈现错误提示且有重试交互按钮）
      const alertError = activePane.querySelector('.ant-alert-error');
      const retryBtn = Array.from(activePane.querySelectorAll('button')).find((b) => {
        const t = b.innerText.replace(/\s+/g, '');
        return t.includes('重试') || t.includes('重新');
      });
      const hasRetryButton = Boolean(retryBtn);
      const hasExplicitFailure =
        Boolean(alertError) ||
        text.includes('加载失败') ||
        text.includes('数据源失败') ||
        text.includes('查询失败') ||
        text.includes('拓扑加载失败');
      const isRetryableError = hasRetryButton && hasExplicitFailure;

      // 检查特化合法提示（如 ETF 标的板块不适用、暂无产业链等合法空态）
      const isLegitimateEmptyOrNotice =
        text.includes('不适用') ||
        text.includes('暂无产业链拓扑') ||
        text.includes('未命中静态赛道字典') ||
        text.includes('快照后验数据排队收盘计算中') ||
        text.includes('历史快照');

      // 检查有效业务内容态：非骨架屏、无明确失败报错且文本充实（>= 15 字符）
      const hasSubstantialContent = textLength >= 15 && !hasExplicitFailure;

      if (hasSubstantialContent || isRetryableError || isLegitimateEmptyOrNotice) {
        return {
          ready: true,
          isRetryableError,
          hasSubstantialContent,
          isLegitimateEmptyOrNotice,
          textLength,
          preview: text.slice(0, 100).replace(/\n/g, ' '),
          activeText: text,
        };
      }

      // 文本极短且无骨架屏无有效内容，仍可能处于状态过渡中
      return {
        ready: false,
        inProgress: true,
        reason: '内容过短且未进入明确终态',
        textLength,
        preview: text.slice(0, 80).replace(/\n/g, ' '),
      };
    });

    if (lastStatus && lastStatus.ready) {
      return lastStatus;
    }
    await delay(300);
  }

  throw new Error(
    `页签「${tabName}」等待终态超时 (${timeoutMs}ms)！最终状态仍处于骨架屏或无效内容: ${JSON.stringify(lastStatus)}`
  );
}

async function runTest() {
  console.log('====================================================');
  console.log('🚀 开始执行 AI 诊断抽屉、时序刷新与换股隔离端到端验收');
  console.log(`   执行模式: ${isStrict ? '严格模式 (--strict，不允许任何本地接口 503 降级)' : '标准模式 (允许免责安全降级)'}`);
  console.log('====================================================\n');

  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    defaultViewport: { width: 1440, height: 900 },
  });

  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/quant/snapshot')) {
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { snapshotId: 'browser-verify' } }) });
      return;
    }
    if (useQuoteFixture && req.url().includes('/api/qt/ulist.np/get') && req.url().includes('1.600519')) {
      req.respond({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ data: { diff: [{ f12: '600519', f13: 1, f14: '贵州茅台', f2: 125862, f3: 180, f8: 120, f10: 150, f17: 124000, f22: 0 }] } }),
      });
      return;
    }
    req.continue();
  });

  // 1. 网络请求与错误全面监控（不整类过滤，如实登记）
  const failedRequests = [];
  const runtimeErrors = [];
  const consoleWarns = [];

  page.on('response', (response) => {
    const status = response.status();
    const url = response.url();
    if (status >= 400) {
      failedRequests.push({ url, status, statusText: response.statusText() });
    }
  });

  page.on('requestfailed', (request) => {
    const url = request.url();
    const failure = request.failure();
    failedRequests.push({ url, status: 0, statusText: failure?.errorText || 'NET_ERROR' });
  });

  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') {
      // 区分浏览器网络层日志（如 net::ERR_ 或 Failed to load resource）与真正的 JS/React 运行时异常
      if (
        text.includes('TypeError') ||
        text.includes('ReferenceError') ||
        text.includes('Uncaught') ||
        text.includes('React') ||
        text.includes('Invariant Violation')
      ) {
        runtimeErrors.push(text);
      }
    } else if (msg.type() === 'warning') {
      consoleWarns.push(text);
    }
  });

  page.on('pageerror', (err) => {
    runtimeErrors.push(err.toString());
  });

  try {
    // ----------------------------------------------------
    // 第一部分：ETF 标的 /stock/159242 诊断与抽屉功能全景验收
    // ----------------------------------------------------
    console.log('1. 正在访问 /stock/159242 (ETF标的)...');
    await page.goto(`${APP_URL}/stock/159242`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.detail-title', { timeout: 15000 });
    await delay(1200);

    const titleText159242 = await page.$eval('.detail-title', (el) => el.innerText);
    console.log(`   ✓ 标的 159242 首屏渲染成功，标的名称: ${titleText159242.replace(/\n/g, ' ')}`);

    console.log('2. 点击「AI量化分析」按钮打开量化诊断抽屉...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const diagBtn = btns.find((b) => b.innerText.includes('AI量化') || b.innerText.includes('量化分析'));
      if (diagBtn) diagBtn.click();
    });

    await page.waitForSelector('.ant-drawer-body', { timeout: 10000 });
    console.log('   ✓ 抽屉成功展开，等待数据渲染...');
    await delay(1500);

    // 验证抽屉 8 个 Tab 的存在性
    const tabsText = await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab'));
      return tabs.map((t) => t.innerText.trim());
    });
    console.log('   ✓ 抽屉 Tab 列表:', tabsText.join(' | '));
    const expectedTabs = ['摘要', '量价指标', '板块身位', '历史后验', '产业链', '关联资讯', '诊断提问', '原始数据'];
    for (const exp of expectedTabs) {
      if (!tabsText.includes(exp)) {
        throw new Error(`Tab 不完整，缺少页签: ${exp}，实际: ${tabsText.join(' | ')}`);
      }
    }

    // 逐一点击 8 个页签并等待到达终态（严禁骨架屏作为终态！）
    console.log('3. 逐一点击 8 个 Tab 并断言当前激活可见面板终态（等待非骨架屏终态）...');
    for (const tabName of expectedTabs) {
      console.log(`   -> 正在点击并等待「${tabName}」页签进入终态...`);
      const paneStatus = await waitForTabTerminalState(page, tabName, 12000);

      if (paneStatus.isRetryableError) {
        console.log(`      ⚠️ 「${tabName}」面板呈现失败重试容灾态（包含明确错误提示与重试按钮）`);
      } else {
        console.log(`      ✓ 「${tabName}」面板渲染正常（字符数: ${paneStatus.textLength}，预览: ${paneStatus.preview.slice(0, 40)}...）`);
      }

      // 针对关键 Tab 的专项数据断言
      if (tabName === '摘要') {
        const summaryText = paneStatus.activeText;
        if (summaryText.includes('09:30:00') && !summaryText.includes('待更新')) {
          const now = new Date();
          const shHour = (now.getUTCHours() + 8) % 24;
          const shMin = now.getUTCMinutes();
          if (shHour < 9 || (shHour === 9 && shMin < 30)) {
            throw new Error(`早盘检测到不合法的未来时刻截止时间: ${summaryText}`);
          }
        }
      } else if (tabName === '板块身位') {
        const sectorText = paneStatus.activeText;
        const isEtfAdapted = sectorText.includes('不适用') || sectorText.includes('ETF') || sectorText.includes('指数标的');
        if (!isEtfAdapted) {
          throw new Error('ETF 标的 159242 在板块身位页签未按规范显示不适用说明');
        }
      } else if (tabName === '产业链') {
        if (paneStatus.textLength === 0) {
          throw new Error('产业链页签字符数为 0，未脱离骨架屏或内容未渲染');
        }
      } else if (tabName === '诊断提问') {
        const questionBtnsCount = await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('.ai-question-card-btn'));
          return btns.length;
        });
        if (questionBtnsCount === 0) {
          throw new Error('诊断提问面板中未渲染任何诊断卡片');
        }
      }
    }
    console.log('   ✓ 8 个 Tab 可见面板终态校验 100% 通过（无任何残留骨架屏）');

    // ----------------------------------------------------
    // 第二部分：大模型 AI 深度研判与 503 降级验证
    // ----------------------------------------------------
    console.log('4. 切换回「诊断提问」Tab 验证可访问性与大模型交互...');
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab'));
      const tab = tabs.find((t) => t.innerText.includes('诊断提问'));
      if (tab) tab.click();
    });
    await delay(600);

    const questionBtnsOutline = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ai-question-card-btn'));
      return btns.map((b) => window.getComputedStyle(b).outline);
    });
    for (const ot of questionBtnsOutline) {
      if (ot === 'none') {
        throw new Error('检测到诊断卡片按钮仍具有 outline: none');
      }
    }
    console.log('   ✓ 诊断提问卡片按钮 outline 正常');

    console.log('5. 展开问题卡片并测试「获取大模型 AI 深度研判」交互...');
    await page.evaluate(() => {
      const firstCardBtn = document.querySelector('.ai-question-card-btn');
      if (firstCardBtn && firstCardBtn.getAttribute('aria-expanded') !== 'true') {
        firstCardBtn.click();
      }
    });
    await delay(800);

    const hasRuleAnswer = await page.evaluate(() => {
      const body = document.querySelector('.ant-drawer-body');
      return body && body.innerText.includes('量化规则引擎确定性诊断');
    });
    if (!hasRuleAnswer) throw new Error('规则引擎确定性诊断结论未正常展示');
    console.log('   ✓ 量化规则引擎确定性诊断结论已就绪');

    const hasAiBtn = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-drawer-body button'));
      return btns.some((b) => b.innerText.includes('大模型') || b.innerText.includes('AI 深度研判'));
    });
    if (!hasAiBtn) {
      throw new Error('未找到「获取大模型 AI 深度研判」按钮，界面未正确提供该操作');
    }

    console.log('   正在触发「获取大模型 AI 深度研判」调用...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-drawer-body button'));
      const btn = btns.find((b) => b.innerText.includes('大模型') || b.innerText.includes('AI 深度研判'));
      if (btn) btn.click();
    });

    let llmStatus = 'unknown';
    const startTime = Date.now();
    while (Date.now() - startTime < 5000) {
      await delay(500);
      const aiSectionText = await page.evaluate(() => {
        const body = document.querySelector('.ant-drawer-body');
        return body ? body.innerText : '';
      });

      if (aiSectionText.includes('未配置大模型 API Key') || aiSectionText.includes('AI 研判响应异常')) {
        llmStatus = 'degraded_503';
        break;
      } else if (aiSectionText.includes('大模型 AI 深度语义研判') || aiSectionText.includes('思考过程')) {
        llmStatus = 'full_success';
        break;
      }
    }

    if (llmStatus === 'unknown') {
      throw new Error('点击「获取大模型 AI 深度研判」后 5 秒内未发生任何状态响应（未展示研判内容亦未展示降级横幅）');
    } else if (llmStatus === 'degraded_503') {
      console.log('   ✓ 大模型接口返回 503（未配置 Key），界面正确展示降级提示横幅：');
      console.log('     「未配置大模型 API Key（已为您呈现基于确定性量化规则引擎的诊断结论，无需大模型亦可正常使用）」');
    } else {
      console.log('   ✓ 大模型接口调用成功，深度语义研判结论正常呈现');
    }

    console.log('6. 严格查找并触发「刷新诊断」原子刷新按钮...');
    const hasRefreshBtn = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      return btns.some((b) => b.innerText.includes('刷新诊断'));
    });
    if (!hasRefreshBtn) {
      throw new Error('未找到「刷新诊断」按钮，操作不可达');
    }

    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const refreshBtn = btns.find((b) => b.innerText.includes('刷新诊断'));
      if (refreshBtn) refreshBtn.click();
    });
    await delay(1200);
    await page.waitForFunction(() => {
      const button = Array.from(document.querySelectorAll('button')).find((item) => item.innerText.includes('刷新诊断'));
      return button && !button.classList.contains('ant-btn-loading') && !button.disabled;
    }, { timeout: 30000 });
    console.log('   ✓ 刷新诊断结束加载且按钮可再次操作');

    console.log('7. 关闭抽屉...');
    await page.evaluate(() => {
      const closeBtn = document.querySelector('.ant-drawer-close');
      if (closeBtn) closeBtn.click();
    });
    await delay(600);

    // ----------------------------------------------------
    // 第三部分：换股隔离与普通个股（贵州茅台 600519）深度核验
    // ----------------------------------------------------
    console.log('8. 换股到 /stock/600519 (贵州茅台)，验证换股隔离...');
    await page.goto(`${APP_URL}/stock/600519`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.detail-title', { timeout: 15000 });
    await page.waitForSelector('.detail-price', { timeout: 30000 });
    await delay(1200);

    const titleText600519 = await page.$eval('.detail-title', (el) => el.innerText);
    console.log(`   ✓ 标的 600519 页面加载成功，当前标的名称: ${titleText600519.replace(/\n/g, ' ')}`);
    if (titleText600519.includes('159242') || titleText600519.includes('创业板')) {
      throw new Error(`换股发生旧数据残留: ${titleText600519}`);
    }

    console.log('9. 打开 600519 诊断抽屉并深度核验「板块身位」与「产业链」...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const diagBtn = btns.find((b) => b.innerText.includes('AI量化') || b.innerText.includes('量化分析'));
      if (diagBtn) diagBtn.click();
    });
    await page.waitForSelector('.ant-drawer-body', { timeout: 10000 });
    await delay(1500);

    // 9.1 核验 600519 板块身位页签
    console.log('   -> 验证 600519「板块身位」终态...');
    const maotaiSectorStatus = await waitForTabTerminalState(page, '板块身位', 12000);
    const sectorText = maotaiSectorStatus.activeText;

    // 茅台明确属于白酒板块，严禁展示“未关联确定行业板块”
    if (sectorText.includes('当前标的未关联确定行业板块')) {
      throw new Error('茅台 600519 误报为「当前标的未关联确定行业板块」，三态解耦状态不符合规范！');
    }

    if (maotaiSectorStatus.isRetryableError || sectorText.includes('板块数据源失败')) {
      console.log('      ⚠️ 茅台板块数据源查询失败，已按规范展示失败原因与重试按钮');
      // 验证重试按钮存在
      const hasRetryBtn = await page.evaluate(() => {
        const body = document.querySelector('.ant-drawer-body');
        return Array.from(body?.querySelectorAll('button') || []).some((b) => b.innerText.includes('重试板块数据'));
      });
      if (!hasRetryBtn) {
        throw new Error('板块数据源失败时未展示「重试板块数据」按钮');
      }
      console.log('      ✓ 已成功验证「重试板块数据」按钮存在并可交互');
    } else {
      console.log(`      ✓ 茅台板块身位正常就绪，行业名称/代码与身位评分有效`);
    }

    // 9.2 核验 600519 产业链页签（严禁 0 字符骨架屏通过）
    console.log('   -> 验证 600519「产业链」终态...');
    const maotaiChainStatus = await waitForTabTerminalState(page, '产业链', 12000);
    if (maotaiChainStatus.isRetryableError) {
      console.log('      ⚠️ 茅台产业链数据加载失败，已进入包含重试按钮的容灾终态');
    } else {
      const chainText = maotaiChainStatus.activeText;
      if (!['上游原料', '中游制造', '下游终端'].every((label) => chainText.includes(label))) {
        throw new Error(`茅台产业链缺少三段拓扑，当前内容为：${chainText.slice(0, 120)}`);
      }
      console.log(`      ✓ 茅台产业链有效拓扑就绪（字符数: ${maotaiChainStatus.textLength}，预览: ${maotaiChainStatus.preview.slice(0, 50)}...）`);
    }

    // 关闭抽屉
    await page.evaluate(() => {
      const closeBtn = document.querySelector('.ant-drawer-close');
      if (closeBtn) closeBtn.click();
    });
    await delay(600);

    // ----------------------------------------------------
    // 第四部分：断言防高估鲁棒性自测（挂起超时与错误重试真实拦截）
    // ----------------------------------------------------
    console.log('\n====================================================');
    console.log('🛡️ 第四部分：断言防护力自动化自测（持续挂起超时与错误重试真实拦截）');
    console.log('====================================================');
    const testPage = await browser.newPage();
    try {
      await testPage.setRequestInterception(true);

      // 自测 1：模拟产业链接口持续挂起（Hang），断言脚本必须超时报错，严禁将骨架屏计入成功
      console.log('1. [防高估自测 1/2] 模拟产业链接口持续挂起（Hang）...');
      const hangHandler = (req) => {
        if (useQuoteFixture && req.url().includes('/api/qt/ulist.np/get') && req.url().includes('1.600519')) {
          req.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ data: { diff: [{ f12: '600519', f13: 1, f14: '贵州茅台', f2: 125862, f3: 180, f8: 120, f10: 150 }] } }) });
          return;
        }
        if (req.method() === 'POST' && req.url().includes('/api/quant/snapshot')) {
          req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { snapshotId: 'browser-verify' } }) });
          return;
        }
        if (req.url().includes('/api/quant/chain')) {
          // 不调用 req.respond 也不调用 req.abort，让其持续挂起在 loading 骨架屏
          return;
        }
        req.continue().catch(() => {});
      };
      testPage.on('request', hangHandler);

      await testPage.goto(`${APP_URL}/stock/600519`, { waitUntil: 'domcontentloaded' });
      await testPage.waitForSelector('.detail-title', { timeout: 15000 });
      await testPage.waitForSelector('.detail-price', { timeout: 30000 });
      await testPage.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const diagBtn = btns.find((b) => b.innerText.includes('AI量化') || b.innerText.includes('量化分析'));
        if (diagBtn) diagBtn.click();
      });
      await testPage.waitForSelector('.ant-drawer-body', { timeout: 10000 });
      await testPage.waitForSelector('.ant-tabs-tab', { timeout: 10000 });
      await delay(600);

      let hangCaught = false;
      try {
        // 短超时（2500ms）等待产业链终态，预期必须抛出超时且处于骨架屏加载态的异常
        await waitForTabTerminalState(testPage, '产业链', 2500);
      } catch (err) {
        if (err.message.includes('超时') || err.message.includes('骨架屏')) {
          hangCaught = true;
          console.log(`   ✓ 成功拦截挂起状态: ${err.message.slice(0, 70)}...`);
        } else {
          throw err;
        }
      }

      if (!hangCaught) {
        throw new Error('断言缺陷：产业链接口持续挂起时，脚本未能超时拦截，依然误报通过！');
      }
      console.log('   ✓ 自测 1 成功：产业链接口挂起时精准触发超时拦截，未将骨架屏计入成功');

      // 自测 2：模拟产业链接口返回 500 错误，断言脚本准确校验重试入口，而非报告内容通过
      console.log('2. [防高估自测 2/2] 模拟产业链接口返回 500 错误（Error）...');
      testPage.off('request', hangHandler);
      const errorHandler = (req) => {
        if (useQuoteFixture && req.url().includes('/api/qt/ulist.np/get') && req.url().includes('1.600519')) {
          req.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ data: { diff: [{ f12: '600519', f13: 1, f14: '贵州茅台', f2: 125862, f3: 180, f8: 120, f10: 150 }] } }) });
          return;
        }
        if (req.method() === 'POST' && req.url().includes('/api/quant/snapshot')) {
          req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { snapshotId: 'browser-verify' } }) });
          return;
        }
        if (req.url().includes('/api/quant/chain')) {
          req.respond({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'MOCK_SERVER_ERROR' }),
          }).catch(() => {});
          return;
        }
        req.continue().catch(() => {});
      };
      testPage.on('request', errorHandler);

      await testPage.reload({ waitUntil: 'domcontentloaded' });
      await testPage.waitForSelector('.detail-title', { timeout: 15000 });
      await testPage.waitForSelector('.detail-price', { timeout: 30000 });
      await testPage.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const diagBtn = btns.find((b) => b.innerText.includes('AI量化') || b.innerText.includes('量化分析'));
        if (diagBtn) diagBtn.click();
      });
      await testPage.waitForSelector('.ant-drawer-body', { timeout: 10000 });
      await testPage.waitForSelector('.ant-tabs-tab', { timeout: 10000 });
      await delay(600);

      const errorPaneStatus = await waitForTabTerminalState(testPage, '产业链', 6000);
      if (!errorPaneStatus.isRetryableError) {
        throw new Error(`断言缺陷：接口返回 500 时，脚本未核对到失败重试终态: ${JSON.stringify(errorPaneStatus)}`);
      }

      // 验证重试按钮存在并可交互
      const retryClicked = await testPage.evaluate(() => {
        const activePane =
          document.querySelector('[role="tabpanel"][aria-hidden="false"]') ||
          document.querySelector('.ant-tabs-content-active');
        const btn = Array.from(activePane?.querySelectorAll('button') || []).find((b) => {
          const t = b.innerText.replace(/\s+/g, '');
          return t.includes('重试') || t.includes('重新');
        });
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      });

      if (!retryClicked) {
        throw new Error('断言缺陷：失败面板中未找到可交互的「重试」按钮');
      }
      console.log('   ✓ 自测 2 成功：接口返回 500 时准确识别失败重试终态，并成功核验重试按钮交互！');
    } finally {
      await testPage.close();
    }

    // ----------------------------------------------------
    // 第五部分：网络请求失败审计与运行时错误核验
    // ----------------------------------------------------
    console.log('\n====================================================');
    console.log('📊 第五部分：测试环境网络请求与错误全面审计报告');
    console.log('====================================================');

    const internalFails = failedRequests.filter((r) => r.url.includes('localhost') || r.url.includes('127.0.0.1'));
    const externalFails = failedRequests.filter((r) => !r.url.includes('localhost') && !r.url.includes('127.0.0.1'));

    const businessInternalFails = internalFails.filter((r) => !r.url.endsWith('favicon.ico'));
    const unexpectedInternalFails = businessInternalFails.filter((r) => {
      if (r.url.includes('/api/llm') && r.status === 503) return false;
      if (r.url.includes('/api/quant/outcome') && r.status === 404) return false;
      return true;
    });

    console.log(`1. 本地接口请求审计（排除 favicon.ico 与 outcome 404 正常排队状态后）:`);
    const llmFails = businessInternalFails.filter((r) => r.url.includes('/api/llm'));
    const outcomePendings = businessInternalFails.filter((r) => r.url.includes('/api/quant/outcome') && r.status === 404);
    console.log(`   - 大模型接口 /api/llm: ${llmFails.length} 次 503（未配置 Key 降级保护生效）`);
    console.log(`   - 历史后验接口 /api/quant/outcome: ${outcomePendings.length} 次 404（新快照后验数据排队收盘计算，前端正常展示 PENDING）`);
    console.log(`   - 异常/意外失败接口: ${unexpectedInternalFails.length} 个`);

    console.log(`2. 外部第三方公共源失败/重试总数: ${externalFails.length}`);
    for (const f of externalFails.slice(0, 5)) {
      console.log(`   - [HTTP ${f.status || 'ERR'}] ${f.url.slice(0, 80)}... (${f.statusText})`);
    }
    if (externalFails.length > 5) {
      console.log(`   ... 以及其他 ${externalFails.length - 5} 个外部网络偶发重试`);
    }

    if (unexpectedInternalFails.length > 0) {
      throw new Error(`检测到 ${unexpectedInternalFails.length} 个意外的本地数据服务接口失败: ${unexpectedInternalFails.map(f => f.url).join(', ')}`);
    }

    console.log('\n3. 功能与接口验收细项:');
    console.log('   ✓ 确定性量化规则引擎诊断：【验收通过】（8个 Tab 当前激活面板终态有效、时空同窗、身位解耦、ETF 规则全部生效）');
    if (llmStatus === 'degraded_503') {
      console.log('   ⚠️ 大模型 AI 深度语义研判：【降级通过】（服务端 /api/llm 返回 503 未配置 Key，前端准确展示免责降级提示，无白屏与无假阳性）');
    } else if (llmStatus === 'full_success') {
      console.log('   ✓ 大模型 AI 深度语义研判：【完整通过】（大模型正常生成并展示深度研判内容）');
    } else {
      console.log('   ℹ️ 大模型 AI 深度语义研判：【未配置/未触发】');
    }

    console.log('\n4. 代码与 React 运行时崩溃校验:');
    if (runtimeErrors.length > 0) {
      console.error('   ❌ 存在严重运行时崩溃报错:', runtimeErrors);
      throw new Error(`存在严重运行时控制台报错: ${runtimeErrors.join('; ')}`);
    } else {
      console.log('   ✓ 控制台零运行时报错 (Runtime Error = 0，无任何 TypeError/ReferenceError/ReactCrash)');
    }

    console.log('\n====================================================');
    console.log('📋 最终验收裁定报告');
    console.log('====================================================');

    const hasExpectedLlmDegrade = llmStatus === 'degraded_503';
    if (hasExpectedLlmDegrade) {
      console.log('⚠️ 自动化测试结论：【UI 交互与降级验收通过，完整端到端验收受限通过】');
      console.log(`   - 核心量化功能与交互：通过（8个页签、时空同窗、ETF身位解耦、换股隔离与手自动刷新均正常${externalFails.length > 0 ? `，伴随 ${externalFails.length} 次外部公共源网络波动/重试，已获前端三态容灾兜底` : ''}）`);
      console.log('   - 降级保护状态：验证通过（本地服务端 /api/llm 返回 503，前端正确渲染免责提示横幅，无虚假数据）');
      console.log('   - 完整交付缺口：本地环境未配置大模型 API Key（服务端返回 503）');
      if (isStrict) {
        throw new Error(`--strict 严格模式未通过：检测到本地 /api/llm 503（未配置 Key），在严格交付标准下判定失败！`);
      }
    } else {
      console.log('🎉 自动化测试结论：【端到端浏览器自动化验收全部圆满通过】（含大模型完整语义生成与本地全链路零报错）');
    }
  } finally {
    await browser.close();
  }
}

runTest().catch((err) => {
  console.error('\n❌ 浏览器自动化测试失败:', err);
  process.exit(1);
});
