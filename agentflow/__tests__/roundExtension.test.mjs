import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture, start, ready } from './dialogue-fixture.mjs';
import { continueMode } from '../recovery.mjs';

test('仅身份探测在本轮许可前失败可以原轮重试，有本轮执行器或未知身份则拒绝', () => {
  const state = {
    phase: 'ERROR', gateReason: 'UNEXPECTED_ERROR', failedPhase: 'ANTIGRAVITY_EXECUTING',
    activity: '原生查询进程退出：PermissionError: 系统启动身份探测失败', round: 4,
    executor: null, lastExecutor: { cleanupConfirmedAt: '已核实退出', identity: { round: 3 } },
    tasks: [{ id: 'T005' }], currentTaskIndex: 0,
  };
  assert.equal(continueMode(state), 'retry_preflight');
  assert.equal(continueMode({ ...state, executor: { executionId: '仍登记' } }), null);
  assert.equal(continueMode({ ...state, lastExecutor: { cleanupConfirmedAt: '已退出', identity: { round: 4 } } }), null);
  const unstarted = { cleanupConfirmedAt: '已退出', identity: { round: 4 }, unstarted: true };
  assert.equal(continueMode({ ...state, lastExecutor: unstarted }), 'retry_preflight');
  assert.equal(continueMode({ ...state, lastExecutor: { ...unstarted, modelPermitIssuedAt: '已发许可' } }), null);
  assert.equal(continueMode({ ...state, lastExecutor: null }), null);
  assert.equal(continueMode({ ...state, activity: '无关的原生查询错误' }), null);
});

test('单轮授权保留原计数，不派发模型，显式恢复只执行一次且不再递增轮次', async () => {
  await fixture(async ({ call, flow, root, planPath }) => {
    // 准备真实stdio状态和已清理的受控执行器。
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, tokenLimitScope: 'task' });
    await ready(call, runId);
    await flow.updateState(runId, s => {
      s.phase = 'BLOCKED'; s.gateReason = 'MAX_REVIEW_ROUNDS';
      s.round = 4; s.roundLimit = 3; s.pendingAction = 'execute';
      s.lastExecution.status = 'ERROR'; s.reviewRequest = null;
      return s;
    });
    const before = await flow.getState(runId);
    const countCalls = async () => (await fs.readFile(path.join(root, '.agentflow/calls.jsonl'), 'utf8')).trim().split('\n').length;
    const initialCalls = await countCalls();
    const extension = { confirm: true, expectedLimit: 3, expectedRound: 4, authorizationSource: '用户获知三轮上限后明确授权本次再重试一次' };
    const extend = roundExtension => call('agentflow_control', { runId, action: 'extend_rounds', roundExtension });

    // 异常输入、旧凭据、未清理和其他预算都不能绕过门控。
    await assert.rejects(extend({ ...extension, confirm: false }));
    await assert.rejects(extend({ ...extension, authorizationSource: '' }));
    await assert.rejects(extend({ ...extension, expectedLimit: 2 }), /轮次或上限/);
    await assert.rejects(extend({ ...extension, expectedRound: 5 }), /轮次或上限/);
    await flow.updateState(runId, s => { s.executor = { executionId: '未退出' }; return s; });
    await assert.rejects(extend(extension), /执行器退出/);
    await flow.updateState(runId, s => { s.executor = null; s.policy.maxExecutions = s.budget.executions; return s; });
    await assert.rejects(extend(extension), /其他累计预算/);
    await flow.updateState(runId, s => { s.policy.maxExecutions = before.policy.maxExecutions; s.policy.maxTotalTokens = s.tokenUsage.totalTokens; return s; });
    await assert.rejects(extend(extension), /其他累计预算/);
    await flow.updateState(runId, s => { s.policy.maxTotalTokens = before.policy.maxTotalTokens; s.controllerToken = '接手方控制凭据'; return s; });
    await assert.rejects(extend(extension), /控制凭据/);
    await flow.updateState(runId, s => { delete s.controllerToken; return s; });

    // 正常追加仅登记一轮，历史、累计预算和任务原上限保留。
    const accepted = await extend(extension);
    assert.equal(accepted.snapshot.phase, 'BLOCKED');
    assert.ok(accepted.snapshot.allowedActions.includes('continue_fix'));
    const after = await flow.getState(runId);
    assert.equal(after.roundLimit, 4);
    for (const key of ['runId', 'round', 'budget', 'tokenUsage', 'tasks', 'lastExecution', 'lastRoundDir', 'gateReason', 'policy', 'repository', 'recoveryBaseline']) {
      assert.deepEqual(after[key], before[key], key);
    }
    assert.equal(after.roundExtensions.length, 1);
    assert.equal(after.roundExtensions[0].taskId, 'T001');
    assert.equal(await countCalls(), initialCalls);
    await assert.rejects(extend(extension), /轮次或上限/);

    // 真实恢复消费授权，不产生第五轮或重复派发。
    const resumed = await call('agentflow_control', { runId, action: 'continue_fix' });
    assert.equal(resumed.snapshot.round, 4);
    await assert.rejects(call('agentflow_control', { runId, action: 'continue_fix' }));
    await ready(call, runId);
    const completed = await flow.getState(runId);
    assert.equal(await countCalls(), initialCalls + 1);
    assert.equal(completed.round, 4);
    assert.equal(completed.budget.executions, before.budget.executions + 1);
    assert.equal(completed.pendingRoundExtension, undefined);
    assert.ok(completed.roundExtensions[0].resumedAt);
    await call('agentflow_control', { runId, action: 'stop' });
    await assert.rejects(extend({ ...extension, expectedLimit: 4, expectedRound: 5 }), /阻塞/);
  });
}, 30000);
