import { test, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reconcilePriorNetworkUsage } from '../network-usage.mjs';
import { executionIdentity } from '../execution-identity.mjs';
import { advanceNode } from '../progression.mjs';

test('网络维护暂停恢复原逻辑轮次，暂停快照仅消费一次且正常复验仍递增', () => {
  const make = (network) => ({ tasks: [{ id: 'T005' }, { id: 'T006' }], currentTaskIndex: 0,
    pausedNodes: { T006: { round: 3, lastExecution: { status: 'ERROR' }, recoveryBaseline: { proof: '原基线' } } },
    ...(network ? { networkRetry: { totalRetries: 4, identity: { taskId: 'T006', round: 3 } } } : {}) });
  const state = make(true);
  advanceNode(state);
  expect(state.round).toBe(3);
  expect(state.pausedNodes.T006).toBeUndefined();
  expect(state.recoveryBaseline).toEqual({ proof: '原基线' });
  const ordinary = make(false);
  advanceNode(ordinary);
  expect(ordinary.round).toBe(4);
});

async function fixture(check, corrupt = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'network-usage-'));
  const directory = path.join(root, 'round-03');
  const reports = [10, 15, 20].map((total, index) => ({ status: 'ERROR', conversation_id: '累计会话',
    last_step_index: index * 2 + 2, usage: { total_tokens: total } }));
  let state = { runId: 'run_usage', tasks: [{ id: 'T006' }], currentTaskIndex: 0, round: 3,
    phase: 'ANTIGRAVITY_EXECUTING', budget: { executions: 20 }, timeline: [],
    networkRetry: { totalRetries: 2, identity: { taskId: 'T006', round: 3 } },
    lastExecution: reports[2], tokenUsage: { totalTokens: 145, reportedExecutions: 11 } };
  const flow = { getState: async () => structuredClone(state), updateState: async (_, change) => {
    state = await change(structuredClone(state)); return structuredClone(state);
  } };
  try {
    for (let i = 0; i < 3; i++) {
      const dir = i ? path.join(directory, `network-retry-0${i}`) : directory;
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'network-attempt.result.json'), JSON.stringify(reports[i]));
      await fs.writeFile(path.join(dir, 'antigravity.events.jsonl'), JSON.stringify({ step_update: {
        step_index: i * 2 + 1, usage: { total_tokens: i === 0 ? 10 : corrupt ? 4 : 5 }
      } }) + '\n');
    }
    await check({ flow, state: () => state, root, directory, run: () => reconcilePriorNetworkUsage(flow, state.runId,
      executionIdentity(state), path.join(root, 'round-03-attempt-04')) });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

test('逐步响应证明会话报告累计，仅扣除重复部分，原账／次数／审计保留且不重复修正', async () => {
  await fixture(async ({ run, state }) => {
    await run();
    expect(state().tokenUsage).toEqual({ totalTokens: 120, reportedExecutions: 11 });
    expect(state().budget.executions).toBe(20);
    expect(state().networkUsageCorrections[0].before.totalTokens).toBe(145);
    expect(state().networkUsageCorrections[0].removedDuplicates.totalTokens).toBe(25);
    await run();
    expect(state().tokenUsage.totalTokens).toBe(120);
    expect(state().networkUsageCorrections).toHaveLength(1);
  });
});

test('逐步用量不能印证报告差额时保留原账，不猜测或清零', async () => {
  await fixture(async ({ run, state }) => {
    await run();
    expect(state().tokenUsage.totalTokens).toBe(145);
    expect(state().networkUsageCorrections).toBeUndefined();
  }, true);
});

test('人工恢复使重试计数归零后，仍凭同轮逐步证据识别累计报告重复加账', async () => {
  await fixture(async ({ flow, run, state }) => {
    await flow.updateState('run_usage', (s) => { s.networkRetry.totalRetries = 0; return s; });
    await run();
    expect(state().tokenUsage.totalTokens).toBe(120);
    expect(state().budget.executions).toBe(20);
  });
});

test('中断执行有步骤用量但无最终报告时标记未知，不当成零耗用', async () => {
  await fixture(async ({ run, state, directory }) => {
    const dir = path.join(directory, 'network-retry-03');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'antigravity.events.jsonl'), JSON.stringify({ step_update: {
      step_index: 7, usage: { total_tokens: 3 }
    } }) + '\n');
    await run();
    expect(state().budget.unknownUsage).toBe(true);
    expect(state().networkUsageCorrections[0].incomplete).toBe(true);
    expect(state().tokenUsage.totalTokens).toBe(120);
  });
});
