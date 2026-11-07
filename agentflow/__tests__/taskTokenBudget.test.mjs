import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tokenBudget, recordTaskUsage, reconstructTaskUsage } from '../task-token-budget.mjs';
import { budgetReason } from '../budget.mjs';
import { publicState } from '../state-view.mjs';
import { advanceNode } from '../progression.mjs';
import { fixture, start, ready, review, task } from './dialogue-fixture.mjs';

test('任务额度在进入新任务时独立，同节点重试及历史复验不清零，整批总账保留', () => {
  const state = { policy: { tokenLimitScope: 'task', maxTotalTokens: 100 }, tasks: [{ id: 'T001' }, { id: 'T002' }], currentTaskIndex: 0, tokenUsage: { totalTokens: 100 }, taskTokenUsage: { T001: { totalTokens: 100 } }, round: 3 };
  assert.equal(budgetReason(state), 'MAX_TOKENS');
  state.round++;
  assert.equal(budgetReason(state), 'MAX_TOKENS');
  advanceNode(state);
  assert.equal(tokenBudget(state).remainingTokens, 100);
  assert.equal(state.tokenUsage.totalTokens, 100);
  recordTaskUsage(state, 'T002', { usage: { total_tokens: 20 } });
  assert.equal(publicState(state).tokenBudget.remainingTokens, 80);
  state.currentTaskIndex = 0;
  assert.equal(budgetReason(state), 'MAX_TOKENS');
  state.finalizing = true;
  assert.equal(tokenBudget(state).taskId, 'TFINAL');
  assert.equal(tokenBudget(state).remainingTokens, 100);
});

test('缺范围的旧批保留整批额度，无限额度及未知用量不伪造为零报告', () => {
  const s = { policy: { maxTotalTokens: 100 }, tokenUsage: { totalTokens: 100 }, tasks: [task], currentTaskIndex: 0 };
  assert.equal(tokenBudget(s).scope, 'batch');
  assert.equal(budgetReason(s), 'MAX_TOKENS');
  s.policy.maxTotalTokens = null;
  assert.equal(budgetReason(s), null);
  assert.equal(tokenBudget(s).remainingTokens, null);
  recordTaskUsage(s, 'T001', {});
  assert.equal(s.taskTokenUsage.T001, null);
});

test('正式迁移核对真实逐次报告，保留闸门及全部计数，重复／无授权／未退出／漂移拒绝', async () => {
  await fixture(async ({ call, planPath, flow, root }) => {
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, tokenLimitScope: 'batch' });
    await ready(call, runId);
    const before = await flow.getState(runId);
    const update = { confirm: true, expectedScope: 'batch', authorizationSource: '用户明确每个任务完成后下一个任务重新获得完整Token额度' };
    const invoke = v => call('agentflow_control', { runId, action: 'use_task_token_limit', tokenScopeUpdate: v });
    await assert.rejects(invoke({ ...update, confirm: false }));
    await flow.updateState(runId, s => { s.executor = { executionId: '未退出' }; return s; });
    await assert.rejects(invoke(update), /退出/);
    await flow.updateState(runId, s => { s.executor = null; s.tokenUsage.totalTokens++; return s; });
    await assert.rejects(invoke(update), /总账不一致/);
    await flow.updateState(runId, s => { s.tokenUsage = before.tokenUsage; return s; });
    const snapshot = await invoke(update);
    assert.equal(snapshot.snapshot.tokenBudget.scope, 'task');
    const after = await flow.getState(runId);
    for (const key of ['round', 'roundLimit', 'budget', 'tokenUsage', 'phase', 'gateReason', 'executor', 'reviewRequest', 'budgetDeadline']) assert.deepEqual(after[key], before[key], key);
    assert.equal(after.taskTokenUsage.T001.totalTokens, before.tokenUsage.totalTokens);
    assert.equal(after.tokenScopeUpdates.length, 1);
    await assert.rejects(invoke(update), /范围已变化/);
    const directory = path.dirname(flow.stateFile(runId));
    await fs.mkdir(path.join(directory, 'T999', 'probe'), { recursive: true });
    await fs.writeFile(path.join(directory, 'T999', 'probe', 'network-attempt.result.json'), JSON.stringify({ usage: {} }));
    await assert.rejects(reconstructTaskUsage(directory, before.tokenUsage), /用量缺失/);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 20000);

test('显式旧任务额度经真实两节点推进不会清除旧节点与整批账', async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task, { ...task, id: 'T002', dependsOn: ['T001'] }], { rotateChats: false, tokenLimitScope: 'task' });
    await ready(call, runId);
    let s = await flow.getState(runId);
    assert.equal(s.policy.tokenLimitScope, 'task');
    const context = await call('agentflow_review_context', { runId });
    await call('agentflow_submit_review', { runId, requestId: context.requestId, review: review() });
    await call('agentflow_control', { runId, action: 'next' });
    await ready(call, runId);
    s = await flow.getState(runId);
    assert.equal(s.taskTokenUsage.T001.totalTokens, 15);
    assert.equal(s.taskTokenUsage.T002.totalTokens, 15);
    assert.equal(s.tokenUsage.totalTokens, 30);
    assert.equal(tokenBudget(s).usedTokens, 15);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 20000);
