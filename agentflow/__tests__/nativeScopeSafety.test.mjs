import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fixture, start, ready, moduleDir, task, review } from "./dialogue-fixture.mjs";
import { processIdentity, instanceStatus, markerPrefix, nativeRequest } from "../native-scope.mjs";
import { acquireImplementationLease, assertRepositoryAvailable, releaseImplementationLease } from "../repository-lease.mjs";
import { recordServiceHandoff } from "../service-handoff.mjs";
import { runCapture } from "../agents.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await pause(20); }
  throw new Error("受控进程未进入预期状态");
}
async function model(root, { hang = true, delay = 1800, ignore = false, nested = false, recover = false } = {}) {
  const writer = `const fs = require("node:fs");
${ignore ? 'process.on("SIGTERM", () => {});' : ''}
fs.writeFileSync(${JSON.stringify(path.join(root, ".agentflow", "descendant-started"))}, String(process.pid));
setTimeout(() => fs.writeFileSync(${JSON.stringify(path.join(root, "escaped-late.txt"))}, "迟到写入"), ${delay});`;
  const child = nested
    ? `const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], { detached: true, stdio: "ignore", env: {} });
child.unref();`
    : writer;
  await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";
const countFile = ".agentflow/model-count";
const count = Number(fs.existsSync(countFile) ? fs.readFileSync(countFile, "utf8") : 0) + 1;
fs.writeFileSync(countFile, String(count));
if (${recover} && count > 1) {
  fs.writeFileSync("probe.txt", "完成");
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS" } }));
} else {
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { detached: true, stdio: "ignore", env: {} });
  child.unref();
  ${hang ? 'setInterval(() => {}, 1000);' : `
  for (let i = 0; i < 100 && !fs.existsSync(".agentflow/descendant-started"); i++) await new Promise((r) => setTimeout(r, 5));
  if (!fs.existsSync(".agentflow/descendant-started")) throw new Error("后代未实际启动");
  fs.writeFileSync("probe.txt", "完成");
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS" } }));`}
}
`);
}
async function started(root, flow, runId) {
  await until(async () => !!await fs.stat(path.join(root, ".agentflow", "descendant-started")).catch(() => null));
  const state = await flow.getState(runId);
  assert.ok(state.executor?.scope);
  return state;
}
async function noLate(root) {
  await pause(1950);
  await assert.rejects(fs.access(path.join(root, "escaped-late.txt")));
}
async function service() {
  const client = new Client({ name: "native-scope-recovery", version: "1.0" });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [path.join(moduleDir, "index.mjs")], env: { ...process.env }, stderr: "pipe" });
  await client.connect(transport);
  return {
    call: async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return result.structuredContent;
    },
    close: async () => { await client.close(); await transport.close(); }
  };
}

test("正常结束自动清理快速多层脱组和空环境后代，清空作用域才释放租约", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root, { hang: false, nested: true });
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const state = await flow.getState(runId);
    await fs.access(path.join(root, ".agentflow", "descendant-started"));
    assert.equal(state.executor, null);
    assert.ok(state.lastExecutor.cleanupConfirmedAt);
    assert.equal((await nativeRequest({ action: "probe", scope: state.lastExecutor.scope })).active, 0);
    await assertRepositoryAvailable(root);
    await noLate(root);
    await flow.control(runId, "stop");
  });
}, 20000);

test("用户停止强制清理忽略TERM的脱组后代，重复停止不产生第二个写入者", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root, { ignore: true });
    const { runId } = await start(call, planPath);
    const prior = await started(root, flow, runId);
    const results = await Promise.all([flow.control(runId, "stop"), flow.control(runId, "stop")]);
    assert.ok(results.every((s) => s.phase === "STOPPED"));
    assert.equal((await nativeRequest({ action: "probe", scope: prior.executor.scope })).active, 0);
    assert.equal(await fs.readFile(path.join(root, ".agentflow", "model-count"), "utf8"), "1");
    await noLate(root);
  });
}, 20000);

test("监督进程强退后脱组后代被独立守护者清理，确认前执行身份仍保留", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root, { ignore: true });
    const { runId } = await start(call, planPath);
    const prior = await started(root, flow, runId);
    process.kill(prior.executor.pid, "SIGKILL");
    await until(async () => await instanceStatus(prior.executor.processIdentity) === "exited");
    assert.equal((await flow.getState(runId)).executor.executionId, prior.executor.executionId);
    assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
    await noLate(root);
  });
}, 20000);

test("原生守护者强退后，跨调用清理同一内核作用域中的孤儿", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root, { ignore: true });
    const { runId } = await start(call, planPath);
    const prior = await started(root, flow, runId);
    process.kill(prior.executor.guardian.pid, "SIGKILL");
    const stopped = await flow.control(runId, "stop");
    if (process.platform === "win32" && stopped.phase === "STOPPING") {
      // Job名称已消失且没有守护者的清空证据时，不能把强退等同于已确认。
      assert.equal((await flow.getState(runId)).executor.executionId, prior.executor.executionId);
      await assert.rejects(assertRepositoryAvailable(root), /REPOSITORY_BUSY/);
    } else {
      assert.equal(stopped.phase, "STOPPED");
      assert.equal((await nativeRequest({ action: "probe", scope: prior.executor.scope })).active, 0);
    }
    await noLate(root);
  });
}, 20000);

test("探测失败保持STOPPING与租约，另一MCP和新执行身份均不能并写", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root, { ignore: true, delay: 9000 });
    const { runId } = await start(call, planPath);
    const prior = await started(root, flow, runId);
    const block = `${markerPrefix(prior.executor)}.probe-block`;
    const other = await service();
    await fs.writeFile(block, "阻断真实监管探测");
    try {
      assert.equal((await flow.control(runId, "stop")).phase, "STOPPING");
      assert.equal((await flow.getState(runId)).executor.executionId, prior.executor.executionId);
      const lease = JSON.parse(await fs.readFile(path.join(root, ".agentflow", "implementation-lease.json"), "utf8"));
      assert.equal(lease.executionId, prior.executor.executionId);
      await assert.rejects(acquireImplementationLease(root, "other-run", "other-execution"), /REPOSITORY_BUSY/);
      const source = await other.call("agentflow_prepare_plan", { planPath });
      const prepared = await other.call("agentflow_prepare_plan", { planPath, planHash: source.planHash,
        workflow: { planTitle: "隔离计划", tasks: [task] } });
      await assert.rejects(other.call("agentflow_start", { preparedId: prepared.preparedId }), /未结束|REPOSITORY_BUSY/);
      assert.equal(await fs.readFile(path.join(root, ".agentflow", "model-count"), "utf8"), "1");
    } finally {
      await fs.rm(block, { force: true });
      assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
      await other.close();
    }
    await assert.rejects(fs.access(path.join(root, "escaped-late.txt")));
  });
}, 20000);

test.runIf(process.platform === "darwin")("原生授权宿主强退后守护者停止模型，确认全部退出后才释放租约", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root, { ignore: true });
    const { runId } = await start(call, planPath);
    const prior = await started(root, flow, runId);
    const host = prior.executor.scope.nativeHost;
    assert.equal(await instanceStatus(host), "alive");
    process.kill(host.pid, "SIGKILL");
    assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
    assert.equal((await nativeRequest({ action: "probe", scope: prior.executor.scope })).active, 0);
    await assertRepositoryAvailable(root);
    await noLate(root);
  });
}, 20000);

test("MCP崩溃后跨服务并发恢复仅执行一次，旧脱组写入者先退出", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root, { recover: true, ignore: true, delay: 4500 });
    const { runId } = await start(call, planPath);
    const prior = await started(root, flow, runId);
    process.kill(prior.ownerPid, "SIGKILL");
    const other = await service();
    try {
      const state = (await other.call("agentflow_status", { runId })).snapshot;
      assert.equal(state.gateReason, "SERVICE_RESTARTED");
      const results = await Promise.allSettled([
        other.call("agentflow_control", { runId, action: "continue_fix" }),
        other.call("agentflow_control", { runId, action: "continue_fix" })
      ]);
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
      await ready(other.call, runId);
      assert.equal((await nativeRequest({ action: "probe", scope: prior.executor.scope })).active, 0);
      assert.equal(await fs.readFile(path.join(root, ".agentflow", "model-count"), "utf8"), "2");
      await pause(4600);
      await assert.rejects(fs.access(path.join(root, "escaped-late.txt")));
      await other.call("agentflow_control", { runId, action: "stop" });
    } finally { await other.close(); }
  });
}, 20000);

test("长期服务只在独立作用域且有负责人和停止记录时移交，停止保留该服务", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const kept = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const closed = new Promise((resolve) => kept.once("close", resolve));
    try {
      await model(root);
      const { runId } = await start(call, planPath);
      const prior = await started(root, flow, runId);
      const metadata = { owner: "受控服务负责人", stopMethod: "测试持有的ChildProcess句柄发送TERM并等待close", reason: "独立服务移交" };
      await assert.rejects(recordServiceHandoff(root, `${runId}:agy`, { pid: kept.pid }), /负责人/);
      const innerPid = Number(await fs.readFile(path.join(root, ".agentflow", "descendant-started"), "utf8"));
      await assert.rejects(recordServiceHandoff(root, `${runId}:agy`, { ...metadata, pid: innerPid }), /独立监管范围/);
      const transfer = await recordServiceHandoff(root, `${runId}:agy`, { ...metadata, pid: kept.pid });
      assert.equal(transfer.executionId, prior.executor.executionId);
      assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
      assert.equal(await instanceStatus(transfer.identity), "alive");
      assert.equal((await flow.getState(runId)).serviceHandoffs[0].stopMethod, metadata.stopMethod);
    } finally { kept.kill(); await closed; }
  });
}, 20000);

test("历史节点复验暂停正在写入的脱组后代，旧结果不能覆盖复验节点", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root);
    const script = path.join(root, "fake-agy.mjs");
    await fs.writeFile(script, (await fs.readFile(script, "utf8")).replace("if (false && count > 1)", "if (count === 1)"));
    const second = { ...task, id: "T002", title: "后续节点", dependsOn: ["T001"] };
    const { runId } = await start(call, planPath, [task, second]);
    await ready(call, runId);
    const context = await call("agentflow_review_context", { runId });
    await call("agentflow_submit_review", { runId, requestId: context.requestId, review: review("PASS") });
    await flow.control(runId, "next");
    const prior = await started(root, flow, runId);
    assert.equal(prior.tasks[prior.currentTaskIndex].id, "T002");
    await flow.control(runId, "recheck", undefined, { taskId: "T001" });
    await ready(call, runId);
    assert.equal((await call("agentflow_review_context", { runId })).task.id, "T001");
    assert.equal((await nativeRequest({ action: "probe", scope: prior.executor.scope })).active, 0);
    await noLate(root);
    assert.equal((await flow.getState(runId)).tasks[(await flow.getState(runId)).currentTaskIndex].id, "T001");
    assert.equal(await fs.readFile(path.join(root, ".agentflow", "model-count"), "utf8"), "2");
    await flow.control(runId, "stop");
  });
}, 20000);

test("同PID的出生身份不匹配视为原实例退出，不向无关进程发信号", async () => {
  const current = await processIdentity(process.pid);
  assert.equal(await instanceStatus({ ...current, birth: `${current.birth}-old` }), "exited");
  assert.equal(await instanceStatus(current), "alive");
});

test.runIf(process.platform === "darwin")("未接入安全终止通道的原生成员保持STOPPING，内核核实退出后才可确认", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";
const child = spawn("/bin/sleep", ["3"], { detached: true, stdio: "ignore" });
child.unref();
fs.writeFileSync("probe.txt", "完成");
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS" } }));
`);
    const { runId } = await start(call, planPath);
    await until(async () => (await flow.getState(runId)).phase === "STOPPING");
    const state = await flow.getState(runId);
    await assert.rejects(assertRepositoryAvailable(root), /REPOSITORY_BUSY/);
    await assert.rejects(flow.control(runId, "stop", undefined, { confirmNativeExit: true }), /仍有未退出/);
    // 新入口须同时保留已核实的原生宿主与Python，未知后代退出后才能请求确认。
    await until(async () => (await nativeRequest({ action: "probe", scope: state.executor.scope })).active
      === (state.executor.scope.nativeHost ? 2 : 1));
    assert.equal((await flow.getState(runId)).phase, "STOPPING");
    assert.equal((await call("agentflow_control", { runId, action: "stop", confirmNativeExit: true })).snapshot.phase, "STOPPED");
    await assertRepositoryAvailable(root);
  });
}, 20000);

test.runIf(process.platform === "darwin")("同一看门狗配置不能停止原生作用域外的已移交服务", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await model(root);
    const { runId } = await start(call, planPath);
    const prior = await started(root, flow, runId);
    const marker = path.join(root, ".agentflow", "outside-ready");
    const kept = spawn(process.execPath, ["--import", pathToFileURL(path.join(prior.executor.markerDir, "node-watch.mjs")).href, "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "就绪");
process.stdin.once("data", () => {
  const child = require("node:child_process").fork("-e", ['process.stdout.write("独立后代存活");'], { silent: true });
  child.stdout.pipe(process.stdout);
});setInterval(()=>{},1000);`], { stdio: ["pipe", "pipe", "ignore"] });
    const closed = new Promise((resolve) => kept.once("close", resolve));
    try {
      await until(async () => !!await fs.stat(marker).catch(() => null));
      const transfer = await recordServiceHandoff(root, `${runId}:agy`, { pid: kept.pid,
        owner: "外部受控服务负责人", reason: "确认相同配置也不越过内核归属",
        stopMethod: "测试持有的ChildProcess句柄结束服务并等待close" });
      assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
      assert.equal(await instanceStatus(transfer.identity), "alive");
      await assert.rejects(fs.access(prior.executor.markerDir));
      const output = new Promise((resolve) => kept.stdout.once("data", (data) => resolve(data.toString())));
      kept.stdin.write("创建移交服务的后代");
      assert.equal(await output, "独立后代存活");
    } finally { kept.kill(); await closed; }
  });
}, 20000);

test.runIf(process.platform === "darwin")("macOS清理不按缓存PID发信号，旧系统启动作用域不会误清当前进程", async () => {
  const native = path.join(moduleDir, "native_macos.py");
  const script = `import sys,json,importlib.util
s=importlib.util.spec_from_file_location("native",sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
p=int(sys.argv[2]);me=m.identity(p);scope={"id":m.coalition(p),"boot":m.BOOT};sent=[]
m.os.kill=lambda *args:sent.append(args)
assert m.clean({**scope,"boot":"旧系统启动"})==True
print(json.dumps(sent))`;
  const result = await runCapture("python3", ["-B", "-c", script, native, String(process.pid)]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), "[]");
});

test("遗失状态文件也不能凭所有者退出自动回收未经确认的仓库租约", async () => {
  await fixture(async ({ root }) => {
    await acquireImplementationLease(root, "missing-run", "missing-execution");
    const file = path.join(root, ".agentflow", "implementation-lease.json");
    const lease = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...lease, ownerPid: 2147483647 }));
    await assert.rejects(assertRepositoryAvailable(root), /REPOSITORY_BUSY/);
    await assert.rejects(acquireImplementationLease(root, "new-run", "new-execution"), /REPOSITORY_BUSY/);
    // 本测试只登记租约，从未创建执行器，按确定的登记身份释放。
    await releaseImplementationLease(root, "missing-execution");
  });
}, 20000);
