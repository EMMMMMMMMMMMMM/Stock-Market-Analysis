import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../engine.mjs';

test('server/engine.mjs: genReport 盘后日报生成与 monthlySummaryEnabled 灰度开关回归', async (t) => {
  // 固定本地日期为 2026-09-01 15:10:00（2026年9月首个A股交易日：周二）
  const firstTradingDayOfSept = new Date(2026, 8, 1, 15, 10, 0);

  await t.test('monthlySummaryEnabled = false 时即使在月初首个交易日也不生成月度摘要，且不触发 ReferenceError', async (subT) => {
    subT.mock.timers.enable({ apis: ['Date'], now: firstTradingDayOfSept });
    let savedState = null;
    let savedReports = [];
    let savedWb = null;
    const pushed = [];

    const mockState = {
      monthlySummaryEnabled: false,
      lastReportDate: null,
      lastExecSummaryMonth: null,
    };

    const engine = createEngine({
      loadWatchlist: () => ({ stocks: [] }),
      loadAlerts: () => ({ events: [] }),
      emitEvent: async () => ({ created: true }),
      sendPushText: async (title, content) => { pushed.push({ title, content }); },
      loadEngineState: () => ({ ...mockState }),
      saveEngineState: (st) => { savedState = { ...st }; },
      loadReports: () => [],
      saveReports: (reps) => { savedReports = reps; },
      loadAccount: () => ({ accounts: [], trades: [] }),
      loadWb: () => ({ plans: [], diaries: [], notes: [] }),
      saveWb: (wb) => { savedWb = wb; },
    });

    const res = await engine.manualScan('report');
    assert.equal(res.date, '2026-09-01');
    assert.equal(typeof savedState, 'object');
    assert.equal(savedState.lastReportDate, '2026-09-01');
    assert.equal(savedReports.length, 1);
    assert.equal(savedReports[0].execSummary, null);
    assert.equal(savedState.lastExecSummaryMonth, null);
    assert.equal(savedWb.diaries.length, 1);
    assert.equal(savedWb.diaries[0].source, 'auto');
    assert.equal(pushed.length, 1);
  });

  await t.test('monthlySummaryEnabled = true 在月初首个交易日生成上月摘要并驱动 lastExecSummaryMonth 棘轮更新', async (subT) => {
    subT.mock.timers.enable({ apis: ['Date'], now: firstTradingDayOfSept });
    let savedState = null;
    let savedReports = [];
    let savedWb = null;
    const pushed = [];

    const mockState = {
      monthlySummaryEnabled: true,
      lastReportDate: null,
      lastExecSummaryMonth: null,
    };

    const engine = createEngine({
      loadWatchlist: () => ({ stocks: [] }),
      loadAlerts: () => ({ events: [] }),
      emitEvent: async () => ({ created: true }),
      sendPushText: async (title, content) => { pushed.push({ title, content }); },
      loadEngineState: () => ({ ...mockState }),
      saveEngineState: (st) => { savedState = { ...st }; },
      loadReports: () => [],
      saveReports: (reps) => { savedReports = reps; },
      loadAccount: () => ({ accounts: [], trades: [] }),
      loadWb: () => ({
        plans: [
          {
            id: 'plan_prev_01',
            text: '上月B计划',
            code: '600519',
            codeName: '贵州茅台',
            done: true,
            date: '2026-08-15',
            source: 'engine',
            signalType: 'B',
            execDate: '2026-08-15',
            execStatus: 'filled',
          },
        ],
        diaries: [],
        notes: [],
      }),
      saveWb: (wb) => { savedWb = wb; },
    });

    const res = await engine.manualScan('report');
    assert.equal(res.date, '2026-09-01');
    assert.equal(typeof savedState, 'object');
    assert.equal(savedState.lastReportDate, '2026-09-01');
    assert.equal(savedReports.length, 1);
    // 验证月初摘要成功生成，且包含上月（2026-08）收益兑现台账信息
    assert.ok(savedReports[0].execSummary, '月初首个交易日应生成上月收益兑现摘要');
    assert.ok(savedReports[0].execSummary.includes('收益兑现与执行纪律（2026-08）'));
    // 验证 lastExecSummaryMonth 棘轮已更新为当月（2026-09）
    assert.equal(savedState.lastExecSummaryMonth, '2026-09');
    assert.equal(savedWb.diaries.length, 1);
    assert.equal(pushed.length, 1);
    assert.ok(pushed[0].content.includes('收益兑现与执行纪律（2026-08）'));
  });

  await t.test('monthlySummaryEnabled = true 棘轮防重与月中非首日防护：已生成或非月初首日时不重复生成月报摘要', async (subT) => {
    // 场景 A：同月再次扫描，因 lastExecSummaryMonth 已是当月，触发棘轮防重
    subT.mock.timers.enable({ apis: ['Date'], now: firstTradingDayOfSept });
    let savedReportsA = [];
    const engineA = createEngine({
      loadWatchlist: () => ({ stocks: [] }),
      loadAlerts: () => ({ events: [] }),
      emitEvent: async () => ({ created: true }),
      sendPushText: async () => {},
      loadEngineState: () => ({ monthlySummaryEnabled: true, lastReportDate: '2026-09-01', lastExecSummaryMonth: '2026-09' }),
      saveEngineState: () => {},
      loadReports: () => [],
      saveReports: (reps) => { savedReportsA = reps; },
      loadAccount: () => ({ accounts: [], trades: [] }),
      loadWb: () => ({ plans: [], diaries: [], notes: [] }),
      saveWb: () => {},
    });

    await engineA.manualScan('report');
    assert.equal(savedReportsA[0].execSummary, null, '棘轮防重应拦截同月重复生成月度摘要');

    // 场景 B：月中普通交易日（2026-09-24），非月初首日不生成摘要
    subT.mock.timers.reset();
    subT.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 8, 24, 15, 10, 0) });
    let savedReportsB = [];
    let savedStateB = null;
    const engineB = createEngine({
      loadWatchlist: () => ({ stocks: [] }),
      loadAlerts: () => ({ events: [] }),
      emitEvent: async () => ({ created: true }),
      sendPushText: async () => {},
      loadEngineState: () => ({ monthlySummaryEnabled: true, lastReportDate: null, lastExecSummaryMonth: null }),
      saveEngineState: (st) => { savedStateB = { ...st }; },
      loadReports: () => [],
      saveReports: (reps) => { savedReportsB = reps; },
      loadAccount: () => ({ accounts: [], trades: [] }),
      loadWb: () => ({ plans: [], diaries: [], notes: [] }),
      saveWb: () => {},
    });

    const resB = await engineB.manualScan('report');
    assert.equal(resB.date, '2026-09-24');
    assert.equal(savedReportsB[0].execSummary, null, '月中普通交易日不应生成月度摘要');
    assert.equal(savedStateB.lastExecSummaryMonth, null, '未到月初首日不触碰棘轮');
  });
});
