import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture, start, ready } from './dialogue-fixture.mjs';
import { startManaged, stopManaged, statePath } from '../execution-service.mjs';
import { nativeRequest, instanceStatus } from '../native-scope.mjs';
import { assertRepositoryAvailable } from '../repository-lease.mjs';
import { continueMode } from '../recovery.mjs';
import { ensureMacHelper } from '../mac-helper.mjs';

async function blocked(flow, runId) {
  for (let i = 0; i < 200; i++) {
    const state = await flow.getState(runId);
    if (['BLOCKED', 'ERROR', 'STOPPING'].includes(state.phase)) return state;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('权限失败未进入阻塞状态');
}

test('真实守护者读取失败不调用模型、不增预算，补齐文件后保留逻辑轮次恢复', async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const agents = path.join(root, 'AGENTS.md');
    await fs.rm(agents);
    const { runId } = await start(call, planPath);
    const prior = await blocked(flow, runId);
    assert.equal(prior.phase, 'BLOCKED');
    assert.equal(prior.gateReason, 'PROJECT_ACCESS_DENIED');
    assert.equal(prior.budget.executions, 0);
    assert.equal(prior.executor, null);
    assert.equal(prior.lastExecutor.accessResult.operation, 'read');
    assert.equal(prior.lastExecutor.accessResult.path, path.join(await fs.realpath(root), 'AGENTS.md'));
    assert.equal((await nativeRequest({ action: 'probe', scope: prior.lastExecutor.scope })).active, 0);
    await assertRepositoryAvailable(root);
    await assert.rejects(fs.access(path.join(root, '.agentflow', 'calls.jsonl')));
    await fs.writeFile(agents, '# 演练规范\n');
    await call('agentflow_control', { runId, action: 'continue_fix' });
    await ready(call, runId);
    const recovered = await flow.getState(runId);
    assert.equal(recovered.round, prior.round);
    assert.equal(recovered.budget.executions, 1);
    assert.equal((await fs.readFile(path.join(root, '.agentflow', 'calls.jsonl'), 'utf8')).trim().split('\n').length, 1);
    await flow.control(runId, 'stop');
  });
}, 20000);

async function failedReview(root, planPath, args) {
  const key = 'run-access:codex';
  const file = statePath(root, key);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ runId: 'run-access', phase: 'CODEX_RECHECKING',
    planPath, round: 5, tasks: [{ id: 'T001' }], currentTaskIndex: 0,
    policy: { maxExecutions: 10 }, budget: { executions: 3 } }));
  const managed = await startManaged(path.join(root, 'forbidden-codex.mjs'), args, { cwd: root, key });
  managed.child.stdout.resume(); managed.child.stderr.resume();
  managed.begin('受控验收输入');
  await managed.closed;
  await assert.rejects(managed.release(), error => error.code === 'PROJECT_ACCESS_DENIED');
  const result = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(result.executor, null);
  assert.equal(result.budget.executions, 3);
  assert.equal((await nativeRequest({ action: 'probe', scope: result.lastExecutor.scope })).active, 0);
  await assertRepositoryAvailable(root);
  return result;
}

test('CLI验收schema不可读时保留既有三次预算，清理后返回具体路径', async () => {
  await fixture(async ({ root, planPath }) => {
    const missing = path.join(root, '缺失 schema.json');
    const result = await failedReview(root, planPath, ['--output-schema', missing, '-o', path.join(root, 'output.json')]);
    assert.equal(result.lastExecutor.accessResult.path, path.join(await fs.realpath(root), '缺失 schema.json'));
    assert.equal(result.lastExecutor.accessResult.operation, 'read');
  });
}, 20000);

test('输出目录为文件时在真实写探针阶段阻塞，模型与原预算均不受影响', async () => {
  await fixture(async ({ root, planPath }) => {
    const directory = path.join(root, '中文 输出');
    await fs.writeFile(directory, '保留原文件');
    const result = await failedReview(root, planPath, ['-o', path.join(directory, 'output.json')]);
    assert.equal(result.lastExecutor.accessResult.path, await fs.realpath(directory));
    assert.equal(result.lastExecutor.accessResult.operation, 'write');
    assert.equal(await fs.readFile(directory, 'utf8'), '保留原文件');
  });
}, 20000);

test('输出目录只读时不得以当前控制器可读替代守护者写入核验', async () => {
  await fixture(async ({ root, planPath }) => {
    const directory = path.join(root, '只读输出');
    await fs.mkdir(directory, { mode: 0o500 });
    try {
      const result = await failedReview(root, planPath, ['-o', path.join(directory, 'output.json')]);
      assert.equal(result.lastExecutor.accessResult.operation, 'write');
      assert.equal(result.lastExecutor.accessResult.errno, 13);
    } finally { await fs.chmod(directory, 0o700); }
  });
}, 20000);

test('权限恢复只重验成功实施轮，未确认清理或未知阶段不得恢复', () => {
  const state = { phase: 'BLOCKED', gateReason: 'PROJECT_ACCESS_DENIED', tasks: [{ id: 'T001' }],
    currentTaskIndex: 0, failedPhase: 'CODEX_RECHECKING', lastExecution: { status: 'SUCCESS' },
    lastRoundDir: 'round-05', lastExecutor: { cleanupConfirmedAt: '已确认', accessResult: { ok: false } } };
  assert.equal(continueMode(state), 'retry_review');
  assert.equal(continueMode({ ...state, executor: { executionId: '未退出' } }), null);
  assert.equal(continueMode({ ...state, lastExecutor: {} }), null);
  assert.equal(continueMode({ ...state, failedPhase: '未知' }), null);
});

test.runIf(process.platform === 'darwin')('原生宿主出生身份绑定作用域，正常结束后两可信成员与探针均退出', async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const state = await flow.getState(runId);
    const host = state.lastExecutor.scope.nativeHost;
    assert.ok(host?.birth);
    assert.equal(await instanceStatus(host), 'exited');
    assert.equal(state.budget.executions, 1);
    assert.equal(state.lastExecutor.accessResult.ok, true);
    assert.equal((await fs.readdir(root)).some(name => name.startsWith('.agentflow-access-')), false);
    await flow.control(runId, 'stop');
  });
}, 20000);

test.runIf(process.platform === 'darwin')('其他项目书签和旧源码版本不传入独立执行器', async () => {
  await fixture(async ({ root }) => {
    const helper = await ensureMacHelper(root);
    await fs.mkdir(path.join(root, 'data'));
    const file = path.join(root, 'data', 'agentflow-project-access.json');
    for (const authorization of [
      { projectRoot: '/另一个项目', helperVersion: helper.version, bookmark: '无效' },
      { projectRoot: root, helperVersion: '旧源码版本', bookmark: '无效' },
      { projectRoot: root, helperVersion: helper.version, bookmark: null }
    ]) {
      await fs.writeFile(file, JSON.stringify(authorization));
      assert.equal((await ensureMacHelper(root)).authorization, null);
    }
    assert.match(helper.bundleId, /^org\.stockradar\.agentflow\.native\./);
  });
}, 20000);

test.runIf(process.platform === 'darwin')('原生主命令通过守护者持有的直接子进程通道停止，不能留在作用域继续运行', async () => {
  await fixture(async ({ root, planPath }) => {
    const key = 'run-native:codex';
    const file = statePath(root, key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ runId: 'run-native', phase: 'CODEX_RECHECKING',
      planPath, round: 5, tasks: [{ id: 'T001' }], currentTaskIndex: 0, budget: { executions: 0 } }));
    const managed = await startManaged('/bin/sleep', ['30'], { cwd: root, key });
    managed.child.stdout.resume(); managed.child.stderr.resume(); managed.begin();
    let current;
    for (let i = 0; i < 200; i++) {
      current = JSON.parse(await fs.readFile(file, 'utf8'));
      if (current.executor?.modelPermitIssuedAt) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(current.executor?.modelPermitIssuedAt);
    const scope = current.executor.scope;
    assert.equal(await stopManaged(root, key), true);
    await managed.closed; await managed.release();
    assert.equal((await nativeRequest({ action: 'probe', scope })).active, 0);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).budget.executions, 1);
    await assertRepositoryAvailable(root);
  });
}, 20000);
