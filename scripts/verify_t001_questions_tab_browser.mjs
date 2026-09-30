/**
 * 节点 T001 专用真实浏览器端到端验收脚本
 * 验证目标（AC001 ~ AC004 & I001、I002）：
 * 1. 可控 fixture/mock 制造两种量比全为 null 的快照环境；
 * 2. AC002 & AC004: 自定义提问严格输出“数据不足，无法判断量价健康度（量比数据暂不可用）”，清除“常态中性”；
 * 3. AC001: 定位同一个自定义问题卡片，获取大模型研判后，点击「刷新诊断」：
 *    - 刷新后自定义提问成功保留；
 *    - 同一个卡片内部的旧 AI 答案被严格隔离（旧答案消失）；
 *    - 同一个卡片内部重新呈现「获取大模型 AI 深度研判」按钮；
 *    - 同一个卡片内部的规则解答基于新快照重算且严格保持缺项含义；
 * 4. AC003 & I001: 校验未知阶段与缺共振，压制“健康同步共振”等假结论；
 * 5. 页面运行时无致命控制台错误。
 */

import puppeteer from 'puppeteer-core';

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const APP_URL = 'http://localhost:5173';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runBrowserVerification() {
  console.log('====================================================');
  console.log('🚀 开始执行节点 T001 问答答案快照隔离与缺项假结论真实浏览器验收');
  console.log('====================================================\n');

  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
    defaultViewport: { width: 1440, height: 900 },
  });

  const page = await browser.newPage();
  const runtimeErrors = [];

  page.on('pageerror', (err) => {
    runtimeErrors.push(err.toString());
  });

  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error') {
      if (
        text.includes('TypeError') ||
        text.includes('ReferenceError') ||
        text.includes('Uncaught') ||
        text.includes('React') ||
        text.includes('Invariant Violation')
      ) {
        runtimeErrors.push(text);
      }
    }
  });

  // 启用请求拦截：在可控 fixture/mock 下制造 null 量比与未确认收盘环境
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    // 拦截收盘扫描状态：返回收盘扫描未完结，确保前端无法判定收盘到达，产生 vr: null
    if (url.includes('/api/engine/status')) {
      req.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          running: false,
          lastRun: null,
          closeScanDate: null,
          dailyBarsSaved: false,
        }),
      });
      return;
    }
    // 拦截分钟分时请求：返回空数组，确保盘中无分钟量比，最终形成两种量比均为 null 的受控缺项环境
    if (url.includes('/api/market/timeline') || url.includes('/api/market/intraday')) {
      req.respond({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      });
      return;
    }
    req.continue();
  });

  try {
    console.log('1. 正在访问 /stock/159242（加载受控 null 量比缺项 fixture）...');
    await page.goto(`${APP_URL}/stock/159242`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.detail-title', { timeout: 15000 });
    await delay(1200);

    console.log('2. 点击「AI量化分析」按钮打开诊断抽屉...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const diagBtn = btns.find((b) => b.innerText.includes('AI量化') || b.innerText.includes('量化分析'));
      if (diagBtn) diagBtn.click();
    });

    await page.waitForSelector('.ant-drawer-body', { timeout: 10000 });
    await delay(1500);

    console.log('3. 点击切换到「诊断提问」Tab...');
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.ant-tabs-tab'));
      const tab = tabs.find((t) => t.innerText.includes('诊断提问'));
      if (!tab) throw new Error('未找到「诊断提问」Tab');
      tab.click();
    });
    await delay(1000);

    // 4. 验证默认规则引擎诊断结论中权威中文标签与假结论清理 (AC003 & I001)
    console.log('4. 校验规则引擎诊断结论中权威中文标签与假结论清理 (AC003 & I001)...');
    const bodyText = await page.evaluate(() => {
      const body = document.querySelector('.ant-drawer-body');
      return body ? body.innerText : '';
    });

    if (!bodyText.includes('量化规则引擎确定性诊断')) {
      throw new Error('未找到量化规则引擎确定性诊断结论区块');
    }

    // 检查绝不能包含假结论
    if (bodyText.includes('处于常态震荡区间，量价结构中性')) {
      throw new Error('发现违规假结论: "处于常态震荡区间，量价结构中性"');
    }
    if (bodyText.includes('健康同步共振')) {
      throw new Error('发现违规假结论: "健康同步共振"（未定型或缺项阶段不得出现健康型共振结论）');
    }
    if (bodyText.includes('与所属板块保持健康同步共振')) {
      throw new Error('发现违规假结论: "与所属板块保持健康同步共振"');
    }
    console.log('   ✓ 规则引擎诊断正常，未包含任何假中性/常态震荡/盲目健康假结论');

    // 5. 在受控 null 量比下提交自定义提问 (AC002 & AC004 & I002)
    console.log('5. 在受控 null 量比下提交自定义提问「现在量价健康吗」...');
    await page.waitForSelector('.ant-drawer-body input', { timeout: 5000 });
    await page.focus('.ant-drawer-body input');
    await page.keyboard.type('现在量价健康吗');
    await delay(300);

    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-drawer-body button'));
      const submitBtn = btns.find((b) => b.innerText.includes('提问诊断'));
      if (!submitBtn) throw new Error('未找到「提问诊断」提交按钮');
      submitBtn.click();
    });
    await delay(1000);

    // 6. 定位特定的自定义提问卡片并断言缺项短语 (I002)
    console.log('6. 定位同一个自定义提问卡片，严格断言「数据不足，无法判断量价健康度」...');
    const cardTextBefore = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.ant-drawer-body .ant-card'));
      const targetCard = cards.find((c) => c.innerText.includes('现在量价健康吗'));
      return targetCard ? targetCard.innerText : null;
    });

    if (!cardTextBefore) {
      throw new Error('未找到包含「现在量价健康吗」的问题卡片');
    }

    if (!cardTextBefore.includes('数据不足，无法判断量价健康度')) {
      throw new Error(`量比为 null 时未输出缺项短语！实际卡片内容: ${cardTextBefore}`);
    }
    if (cardTextBefore.includes('量价表现常态中性')) {
      throw new Error('自定义提问中发现违规假结论: "量价表现常态中性"');
    }
    if (cardTextBefore.includes('常态震荡区间')) {
      throw new Error('自定义提问中发现违规假结论: "常态震荡区间"');
    }
    console.log('   ✓ 自定义提问卡片精准输出「数据不足，无法判断量价健康度」，彻底清除假中性');

    // 7. 在该特定的同一个自定义提问卡片内触发「获取大模型 AI 深度研判」
    console.log('7. 在该特定的卡片内触发「获取大模型 AI 深度研判」验证调用链...');
    await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.ant-drawer-body .ant-card'));
      const targetCard = cards.find((c) => c.innerText.includes('现在量价健康吗'));
      if (!targetCard) throw new Error('未找到目标卡片');
      const aiBtn = Array.from(targetCard.querySelectorAll('button')).find(
        (b) => b.innerText.includes('大模型') || b.innerText.includes('AI 深度研判')
      );
      if (!aiBtn) throw new Error('目标卡片内未找到「获取大模型 AI 深度研判」按钮');
      aiBtn.click();
    });

    let aiFeedbackReceived = false;
    const aiStartTime = Date.now();
    while (Date.now() - aiStartTime < 6000) {
      await delay(500);
      const text = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('.ant-drawer-body .ant-card'));
        const targetCard = cards.find((c) => c.innerText.includes('现在量价健康吗'));
        return targetCard ? targetCard.innerText : '';
      });

      if (
        text.includes('未配置大模型 API Key') ||
        text.includes('大模型 AI 深度语义研判') ||
        text.includes('AI 研判响应异常')
      ) {
        aiFeedbackReceived = true;
        console.log('   ✓ 该目标卡片内成功收到大模型交互响应（呈现研判或降级提示）');
        break;
      }
    }
    if (!aiFeedbackReceived) {
      throw new Error('大模型交互超时，未在 6 秒内呈现任何研判内容或降级提示');
    }

    // 8. 测试快照刷新与同一个卡片的旧答案隔离 (AC001 & I002)
    console.log('8. 点击右上角「刷新诊断」按钮测试快照刷新与旧答案严格隔离 (AC001 & I002)...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const refreshBtn = btns.find((b) => b.innerText.includes('刷新诊断'));
      if (!refreshBtn) throw new Error('未找到「刷新诊断」按钮');
      refreshBtn.click();
    });

    console.log('   等待刷新完成...');
    await delay(3000);

    // 9. 重新检查这一个特定的自定义提问卡片
    console.log('9. 重新定位同一个自定义提问卡片，严格断言旧 AI 答案消失且按钮恢复...');
    const targetCardState = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.ant-drawer-body .ant-card'));
      const targetCard = cards.find((c) => c.innerText.includes('现在量价健康吗'));
      if (!targetCard) return { found: false };

      const cardText = targetCard.innerText;
      const hasAiAnswer = cardText.includes('大模型 AI 深度语义研判') || cardText.includes('未配置大模型 API Key');
      const aiBtn = Array.from(targetCard.querySelectorAll('button')).find(
        (b) => b.innerText.includes('大模型') || b.innerText.includes('AI 深度研判')
      );
      const hasAiBtn = !!aiBtn;
      const hasLackPhrase = cardText.includes('数据不足，无法判断量价健康度');
      const hasFakeNeutral = cardText.includes('量价表现常态中性');

      return {
        found: true,
        hasAiAnswer,
        hasAiBtn,
        hasLackPhrase,
        hasFakeNeutral,
        cardText,
      };
    });

    if (!targetCardState.found) {
      throw new Error('刷新后自定义提问丢失，未能在新快照中保留！');
    }
    console.log('   ✓ 刷新后自定义提问成功保留');

    if (targetCardState.hasAiAnswer) {
      throw new Error('刷新后旧答案未被隔离！目标卡片内依然存在旧 AI 答案或旧错误提示！');
    }
    console.log('   ✓ 刷新后该卡片内旧 AI 答案已彻底消失（严格按 snapshotId + questionId 隔离生效）');

    if (!targetCardState.hasAiBtn) {
      throw new Error('刷新后目标卡片内未能重新呈现「获取大模型 AI 深度研判」按钮！');
    }
    console.log('   ✓ 刷新后该卡片内「获取大模型 AI 深度研判」按钮恢复可用');

    if (!targetCardState.hasLackPhrase || targetCardState.hasFakeNeutral) {
      throw new Error(`刷新后目标卡片的规则解答未正确保持缺项含义！cardText: ${targetCardState.cardText}`);
    }
    console.log('   ✓ 刷新后该卡片内规则解答重新计算并严格保持「数据不足，无法判断量价健康度」');

    // 10. 运行时控制台报错审计
    console.log('10. 审计页面运行时错误...');
    if (runtimeErrors.length > 0) {
      throw new Error(`检测到页面运行时致命错误: ${runtimeErrors.join('; ')}`);
    }
    console.log('   ✓ 页面运行时致命错误为 0');

    console.log('\n====================================================');
    console.log('🎉 节点 T001 真实浏览器端到端验收全部 PASS！');
    console.log('====================================================\n');
  } finally {
    await browser.close();
  }
}

runBrowserVerification().catch((err) => {
  console.error('\n❌ 浏览器验收失败:', err);
  process.exit(1);
});
