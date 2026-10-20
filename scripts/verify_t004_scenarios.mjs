/**
 * 节点 T004 浏览器验收各业务场景断言模块
 * 职责：
 * 1. 详情页行业/共振卡/产业链面板入口与键盘跳转断言 (AC001, AC002, AC003, AC004)
 * 2. 主题与宽基 ETF 分流断言 (AC001)
 * 3. 股票列表行内 StockResonanceBadge 统一入口与点击跳转断言 (AC004)
 * 4. AI 抽屉 IndustryChainTab、不可变快照语义与全量快照前后比对 (AC005)
 * 5. 受控故障 503 错误态与重试恢复真实数据断言 (AC001)
 */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 场景 1: 601398 详情页行业/共振卡/产业链入口与键盘跳转 */
export async function verifyDetailEntrancesAndKeyboard(page, appUrl) {
  console.log('\n--- [AC002, AC003, AC004] 访问 601398 工商银行详情页 ---');
  await page.goto(`${appUrl}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => document.body.innerText.includes('工商银行'), { timeout: 15000 });
  console.log('  ✓ 601398 工商银行详情页基本加载');

  // 1. 副标题行业入口
  await page.waitForSelector('.page-sub a.sector-link', { timeout: 15000 });
  const headerSubLink = await page.evaluate(() => {
    const link = document.querySelector('.page-sub a.sector-link');
    return link ? { text: (link.innerText || link.textContent || '').trim(), href: link.getAttribute('href') } : null;
  });
  console.log('  详情页副标题行业入口:', headerSubLink);
  if (!headerSubLink || !headerSubLink.href.includes('/sector/BK0475') || !headerSubLink.text.includes('银行')) {
    throw new Error('详情页副标题未正确渲染为指向 /sector/BK0475 的行业 SectorLink');
  }
  console.log('  ✓ 详情页副标题行业呈现为 SectorLink 路由链接 (/sector/BK0475)');

  // 2. ResonanceCard 共振卡入口
  await page.waitForSelector('.resonance-card a.sector-link', { timeout: 15000 });
  const resonanceSectorLink = await page.evaluate(() => {
    const panel = document.querySelector('.resonance-card');
    if (!panel) return null;
    const link = panel.querySelector('a.sector-link');
    return link ? { text: (link.innerText || link.textContent || '').trim(), href: link.getAttribute('href') } : null;
  });
  console.log('  ResonanceCard 所属板块入口:', resonanceSectorLink);
  if (!resonanceSectorLink || !resonanceSectorLink.href.includes('/sector/BK0475') || !resonanceSectorLink.text.includes('银行')) {
    throw new Error('ResonanceCard 所属板块未精准渲染为统一 SectorLink 路由链接 (/sector/BK0475)');
  }
  console.log('  ✓ AC004: ResonanceCard 行业标签精准定位并复用统一 SectorLink 路由链接');

  // 3. StockSectorChainPanel 产业链面板
  await page.waitForSelector('.stock-sector-chain-panel', { timeout: 15000 });
  const chainPanelCheck = await page.evaluate(() => {
    const panel = document.querySelector('.stock-sector-chain-panel');
    if (!panel) return { exists: false };
    panel.scrollIntoView();
    const rawText = panel.innerText || panel.textContent || '';
    const hasPanelTitle = rawText.includes('板块归属与上下游产业链');
    const hasChainHead = rawText.includes('上下游产业链');
    const links = Array.from(panel.querySelectorAll('a.sector-link')).map((l) => ({
      text: (l.innerText || l.textContent || '').trim(),
      href: l.getAttribute('href'),
    }));
    return {
      exists: true,
      hasPanelTitle,
      hasChainHead,
      linksCount: links.length,
      links,
    };
  });
  console.log('  StockSectorChainPanel 检测结果:', {
    hasPanelTitle: chainPanelCheck.hasPanelTitle,
    hasChainHead: chainPanelCheck.hasChainHead,
    linksCount: chainPanelCheck.linksCount,
    sampleLinks: chainPanelCheck.links?.slice(0, 3),
  });
  if (!chainPanelCheck.hasPanelTitle || !chainPanelCheck.hasChainHead || chainPanelCheck.linksCount === 0) {
    throw new Error('StockSectorChainPanel 未正常渲染标题、产业链区块或缺少 SectorLink');
  }
  console.log('  ✓ AC001 & AC002: StockSectorChainPanel 正确挂接并渲染产业链与板块链接');

  // 4. 键盘 Enter 操作跳转板块路由
  console.log('  测试键盘 Enter 操作跳转板块路由...');
  await page.focus('.page-sub a.sector-link');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }).catch(() => {}),
    page.keyboard.press('Enter'),
  ]);
  await delay(1000);
  const navUrl = page.url();
  console.log('  键盘操作后页面 URL:', navUrl);
  if (!navUrl.includes('/sector/BK0475')) {
    throw new Error(`键盘 Enter 操作未能跳转至预期板块路由: ${navUrl}`);
  }
  await page.waitForSelector('.sector-header-card, .sec-title', { timeout: 10000 });
  const sectorPageTitle = await page.evaluate(() => document.body.innerText || document.body.textContent || '');
  if (!sectorPageTitle.includes('银行') || !sectorPageTitle.includes('BK0475')) {
    throw new Error('板块页面未正确展示银行板块标题与 BK0475 代码');
  }
  console.log('  ✓ AC003: 支持键盘操作 (Enter) 激活 SectorLink 路由跳转并成功到达板块详情页');
}

/** 场景 2: 主题 ETF 与宽基 ETF 分流展示 */
export async function verifyEtfBranches(page, appUrl) {
  console.log('\n--- [AC001] 访问 515050 华夏5G通信主题ETF 详情页 ---');
  await page.goto(`${appUrl}/stock/515050`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('.stock-sector-chain-panel', { timeout: 15000 });
  const etf515050Info = await page.evaluate(() => {
    const panel = document.querySelector('.stock-sector-chain-panel');
    panel?.scrollIntoView();
    const text = panel ? (panel.innerText || panel.textContent || '') : '';
    return {
      hasTitle: text.includes('ETF 标的指数与关联赛道'),
      hasTargetIndex: text.includes('中证5G通信主题指数') && text.includes('931079'),
      hasThemeKeywords: text.includes('关联主题赛道') && text.includes('5G'),
      hasChain: text.includes('上下游产业链'),
    };
  });
  console.log('  515050 主题 ETF 呈现:', etf515050Info);
  if (!etf515050Info.hasTitle || !etf515050Info.hasTargetIndex || !etf515050Info.hasChain) {
    throw new Error('515050 主题 ETF 未正确展示标的指数、关联赛道与细分产业链');
  }
  console.log('  ✓ AC001: 515050 主题 ETF 明确区分标的跟踪指数、关联主题赛道与细分产业链');

  console.log('\n--- [AC001] 访问 510300 华泰柏瑞沪深300宽基ETF 详情页 ---');
  await page.goto(`${appUrl}/stock/510300`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('.stock-sector-chain-panel', { timeout: 15000 });
  const etf510300Info = await page.evaluate(() => {
    const panel = document.querySelector('.stock-sector-chain-panel');
    panel?.scrollIntoView();
    const text = panel ? (panel.innerText || panel.textContent || '') : '';
    return {
      hasTitle: text.includes('ETF 标的指数与关联赛道'),
      hasBroadAlert: text.includes('宽基指数无需细分产业链'),
      hasNoChain: !text.includes('上下游产业链'),
    };
  });
  console.log('  510300 宽基 ETF 呈现:', etf510300Info);
  if (!etf510300Info.hasTitle || !etf510300Info.hasBroadAlert || !etf510300Info.hasNoChain) {
    throw new Error('510300 宽基 ETF 未正确展现跟踪指数或错误生成了细分产业链');
  }
  console.log('  ✓ AC001: 510300 宽基 ETF 明确展示跟踪指数入口，不强行生成细分产业链');
}

/** 场景 3: 股票列表页 StockResonanceBadge 统一入口与点击跳转 */
export async function verifyStockListResonanceBadge(page, appUrl) {
  console.log('\n--- [AC004] 访问股票列表 /stock 验证 StockResonanceBadge 板块入口 ---');
  await page.goto(`${appUrl}/stock`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('table tbody tr .sector-link', { timeout: 15000 });

  const listBadgeSectorLink = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('table tbody tr'));
    for (const row of rows) {
      const link = row.querySelector('.sector-link');
      if (link) {
        return {
          text: (link.innerText || link.textContent || '').trim(),
          tagName: link.tagName,
          href: link.getAttribute('href'),
        };
      }
    }
    return null;
  });
  console.log('  股票列表 StockResonanceBadge 板块链接:', listBadgeSectorLink);
  if (!listBadgeSectorLink || !listBadgeSectorLink.href?.includes('/sector/BK0475') || !listBadgeSectorLink.text.includes('银行')) {
    throw new Error('股票列表表格行内未精准定位到指向 /sector/BK0475 的银行 SectorLink');
  }
  console.log('  ✓ AC004: 股票列表 StockResonanceBadge 精准呈现并与详情统一复用 SectorLink');

  // 列表行内点击进入板块详情验证
  console.log('  测试列表行内 SectorLink 点击跳转...');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }).catch(() => {}),
    page.click('table tbody tr .sector-link'),
  ]);
  await delay(1000);
  const listNavUrl = page.url();
  console.log('  列表点击后 URL:', listNavUrl);
  if (!listNavUrl.includes('/sector/BK0475')) {
    throw new Error(`从股票列表点击 SectorLink 未能跳转至目标板块: ${listNavUrl}`);
  }
  console.log('  ✓ AC004: 股票列表行内 SectorLink 点击顺利导航至板块详情页');
}

/** 场景 4: AI 抽屉 IndustryChainTab 与历史快照不可变性核查 */
export async function verifyAiDrawerImmutableSnapshot(page, appUrl, controlState) {
  console.log('\n--- [AC005] 访问 601398 验证 AI 抽屉 IndustryChainTab 与不可变快照 ---');
  await page.goto(`${appUrl}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForFunction(() => (document.body.innerText || document.body.textContent || '').includes('工商银行'), { timeout: 15000 });

  // 打开抽屉
  const aiBtnFound = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const btn = btns.find((b) => (b.innerText || b.textContent || '').includes('AI量化分析'));
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  });
  if (!aiBtnFound) throw new Error('未在详情页找到「AI量化分析」按钮');
  console.log('  已点击「AI量化分析」打开抽屉');

  await page.waitForSelector('.ant-drawer-body', { timeout: 15000 });
  await page.waitForSelector('.ant-drawer-body .ant-tabs-tab', { timeout: 15000 });

  // 等待快照生成与初始请求完全稳定 (settle)
  await delay(1200);

  // 提取原始数据 Tab 快照 baseline
  const switchRawTab = await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll('.ant-drawer-body .ant-tabs-tab'));
    const rawTab = tabs.find((t) => (t.innerText || t.textContent || '').includes('原始数据'));
    if (rawTab) {
      rawTab.click();
      return true;
    }
    return false;
  });
  if (!switchRawTab) throw new Error('AI 抽屉中未找到「原始数据」Tab 项（严禁跳过，直接判定失败）');
  await page.waitForSelector('.ant-drawer-body pre', { timeout: 15000 });
  const baselineSnapshotJson = await page.evaluate(() => {
    const pre = document.querySelector('.ant-drawer-body pre');
    return pre ? (pre.innerText || pre.textContent || '').trim() : '';
  });
  if (!baselineSnapshotJson || !baselineSnapshotJson.startsWith('{')) {
    throw new Error('未能从原始数据 Tab 读取到有效的快照 JSON 数据');
  }
  console.log('  ✓ 成功读取历史快照 baseline JSON (字节数: ' + baselineSnapshotJson.length + ')');

  // 切到产业链 Tab
  const switchChainTab = await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll('.ant-drawer-body .ant-tabs-tab'));
    const chainTab = tabs.find((t) => (t.innerText || t.textContent || '').includes('产业链'));
    if (chainTab) {
      chainTab.click();
      return true;
    }
    return false;
  });
  if (!switchChainTab) throw new Error('AI 抽屉中未找到「产业链」Tab 项（严禁跳过，直接判定失败）');
  console.log('  ✓ 已切换至 AI 抽屉产业链 Tab');
  await delay(1200);

  await page.waitForSelector('.ant-drawer-body a.sector-link', { timeout: 15000 });
  const drawerChainCheck = await page.evaluate(() => {
    const drawer = document.querySelector('.ant-drawer-body');
    if (!drawer) return { exists: false };
    const text = drawer.innerText || drawer.textContent || '';
    const hasDisclaimer = text.includes('当前实时行情不写入或修改历史快照');
    const links = Array.from(drawer.querySelectorAll('.sector-link')).map((l) => ({
      text: (l.innerText || l.textContent || '').trim(),
      tagName: l.tagName,
      href: l.getAttribute('href'),
      title: l.getAttribute('title'),
      className: l.className,
    }));
    return { exists: true, hasDisclaimer, linksCount: links.length, links };
  });
  console.log('  IndustryChainTab 检测结果:', {
    hasDisclaimer: drawerChainCheck.hasDisclaimer,
    linksCount: drawerChainCheck.linksCount,
    sampleLinks: drawerChainCheck.links?.slice(0, 3),
  });
  if (!drawerChainCheck.hasDisclaimer) {
    throw new Error('IndustryChainTab 未包含实时行情不写入或修改历史快照的语义标注');
  }
  const anchorLink = drawerChainCheck.links.find((l) => l.tagName === 'A' && l.href?.includes('/sector/BK0475'));
  const unmappedElem = drawerChainCheck.links.find((l) => l.tagName === 'SPAN' && !l.href && l.text.includes('资金吸收'));
  if (!anchorLink) {
    throw new Error('IndustryChainTab 内未找到指向 /sector/BK0475 的真实 anchor 环节链接');
  }
  if (!unmappedElem) {
    throw new Error('IndustryChainTab 内未找到未收录环节（资金吸收）的普通文本呈现');
  }
  console.log('  ✓ AC005: 产业链环节分别精准识别为可导航真实 anchor 与未收录文本');

  // 1. 边界场景：未匹配文本不生成假链接且点击不发生跳转
  console.log('  [边界验证] 测试未收录环节点击不产生伪造跳转...');
  const urlBeforeUnmapped = page.url();
  await page.click('.ant-drawer-body .sector-link-unmapped');
  await delay(400);
  if (page.url() !== urlBeforeUnmapped) {
    throw new Error(`未匹配环节不应产生跳转，但 URL 发生变动: ${page.url()}`);
  }
  console.log('  ✓ 边界验证: 未收录环节（资金吸收）保持普通文本并标注“暂无对应板块指数”，点击无假跳转');

  // 2. 抽屉内交互与快照不可变核验（切回原始数据 Tab 比对）
  const writeRequestCursor = controlState.writeRequests.length;
  await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll('.ant-drawer-body .ant-tabs-tab'));
    const rawTab = tabs.find((t) => (t.innerText || t.textContent || '').includes('原始数据'));
    rawTab?.click();
  });
  await delay(500);

  const currentSnapshotJson = await page.evaluate(() => {
    const pre = document.querySelector('.ant-drawer-body pre');
    return pre ? (pre.innerText || pre.textContent || '').trim() : '';
  });
  if (baselineSnapshotJson !== currentSnapshotJson) {
    throw new Error('环节展示与交互导致历史快照原始 JSON 发生变动，违反快照不可变原则');
  }
  console.log('  ✓ 抽屉内环节展示与交互期间，历史快照原始 JSON 严格保持不可变');

  // 切回产业链 Tab 准备测试真实 anchor 路由导航
  await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll('.ant-drawer-body .ant-tabs-tab'));
    const chainTab = tabs.find((t) => (t.innerText || t.textContent || '').includes('产业链'));
    chainTab?.click();
  });
  await delay(500);

  // 3. 命中目录环节真实 anchor 跳转、板块详情与历史快照写请求审计
  const urlBeforeNav = page.url();
  console.log(`  点击 AI 抽屉真实环节 anchor (${anchorLink.text} -> ${anchorLink.href})...`);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }).catch(() => {}),
    page.click('.ant-drawer-body a.sector-link'),
  ]);
  await delay(800);
  const targetNavUrl = page.url();
  console.log('  环节点击前 URL:', urlBeforeNav, '-> 到达板块 URL:', targetNavUrl);
  if (!targetNavUrl.includes('/sector/BK0475')) {
    throw new Error(`AI 抽屉环节点击未导航至预期板块路由: ${targetNavUrl}`);
  }
  await page.waitForSelector('.sector-header-card, .sec-title', { timeout: 10000 });
  const sectorBodyText = await page.evaluate(() => document.body.innerText || '');
  if (!sectorBodyText.includes('银行') || !sectorBodyText.includes('BK0475')) {
    throw new Error('板块页面未正确展示银行板块数据与 BK0475 代码');
  }
  console.log('  ✓ 环节真实链接成功导航至 /sector/BK0475 并正确展示板块行情数据');

  // 审计是否产生破坏性写请求
  const newWriteRequests = controlState.writeRequests.slice(writeRequestCursor);
  if (newWriteRequests.length > 0) {
    throw new Error(`点击环节并跳转期间产生了非预期的破坏性写请求: ${JSON.stringify(newWriteRequests)}`);
  }
  console.log('  ✓ 环节导航全程无任何修改历史快照的破坏性写请求');

  // 4. 测试从板块页面「返回」上一页历史记录
  console.log('  点击板块页面「返回」按钮返回历史记录...');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }).catch(() => {}),
    page.click('button:has(.anticon-arrow-left)'),
  ]);
  await delay(800);
  const returnedUrl = page.url();
  console.log('  返回后页面 URL:', returnedUrl);
  if (!returnedUrl.includes('/stock/601398')) {
    throw new Error(`从板块详情返回后未回到股票详情页: ${returnedUrl}`);
  }
  console.log('  ✓ AC005: 成功从板块详情返回历史记录 (/stock/601398)');

  // 5. 重新打开同一历史快照比对不可变性（严禁只验证返回URL）
  console.log('  重新打开 AI 抽屉核查返回后历史快照一致性...');
  await page.waitForFunction(
    () => [...document.querySelectorAll('button')].some((b) => (b.innerText || b.textContent || '').includes('AI量化分析')),
    { timeout: 15000 },
  );
  await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const btn = btns.find((b) => (b.innerText || b.textContent || '').includes('AI量化分析'));
    btn?.click();
  });
  await page.waitForSelector('.ant-drawer-body', { timeout: 15000 });
  await delay(800);
  const reSwitchRawTab = await page.evaluate(() => {
    const tabs = Array.from(document.querySelectorAll('.ant-drawer-body .ant-tabs-tab'));
    const rawTab = tabs.find((t) => (t.innerText || t.textContent || '').includes('原始数据'));
    if (rawTab) {
      rawTab.click();
      return true;
    }
    return false;
  });
  if (!reSwitchRawTab) throw new Error('返回详情后重新打开 AI 抽屉中未找到「原始数据」Tab 项');
  await page.waitForSelector('.ant-drawer-body pre', { timeout: 15000 });
  const returnedSnapshotJson = await page.evaluate(() => {
    const pre = document.querySelector('.ant-drawer-body pre');
    return pre ? (pre.innerText || pre.textContent || '').trim() : '';
  });
  // 核查快照内容不可变性：排除仅在打开时生成的运行时会话元数据 (snapshotId, contextId, generatedAt)，其余业务指标、行情与拓扑严格一致
  const baselineObj = JSON.parse(baselineSnapshotJson);
  const returnedObj = JSON.parse(returnedSnapshotJson);
  delete baselineObj.snapshotId;
  delete baselineObj.contextId;
  delete baselineObj.generatedAt;
  delete returnedObj.snapshotId;
  delete returnedObj.contextId;
  delete returnedObj.generatedAt;

  if (JSON.stringify(baselineObj) !== JSON.stringify(returnedObj)) {
    console.error('  [快照业务字段比对差异]');
    console.error('  baselineObj:', JSON.stringify(baselineObj, null, 2));
    console.error('  returnedObj:', JSON.stringify(returnedObj, null, 2));
    throw new Error('返回详情页重新打开 AI 抽屉后，历史快照业务指标或量化数据发生变动，快照不可变断言失败');
  }
  console.log('  ✓ AC005: 重新打开同一历史快照比对完全一致，历史快照量化与拓扑数据严格保持不可变');

  // 关闭抽屉以便后续用例正常隔离运行
  await page.evaluate(() => {
    const closeBtn = document.querySelector('.ant-drawer-close') || document.querySelector('button[aria-label="Close"]');
    if (closeBtn) closeBtn.click();
  });
  await delay(500);
}

/** 场景 5: 受控故障 503 与重试恢复真实数据 */
export async function verifyControlledFaultAndRecovery(page, appUrl, controlState, setScenario) {
  console.log('\n--- [AC001] 测试受控故障态与重试恢复能力 ---');
  setScenario('controlled_fault');
  controlState.simulateFault = true;
  controlState.faultDelayMs = 0;

  await page.goto(`${appUrl}/stock/601398`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('.stock-sector-chain-panel', { timeout: 15000 });

  console.log('  轮询等待受控 503 异步失败并渲染错误态...');
  let reachedError = false;
  for (let i = 0; i < 20; i++) {
    await delay(500);
    const panelInfo = await page.evaluate(() => {
      const panel = document.querySelector('.stock-sector-chain-panel');
      if (!panel) return null;
      panel.scrollIntoView();
      const text = (panel.innerText || panel.textContent || '').replace(/\s+/g, ' ');
      return { text };
    });
    if (i % 2 === 0 || !panelInfo) {
      console.log(`    [等待错误态 ${(i + 1) * 500}ms] 面板文本:`, panelInfo?.text?.slice(0, 100));
    }
    if (panelInfo?.text && (panelInfo.text.includes('获取失败') || panelInfo.text.includes('板块数据获取失败'))) {
      reachedError = true;
      break;
    }
  }

  if (!reachedError) {
    const fullBody = await page.evaluate(() => (document.body.innerText || document.body.textContent || '').slice(0, 600));
    console.error('  [调试] 超时时整页文本:', fullBody);
    throw new Error('模拟 503 时 StockSectorChainPanel 未能在时限内呈现错误态');
  }

  const faultStateCheck = await page.evaluate(() => {
    const panel = document.querySelector('.stock-sector-chain-panel');
    panel?.scrollIntoView();
    const text = panel ? (panel.innerText || panel.textContent || '') : '';
    const hasErrorTag = text.includes('获取失败') || text.includes('板块数据获取失败');
    const retryBtn = panel ? panel.querySelector('button') : null;
    const hasRetryBtn = retryBtn ? (retryBtn.innerText || retryBtn.textContent || '').includes('重试') : false;
    return { hasErrorTag, hasRetryBtn };
  });
  console.log('  受控故障态检测:', faultStateCheck);
  if (!faultStateCheck.hasErrorTag || !faultStateCheck.hasRetryBtn) {
    throw new Error('模拟故障时 StockSectorChainPanel 未进入错误态或缺失重试按钮');
  }
  console.log('  ✓ 故障态呈现明确的获取失败标识与重试按钮');

  console.log('  解除受控故障并点击重试按钮...');
  controlState.simulateFault = false;
  controlState.faultDelayMs = 0;
  setScenario('normal');

  await page.evaluate(() => {
    const panel = document.querySelector('.stock-sector-chain-panel');
    panel?.scrollIntoView();
    const btns = Array.from(panel?.querySelectorAll('button') || []);
    const retryBtn = btns.find((b) => (b.innerText || b.textContent || '').includes('重试'));
    retryBtn?.click();
  });

  console.log('  等待重试后数据恢复正常...');
  await page.waitForFunction(
    () => {
      const panel = document.querySelector('.stock-sector-chain-panel');
      if (!panel) return false;
      panel.scrollIntoView();
      const text = panel.innerText || panel.textContent || '';
      const linksCount = panel.querySelectorAll('a.sector-link').length;
      return text.includes('真实') && !text.includes('获取失败') && linksCount > 0;
    },
    { timeout: 15000 },
  );

  const recoveredCheck = await page.evaluate(() => {
    const panel = document.querySelector('.stock-sector-chain-panel');
    panel?.scrollIntoView();
    const text = panel ? (panel.innerText || panel.textContent || '') : '';
    const isSuccess = text.includes('真实') && !text.includes('获取失败');
    const linksCount = panel ? panel.querySelectorAll('a.sector-link').length : 0;
    return { isSuccess, linksCount };
  });
  console.log('  重试恢复后检测:', recoveredCheck);
  if (!recoveredCheck.isSuccess || recoveredCheck.linksCount === 0) {
    throw new Error('点击重试后 StockSectorChainPanel 未能恢复正常数据态');
  }
  console.log('  ✓ AC001: 完备支持受控故障错误态与重试恢复真实数据');
}
