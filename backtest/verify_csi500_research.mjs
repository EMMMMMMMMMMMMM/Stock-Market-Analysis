/** 阶段二/三研究逻辑与产物验收。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildAll } from './portfolio/signals.mjs';
import { simulateWeekly } from './portfolio/simulate.mjs';
import { membershipAt, splitOf, twoWayClusterMean } from './csi500Research.mjs';

test('PIT 调整边界在调整日取旧名单、下一日取新名单', () => {
  const oldRows = [{ effectiveFrom: '2020-01-01', effectiveTo: '2024-06-14' }];
  const newRows = [{ effectiveFrom: '2024-06-14', effectiveTo: null }];
  assert.ok(membershipAt(oldRows, '2024-06-13'));
  assert.ok(membershipAt(oldRows, '2024-06-14'));
  assert.equal(membershipAt(oldRows, '2024-06-15'), null);
  assert.equal(membershipAt(newRows, '2024-06-14'), null);
  assert.ok(membershipAt(newRows, '2024-06-15'));
});

test('冻结三段边界连续且端点归属唯一', () => {
  const split = {
    development: ['2007-01-04', '2018-12-31'],
    validation: ['2019-01-01', '2023-06-30'],
    sealedHoldout: ['2023-07-01', '2026-09-10'],
  };
  assert.equal(splitOf('2018-12-31', split), 'development');
  assert.equal(splitOf('2019-01-01', split), 'validation');
  assert.equal(splitOf('2023-07-01', split), 'sealedHoldout');
});

test('B 候选只在 64 周暖机后生成', () => {
  const bars = Array.from({ length: 100 }, (_, i) => ({
    date: `${2010 + Math.floor(i / 50)}-01-${String(i % 28 + 1).padStart(2, '0')}`,
    open: 10 + Math.sin(i / 3), close: 10 + Math.sin(i / 3),
    high: 11 + Math.sin(i / 3), low: 9 + Math.sin(i / 3), volume: 1000 + i,
  }));
  assert.ok(buildAll(bars, '000001').every((x) => x.i >= 64));
});

test('2.5ATR 路径诊断与 touched1R 使用同一模拟路径', () => {
  const bars = [
    { open: 10, high: 13, low: 9.8, close: 12 },
    { open: 12, high: 12.5, low: 11.5, close: 12 },
    { open: 12, high: 12, low: 12, close: 12 },
  ];
  const tr = simulateWeekly(bars, { atr: 1 }, 0, 10, 2.5, 2);
  assert.equal(tr.touched1R, true);
  assert.equal(tr.weeksTo1R, 1);
  assert.equal(tr.mfeR, 1.2);
  assert.equal(tr.maeR, 0.07999999999999971);
});

test('双向簇重采样在固定种子下逐位可复现', () => {
  const rows = [
    { code: '1', asOf: '2020-01-01', v: 0 }, { code: '1', asOf: '2021-01-01', v: 1 },
    { code: '2', asOf: '2020-01-01', v: 1 }, { code: '2', asOf: '2021-01-01', v: 0 },
  ];
  assert.deepEqual(twoWayClusterMean(rows, (x) => x.v, 100, 7), twoWayClusterMean(rows, (x) => x.v, 100, 7));
});

test('阶段二/三产物锚点、标签与自动停止裁定完整', () => {
  const transfer = JSON.parse(fs.readFileSync(path.resolve('backtest/output_csi500/l3_transfer.json'), 'utf8'));
  const labels = JSON.parse(fs.readFileSync(path.resolve('backtest/output_csi500/false_start.json'), 'utf8'));
  assert.equal(transfer.anchor.items.length, 11);
  assert.equal(transfer.anchor.pass, true);
  assert.equal(labels.labelValidation.pass, true);
  assert.equal(labels.labels.length, transfer.populations.signal.full.rawN);
  assert.equal(labels.candidateDecision.enteredCandidateStage, false);
  assert.equal(labels.verdict.checks.length, 7);
});
