import { test } from 'vitest';
import assert from 'node:assert/strict';
import { fixture, start, ready } from './dialogue-fixture.mjs';
import { continueMode } from '../recovery.mjs';

test('正式追加Token保留累计计数，成功实施仅恢复验收，并拒绝重复与未授权追加', async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, tokenLimitScope: 'batch' });
    await ready(call, runId);
    await flow.updateState(runId, s => {
      s.phase = 'BLOCKED'; s.gateReason = 'MAX_TOKENS';
      s.reviewRequest = null; s.tokenUsage.totalTokens = 1082118;
      return s;
    });
    const before = await flow.getState(runId);
    const update = { confirm: true, expectedLimit: 1000000, maxTotalTokens: 2000000,
      authorizationSource: '用户明确提高原批次上限至200万Token并继续当前节点整改' };
    const invoke = value => call('agentflow_control', { runId, action: 'update_token_limit', tokenLimitUpdate: value });
    await assert.rejects(invoke({ ...update, confirm: false }));
    await assert.rejects(invoke({ ...update, maxTotalTokens: 1000001 }), /累计用量/);
    await assert.rejects(invoke({ ...update, expectedLimit: 999999 }), /上限已变化/);
    await flow.updateState(runId, s => { s.executor = { executionId: '尚未退出' }; return s; });
    await assert.rejects(invoke(update), /执行器退出/);
    await flow.updateState(runId, s => { s.executor = null; s.policy.maxExecutions = s.budget.executions; return s; });
    await assert.rejects(invoke(update), /其他预算/);
    await flow.updateState(runId, s => { s.policy.maxExecutions = before.policy.maxExecutions; return s; });
    const updated = await invoke(update);
    assert.equal(updated.snapshot.phase, 'BLOCKED');
    assert.ok(updated.snapshot.allowedActions.includes('continue_fix'));
    const after = await flow.getState(runId);
    for (const key of ['runId', 'round', 'roundLimit', 'budget', 'tokenUsage', 'tasks', 'lastExecution', 'lastRoundDir', 'nodeReceipts', 'budgetDeadline']) {
      assert.deepEqual(after[key], before[key], key);
    }
    assert.equal(after.policy.maxTotalTokens, 2000000);
    assert.equal(after.tokenLimitUpdates.length, 1);
    assert.equal(continueMode(after), 'retry_review');
    await assert.rejects(invoke(update), /Token上限阻塞/);
    await call('agentflow_control', { runId, action: 'continue_fix' });
    await ready(call, runId);
    const restored = await flow.getState(runId);
    assert.equal(restored.round, before.round);
    assert.deepEqual(restored.budget, before.budget);
    assert.deepEqual(restored.tokenUsage, before.tokenUsage);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 20000);

test('额度更新只开放已登记动作，保留其他闸门和退出要求', () => {
  const state = { phase: 'BLOCKED', gateReason: 'TOKEN_LIMIT_UPDATED',
    tokenLimitResumeMode: 'retry_review', lastExecutor: { cleanupConfirmedAt: '已确认' } };
  assert.equal(continueMode(state), 'retry_review');
  assert.equal(continueMode({ ...state, tokenLimitResumeMode: 'continue_fix' }), 'continue_fix');
  assert.equal(continueMode({ ...state, tokenLimitResumeMode: '任意动作' }), null);
  assert.equal(continueMode({ ...state, gateReason: 'MAX_TOKENS' }), null);
  assert.equal(continueMode({ ...state, executor: { executionId: '仍在运行' } }), null);
  assert.equal(continueMode({ ...state, lastExecutor: {} }), null);
});
