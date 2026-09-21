import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRankTable, latestKnownMembership, sectorStateAt } from './research_sector_confirm_b_signal.mjs';
import { buildScanPayload, conditionPass, evaluateHypothesisVerdict, summarizeSignalSet } from './research_sector_confirm_scan.mjs';
import { lookupMembership, summarizeEventCoverage, summarizeHistoryPayload, validateHistoryPayload } from './sector_pit_membership.mjs';
import { validateHistoryFile } from './verify_sector_membership_history.mjs';

test('板块归属只允许使用信号日之前已知的 knownAt 快照', () => {
  const rows = [
    { knownAt: '2026-09-20', sourceDate: '2026-09-18', indexCode: '399388', sector: '信息技术', stockCode: '000001' },
    { knownAt: '2026-10-01', sourceDate: '2026-09-30', indexCode: '399387', sector: '金融', stockCode: '000001' },
  ];
  assert.deepEqual(latestKnownMembership(rows, '000001', '2026-09-19'), {
    sector: 'unknown',
    sectorSource: 'unknown',
    reason: '信号日前没有 point-in-time 或 knownAt 板块归属',
  });
  assert.equal(latestKnownMembership(rows, '000001', '2026-09-20').sector, '信息技术');
  assert.equal(latestKnownMembership(rows, '000001', '2026-10-02').sector, '金融');
});

test('同一信号周可计算板块二连涨和强势排名', () => {
  const weeklyByIndex = new Map([
    ['399388', [
      { date: '2026-09-07', close: 100, ret1w: null, ret2w: null, ret4w: null },
      { date: '2026-09-14', close: 110, ret1w: 0.10, ret2w: null, ret4w: null },
      { date: '2026-09-21', close: 121, ret1w: 0.10, ret2w: 0.21, ret4w: null },
    ]],
    ['399387', [
      { date: '2026-09-07', close: 100, ret1w: null, ret2w: null, ret4w: null },
      { date: '2026-09-14', close: 105, ret1w: 0.05, ret2w: null, ret4w: null },
      { date: '2026-09-21', close: 107.1, ret1w: 0.02, ret2w: 0.071, ret4w: null },
    ]],
  ]);
  const sectorPrices = { weeklyByIndex, rankByDate: buildRankTable(weeklyByIndex) };
  const state = sectorStateAt('399388', '2026-09-21', sectorPrices);
  assert.equal(state.sectorUp2, true);
  assert.equal(state.sectorRank, 1);
  assert.equal(state.sectorRankTop20, true);
  assert.equal(state.sectorRankTop30, true);
});

test('缺少指数或周键时板块状态返回空态', () => {
  const sectorPrices = { weeklyByIndex: new Map(), rankByDate: new Map() };
  assert.equal(sectorStateAt('399388', '2026-09-21', sectorPrices), null);
  assert.equal(sectorStateAt(null, '2026-09-21', sectorPrices), null);
});

test('授权历史 PIT 区间优先于前向 knownAt 快照', () => {
  const sources = {
    historyRows: [
      { startDate: '2010-01-01', endDate: '2020-12-31', indexCode: '399388', sector: '信息技术', stockCode: '000001', source: '授权源A' },
      { startDate: '2021-01-01', endDate: null, indexCode: '399387', sector: '金融', stockCode: '000001', source: '授权源A' },
    ],
    snapshotRows: [
      { knownAt: '2026-09-20', sourceDate: '2026-09-18', indexCode: '399383', sector: '工业', stockCode: '000001' },
    ],
  };
  const oldHit = lookupMembership(sources, '000001', '2015-06-01');
  const newHit = lookupMembership(sources, '000001', '2026-09-20');
  assert.equal(oldHit.sectorSource, 'pitInterval');
  assert.equal(oldHit.sector, '信息技术');
  assert.equal(newHit.sector, '金融');
});

test('历史 PIT 文件必须声明授权并拒绝重叠区间', () => {
  const payload = {
    meta: { authorized: true, historicalBackfillAllowed: true, source: '测试授权源' },
    fieldNames: ['startDate', 'endDate', 'indexCode', 'sector', 'stockCode', 'stockName', 'source'],
    rows: [
      ['2010-01-01', '2015-12-31', '399388', '信息技术', '000001', '测试股', '测试授权源'],
      ['2015-01-01', null, '399387', '金融', '000001', '测试股', '测试授权源'],
    ],
  };
  const validation = validateHistoryPayload(payload);
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.some((item) => item.includes('重叠')));
});

test('历史 PIT 覆盖摘要标记缺失主池代码', () => {
  const payload = {
    meta: { authorized: true, historicalBackfillAllowed: true, source: '测试授权源' },
    fieldNames: ['startDate', 'endDate', 'indexCode', 'sector', 'stockCode', 'stockName', 'source'],
    rows: [
      ['2010-01-01', null, '399388', '信息技术', '000001', '测试股', '测试授权源'],
    ],
  };
  const summary = summarizeHistoryPayload(payload, ['000001', '000002']);
  assert.equal(summary.validation.ok, true);
  assert.deepEqual(summary.missingRequiredCodes, ['000002']);
});

test('历史 PIT 事件覆盖校验拒绝未覆盖的信号日', () => {
  const rows = [
    { startDate: '2010-01-01', endDate: '2015-12-31', indexCode: '399388', sector: '信息技术', stockCode: '000001', stockName: '测试股', source: '测试授权源' },
  ];
  const coverage = summarizeEventCoverage(rows, [
    { code: '000001', sigDate: '2015-06-01' },
    { code: '000001', sigDate: '2016-06-01' },
  ]);
  assert.equal(coverage.coveredEventCount, 1);
  assert.equal(coverage.missingEventCount, 1);
  assert.deepEqual(coverage.missingEvents, [{ code: '000001', sigDate: '2016-06-01' }]);
});

test('历史 PIT 文件校验器支持缺失禁跑和临时授权样例', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sector-history-'));
  const missing = validateHistoryFile(path.join(dir, 'missing.json'), ['000001']);
  assert.equal(missing.ok, true);
  assert.equal(missing.scanReady, false);

  const file = path.join(dir, 'membership_history.json');
  fs.writeFileSync(file, JSON.stringify({
    meta: { authorized: true, historicalBackfillAllowed: true, source: '测试授权源' },
    fieldNames: ['startDate', 'endDate', 'indexCode', 'sector', 'stockCode', 'stockName', 'source'],
    rows: [['2010-01-01', null, '399388', '信息技术', '000001', '测试股', '测试授权源']],
  }));
  const valid = validateHistoryFile(file, ['000001']);
  assert.equal(valid.ok, true);
  assert.equal(valid.scanReady, true);

  const partial = validateHistoryFile(file, ['000001'], [{ code: '000001', sigDate: '2009-12-31' }]);
  assert.equal(partial.ok, false);
  assert.equal(partial.scanReady, false);
  assert.ok(partial.errors.some((item) => item.includes('缺少事件日归属')));
});

test('账户级扫描入口在阶段 1 未准入时必须保持 blocked', () => {
  const payload = buildScanPayload({
    verdict: {
      stage1DatasetBuilt: true,
      stage1ScanReady: false,
      blockingReasons: ['缺少 PIT'],
    },
    summary: { frozenScope: { baseline: 'L3' }, coverage: { rawN: 1, hitN: 0 } },
  });
  assert.equal(payload.verdict.blocked, true);
  assert.equal(payload.verdict.scanExecuted, false);
  assert.equal(payload.verdict.interpretationAllowed, false);
  assert.deepEqual(payload.hypotheses.map((item) => item.status), ['blocked', 'blocked', 'blocked']);
});

test('账户级扫描入口在阶段 1 准入后只进入待扫描状态', () => {
  const payload = buildScanPayload({
    verdict: {
      stage1DatasetBuilt: true,
      stage1ScanReady: true,
      blockingReasons: [],
    },
    summary: { frozenScope: { baseline: 'L3' }, coverage: { rawN: 1, hitN: 1 } },
  });
  assert.equal(payload.verdict.blocked, false);
  assert.equal(payload.verdict.scanExecuted, false);
  assert.equal(payload.verdict.interpretationAllowed, false);
  assert.deepEqual(payload.hypotheses.map((item) => item.status), ['pendingScan', 'pendingScan', 'pendingScan']);
});

test('账户级扫描条件只接受已绑定板块的命中事件', () => {
  const row = { sector: '信息技术', sectorUp2: true, sectorRankTop20: true };
  assert.equal(conditionPass(row, 'A'), true);
  assert.equal(conditionPass(row, 'B'), true);
  assert.equal(conditionPass(row, 'F'), true);
  assert.equal(conditionPass({ ...row, sectorRankTop20: false }, 'F'), false);
  assert.equal(conditionPass({ ...row, sector: 'unknown' }, 'A'), false);
});

test('信号组画像输出假想收益和贡献集中度', () => {
  const summary = summarizeSignalSet([
    { code: '000001', sigDate: '2020-01-06', accountStatus: 'closed', comboReturn: 0.1 },
    { code: '000001', sigDate: '2020-03-02', accountStatus: 'rejected', forecastCombo: -0.02 },
    { code: '000002', sigDate: '2021-01-04', accountStatus: 'closed', netReturn: 0.04 },
    { code: '000003', sigDate: '2021-01-11', accountStatus: 'floating' },
  ]);
  assert.equal(summary.rawN, 4);
  assert.equal(summary.returnN, 3);
  assert.equal(summary.stockN, 3);
  assert.equal(summary.accountStatus.closed, 2);
  assert.equal(summary.hypotheticalReturn.n, 3);
  assert.equal(summary.hypotheticalReturn.winRate, 2 / 3);
  assert.equal(summary.topStocks[0].key, '000001');
  assert.equal(summary.topYears[0].key, '2020');
});

test('自动裁定 evaluateHypothesisVerdict 正确判定年化受损与拒优为 rejected', () => {
  // 案例 1：年化下降、Calmar 下降但胜率提升（对应 A 组「赢次数输钱」）
  const resultA = evaluateHypothesisVerdict({
    hypothesisId: 'A',
    metrics: {
      account: { annualReturn: 0.0679, calmar: 0.535 },
      mainPlusTActual: { full: { pf: 3.92 }, is: { pf: 0.87 } },
    },
    hitProfile: { hypotheticalReturn: { mean: 0.1087 } },
    filteredProfile: { hypotheticalReturn: { mean: 0.0966 } },
    l3Anchor: { annualReturn: 0.07944, calmar: 0.5715, pf: 3.46, isPf: 0.85 },
  });
  assert.equal(resultA.pass, false);
  assert.equal(resultA.status, 'rejected');
  assert.equal(resultA.productionAdoption, 'rejected');
  assert.equal(resultA.gates.annualReturnNoDegrade, false);
  assert.equal(resultA.gates.calmarNoDegrade, false);
  assert.ok(resultA.failureReasons.some((r) => r.includes('年化收益率下降')));

  // 案例 2：被过滤信号假想期望更高（对应 B/F 组「系统性拒优」）
  const resultB = evaluateHypothesisVerdict({
    hypothesisId: 'B',
    metrics: {
      account: { annualReturn: 0.0288, calmar: 0.231 },
      mainPlusTActual: { full: { pf: 2.19 }, is: { pf: 0.65 } },
    },
    hitProfile: { hypotheticalReturn: { mean: 0.0751 } },
    filteredProfile: { hypotheticalReturn: { mean: 0.1167 } },
    l3Anchor: { annualReturn: 0.07944, calmar: 0.5715, pf: 3.46, isPf: 0.85 },
  });
  assert.equal(resultB.pass, false);
  assert.equal(resultB.gates.filteredSignalNotSuperior, false);
  assert.ok(resultB.failureReasons.some((r) => r.includes('被过滤信号假想期望更高')));
});
