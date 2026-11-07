import { test, vi, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const proof = vi.hoisted(() => ({ empty: true }));
vi.mock('../native-scope.mjs', async (original) => {
  const actual = await original();
  return { ...actual, instanceStatus: vi.fn(async () => 'exited'),
    confirmScopeEmpty: vi.fn(async () => proof.empty), requestScopeStop: vi.fn(actual.requestScopeStop) };
});
import { stopManaged } from '../execution-service.mjs';
import { requestScopeStop } from '../native-scope.mjs';

afterEach(() => { vi.clearAllMocks(); });
test.each([true, false])('临时目录丢失时以原生退出证明决定清理，作用域已空=%s', async (empty) => {
  proof.empty = empty;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentflow-missing-runtime-'));
  const runId = 'run_test_12345678';
  const stateFile = path.join(root, '.agentflow/runs', runId, 'state.json');
  const record = { executionId: '旧执行器', pid: 12345, processIdentity: { pid: 12345 },
    scope: { id: 1 }, guardian: { pid: 54321 }, cleanupVersion: 2, markerDir: path.join(root, 'missing-runtime') };
  try {
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify({ executor: record }));
    if (empty) {
      assert.equal(await stopManaged(root, `${runId}:agy`), true);
      const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      assert.equal(state.executor, null);
      assert.ok(state.lastExecutor.cleanupConfirmedAt);
      assert.equal(vi.mocked(requestScopeStop).mock.calls.length, 0);
    } else {
      await assert.rejects(stopManaged(root, `${runId}:agy`), /ENOENT/);
      const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      assert.deepEqual(state.executor, record);
      assert.equal(state.lastExecutor, undefined);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
