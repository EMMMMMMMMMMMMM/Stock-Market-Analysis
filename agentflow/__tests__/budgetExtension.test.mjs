import { test } from 'vitest';
import assert from 'node:assert/strict';
import { fixture, start, ready } from './dialogue-fixture.mjs';

test('正式续期保留原运行与全部计数，不派发模型，重复和越权续期均拒绝', async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, timeLimitScope: 'batch' });
    await ready(call, runId);
    await flow.updateState(runId, (s) => {
      s.phase = 'BLOCKED'; s.gateReason = 'ANTIGRAVITY_NOT_SUCCESS';
      s.lastExecution.status = 'ERROR'; s.reviewRequest = null;
      s.budgetDeadline = Date.now() - 1000;
      return s;
    });
    const before = await flow.getState(runId);
    const extension = { confirm: true, expectedDeadline: before.budgetDeadline, extensionMs: 3600000, authorizationSource: '用户已知期限到期后明确要求继续执行，追加一小时' };
    await assert.rejects(call('agentflow_control', { runId, action: 'extend_budget', budgetExtension: { ...extension, confirm: false } }));
    await flow.updateState(runId, (s) => { s.executor = { executionId: '仍未退出' }; return s; });
    await assert.rejects(call('agentflow_control', { runId, action: 'extend_budget', budgetExtension: extension }), /执行器退出/);
    await flow.updateState(runId, (s) => { s.executor = null; s.policy.maxExecutions = s.budget.executions; return s; });
    await assert.rejects(call('agentflow_control', { runId, action: 'extend_budget', budgetExtension: extension }), /其他累计预算/);
    await flow.updateState(runId, (s) => { s.policy.maxExecutions = before.policy.maxExecutions; return s; });
    const accepted = await call('agentflow_control', { runId, action: 'extend_budget', budgetExtension: extension });
    assert.equal(accepted.snapshot.phase, 'BLOCKED');
    const after = await flow.getState(runId);
    for (const key of ['runId', 'round', 'roundLimit', 'budget', 'tokenUsage', 'tasks', 'lastExecution', 'lastRoundDir', 'gateReason']) {
      assert.deepEqual(after[key], before[key]);
    }
    assert.ok(after.budgetDeadline >= Date.now() + 3599000);
    assert.equal(after.budgetExtensions.length, 1);
    await assert.rejects(call('agentflow_control', { runId, action: 'extend_budget', budgetExtension: extension }), /期限已变化/);
    await assert.rejects(call('agentflow_control', { runId, action: 'extend_budget', budgetExtension: { ...extension, expectedDeadline: after.budgetDeadline } }), /尚未到期/);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 20000);
