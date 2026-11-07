import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { policySchema } from '../contracts.mjs';
import { budgetReason } from '../budget.mjs';
import { executionDeadline, executionExpired, completedExecutionTimeout } from '../execution-time.mjs';
import { executionIdentity } from '../execution-identity.mjs';
import { fixture, start, ready, task, review } from './dialogue-fixture.mjs';

test('55分钟后下一任务仍有完整1小时，过期批次字段与旧超时不污染新执行', () => {
  const policy = policySchema.parse({});
  const startAt = 1_000_000;
  const state = { runId: 'run_time', tasks: [task], currentTaskIndex: 0, round: 1,
    policy, budget: { executions: 1 }, budgetDeadline: startAt + 3600000 };
  assert.equal(policy.timeLimitScope, 'execution');
  assert.equal(executionDeadline(state, startAt), startAt + 3600000);
  const nextAt = startAt + 55 * 60000;
  assert.equal(executionDeadline(state, nextAt) - nextAt, 3600000);
  assert.equal(budgetReason(state), null);
  state.executor = { timeoutDeadline: executionDeadline(state, nextAt) };
  assert.equal(executionExpired(state, nextAt + 3599999), false);
  assert.equal(executionExpired(state, nextAt + 3600000), true);
  state.lastExecutor = { identity: executionIdentity(state), timeoutReason: 'EXECUTION_TIMEOUT', timedOutAt: '已超时' };
  assert.equal(completedExecutionTimeout(state), 'EXECUTION_TIMEOUT');
  state.round += 1;
  assert.equal(completedExecutionTimeout(state), null);
  state.policy.tokenLimitScope = 'batch';
  state.policy.maxExecutions = 1;
  assert.equal(budgetReason(state, { beforeExecution: true }), 'MAX_EXECUTIONS');
  state.policy.timeLimitScope = 'batch';
  assert.equal(budgetReason(state), 'MAX_DURATION');
  assert.equal(executionDeadline(state), null);
});

test('真实MCP跨节点与网络中断重试分别发放新期限，人工等待不继承旧截止', async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const tasks = [task, { ...task, id: 'T002', dependsOn: ['T001'] }];
    const { runId } = await start(call, planPath, tasks, { rotateChats: false, maxDurationMs: 30000 });
    await ready(call, runId);
    const first = await flow.getState(runId);
    assert.equal(first.budgetDeadline, null);
    assert.equal(first.lastExecutor.timeoutDeadline - Date.parse(first.lastExecutor.modelPermitIssuedAt), 30000);
    await flow.updateState(runId, (s) => {
      s.phase = 'BLOCKED'; s.gateReason = 'ANTIGRAVITY_NOT_SUCCESS';
      s.lastExecution.status = 'ERROR'; s.reviewRequest = null;
      s.createdAt = new Date(Date.now() - 7200000).toISOString();
      return s;
    });
    await call('agentflow_control', { runId, action: 'continue_fix' });
    await ready(call, runId);
    const retry = await flow.getState(runId);
    assert.equal(retry.round, 2);
    assert.ok(retry.lastExecutor.timeoutDeadline > first.lastExecutor.timeoutDeadline);
    assert.equal(retry.lastExecutor.timeoutDeadline - Date.parse(retry.lastExecutor.modelPermitIssuedAt), 30000);
    const context = await call('agentflow_review_context', { runId });
    await call('agentflow_submit_review', { runId, requestId: context.requestId, review: review() });
    await call('agentflow_control', { runId, action: 'next' });
    await ready(call, runId);
    const next = await flow.getState(runId);
    assert.equal(next.tasks[next.currentTaskIndex].id, 'T002');
    assert.equal(next.round, 1);
    assert.equal(next.budgetDeadline, null);
    assert.equal(next.lastExecutor.timeoutDeadline - Date.parse(next.lastExecutor.modelPermitIssuedAt), 30000);
    assert.ok(next.lastExecutor.timeoutDeadline > retry.lastExecutor.timeoutDeadline);
    assert.equal(next.budget.executions, 3);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('单次执行超时清理忽略TERM的进程并允许新轮重新计时', async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const script = path.join(root, 'fake-agy.mjs');
    const original = await fs.readFile(script, 'utf8');
    await fs.writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs';
process.on('SIGTERM', () => {});
setTimeout(() => fs.writeFileSync('late-change.txt', '不应写入'), 2600);
`);
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, maxDurationMs: 1200 });
    let state;
    for (let i = 0; i < 350; i++) {
      state = await flow.getState(runId);
      if (state.phase === 'BLOCKED') break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(state.gateReason, 'EXECUTION_TIMEOUT');
    assert.equal(state.executor, null);
    assert.ok(state.lastExecutor.cleanupConfirmedAt);
    assert.ok(state.lastExecutor.timedOutAt);
    assert.equal(state.budgetDeadline, null);
    await new Promise((resolve) => setTimeout(resolve, 2700));
    await assert.rejects(fs.access(path.join(root, 'late-change.txt')));
    await fs.writeFile(script, original);
    await call('agentflow_control', { runId, action: 'continue_fix' });
    await ready(call, runId);
    const recovered = await flow.getState(runId);
    assert.equal(recovered.round, 2);
    assert.equal(recovered.budget.executions, 2);
    assert.equal(recovered.lastExecutor.timeoutReason, undefined);
    assert.equal(recovered.lastExecutor.timeoutDeadline - Date.parse(recovered.lastExecutor.modelPermitIssuedAt), 1200);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('正式迁移清除旧批次截止并保留全部历史，拒绝活动执行器、缺授权和过期凭据', async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, timeLimitScope: 'batch' });
    await ready(call, runId);
    await flow.updateState(runId, (s) => {
      s.phase = 'BLOCKED'; s.gateReason = 'MAX_DURATION';
      s.budgetDeadline = Date.now() - 1000;
      return s;
    });
    const before = await flow.getState(runId);
    const update = { confirm: true, expectedDeadline: before.budgetDeadline, maxDurationMs: 3600000,
      authorizationSource: '用户要求取消整批一小时时限，当前批次改为每次任务独立计时' };
    const migrate = (value) => call('agentflow_control', { runId, action: 'use_execution_timeout', timePolicyUpdate: value });
    await assert.rejects(migrate({ ...update, confirm: false }));
    await assert.rejects(migrate({ ...update, expectedDeadline: before.budgetDeadline - 1 }), /期限已变化/);
    await flow.updateState(runId, (s) => { s.executor = { executionId: '尚未退出' }; return s; });
    await assert.rejects(migrate(update), /执行器已确认退出/);
    await flow.updateState(runId, (s) => { s.executor = null; return s; });
    const changed = await migrate(update);
    assert.ok(changed.snapshot.allowedActions.includes('continue_fix'));
    const after = await flow.getState(runId);
    for (const key of ['runId', 'round', 'roundLimit', 'tasks', 'completedTasks', 'budget', 'tokenUsage', 'lastExecution', 'lastRoundDir', 'nodeReceipts']) {
      assert.deepEqual(after[key], before[key]);
    }
    assert.equal(after.policy.timeLimitScope, 'execution');
    assert.equal(after.budgetDeadline, null);
    assert.equal(after.timePolicyUpdates.length, 1);
    await assert.rejects(migrate(update), /期限已变化/);
    await call('agentflow_control', { runId, action: 'continue_fix' });
    await ready(call, runId);
    assert.equal((await flow.getState(runId)).budget.executions, before.budget.executions);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);
