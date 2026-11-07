import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { policySchema } from '../contracts.mjs';
import { budgetReason, recordFailure } from '../budget.mjs';
import { executionDeadline, executionExpired } from '../execution-time.mjs';
import { fixture, start, ready, task, review } from './dialogue-fixture.mjs';

test('不限必须显式传null，默认与正整数额度保留且非法额度拒绝', () => {
  assert.equal(policySchema.parse({}).maxTotalTokens, 1000000);
  assert.equal(policySchema.parse({ maxTotalTokens: null }).maxTotalTokens, null);
  assert.equal(policySchema.parse({ maxTotalTokens: 10 }).maxTotalTokens, 10);
  for (const value of [0, -1, 1.5, 'unlimited', Infinity]) {
    assert.equal(policySchema.safeParse({ maxTotalTokens: value }).success, false);
  }
  // 此断言验证历史整批总账阈值；默认task的独立账由taskTokenBudget覆盖。
  const state = { policy: policySchema.parse({ maxTotalTokens: 10, tokenLimitScope: 'batch' }), tokenUsage: { totalTokens: 9 } };
  assert.equal(budgetReason(state), null);
  state.tokenUsage.totalTokens = 10;
  assert.equal(budgetReason(state), 'MAX_TOKENS');
  state.policy.maxTotalTokens = null;
  state.tokenUsage.totalTokens = Number.MAX_SAFE_INTEGER;
  assert.equal(budgetReason(state), null);
});

test('不限Token仍保留执行次数、独立超时、旧批次期限与无进展保护', () => {
  const state = { policy: policySchema.parse({ maxTotalTokens: null, maxExecutions: 1, tokenLimitScope: 'batch' }),
    tasks: [task], currentTaskIndex: 0, tokenUsage: { totalTokens: Number.MAX_SAFE_INTEGER },
    budget: { executions: 1 }, budgetDeadline: 1 };
  assert.equal(budgetReason(state, { beforeExecution: true }), 'MAX_EXECUTIONS');
  assert.equal(budgetReason(state), null);
  state.executor = { timeoutDeadline: executionDeadline(state, 1000) };
  assert.equal(executionExpired(state, 3601000), true);
  state.policy.timeLimitScope = 'batch';
  assert.equal(budgetReason(state), 'MAX_DURATION');
  assert.equal(recordFailure(state, review('FAIL'), '相同代码'), false);
  assert.equal(recordFailure(state, review('FAIL'), '相同代码'), false);
  assert.equal(recordFailure(state, review('FAIL'), '相同代码'), true);
});

test('真实stdio接受并持久化不限策略，超默认额度仍可验收和进入下一节点且持续计数', async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const script = path.join(root, 'fake-agy.mjs');
    const original = await fs.readFile(script, 'utf8');
    await fs.writeFile(script, original.replace('total_tokens: 15', 'total_tokens: 1500000'));
    const authorizationSource = '用户明确要求当前任务Token不限并继续';
    const { runId } = await start(call, planPath, [task, { ...task, id: 'T002', dependsOn: ['T001'] }], {
      maxTotalTokens: null, authorizationSource, rotateChats: false
    });
    await ready(call, runId);
    const first = await flow.getState(runId);
    assert.equal(first.policy.maxTotalTokens, null);
    assert.equal(first.policy.authorizationSource, authorizationSource);
    assert.equal(first.tokenUsage.totalTokens, 1500000);
    assert.equal(first.budget.executions, 1);
    assert.equal(first.budgetDeadline, null);
    assert.equal(first.lastExecutor.timeoutDeadline - Date.parse(first.lastExecutor.modelPermitIssuedAt), 3600000);
    const context = await call('agentflow_review_context', { runId });
    await call('agentflow_submit_review', { runId, requestId: context.requestId, review: review() });
    assert.equal((await flow.status(runId)).phase, 'WAITING_USER');
    await call('agentflow_control', { runId, action: 'next' });
    await ready(call, runId);
    const second = await flow.getState(runId);
    assert.equal(second.tasks[second.currentTaskIndex].id, 'T002');
    assert.equal(second.policy.maxTotalTokens, null);
    assert.equal(second.tokenUsage.totalTokens, 3000000);
    assert.equal(second.budget.executions, 2);
    assert.equal(second.round, 1);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);
