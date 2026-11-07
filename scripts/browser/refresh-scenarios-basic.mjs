/**
 * T002 浏览器受控验收基础场景模块（场景 1～4）
 * 涵盖：相同指纹复用与 contextId 隔离、变化指纹新数据 POST 保存、滞后日K丢弃与空日K错误恢复
 */

import assert from 'node:assert/strict';
import { quoteRows } from './questions-data.mjs';
import {
  assertClean,
  clickText,
  waitForRefreshButtonReady,
  waitForInitialSavedSnapshot,
  openFixture,
} from './refresh-helpers.mjs';

// ----------------------------------------------------
// 场景 1：相同收盘指纹刷新（不重复落盘，沿用snapshotId，分配新contextId）
// ----------------------------------------------------
export async function verifyUnchangedFingerprint(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'unchanged-fingerprint');
  try {
    await waitForInitialSavedSnapshot(page, audit);
    const initialSavedCount = audit.savedSnapshots.length;
    assert.ok(initialSavedCount >= 1, '进入测试前必须已完成初始收盘确认与首次保存');
    const firstSaved = audit.savedSnapshots[initialSavedCount - 1];

    const initialReqCount = audit.requests.length;

    // 点击刷新诊断
    await clickText(page, '.ant-drawer-header button', '刷新诊断');

    // 核心硬门槛：按钮退出加载态，恢复可操作状态
    await waitForRefreshButtonReady(page);

    // 断言确有新的日K或状态请求发出
    assert.ok(audit.requests.length > initialReqCount, '相同指纹刷新必须真实向网络发起请求');

    // 断言快照未发生不必要重复落盘
    assert.equal(
      audit.savedSnapshots.length,
      initialSavedCount,
      '相同收盘指纹刷新时不重复向服务端落盘保存快照'
    );

    // 切换到“原始数据”Tab检查真实快照内容
    await clickText(page, '[role=tab]', '原始数据');
    await page.waitForFunction(() => !!document.querySelector('.ant-drawer-body pre'));
    const currentSnapshot = await page.$eval('.ant-drawer-body pre', (p) => JSON.parse(p.textContent));

    assert.equal(currentSnapshot.snapshotId, firstSaved.snapshotId, '同内容刷新复用真实已存snapshotId');
    assert.notEqual(currentSnapshot.contextId, firstSaved.contextId, '同内容刷新分配新contextId以隔离旧答案');

    // 再次点击刷新诊断，断言仍可正常发起并退出 loading
    await clickText(page, '.ant-drawer-header button', '刷新诊断');
    await waitForRefreshButtonReady(page);

    assertClean(audit, '相同指纹刷新');
    report.scenarios.push({
      scenario: '1. 相同收盘指纹刷新',
      status: 'PASS',
      savedCount: audit.savedSnapshots.length,
      snapshotId: currentSnapshot.snapshotId,
      reusedSnapshotId: true,
      newContextIdGenerated: true,
    });
  } finally {
    await page.close();
  }
}

// ----------------------------------------------------
// 场景 2：变化收盘指纹刷新（真实采用新数据，POST载荷与价格变化并保存）
// ----------------------------------------------------
export async function verifyUpdatedFingerprint(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'updated-fingerprint');
  try {
    await waitForInitialSavedSnapshot(page, audit);
    const initialSavedCount = audit.savedSnapshots.length;
    assert.ok(initialSavedCount >= 1, '进入测试前必须已完成初始收盘保存');

    // 网络层配置更新后的日K数据（末根收盘价变为 188.88）
    const updatedRows = quoteRows.map((r, i) =>
      i === quoteRows.length - 1 ? [r[0], r[1], '188.88', '190.00', r[4], '200000'] : r
    );
    audit.setDailyBarsResponse(updatedRows);

    // 点击刷新诊断
    await clickText(page, '.ant-drawer-header button', '刷新诊断');

    // 核心硬门槛：按钮结束加载
    await waitForRefreshButtonReady(page);

    // 变化指纹必须向服务端 POST 保存新快照
    await page.waitForFunction(
      (count) => count > 0,
      {},
      audit.savedSnapshots.length - initialSavedCount
    );
    assert.equal(audit.savedSnapshots.length, initialSavedCount + 1, '变化指纹必须触发新快照落盘保存');

    // 断言实际 POST 载荷
    const latestSaved = audit.savedSnapshots[audit.savedSnapshots.length - 1];
    assert.equal(latestSaved.triggerPrice, 188.88, 'POST保存载荷中triggerPrice必须真实采用新价格 188.88');
    assert.equal(latestSaved.metrics.volumeRatioSource, 'close', '收盘量比类型正确');

    // 检查页面展示价格采用新数据
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="fixture-price"]');
      return el && el.textContent === '188.88';
    });

    assertClean(audit, '变化指纹刷新');
    report.scenarios.push({
      scenario: '2. 变化收盘指纹刷新',
      status: 'PASS',
      newSavedSnapshotId: latestSaved.snapshotId,
      savedPriceInPayload: latestSaved.triggerPrice,
    });
  } finally {
    await page.close();
  }
}

// ----------------------------------------------------
// 场景 3：滞后日K响应核验丢弃
// ----------------------------------------------------
export async function verifyLaggingResponse(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'lagging-response');
  try {
    await waitForInitialSavedSnapshot(page, audit);
    const initialSavedCount = audit.savedSnapshots.length;

    // 网络层注入昨日滞后日K响应（末根为昨日 2026-09-29）
    const yesterdayRows = quoteRows.slice(0, quoteRows.length - 1);
    audit.setDailyBarsResponse(yesterdayRows);

    await clickText(page, '.ant-drawer-header button', '刷新诊断');

    // 核心硬门槛：丢弃滞后响应后，按钮立刻脱离加载态
    await waitForRefreshButtonReady(page);

    // 断言滞后响应未导致快照重复或倒退保存
    assert.equal(audit.savedSnapshots.length, initialSavedCount, '滞后响应不触发快照重新保存');

    // 确认今日日K依然完好保留，未被昨日滞后数据倒灌
    const currentPriceText = await page.$eval('[data-testid="fixture-price"]', (el) => el.textContent);
    const expectedTodayPrice = String(quoteRows[quoteRows.length - 1][2]);
    assert.equal(currentPriceText, expectedTodayPrice, '今日收盘价未被滞后昨日K覆盖');

    assertClean(audit, '滞后日K响应核验丢弃');
    report.scenarios.push({
      scenario: '3. 滞后日K响应核验丢弃',
      status: 'PASS',
    });
  } finally {
    await page.close();
  }
}

// ----------------------------------------------------
// 场景 4：空日K响应拒绝与错误重试恢复
// ----------------------------------------------------
export async function verifyEmptyDailyBars(browser, origin, report) {
  const { page, audit } = await openFixture(browser, origin, 'empty-daily-bars');
  try {
    // 网络层注入空日K行情
    audit.setDailyBarsResponse([]);

    await clickText(page, '.ant-drawer-header button', '刷新诊断');

    // 核心硬门槛：失败后按钮脱离加载态
    await waitForRefreshButtonReady(page);

    // 抽屉正确呈现错误重试面板
    await page.waitForFunction(() => {
      const body = document.querySelector('.ant-drawer-body');
      return body && body.textContent.includes('未获取到有效日K行情数据');
    });

    // 恢复合法日K行情，点击重试恢复
    audit.setDailyBarsResponse(quoteRows);
    await clickText(page, '.ant-drawer-body button', '重新加载');

    // 验证重试后成功恢复正常诊断
    await waitForRefreshButtonReady(page);
    await page.waitForFunction(() => {
      const body = document.querySelector('.ant-drawer-body');
      return body && !body.textContent.includes('未获取到有效日K行情数据');
    });

    assertClean(audit, '空日K响应拒绝与重试恢复');
    report.scenarios.push({
      scenario: '4. 空日K响应拒绝与错误呈现',
      status: 'PASS',
      recoveredAfterRetry: true,
    });
  } finally {
    await page.close();
  }
}
