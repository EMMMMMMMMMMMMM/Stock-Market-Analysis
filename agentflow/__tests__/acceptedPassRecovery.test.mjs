import { expect, test } from 'vitest';
import { continueMode } from '../recovery.mjs';

test('人工PASS后接纳提交只能只读复验且保留原轮次', () => {
  const state = {
    phase: 'ERROR', gateReason: 'SERVICE_RESTARTED', interruptedAction: 'execute',
    repositoryBlock: { phase: 'WAITING_USER', gateReason: 'NODE_PASSED' },
    lastReview: { verdict: 'PASS' }, lastExecution: { status: 'SUCCESS' },
    lastRoundDir: '历史证据', lastExecutor: { cleanupConfirmedAt: '已退出' },
    tasks: [{ id: 'T003' }], currentTaskIndex: 0, nodeReceipts: [{ taskId: 'T003' }], round: 2,
  };
  expect(continueMode(state)).toBe('retry_review');
  expect(state.round).toBe(2);
  expect(continueMode({ ...state, repositoryBlock: null })).toBe('retry_execution');
  expect(continueMode({ ...state, lastExecution: { status: 'ERROR' } })).toBe('retry_execution');
  expect(continueMode({ ...state, nodeReceipts: [] })).toBe('retry_execution');
});
