import { test, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { restoreInterruptedProgress } from '../interrupted-progress.mjs';
import { executionIdentity } from '../execution-identity.mjs';
import { continueMode } from '../recovery.mjs';
import { fixture, start, ready, review } from './dialogue-fixture.mjs';

async function sample(verify) {
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentflow-progress-'));
  const state = { runId: 'run', protocolVersion: '1.4.0', tasks: [{ id: 'T003' }], currentTaskIndex: 0,
    round: 2, dispatchEpoch: 4, controllerEpoch: 3, executor: null, reviewRequest: null,
    interruptedAction: 'execute', lastReview: { verdict: 'FAIL' },
    lastExecution: { status: 'ERROR', error: 'connection reset by peer', usage: { total_tokens: 15 } },
    lastRoundDir: path.join(runtimeDir, 'runs', 'run', 'round-02'), budget: { executions: 13 } };
  state.lastExecutor = { identity: executionIdentity(state), cleanupConfirmedAt: 'confirmed' };
  state.networkRetry = { identity: executionIdentity(state), nextRetryAt: 1 };
  await fs.mkdir(state.lastRoundDir, { recursive: true });
  await fs.writeFile(path.join(state.lastRoundDir, 'network-attempt.result.json'), JSON.stringify(state.lastExecution));
  try { await verify(state, { runtimeDir }); } finally { await fs.rm(runtimeDir, { recursive: true, force: true }); }
}

test('上一轮FAIL不阻断同轮网络中断恢复，保留账目与退出证据', async () => {
  await sample(async (state, flow) => {
    const before = structuredClone(state);
    expect(await restoreInterruptedProgress(flow, state)).toBe(true);
    expect(continueMode(state)).toBe('retry_preflight');
    for (const key of ['round', 'budget', 'lastReview', 'lastExecution', 'lastExecutor', 'networkRetry']) {
      expect(state[key]).toEqual(before[key]);
    }
    expect(state.recoveryBaseline.statusFile).toBe(path.join(state.lastRoundDir, 'before.status.txt'));
    state.dispatchEpoch++;
    expect(continueMode(state)).not.toBe('retry_preflight');
  });
});

test.each(['活执行器', '退出证明', '原生身份', '重试身份', '当前验收', '非网络错误', '磁盘结果', '越界路径'])('拒绝不完整中断证据：%s', async (scenario) => {
  await sample(async (state, flow) => {
    if (scenario === '活执行器') state.executor = { executionId: 'live' };
    if (scenario === '退出证明') delete state.lastExecutor.cleanupConfirmedAt;
    if (scenario === '原生身份') state.lastExecutor.identity.round--;
    if (scenario === '重试身份') state.networkRetry.identity.dispatchEpoch--;
    if (scenario === '当前验收') state.reviewRequest = { requestId: 'current' };
    if (scenario === '非网络错误') state.lastExecution.error = 'invalid argument';
    if (scenario === '磁盘结果') await fs.writeFile(path.join(state.lastRoundDir, 'network-attempt.result.json'), '{}');
    if (scenario === '越界路径') state.lastRoundDir = os.tmpdir();
    const before = structuredClone(state);
    expect(await restoreInterruptedProgress(flow, state)).toBe(false);
    expect(state).toEqual(before);
  });
});

test('正式MCP进度核对与继续保持同轮、保留旧FAIL且恢复本轮真实实施', async () => {
  await fixture(async ({ root, call, flow, planPath }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    await flow.updateState(runId, async (state) => {
      state.phase = 'ERROR'; state.gateReason = 'REPOSITORY_CHANGED';
      state.interruptedAction = 'execute'; state.reviewRequest = null;
      state.lastReview = review('FAIL');
      state.lastExecution = { status: 'ERROR', error: 'connection reset by peer', usage: { total_tokens: 15 } };
      state.networkRetry = { identity: executionIdentity(state), nextRetryAt: 1 };
      // 网络重连保护抛错发生在最终实施报告生成之前。
      await fs.unlink(path.join(state.lastRoundDir, 'antigravity.result.json'));
      await fs.writeFile(path.join(state.lastRoundDir, 'network-attempt.result.json'), JSON.stringify(state.lastExecution));
      return state;
    });
    const before = await flow.getState(runId);
    const source = await fs.readFile(path.join(root, planPath), 'utf8');
    const current = source + '\n<!-- agentflow:progress:start -->\n中断记录\n<!-- agentflow:progress:end -->\n';
    await fs.writeFile(path.join(root, planPath), current);
    const proof = { beforeHash: before.repository.planHash,
      afterHash: crypto.createHash('sha256').update(current).digest('hex'),
      evidence: '批准正文逐字一致，仅文末进度记录变化，当前原生退出与磁盘网络失败证据完整。' };
    await call('agentflow_control', { runId, action: 'accept_changes', planUpdateVerified: proof });
    const accepted = await flow.getState(runId);
    expect(accepted.budget).toEqual(before.budget);
    expect(accepted.lastReview).toEqual(before.lastReview);
    expect(accepted.round).toBe(before.round);
    await expect(call('agentflow_control', { runId, action: 'accept_changes', planUpdateVerified: proof })).rejects.toThrow();
    await call('agentflow_control', { runId, action: 'continue_fix' });
    const done = await ready(call, runId);
    expect(done.round).toBe(before.round);
    expect(done.budget.executions).toBe(before.budget.executions + 1);
    expect((await flow.getState(runId)).networkProgressRecovery).toBeUndefined();
    const calls = (await fs.readFile(path.join(root, '.agentflow/calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    expect(calls.at(-1)).not.toContain('--conversation');
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 25_000);

test('正式继续先核对重复用量，证据完整才解除误触额度且沿同轮新会话恢复', async () => {
  await fixture(async ({ root, call, flow, planPath }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    await flow.updateState(runId, async (s) => {
      const first = s.lastRoundDir;
      await fs.unlink(path.join(first, 'antigravity.result.json'));
      const second = path.join(path.dirname(first), 'round-01-attempt-02');
      await fs.mkdir(second);
      for (const [directory, total, index, step] of [[first, 25, 2, 25], [second, 30, 4, 5]]) {
        const result = { status: 'ERROR', conversation_id: 'cumulative', last_step_index: index, usage: { total_tokens: total } };
        await fs.writeFile(path.join(directory, 'network-attempt.result.json'), JSON.stringify(result));
        await fs.writeFile(path.join(directory, 'antigravity.events.jsonl'), JSON.stringify({ step_update: { step_index: index - 1, usage: { total_tokens: step } } }));
        s.lastExecution = result;
      }
      s.phase = 'BLOCKED'; s.gateReason = 'MAX_TOKENS'; s.reviewRequest = null;
      s.policy.maxTotalTokens = 50; s.tokenUsage.totalTokens = 55;
      s.taskTokenUsage.T001.totalTokens = 55;
      s.lastRoundDir = second; s.networkRetry = { totalRetries: 0, identity: executionIdentity(s) };
      s.nodeAttempts.T001 = 2;
      return s;
    });
    const before = await flow.getState(runId);
    await call('agentflow_control', { runId, action: 'continue_fix' });
    const done = await ready(call, runId);
    const state = await flow.getState(runId);
    expect(done.round).toBe(before.round);
    expect(state.tokenUsage.totalTokens).toBe(45);
    expect(state.policy.maxTotalTokens).toBe(50);
    expect(state.budget.executions).toBe(before.budget.executions + 1);
    expect(state.networkUsageCorrections.at(-1).removedDuplicates.totalTokens).toBe(25);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 25_000);
