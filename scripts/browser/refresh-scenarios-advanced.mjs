/**
 * T002 浏览器受控验收高阶并发与审计场景模块（场景 5～9）
 * 涵盖：刷新接口网络异常精确归因审计、连续并发点击防重复与请求计数断言、换股隔离、关闭抽屉生命周期安全及全量审计反证
 */

import assert from 'node:assert/strict';
import { quoteRows } from './questions-data.mjs';
import {
  assertClean,
  clickText,
  waitForRefreshButtonReady,
  openFixture,
} from './refresh-helpers.mjs';

// ----------------------------------------------------
// 场景 5：刷新接口网络异常与错误捕获（I003 精确归因审计）
// ----------------------------------------------------
export async function verifyNetworkError(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'network-error');
  try {
    // 网络层强制注入 500 异常
    audit.setForceDailyFailure(true);

    await clickText(page, '.ant-drawer-header button', '刷新诊断');

    // 核心硬门槛：捕获异常，按钮脱离 loading
    await waitForRefreshButtonReady(page);

    // 抽屉呈现错误重试面板
    await page.waitForFunction(() => {
      const body = document.querySelector('.ant-drawer-body');
      return body && (body.textContent.includes('网络故障') || body.textContent.includes('刷新诊断失败') || body.textContent.includes('量化分析加载异常'));
    });

    // 恢复网络并点击重试
    audit.setForceDailyFailure(false);
    await clickText(page, '.ant-drawer-header button', '刷新诊断');
    await waitForRefreshButtonReady(page);

    // 精确归因审计：仅明确注入的 500 资源日志允许被归因，pageerror 一律不得豁免，无关 URL 资源错误一律拒绝
    const injectedUrls = audit.getInjectedErrorUrls();
    assert.ok(injectedUrls.length >= 1, '必须记录有注入错误的接口 URL');

    const unexpectedErrors = audit.errors.filter(
      (e) => !(e.kind === 'console' && injectedUrls.some((u) => (e.text.includes(u) || (e.locationUrl && e.locationUrl.includes(u))) && (e.text.includes('500') || e.text.includes('Failed to load resource'))))
    );
    assert.deepEqual(unexpectedErrors, [], '除预期注入的500网络响应外，不得有任何未捕获异常');
    assert.deepEqual(audit.unexpected, [], '不得存在未声明的数据请求');

    // 反证校验：确认无关错误及 pageerror 绝对不能被放行
    const probeFilter = (e) => !(e.kind === 'console' && injectedUrls.some((u) => (e.text.includes(u) || (e.locationUrl && e.locationUrl.includes(u))) && (e.text.includes('500') || e.text.includes('Failed to load resource'))));
    const unrelatedConsole = { kind: 'console', text: 'Failed to load resource: UNRELATED_URL_500' };
    const unrelatedPageError = { kind: 'pageerror', text: 'Failed to load resource: RUNTIME_ERROR' };
    assert.equal(probeFilter(unrelatedConsole), true, '无关URL的资源错误必须被拦截保留为异常');
    assert.equal(probeFilter(unrelatedPageError), true, 'pageerror运行时异常必须被拦截保留为异常');

    report.scenarios.push({
      scenario: '5. 刷新接口抛错与错误捕获',
      status: 'PASS',
      recoveredAfterNetworkRestored: true,
      injectedErrorUrls: injectedUrls,
      unrelatedErrorsGuarded: true,
    });
  } finally {
    await page.close();
  }
}

// ----------------------------------------------------
// 场景 6：连续多次并发点击（I005 防重与确切请求数断言）
// ----------------------------------------------------
export async function verifyConcurrentClicks(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'concurrent-clicks');
  try {
    // 挂起日K请求以验证在途并发点击
    audit.suspendDailyRequests();

    // 触发首次点击发起在途刷新
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.ant-drawer-header button')].find((b) =>
        b.textContent.includes('刷新诊断')
      );
      if (btn) btn.click();
    });

    // 等待请求进入挂起队列，按钮进入 loading 态
    await page.waitForFunction(() =>
      document.querySelector('.ant-drawer-header .ant-btn-loading')
    );
    const suspendedInitial = audit.getSuspendedRequests();
    assert.equal(suspendedInitial.length, 1, '首次点击发起且仅发起 1 个在途日K请求');
    const firstReqId = suspendedInitial[0].id;

    // 在 loading 期间连续点击 2 次
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.ant-drawer-header button')].find((b) =>
        b.textContent.includes('刷新诊断')
      );
      if (btn) {
        btn.click();
        btn.click();
      }
    });

    // 等待事件处理循环
    await new Promise((r) => setTimeout(r, 200));

    // 核心硬门槛 1：断言连续点击期间在途队列不新增（Antd 按钮 loading 期间禁止重复发起，防止网络雪崩）
    const suspendedAfterClicks = audit.getSuspendedRequests();
    assert.equal(suspendedAfterClicks.length, 1, 'loading期间重复点击不得新增在途请求');
    assert.equal(suspendedAfterClicks[0].id, firstReqId, '在途请求依然严格为首次请求ID');

    // 精确释放首次在途请求
    const firstReleased = audit.releaseDailyRequestById(firstReqId, quoteRows);
    assert.ok(firstReleased, '首次请求成功释放');

    // 核心硬门槛 2：最终脱离 loading 并就绪
    await waitForRefreshButtonReady(page);

    // 切换到“原始数据”Tab检查首笔获胜快照内容
    await clickText(page, '[role=tab]', '原始数据');
    await page.waitForFunction(() => !!document.querySelector('.ant-drawer-body pre'));
    const snapshotFirst = await page.$eval('.ant-drawer-body pre', (p) => JSON.parse(p.textContent));
    assert.equal(snapshotFirst.targetId, '600519', '当前标的正确');
    assert.ok(snapshotFirst.snapshotId, '首笔快照ID有效');

    // 核心硬门槛 3：再次挂起并点击，断言确切发起第 2 笔请求
    audit.suspendDailyRequests();
    await clickText(page, '.ant-drawer-header button', '刷新诊断');

    await page.waitForFunction(() =>
      document.querySelector('.ant-drawer-header .ant-btn-loading')
    );

    const suspendedSecond = audit.getSuspendedRequests();
    assert.equal(suspendedSecond.length, 1, '再次点击确切发起 1 笔新请求');
    const secondReqId = suspendedSecond[0].id;
    assert.ok(secondReqId > firstReqId, '新请求ID必须严格大于首次请求ID');

    // 释放第 2 笔请求
    audit.releaseDailyRequestById(secondReqId, quoteRows);
    audit.releaseDailyRequests(quoteRows);

    await waitForRefreshButtonReady(page);

    assertClean(audit, '连续并发点击');
    report.scenarios.push({
      scenario: '6. 连续多次并发点击',
      status: 'PASS',
      concurrentGuarded: true,
      firstReqId,
      secondReqId,
      snapshotId: snapshotFirst.snapshotId,
    });
  } finally {
    await page.close();
  }
}

// ----------------------------------------------------
// 场景 7：刷新在途期间换股隔离（端到端复验 I001）
// ----------------------------------------------------
export async function verifySwitchStock(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'switch-stock');
  try {
    // 切换到原始数据Tab
    await clickText(page, '[role=tab]', '原始数据');
    await page.waitForFunction(() => {
      const p = document.querySelector('.ant-drawer-body pre');
      return p && JSON.parse(p.textContent).targetId === '600519';
    });

    // 网络层挂起日K请求
    audit.suspendDailyRequests();

    // 点击刷新诊断发起较慢的请求
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.ant-drawer-header button')].find((b) =>
        b.textContent.includes('刷新诊断')
      );
      if (btn) btn.click();
    });

    // 确认按钮已处于 loading 态
    await page.waitForFunction(() =>
      document.querySelector('.ant-drawer-header .ant-btn-loading')
    );

    // 确认 600519 的请求已在挂起队列中
    const suspendedInitial = audit.getSuspendedRequests();
    const oldReq = suspendedInitial.find((r) => r.symbol.includes('600519'));
    assert.ok(oldReq, '600519 的在途刷新请求必须在挂起队列中');

    // 在途期间用户快速换股到 000001
    await page.evaluate(() => {
      window.t002Fixture.setCode('000001');
    });

    // 轮询等待挂起队列中出现 000001 的请求
    let newReq = null;
    for (let i = 0; i < 30; i++) {
      const curSuspended = audit.getSuspendedRequests();
      newReq = curSuspended.find((r) => r.symbol.includes('000001'));
      if (newReq) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(newReq, '000001 的新日K请求必须进入挂起队列');

    // 此时挂起队列中同时存在 600519 (oldReq.id) 与 000001 (newReq.id)
    const queueBeforeRelease = audit.getSuspendedRequests();
    assert.ok(queueBeforeRelease.some((r) => r.id === oldReq.id), '旧 600519 请求仍在途');
    assert.ok(queueBeforeRelease.some((r) => r.id === newReq.id), '新 000001 请求在途');

    // 仅释放 000001 的请求为正常日K，使 000001 诊断完成
    const releasedNew = audit.releaseDailyRequestById(newReq.id, quoteRows);
    assert.ok(releasedNew, '成功精准释放 000001 的日K请求');
    await waitForRefreshButtonReady(page);

    await page.waitForFunction(() => {
      const p = document.querySelector('.ant-drawer-body pre');
      return p && JSON.parse(p.textContent).targetId === '000001';
    });

    const snapshotBeforeOldResponse = await page.$eval('.ant-drawer-body pre', (p) => JSON.parse(p.textContent));
    assert.equal(snapshotBeforeOldResponse.targetId, '000001', '000001 诊断完成');

    // 关键断言：断言旧 600519 请求在此期间依然在途未释放！
    const queueStillWaiting = audit.getSuspendedRequests();
    assert.ok(queueStillWaiting.some((r) => r.id === oldReq.id), '旧 600519 请求在 000001 完成后依然挂起在途');

    // 释放旧股票 600519 的慢响应，注入空日K及500错误导致其返回 failed
    const releasedOld = audit.releaseDailyRequestById(oldReq.id, [], true, 500);
    assert.ok(releasedOld, '成功精准释放 600519 迟到失败响应');
    await new Promise((resolve) => setTimeout(resolve, 500));

    // 强断言：新标的 000001 快照完好无损，未被旧错误覆盖！
    const bodyText = await page.$eval('.ant-drawer-body', (el) => el.innerText);
    assert.ok(!bodyText.includes('旧标的') && !bodyText.includes('未获取到有效日K') && !bodyText.includes('网络故障'), '旧标的失败绝不覆盖新股票');
    const snapshotAfter = await page.$eval('.ant-drawer-body pre', (p) => JSON.parse(p.textContent));
    assert.equal(snapshotAfter.targetId, '000001', '当前标的快照依然属于 000001');
    assert.equal(snapshotAfter.snapshotId, snapshotBeforeOldResponse.snapshotId, '快照ID保持一致未被冲掉');
    assert.equal(snapshotAfter.contextId, snapshotBeforeOldResponse.contextId, '上下文ID保持一致未被冲掉');

    // 按钮脱离 loading 且可再次操作
    await waitForRefreshButtonReady(page);

    assertClean(audit, '刷新在途换股隔离');
    report.scenarios.push({
      scenario: '7. 刷新在途换股隔离',
      status: 'PASS',
      targetIdPreserved: '000001',
      oldFailureOverwritten: false,
      oldReqId: oldReq.id,
      newReqId: newReq.id,
    });
  } finally {
    await page.close();
  }
}

// ----------------------------------------------------
// 场景 8：刷新在途期间关闭抽屉（端到端复验 I002）
// ----------------------------------------------------
export async function verifyDrawerClose(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'drawer-close');
  try {
    // 网络层挂起日K请求
    audit.suspendDailyRequests();

    // 点击刷新诊断
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.ant-drawer-header button')].find((b) =>
        b.textContent.includes('刷新诊断')
      );
      if (btn) btn.click();
    });

    // 确认按钮进入 loading 态且 Hook 忙碌
    await page.waitForFunction(() =>
      document.querySelector('.ant-drawer-header .ant-btn-loading')
    );
    const isCheckingBeforeClose = await page.evaluate(() => window.t002Fixture.getIsChecking());
    assert.equal(isCheckingBeforeClose, true, '发起手动刷新后 Hook isChecking 必须为 true');

    const suspendedClose1 = audit.getSuspendedRequests();
    assert.equal(suspendedClose1.length, 1, '挂起队列必须有 1 个旧请求');
    const oldReqId = suspendedClose1[0].id;

    // 在途期间关闭抽屉
    await page.evaluate(() => {
      window.t002Fixture.setOpen(false);
    });

    // 核心硬门槛 1：关闭抽屉后 Hook 忙碌状态必须立即解除为 false
    await page.waitForFunction(() => !window.t002Fixture.getIsChecking());
    const isCheckingAfterClose = await page.evaluate(() => window.t002Fixture.getIsChecking());
    assert.equal(isCheckingAfterClose, false, '关闭抽屉后 Hook isChecking 必须立即解除为 false');

    // 核心边界场景（I002边界验收）：保持旧请求挂起！重新打开抽屉，发起新刷新，先让新请求挂起，再释放旧响应！
    await page.evaluate(() => {
      window.t002Fixture.setOpen(true);
    });
    await waitForRefreshButtonReady(page);

    // 在抽屉重新打开后，再次点击刷新发起新请求
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.ant-drawer-header button')].find((b) =>
        b.textContent.includes('刷新诊断')
      );
      if (btn) btn.click();
    });

    // 等待新请求进入 loading 态且 Hook isChecking 变为 true
    await page.waitForFunction(() =>
      document.querySelector('.ant-drawer-header .ant-btn-loading') && window.t002Fixture.getIsChecking()
    );
    const isCheckingNewInFlight = await page.evaluate(() => window.t002Fixture.getIsChecking());
    assert.equal(isCheckingNewInFlight, true, '新请求发起后 Hook 必须处于忙碌状态');

    const suspendedClose2 = audit.getSuspendedRequests();
    assert.ok(suspendedClose2.length >= 2, '挂起队列此时必须同时包含旧请求与新请求');
    assert.ok(suspendedClose2.some((r) => r.id === oldReqId), '挂起队列必须包含旧请求');
    const newReqs = suspendedClose2.filter((r) => r.id !== oldReqId);
    assert.ok(newReqs.length >= 1, '新请求必须有独立请求ID');

    // 核心硬门槛 2：释放旧响应 oldReqId，新请求仍在途！
    const oldReleased = audit.releaseDailyRequestById(oldReqId, quoteRows);
    assert.ok(oldReleased, '旧请求成功释放');
    await new Promise((resolve) => setTimeout(resolve, 300));

    // 关键断言：旧响应释放后，旧 finally 绝不允许将新请求的忙碌状态提前解除！Hook 必须保持忙碌！按钮必须保持 loading！
    const isCheckingStillBusy = await page.evaluate(() => window.t002Fixture.getIsChecking());
    assert.equal(isCheckingStillBusy, true, '旧响应释放后，新请求仍在途中，Hook 必须保持 isChecking=true');
    const isButtonStillLoading = await page.evaluate(() =>
      !!document.querySelector('.ant-drawer-header .ant-btn-loading')
    );
    assert.equal(isButtonStillLoading, true, '旧响应释放后，新请求仍在途中，按钮必须保持 loading 态');

    // 核心硬门槛 3：释放新请求，新请求正常完成并解除忙碌
    for (const nr of newReqs) {
      audit.releaseDailyRequestById(nr.id, quoteRows);
    }
    audit.releaseDailyRequests(quoteRows);

    await waitForRefreshButtonReady(page);
    const isCheckingFinal = await page.evaluate(() => window.t002Fixture.getIsChecking());
    assert.equal(isCheckingFinal, false, '新请求完成后 Hook isChecking 顺利解除为 false');

    assertClean(audit, '刷新在途关闭抽屉');
    report.scenarios.push({
      scenario: '8. 刷新在途期间关闭抽屉生命周期安全',
      status: 'PASS',
      isCheckingClearedOnClose: true,
      newRequestBusyPreservedOnOldFinally: true,
      readyAfterReopen: true,
      oldReqId,
      newReqIds: newReqs.map((r) => r.id),
    });
  } finally {
    await page.close();
  }
}

// ----------------------------------------------------
// 场景 9：全量审计反证（意外错误与未知请求零容忍）
// ----------------------------------------------------
export async function verifyAuditGuards(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'drawer-close');
  try {
    await page.evaluate(() => {
      console.error('T002 控制台错误哨兵测试');
      setTimeout(() => {
        throw new Error('T002 运行时审计哨兵异常');
      }, 0);
      fetch('/api/__undeclared_probe_t002').catch(() => {});
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.ok(audit.errors.length >= 2, '必须捕获到预期的注入错误');
    assert.ok(audit.errors.some((e) => e.kind === 'console' && e.text.includes('Failed to load resource')));
    assert.ok(audit.errors.some((e) => e.kind === 'pageerror' && e.text.includes('T002 运行时审计哨兵')));
    assert.equal(audit.unexpected.length, 1, '必须捕获到未声明的数据探测请求');
    assert.equal(audit.unexpected[0].path, '/api/__undeclared_probe_t002');

    assert.throws(() => assertClean({ ...audit, errors: [] }), '未知请求必须阻止PASS');
    assert.throws(() => assertClean({ ...audit, unexpected: [] }), '控制台与运行时错误必须阻止PASS');

    report.scenarios.push({
      scenario: '9. 全量审计反证：意外错误与未知请求必须拒绝',
      status: 'PASS',
      expectedErrors: audit.errors,
      blockedRequests: audit.unexpected,
    });
  } finally {
    await page.close();
  }
}
