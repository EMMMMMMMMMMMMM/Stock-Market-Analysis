import { test, expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runWithNetworkRetry, isRetryableInterruption, NETWORK_RETRY_DELAY_MS } from '../network-retry.mjs';
import { modelConnectionProgress } from '../network-events.mjs';
import { executionIdentity } from '../execution-identity.mjs';

const failed = { status: 'ERROR', error: 'API request failed: unexpected EOF', conversation_id: '同一会话', usage: { total_tokens: 7 } };
const success = { status: 'SUCCESS', conversation_id: '同一会话', usage: { total_tokens: 11 } };

async function scenario(check, options = {}) {
  const logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentflow-network-'));
  let clock = 0;
  let state = { runId: 'run_network', tasks: [{ id: 'T006' }], currentTaskIndex: 0, round: 2,
    phase: 'ANTIGRAVITY_EXECUTING', budget: { executions: 8 }, timeline: [],
    policy: { timeLimitScope: 'execution', maxExecutions: 30, maxTotalTokens: null },
    lastExecutor: { cleanupConfirmedAt: '已清理' }, ...options };
  const flow = {
    getState: async () => structuredClone(state),
    updateState: async (_, change) => { state = await change(structuredClone(state)); return structuredClone(state); }
  };
  const waits = [];
  const verifyRepository = vi.fn();
  const run = (execute, wait) => runWithNetworkRetry({ flow, runId: state.runId,
    identity: executionIdentity(state), logDir, verifyRepository, execute: async (args) => {
      state.budget.executions++;
      return execute(args);
    }, now: () => clock, wait: wait || (async (ms) => { waits.push(ms); clock += ms; }) });
  try { await check({ run, flow, state: () => state, waits, verifyRepository, logDir }); }
  finally { await fs.rm(logDir, { recursive: true, force: true }); }
}

test.each(['EOF', 'unexpected EOF', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'socket hang up', 'TLS handshake timeout', 'HTTP 503'])('暂时网络错误允许恢复：%s', (error) => {
  expect(isRetryableInterruption({ status: 'ERROR', error })).toBe(true);
});

test.each(['FAILED_PRECONDITION 400 location is not supported', 'PERMISSION_DENIED 403 EOF', 'UNAUTHENTICATED', 'API Key invalid', '测试断言失败', 'Antigravity exited with code 1'])('永久或不明错误不得猜测为网络失败：%s', (error) => {
  expect(isRetryableInterruption({ status: 'ERROR', error, response: '正文提到EOF' })).toBe(false);
});

test('初始化／工具／旧历史不清零，仅新请求后的实际生成响应证明恢复', () => {
  const step = { step_index: 11, state: 'DONE', step_type: 'agent_response', usage: { total_tokens: 10 } };
  expect(modelConnectionProgress(step, 10)).toBe(true);
  expect(modelConnectionProgress(step, null)).toBe(false);
  expect(modelConnectionProgress(step, 12)).toBe(false);
  expect(modelConnectionProgress({ ...step, step_type: 'tool' }, 10)).toBe(false);
  expect(modelConnectionProgress({ ...step, usage: {} }, 10)).toBe(false);
  expect(modelConnectionProgress({ ...step, state: 'ACTIVE', text_delta: '新增响应' }, 10)).toBe(true);
  expect(isRetryableInterruption({ status: 'SUCCESS', error: 'EOF' })).toBe(false);
});

test('真实生成后才出现地区错误可重连，启动即拒绝与鉴权错误保持阻塞', async () => {
  const regional = { ...failed, error: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.' };
  expect(isRetryableInterruption(regional)).toBe(false);
  expect(isRetryableInterruption(regional, true)).toBe(true);
  expect(isRetryableInterruption({ ...failed, error: 'UNAUTHENTICATED 401' }, true)).toBe(false);
  await scenario(async ({ run, state, waits }) => {
    let calls = 0;
    await run(async ({ onConnected }) => {
      calls++;
      if (calls === 1) { await onConnected(); return regional; }
      return success;
    });
    expect(calls).toBe(2);
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(30_000);
    expect(state().networkRetry).toMatchObject({ totalRetries: 1, consecutiveRetries: 0 });
  });
});

test('断线后准确等待30秒，新会话恢复磁盘进度，日志分别保存且累计用量不重置', async () => {
  await scenario(async ({ run, state, waits, verifyRepository, logDir }) => {
    const execute = vi.fn().mockResolvedValueOnce(failed).mockResolvedValueOnce(success);
    expect(await run(execute)).toEqual(success);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(NETWORK_RETRY_DELAY_MS);
    expect(execute.mock.calls[1][0]).toMatchObject({ conversationId: null, lastStepIndex: -1, reconnecting: true });
    expect(verifyRepository).toHaveBeenCalledTimes(1);
    expect(state().round).toBe(2);
    expect(state().budget.executions).toBe(10);
    expect(state().tokenUsage.totalTokens).toBe(18);
    expect(state().networkRetry).toMatchObject({ consecutiveRetries: 0, totalRetries: 1, nextRetryAt: null });
    expect(JSON.parse(await fs.readFile(path.join(logDir, 'network-attempt.result.json')))).toEqual(failed);
    expect(JSON.parse(await fs.readFile(path.join(logDir, 'network-retry-01/network-attempt.result.json')))).toEqual(success);
  });
});

test('首次失败后仅追加三次，累计等待90秒，初始化不能无限清零', async () => {
  await scenario(async ({ run, state, waits }) => {
    const execute = vi.fn().mockResolvedValue(failed);
    expect(await run(execute)).toEqual(failed);
    expect(execute).toHaveBeenCalledTimes(4);
    expect(state().networkRetry.consecutiveRetries).toBe(3);
    expect(state().networkRetry.totalRetries).toBe(3);
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(90_000);
    expect(state().tokenUsage.totalTokens).toBe(28);
  });
});

test('重连有效响应后再次断线，连续计数从1重新开始，累计用量仍保留', async () => {
  await scenario(async ({ run, state }) => {
    let attempts = 0;
    await run(async ({ onConnected }) => {
      attempts++;
      if (attempts === 3) await onConnected();
      return attempts === 6 ? success : failed;
    });
    expect(attempts).toBe(6);
    expect(state().timeline.filter((event) => event.type === 'network_retry').map((event) => event.message)).toEqual([
      '网络中断，30秒后自动重连（1/3）', '网络中断，30秒后自动重连（2/3）',
      '网络中断，30秒后自动重连（1/3）', '网络中断，30秒后自动重连（2/3）', '网络中断，30秒后自动重连（3/3）'
    ]);
    expect(state().networkRetry.totalRetries).toBe(5);
    expect(state().networkRetry.consecutiveRetries).toBe(0);
    expect(state().tokenUsage.totalTokens).toBe(46);
  });
});

test.each(['STOPPED', 'STOPPING', 'PAUSING', 'HANDOFF_REQUIRED'])('等待期间%s立即结束且不得再派发', async (phase) => {
  await scenario(async ({ run, state }) => {
    const execute = vi.fn().mockResolvedValue(failed);
    expect(await run(execute, async () => { state().phase = phase; })).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

test('控制代次变化拒绝迟到重连，仓库变化不得派发', async () => {
  await scenario(async ({ run, state }) => {
    const execute = vi.fn().mockResolvedValue(failed);
    expect(await run(execute, async () => { state().controllerEpoch = 1; })).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });
  await scenario(async ({ run, verifyRepository }) => {
    verifyRepository.mockRejectedValue(new Error('REPOSITORY_CHANGED'));
    const execute = vi.fn().mockResolvedValue(failed);
    await expect(run(execute)).rejects.toThrow('REPOSITORY_CHANGED');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

test.each(['MAX_EXECUTIONS', 'MAX_TOKENS', 'MAX_DURATION'])('预算%s禁止自动重连', async (reason) => {
  await scenario(async ({ run, state }) => {
    const execute = vi.fn().mockResolvedValue(failed);
    expect(await run(execute)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(state().gateReason).toBe(reason);
  }, reason === 'MAX_EXECUTIONS' ? { policy: { maxExecutions: 9 } }
    : reason === 'MAX_TOKENS' ? { policy: { maxTotalTokens: 7 } }
      : { policy: { timeLimitScope: 'batch' }, budgetDeadline: 1 });
});

test('原生清空未确认、显式超时和非网络失败均不自动重连', async () => {
  for (const options of [{ executor: { executionId: '未知' } }, { lastExecutor: {} }, {
    lastExecutor: { cleanupConfirmedAt: '已清理', timeoutReason: 'EXECUTION_TIMEOUT', timedOutAt: '已超时',
      identity: { runId: 'run_network', taskId: 'T006', round: 2, dispatchEpoch: 0, controllerEpoch: 0 } }
  }]) {
    await scenario(async ({ run }) => {
      const execute = vi.fn().mockResolvedValue(failed);
      expect(await run(execute)).toEqual(failed);
      expect(execute).toHaveBeenCalledTimes(1);
    }, options);
  }
  await scenario(async ({ run }) => {
    const execute = vi.fn().mockResolvedValue({ ...failed, error: '断言失败' });
    await run(execute);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
