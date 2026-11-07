import { test } from 'vitest';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runCapture } from '../agents.mjs';
import { nativeRequest } from '../native-scope.mjs';

test('系统休眠或墙钟校时不误报，真实运行时钟失联、错启动身份和异常数值仍拒绝', async () => {
  const directory = fileURLToPath(new URL('../', import.meta.url));
  const script = `import sys
sys.path.insert(0,sys.argv[1])
from heartbeat_clock import fresh
owner={'executionId':'当前执行','awakeMs':1000,'boot':'当前启动','at':5000}
assert fresh(owner,'当前执行',1100,'当前启动',605000)
assert fresh(owner,'当前执行',1100,'当前启动',-605000)
assert fresh(owner,'当前执行',2500,'当前启动',605000)
assert not fresh(owner,'当前执行',2501,'当前启动',605000)
assert not fresh(owner,'另一个执行',1100,'当前启动',5000)
assert not fresh(owner,'当前执行',1100,'旧启动',5000)
assert not fresh({**owner,'awakeMs':float('nan')},'当前执行',1100,'当前启动',5000)
assert not fresh({**owner,'awakeMs':float('inf')},'当前执行',1100,'当前启动',5000)
assert not fresh(owner,'当前执行',999,'当前启动',5000)
legacy={'executionId':'旧执行','at':5000}
assert fresh(legacy,'旧执行',None,None,5100)
assert not fresh(legacy,'旧执行',None,None,7000)
print('心跳边界通过')`;
  const result = await runCapture(process.env.AGENTFLOW_PYTHON_BIN || 'python3', ['-B', '-c', script, directory]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), '心跳边界通过');
});

test.runIf(process.platform === 'darwin')('跨进程运行时钟与系统启动身份一致，纪元不取Python3.9的进程相对时间', async () => {
  const first = await nativeRequest({ action: 'clock' });
  const directory = fileURLToPath(new URL('../', import.meta.url));
  const external = await runCapture(process.env.AGENTFLOW_PYTHON_BIN || 'python3', ['-B', '-c',
    'import sys,json,os;sys.path.insert(0,sys.argv[1]);import native_macos as m;print(json.dumps({"awakeMs":m.awake_ms(),"boot":m.BOOT,"pid":os.getpid()}))', directory]);
  assert.equal(external.code, 0, external.stderr);
  const other = JSON.parse(external.stdout);
  const second = await nativeRequest({ action: 'clock' });
  assert.notEqual(first.pid, other.pid);
  assert.equal(first.boot, other.boot);
  assert.equal(first.boot, second.boot);
  assert.ok(first.awakeMs > 0 && other.awakeMs >= first.awakeMs && second.awakeMs >= other.awakeMs);
  assert.ok(second.awakeMs - first.awakeMs < 1500);
});
