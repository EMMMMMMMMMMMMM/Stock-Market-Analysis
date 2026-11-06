import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { policySchema } from '../contracts.mjs';
import { budgetReason } from '../budget.mjs';
import { tokenBudget, recordTaskUsage } from '../task-token-budget.mjs';
import { ensureRoundBudget, recordRoundUsage, recordExecutionPermit, currentRoundBudget } from '../round-budget.mjs';
import { advanceNode } from '../progression.mjs';
import { continueMode } from '../recovery.mjs';
import { fixture, start, ready, review, task } from './dialogue-fixture.mjs';

const usage = n => ({ usage: { total_tokens: n } });
test('真实MCP省略作用域时新批默认round，独立建立首轮账页', async () => {
  await fixture(async ({ call, flow, planPath }) => {
    const source = await call('agentflow_prepare_plan', { planPath });
    const prepared = await call('agentflow_prepare_plan', { planPath, planHash: source.planHash,
      workflow: { planTitle: '新默认策略', tasks: [task] } });
    const { snapshot } = await call('agentflow_start', { preparedId: prepared.preparedId, policy: { rotateChats: false } });
    await ready(call, snapshot.runId);
    const s = await flow.getState(snapshot.runId);
    assert.equal(s.policy.tokenLimitScope, 'round');
    assert.equal(currentRoundBudget(s).executions, 1);
    assert.equal(tokenBudget(s).usedTokens, 15);
    const args = JSON.parse((await fs.readFile(path.join(flow.projectRoot, '.agentflow/calls.jsonl'), 'utf8')).trim());
    assert.equal(args[args.indexOf('--print-timeout') + 1], '0');
    await call('agentflow_control', { runId: snapshot.runId, action: 'stop' });
  });
}, 20000);
/** 真实CLI接续返回会话累计用量；替身也必须增长，不能把累计值不变当作新消耗。 */
async function cumulativeFixture(root) {
  const file = path.join(root, 'fake-agy.mjs');
  const source = await fs.readFile(file, 'utf8');
  const count = "fs.readFileSync('.agentflow/calls.jsonl', 'utf8').trim().split('\\n').length";
  const updated = source.replace('usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 100, total_tokens: 15 }',
    `usage: { input_tokens: 10 * (${count}), output_tokens: 5 * (${count}), cache_read_tokens: 100 * (${count}), total_tokens: 15 * (${count}) }`);
  await fs.writeFile(file, updated.replace('console.log(JSON.stringify({ event: "result"',
    `console.log(JSON.stringify({event:'step_update',step_update:{step_index:(${count}),step_type:'agent_response',state:'DONE',usage:{input_tokens:10,output_tokens:5,cache_read_tokens:100,total_tokens:15}}}));\nconsole.log(JSON.stringify({ event: "result"`));
}
function state() {
  return { policy: policySchema.parse({ maxTotalTokens: 20, maxExecutions: 1 }), tasks: [task, { ...task, id: 'T002' }],
    currentTaskIndex: 0, round: 1, budget: { executions: 50 }, tokenUsage: { totalTokens: 999 }, timeline: [] };
}

test('默认每轮独立；新轮、新节点及新批次重置，历史Token和总执行次数保留', () => {
  const s = state();
  assert.equal(s.policy.tokenLimitScope, 'round');
  ensureRoundBudget(s);
  recordRoundUsage(s, usage(20)); recordExecutionPermit(s);
  currentRoundBudget(s).networkRetries = 3;
  s.networkRetry.totalRetries = 3;
  s.failureProgress = { count: 3 };
  assert.equal(budgetReason(s), 'MAX_TOKENS');
  assert.equal(budgetReason(s, { beforeExecution: true }), 'MAX_EXECUTIONS');
  s.round++;
  ensureRoundBudget(s);
  assert.equal(tokenBudget(s).remainingTokens, 20);
  assert.equal(budgetReason(s, { beforeExecution: true }), null);
  assert.equal(currentRoundBudget(s).executions, 0);
  assert.equal(s.networkRetry.totalRetries, 0);
  assert.equal(s.failureProgress, null);
  assert.equal(s.roundBudgets['T001:1'].usage.totalTokens, 20);
  assert.equal(s.roundBudgets['T001:1'].networkRetries, 3);
  recordRoundUsage(s, usage(10));
  advanceNode(s);
  assert.equal(tokenBudget(s).taskId, 'T002');
  assert.equal(tokenBudget(s).usedTokens, 0);
  assert.equal(s.tokenUsage.totalTokens, 999);
  assert.equal(s.budget.executions, 51);
  assert.equal(tokenBudget(state()).usedTokens, 0);
});

test('同轮重复准备及换聊天不刷新额度，未知用量不伪造报告，无限额度兼容', () => {
  const s = state();
  ensureRoundBudget(s); recordRoundUsage(s, usage(20));
  s.controllerEpoch = 2; s.dispatchEpoch = 3;
  ensureRoundBudget(s); recordRoundUsage(s, {});
  assert.equal(tokenBudget(s).usedTokens, 20);
  s.policy.maxTotalTokens = null;
  assert.equal(tokenBudget(s).remainingTokens, null);
  assert.equal(budgetReason(s), null);
  s.policy.tokenLimitScope = 'task'; recordTaskUsage(s, 'T001', usage(21));
  s.policy.maxTotalTokens = 20;
  assert.equal(budgetReason(s), 'MAX_TOKENS');
});

test('耗尽后需确认退出才能恢复；成功实施只复验，错误实施进入新轮', () => {
  const s = state();
  Object.assign(s, { phase: 'BLOCKED', gateReason: 'MAX_TOKENS', lastExecution: { status: 'ERROR' } });
  assert.equal(continueMode(s), null);
  s.lastExecutor = { cleanupConfirmedAt: '已确认' };
  assert.equal(continueMode(s), 'retry_execution');
  s.lastExecution.status = 'SUCCESS';
  assert.equal(continueMode(s), 'retry_review');
  s.executor = { executionId: '仍在运行' };
  assert.equal(continueMode(s), null);
});

test('真实stdio：旧最大整改轮数和累计执行次数不阻断新轮，各轮独立计额', async () => {
  await fixture(async ({ call, flow, planPath, root }) => {
    await cumulativeFixture(root);
    const { runId } = await start(call, planPath, [{ ...task, maxRounds: 1 }], {
      rotateChats: false, maxRounds: 1, maxTotalTokens: 20, maxExecutions: 1,
      tokenLimitScope: 'round',
    });
    for (let round = 1; round <= 3; round++) {
      await ready(call, runId);
      const s = await flow.getState(runId);
      assert.equal(s.round, round);
      assert.equal(tokenBudget(s).usedTokens, 15, JSON.stringify({ round, pages: s.roundBudgets, usage: s.tokenUsage }));
      assert.equal(s.budget.executions, round);
      assert.equal(s.tokenUsage.totalTokens, round * 15);
      assert.equal(currentRoundBudget(s).executions, 1);
      const context = await call('agentflow_review_context', { runId });
      await call('agentflow_submit_review', { runId, requestId: context.requestId, review: review(round === 3 ? 'PASS' : 'FAIL') });
    }
    assert.equal((await flow.getState(runId)).phase, 'WAITING_USER');
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('真实stdio迁移旧批：保留当轮占用/总账，不派发模型；下一轮才独立重置', async () => {
  await fixture(async ({ call, flow, planPath, root }) => {
    await cumulativeFixture(root);
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, tokenLimitScope: 'task' });
    await ready(call, runId);
    const before = await flow.getState(runId);
    const update = { confirm: true, expectedScope: 'task', authorizationSource: '用户明确同节点每轮额度和重试全部归零' };
    const invoke = v => call('agentflow_control', { runId, action: 'use_round_budget', roundBudgetUpdate: v });
    await assert.rejects(invoke({ ...update, confirm: false }));
    await assert.rejects(invoke({ ...update, expectedScope: 'batch' }), /作用域已变化/);
    await flow.updateState(runId, s => { s.executor = { executionId: '未退出' }; return s; });
    await assert.rejects(invoke(update), /退出/);
    await flow.updateState(runId, s => { s.executor = null; s.controllerToken = 'db00fe28-c1be-4782-a41d-6bbe31b0475a'; return s; });
    await assert.rejects(invoke(update), /凭据已失效/);
    await flow.updateState(runId, s => { delete s.controllerToken; return s; });
    await invoke(update);
    const after = await flow.getState(runId);
    assert.deepEqual(after.tokenUsage, before.tokenUsage);
    assert.deepEqual(after.budget, before.budget);
    assert.equal(after.round, before.round);
    assert.equal(tokenBudget(after).usedTokens, tokenBudget(before).usedTokens);
    assert.equal(after.phase, 'AWAITING_REVIEW');
    await assert.rejects(invoke(update), /作用域已变化/);
    const context = await call('agentflow_review_context', { runId });
    await call('agentflow_submit_review', { runId, requestId: context.requestId, review: review('FAIL') });
    await ready(call, runId);
    assert.equal(tokenBudget(await flow.getState(runId)).usedTokens, 15);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('仓库漂移拒绝迁移，保留旧作用域和总账，不因迁移启动模型', async () => {
  await fixture(async ({ call, flow, planPath, root }) => {
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, tokenLimitScope: 'task' });
    await ready(call, runId);
    const before = await flow.getState(runId);
    await fs.appendFile(path.join(root, planPath), '\n未经批准的新需求');
    await assert.rejects(call('agentflow_control', { runId, action: 'use_round_budget', roundBudgetUpdate: {
      confirm: true, expectedScope: 'task', authorizationSource: '用户要求每轮独立预算，仍须核验仓库',
    } }), /REPOSITORY_CHANGED/);
    const after = await flow.getState(runId);
    assert.equal(after.policy.tokenLimitScope, 'task');
    assert.deepEqual(after.tokenUsage, before.tokenUsage);
    assert.deepEqual(after.budget, before.budget);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 20000);
