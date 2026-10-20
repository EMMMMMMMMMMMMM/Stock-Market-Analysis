import { test, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fixture, start } from './dialogue-fixture.mjs';
import { verifyRetryRepository } from '../network-retry.mjs';
import { repositoryVersion } from '../repository-guard.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function installFailure(root) {
  await fs.writeFile(path.join(root, 'fake-agy.mjs'), `#!/usr/bin/env node
import fs from 'node:fs';
const file = '.agentflow/network-calls.json';
const calls = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : [];
calls.push({ at: Date.now(), args: process.argv.slice(2) });
fs.writeFileSync(file, JSON.stringify(calls));
console.log(JSON.stringify({ event: 'init', conversation_id: 'network-session' }));
if (calls.length === 1) {
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'API request failed: EOF', conversation_id: 'network-session', usage: { total_tokens: 9 } } }));
} else {
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 10, state: 'DONE', step_type: 'user_input' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 11, state: 'DONE', step_type: 'agent_response', usage: { total_tokens: 12 } } }));
  fs.writeFileSync('probe.txt', '完成');
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'network-session', usage: { total_tokens: 12 } } }));
}
`);
}

async function until(flow, runId, predicate, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await flow.getState(runId);
    if (predicate(state)) return state;
    if (['ERROR', 'BLOCKED'].includes(state.phase)) throw new Error(state.activity);
    await delay(100);
  }
  throw new Error('受控网络重连未达到预期状态');
}

test('真实stdio首次EOF后等待30秒再连接，原生清空、计数／日志／人工验收均保留', async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await installFailure(root);
    const { runId } = await start(call, planPath);
    await until(flow, runId, (s) => s.networkRetry?.nextRetryAt);
    const waiting = await flow.getState(runId);
    expect(waiting.phase).toBe('ANTIGRAVITY_EXECUTING');
    expect(waiting.executor).toBeNull();
    expect(waiting.lastExecutor.cleanupConfirmedAt).toBeTruthy();
    const done = await until(flow, runId, (s) => s.phase === 'AWAITING_REVIEW');
    const calls = JSON.parse(await fs.readFile(path.join(root, '.agentflow/network-calls.json')));
    expect(calls).toHaveLength(2);
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(30_000);
    expect(calls[1].args).not.toContain('--conversation');
    expect(done.round).toBe(1);
    expect(done.budget.executions).toBe(2);
    expect(done.tokenUsage.totalTokens).toBe(21);
    expect(done.networkRetry).toMatchObject({ consecutiveRetries: 0, totalRetries: 1, nextRetryAt: null });
    expect(done.timeline.some((event) => event.type === 'network_recovered')).toBe(true);
    expect(done.completedTasks).toBe(0);
    expect(done.executor).toBeNull();
    expect(JSON.parse(await fs.readFile(path.join(done.lastRoundDir, 'network-attempt.result.json'))).status).toBe('ERROR');
    expect(JSON.parse(await fs.readFile(path.join(done.lastRoundDir, 'network-retry-01/network-attempt.result.json'))).status).toBe('SUCCESS');
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 60_000);

test('重连等待期间收到正式停止，跨服务不再启动下一执行器', async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await installFailure(root);
    const { runId } = await start(call, planPath);
    await until(flow, runId, (s) => s.networkRetry?.nextRetryAt);
    await call('agentflow_control', { runId, action: 'stop' });
    await delay(700);
    const stopped = await flow.getState(runId);
    expect(stopped.phase).toBe('STOPPED');
    expect(stopped.executor).toBeNull();
    expect(stopped.budget.executions).toBe(1);
    expect(JSON.parse(await fs.readFile(path.join(root, '.agentflow/network-calls.json')))).toHaveLength(1);
  });
}, 20_000);

test('重连前核对原计划正文、批准原文与真实HEAD，仅规范进度区变化可继续', async () => {
  await fixture(async ({ root, planPath, flow }) => {
    const text = await fs.readFile(path.join(root, planPath), 'utf8');
    const state = { planPath, approvedPlanFile: path.join(root, '.agentflow/approved.md'),
      approvedPlanContractHash: crypto.createHash('sha256').update(text.replace(/\[[ xX]\]/g, '[ ]')).digest('hex') };
    await fs.writeFile(state.approvedPlanFile, text);
    state.repository = await repositoryVersion(flow, state);
    await fs.appendFile(path.join(root, planPath), '\n<!-- agentflow:progress:start -->\n执行记录\n<!-- agentflow:progress:end -->\n');
    await expect(verifyRetryRepository(flow, state)).resolves.toBeDefined();
    await fs.writeFile(path.join(root, planPath), text.replace('创建 probe.txt', '扩大任务') );
    await expect(verifyRetryRepository(flow, state)).rejects.toThrow('REPOSITORY_CHANGED');
    await fs.writeFile(path.join(root, planPath), text);
    await fs.writeFile(state.approvedPlanFile, text + '篡改批准原文');
    await expect(verifyRetryRepository(flow, state)).rejects.toThrow('REPOSITORY_CHANGED');
    await fs.writeFile(state.approvedPlanFile, text);
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', '漂移提交'], { cwd: root });
    await expect(verifyRetryRepository(flow, state)).rejects.toThrow('REPOSITORY_CHANGED');
  });
});
