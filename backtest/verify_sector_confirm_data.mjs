import assert from 'node:assert/strict';
import test from 'node:test';
import { assessHypotheses, sectorReadiness, summarizeFundFlow, summarizeSnapshots } from './diag_sector_confirm_data.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('资金流审计按交易日去重并登记股票覆盖', () => {
  const result = summarizeFundFlow({
    updated: '2026-09-20',
    stocks: {
      '000001': { days: { '2026-09-18': {}, '2026-09-20': {} } },
      '000002': { days: { '2026-09-20': {} } },
    },
  });
  assert.equal(result.stockCount, 2);
  assert.equal(result.tradingDayCount, 2);
  assert.equal(result.firstDate, '2026-09-18');
  assert.equal(result.lastDate, '2026-09-20');
  assert.equal(result.fifteenYearComparable, false);
});

test('只有价格类假设在历史板块序列就绪时获准进入扫描', () => {
  const hypotheses = assessHypotheses({
    sectorPriceReady: true,
    fundFlow: { fifteenYearComparable: false, tradingDayCount: 35 },
    radar: { replayableHistory: false },
  });
  assert.deepEqual(
    Object.entries(hypotheses).filter(([, item]) => item.ready).map(([id]) => id),
    ['A', 'B', 'F'],
  );
  assert.equal(hypotheses.C.ready, false);
  assert.equal(hypotheses.D.ready, false);
  assert.equal(hypotheses.E.ready, false);
});

test('缺少历史板块价格时所有假设都保持关闭', () => {
  const hypotheses = assessHypotheses({
    sectorPriceReady: false,
    fundFlow: { fifteenYearComparable: false, tradingDayCount: 0 },
    radar: { replayableHistory: false },
  });
  assert.equal(Object.values(hypotheses).some((item) => item.ready), false);
});

test('价格齐备但仅有当前成分快照时仍禁止历史扫描', () => {
  const result = sectorReadiness({
    indexCount: 11,
    snapshotDates: ['2026-09-18'],
    assignedCount: 49,
    requiredStockCount: 49,
    historicalBackfillAllowed: false,
  });
  assert.equal(result.priceHistoryReady, true);
  assert.equal(result.membershipHistoryReady, false);
  assert.equal(result.replayableHistoryReady, false);
});

test('少量雷达快照不能冒充十五年可比历史', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-snapshots-'));
  fs.writeFileSync(path.join(dir, '2026-09-20.json'), '{}\n');
  const result = summarizeSnapshots(dir);
  assert.equal(result.replayableHistory, true);
  assert.equal(result.fifteenYearComparable, false);
});
