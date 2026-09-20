import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluateValidationOutcome } = require('../shared/validationLogic.js');
const { generateTurnoverBaseline, STANDARD_POINTS } = require('../generateTurnoverBaseline.js');

test('server/shared/validationLogic: 判据对齐验证', async (t) => {
  await t.test('主线延续 continuation', () => {
    const res = evaluateValidationOutcome(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        rank: 1,
        score: 92,
        lifecycle: 'accelerating',
        isMainline: true,
      },
      {
        changePct: 2.8,
        rankPct: 0.12,
        upCount: 42,
        downCount: 10,
        coreStocks: [{ code: '300308', changePct: 4.5 }],
      }
    );
    assert.equal(res.outcome, 'continuation');
    assert.equal(res.changePct, 2.8);
    assert.equal(res.rankPct, 0.12);
  });

  await t.test('板块分化 divergence: 炸板率 ≥30%', () => {
    const res = evaluateValidationOutcome(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        rank: 1,
        lifecycle: 'accelerating',
        isMainline: true,
      },
      {
        changePct: 1.0,
        rankPct: 0.35,
        upCount: 30,
        downCount: 20,
        brokenBoardRate: 0.35,
        coreStocks: [{ code: '300308', changePct: 1.5 }],
      }
    );
    assert.equal(res.outcome, 'divergence');
  });

  await t.test('板块退潮 retreat: 活跃状态且核心股跌幅超 -5.0%', () => {
    const res = evaluateValidationOutcome(
      {
        boardCode: 'BK0910',
        boardName: '概念A',
        rank: 3,
        lifecycle: 'accelerating',
      },
      {
        changePct: -1.5,
        rankPct: 0.50,
        upCount: 15,
        downCount: 35,
        coreStocks: [{ code: '000001', changePct: -5.5 }],
      }
    );
    assert.equal(res.outcome, 'retreat');
  });

  await t.test('弱转强修复 repair: 前日分化且次日进入前20%', () => {
    const res = evaluateValidationOutcome(
      {
        boardCode: 'BK0800',
        boardName: '医药商业',
        rank: 40,
        lifecycle: 'diverging',
      },
      {
        changePct: 2.5,
        rankPct: 0.15,
        upCount: 35,
        downCount: 10,
        coreStocks: [{ code: '600000', changePct: 3.0 }],
      }
    );
    assert.equal(res.outcome, 'repair');
  });

  await t.test('核心暴跌阻断良性震荡延续，归为分化', () => {
    const res = evaluateValidationOutcome(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        rank: 1,
        lifecycle: 'accelerating',
        isMainline: true,
      },
      {
        changePct: 0.8,
        rankPct: 0.45,
        upCount: 25,
        downCount: 25,
        coreStocks: [{ code: '300308', changePct: -10.0, isLimitDown: true }],
      }
    );
    assert.equal(res.outcome, 'divergence');
  });
});

test('server/generateTurnoverBaseline: 8时点结构与平滑过渡测试', () => {
  assert.equal(STANDARD_POINTS.length, 8);
  assert.ok(!STANDARD_POINTS.includes('11:30'), '不应包含11:30时点');

  const baseline = generateTurnoverBaseline();
  assert.ok(baseline.meta);
  assert.ok(baseline.points);
  assert.equal(Object.keys(baseline.points).length, 8);
  assert.ok(typeof baseline.points['15:00'] === 'number');
  assert.ok(baseline.points['15:00'] > baseline.points['09:35']);
});
