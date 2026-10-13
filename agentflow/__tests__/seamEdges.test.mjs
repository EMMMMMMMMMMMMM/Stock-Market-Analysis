import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fixture, start, ready } from "./dialogue-fixture.mjs";
import { executorStatus, startManaged } from "../execution-service.mjs";
import { withStateLock } from "../state-lock.mjs";
import { executionIdentity } from "../execution-identity.mjs";
import { assertRepositoryAvailable } from "../repository-lease.mjs";
import { reserveAttempt, attemptDirectory } from "../node-attempts.mjs";
import { snapshotGit } from "../engine-support.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await pause(30); }
  throw new Error("未等到受控状态");
}

test("监督进程意外退出后，同组守护者清理模型，停止确认前保留执行身份", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync("model-started.txt", "启动");
setTimeout(() => fs.writeFileSync("late-write.txt", "遗留写入"), 1400);
setInterval(() => {}, 1000);
`);
    const { runId } = await start(call, planPath);
    await until(async () => !!(await flow.getState(runId)).executor?.groupPid);
    await until(async () => !!await fs.stat(path.join(root, "model-started.txt")).catch(() => null));
    const prior = await flow.getState(runId);
    process.kill(prior.executor.pid, "SIGKILL");
    await until(async () => (await executorStatus(prior.executor)) === "exited");
    const beforeStop = await flow.getState(runId);
    assert.equal(beforeStop.executor.executionId, prior.executor.executionId);
    const stopped = await flow.control(runId, "stop");
    assert.equal(stopped.phase, "STOPPED");
    await pause(1500);
    await assert.rejects(fs.access(path.join(root, "late-write.txt")));
  });
}, 20000);

test("身份探测遇到活着但不匹配的PID时返回未知", async () => {
  assert.equal(await executorStatus({ pid: process.pid, executionId: "unrelated-supervisor" }), "unknown");
  assert.equal(await executorStatus({ pid: 2147483647, executionId: "exited-supervisor" }), "exited");
});

test("身份探测权限失败时返回未知，不当作已退出", async () => {
  const original = process.kill;
  try {
    process.kill = (pid, signal) => {
      if (pid === 1234567 && signal === 0) throw Object.assign(new Error("权限不足"), { code: "EPERM" });
      return original(pid, signal);
    };
    assert.equal(await executorStatus({ pid: 1234567, executionId: "probe-error" }), "unknown");
  } finally { process.kill = original; }
});

test("过期进度与执行登记不能改变新代次或重复计入预算", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const previous = await flow.getState(runId);
    const identity = executionIdentity(previous);
    await flow.updateState(runId, (s) => { s.dispatchEpoch += 1; return s; });
    await flow.progress(runId, "过期进度", identity);
    await assert.rejects(startManaged(process.execPath, ["-e", "process.exit(0)"],
      { cwd: root, key: `${runId}:agy`, identity }), /执行身份已过期/);
    const current = await flow.getState(runId);
    assert.equal(current.phase, "AWAITING_REVIEW");
    assert.notEqual(current.activity, "过期进度");
    assert.equal(current.budget.executions, previous.budget.executions);
    assert.equal(current.executor, null);
    await flow.control(runId, "stop");
  });
}, 20000);

test("仓库符号链接别名与真实路径共享同一实施租约", async () => {
  const aliasRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-alias-"));
  try {
    await fixture(async ({ root, call, planPath, flow }) => {
      await fs.symlink(root, path.join(aliasRoot, "repo"));
      await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
setInterval(() => {}, 1000);
`);
      const { runId } = await start(call, planPath);
      await until(async () => !!(await flow.getState(runId)).executor?.groupPid);
      await assert.rejects(assertRepositoryAvailable(path.join(aliasRoot, "repo")), /REPOSITORY_BUSY/);
      assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
      await assertRepositoryAvailable(path.join(aliasRoot, "repo"));
    });
  } finally { await fs.rm(aliasRoot, { recursive: true, force: true }); }
}, 20000);

test("状态锁超时不会提交候选变更，释放后同请求可安全重试", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-lock-timeout-"));
  const file = path.join(root, "state.json");
  const previous = process.env.AGENTFLOW_LOCK_TIMEOUT_MS;
  let release;
  let enter;
  const entered = new Promise((resolve) => { enter = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  try {
    await fs.writeFile(file, "first");
    const first = withStateLock(file, async () => { enter(); await gate; return "first"; },
      { file, serialize: (value) => value });
    await entered;
    process.env.AGENTFLOW_LOCK_TIMEOUT_MS = "100";
    await assert.rejects(withStateLock(file, () => "second", { file, serialize: (value) => value }), /无法取得运行状态锁|状态锁所有者已退出/);
    assert.equal(await fs.readFile(file, "utf8"), "first");
    release();
    await first;
    await withStateLock(file, () => "retry", { file, serialize: (value) => value });
    assert.equal(await fs.readFile(file, "utf8"), "retry");
  } finally {
    release?.();
    if (previous === undefined) delete process.env.AGENTFLOW_LOCK_TIMEOUT_MS;
    else process.env.AGENTFLOW_LOCK_TIMEOUT_MS = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
}, 20000);

test("实施前中断保留逻辑轮次，但尝试目录仍单调递增", async () => {
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-attempts-"));
  const flow = { runtimeDir };
  const state = { round: 1, nodeAttempts: {} };
  try {
    await reserveAttempt(flow, "run_test", state, "T001");
    const first = attemptDirectory(flow, "run_test", state, "T001");
    await fs.mkdir(first, { recursive: true });
    await fs.writeFile(path.join(first, "antigravity.prompt.txt"), "首次尝试");
    await reserveAttempt(flow, "run_test", state, "T001");
    const second = attemptDirectory(flow, "run_test", state, "T001");
    assert.equal(state.round, 1);
    assert.equal(state.nodeAttempts.T001, 2);
    assert.notEqual(second, first);
    assert.equal(await fs.readFile(path.join(first, "antigravity.prompt.txt"), "utf8"), "首次尝试");
  } finally { await fs.rm(runtimeDir, { recursive: true, force: true }); }
});

test("无进展阻塞仅在相关文件变化且提交整改策略后恢复，保留累计预算", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const prior = await snapshotGit(root, path.dirname(flow.stateFile(runId)), "stalled-before", { persist: false });
    await flow.updateState(runId, (s) => {
      s.phase = "BLOCKED";
      s.gateReason = "STALLED_FAILURES";
      s.round = 4;
      s.roundLimit = 3;
      s.failureProgress = { signature: "repeated", count: 3, snapshot: prior, relevantFiles: ["probe.txt"] };
      return s;
    });
    const remediation = { summary: "核查失败根因后修正输出文件", steps: ["调整文件内容并核对原问题"], verification: "检查文件内容与全部边界" };
    await assert.rejects(flow.control(runId, "resolve_stalled", undefined, { remediation }), /没有实际变化/);
    await fs.writeFile(path.join(root, "unrelated.txt"), "无关");
    await assert.rejects(flow.control(runId, "resolve_stalled", undefined, { remediation }), /没有实际变化/);
    await fs.writeFile(path.join(root, "probe.txt"), "已修正");
    await assert.rejects(flow.control(runId, "resolve_stalled", undefined, { remediation: { ...remediation, steps: [] } }), /整改步骤/);
    const allowedExecutions = (await flow.getState(runId)).policy.maxExecutions;
    await flow.updateState(runId, (s) => { s.policy.maxExecutions = s.budget.executions; return s; });
    await assert.rejects(flow.control(runId, "resolve_stalled", undefined, { remediation }), /总预算已耗尽/);
    await flow.updateState(runId, (s) => { s.policy.maxExecutions = allowedExecutions; return s; });
    const before = await flow.getState(runId);
    await flow.control(runId, "resolve_stalled", undefined, { remediation });
    await ready(call, runId);
    const after = await flow.getState(runId);
    assert.equal(after.budget.executions, before.budget.executions + 1);
    assert.equal(after.blockHistory.at(-1).reason, "STALLED_FAILURES");
    assert.deepEqual(after.blockHistory.at(-1).changedFiles, ["probe.txt"]);
    assert.equal(after.round, 4);
    assert.equal(after.roundLimit, 4);
    await assert.rejects(flow.control(runId, "resolve_stalled", undefined, { remediation }), /只有无进展阻塞/);
    await flow.control(runId, "stop");
  });
}, 20000);
