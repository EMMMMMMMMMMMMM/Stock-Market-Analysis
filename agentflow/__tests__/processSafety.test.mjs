import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fixture, start, ready, moduleDir, task, review } from "./dialogue-fixture.mjs";
import { withStateLock } from "../state-lock.mjs";
import { runCapture } from "../agents.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await pause(30); }
  throw new Error("未等到受控进程状态");
}
async function newService() {
  const client = new Client({ name: "crash-recovery", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(moduleDir, "index.mjs")], env: { ...process.env }, stderr: "pipe" });
  await client.connect(transport);
  return {
    call: async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return result.structuredContent;
    }, close: async () => { await client.close(); await transport.close(); }
  };
}

test("真实MCP所有者被强制退出后监督器清理遗留任务，新服务只恢复一次并保留基线", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
process.on("SIGTERM", () => {});
fs.appendFileSync(".agentflow/calls.jsonl", "执行\\n");
if (!fs.existsSync("partial.txt")) {
  fs.writeFileSync("partial.txt", "保留已有改动");
  setTimeout(() => fs.writeFileSync("late-change.txt", "遗留执行器写入"), 4000);
} else {
  fs.writeFileSync("probe.txt", "完成");
  console.log(JSON.stringify({event:"result", result:{status:"SUCCESS"}}));
}
`);
    const { runId } = await start(call, planPath);
    await until(async () => !!await fs.stat(path.join(root, "partial.txt")).catch(() => null));
    const prior = await flow.getState(runId);
    process.kill(prior.ownerPid, "SIGKILL");
    const next = await newService();
    try {
      const restarted = (await next.call("agentflow_status", { runId })).snapshot;
      assert.equal(restarted.gateReason, "SERVICE_RESTARTED");
      assert.ok(restarted.allowedActions.includes("continue_fix"));
      const resumed = await Promise.allSettled([
        next.call("agentflow_control", { runId, action: "continue_fix" }),
        next.call("agentflow_control", { runId, action: "continue_fix" })
      ]);
      assert.equal(resumed.filter((item) => item.status === "fulfilled").length, 1);
      await ready(next.call, runId);
      const state = await flow.getState(runId);
      assert.equal(state.round, 2);
      assert.equal(state.recoveryBaseline.patchFile, prior.recoveryBaseline.patchFile);
      assert.equal(state.budget.executions, 2);
      assert.equal(await fs.readFile(path.join(root, "partial.txt"), "utf8"), "保留已有改动");
      await pause(4100);
      await assert.rejects(fs.access(path.join(root, "late-change.txt")));
      await next.call("agentflow_control", { runId, action: "stop" });
    } finally { await next.close(); }
  });
});

test("执行器忽略SIGTERM也会在总时长上限被清理，缺失usage不伪装成零", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
process.on("SIGTERM", () => {});
setTimeout(() => fs.writeFileSync("late-change.txt", "超时仍写入"), 2500);
`);
    const { runId } = await start(call, planPath, undefined, { rotateChats: false, timeLimitScope: 'batch', maxDurationMs: 1200 });
    await until(async () => (await flow.status(runId)).phase === "BLOCKED");
    const state = await flow.status(runId);
    assert.equal(state.gateReason, "MAX_DURATION");
    assert.equal(state.tokenUsage, null);
    assert.equal(state.budget.unknownUsage, true);
    await pause(2600);
    await assert.rejects(fs.access(path.join(root, "late-change.txt")));
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("四个真实进程互斥写入，持锁父进程崩溃后内核锁自动释放", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-kernel-lock-"));
  const file = path.join(root, "counter.json");
  const lockModule = new URL("../state-lock.mjs", import.meta.url).href;
  const script = `import fs from 'node:fs/promises'; import {withStateLock} from ${JSON.stringify(lockModule)};
await withStateLock(process.argv[1], async () => {
const value = JSON.parse(await fs.readFile(process.argv[1], 'utf8'));
await new Promise(r => setTimeout(r, 60));
await fs.writeFile(process.argv[1], JSON.stringify(value + 1));
});`;
  try {
    await fs.writeFile(file, "0");
    const results = await Promise.all(Array.from({ length: 4 }, () => runCapture(process.execPath, ["--input-type=module", "-e", script, file])));
    for (const result of results) assert.equal(result.code, 0, result.stderr);
    assert.equal(await fs.readFile(file, "utf8"), "4");
    const hanging = `import {withStateLock} from ${JSON.stringify(lockModule)};
await withStateLock(process.argv[1], async () => {console.log('已持锁'); await new Promise(() => {});});`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", hanging, file], { stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise((resolve) => child.once("close", resolve));
    await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("error", reject); });
    child.kill("SIGKILL");
    await closed;
    assert.equal(await withStateLock(file, () => "已恢复"), "已恢复");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("领取已落盘但接手服务被强制退出，同请求重试恢复且控制代次与总预算不重置", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
const countFile = ".agentflow/execution-count.txt";
const count = Number(fs.existsSync(countFile) ? fs.readFileSync(countFile, "utf8") : 0) + 1;
fs.writeFileSync(countFile, String(count));
fs.writeFileSync("probe.txt", "完成");
if (count === 3) {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(".agentflow/third-started.txt", "接手执行中");
  setTimeout(() => fs.writeFileSync("late-change.txt", "接手遗留写入"), 2500);
} else console.log(JSON.stringify({event:"result",result:{status:"SUCCESS"}}));
`);
    const { runId } = await start(call, planPath, [task], { rotateChats: true, maxRounds: 6 });
    for (let i = 0; i < 2; i++) {
      await ready(call, runId);
      const context = await call("agentflow_review_context", { runId });
      await call("agentflow_submit_review", { runId, requestId: context.requestId, review: review("FAIL") });
    }
    const reservation = await call("agentflow_handoff", { runId, action: "reserve" });
    const packet = JSON.parse(await fs.readFile(reservation.packetFile, "utf8"));
    const input = { runId, action: "claim", handoffId: packet.handoffId, claimToken: packet.claimToken, claimRequestId: crypto.randomUUID(), receiverToken: crypto.randomUUID() };
    const receiving = await newService();
    const initial = await receiving.call("agentflow_handoff", input);
    await until(async () => !!await fs.stat(path.join(root, ".agentflow/third-started.txt")).catch(() => null));
    const owner = (await flow.getState(runId)).ownerPid;
    process.kill(owner, "SIGKILL");
    await receiving.close();
    const restarted = await newService();
    try {
      const retry = await restarted.call("agentflow_handoff", input);
      assert.equal(retry.controllerToken, initial.controllerToken);
      const state = await flow.getState(runId);
      assert.equal(state.controllerEpoch, 1);
      assert.equal(state.handoffCount, 1);
      assert.ok(state.budget.executions >= 3);
      const waiting = await ready(restarted.call, runId);
      assert.equal(waiting.round, 4);
      assert.equal((await flow.status(runId)).budget.executions, 4);
      const context = await restarted.call("agentflow_review_context", { runId, controllerToken: retry.controllerToken });
      assert.equal(context.task.id, "T001");
      await pause(2600);
      await assert.rejects(fs.access(path.join(root, "late-change.txt")));
      await restarted.call("agentflow_control", { runId, action: "stop", controllerToken: retry.controllerToken });
    } finally { await restarted.close(); }
  });
});

test("未登记执行器身份的旧运行不会伪报停止，重启后也不会盲目重跑", async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    await flow.updateState(runId, (s) => { delete s.protocolVersion; s.phase = "ANTIGRAVITY_EXECUTING"; s.ownerPid = 2147483647; return s; });
    await flow.recoverInterruptedRuns();
    assert.equal((await flow.status(runId)).gateReason, "LEGACY_EXECUTOR_UNVERIFIED");
    await assert.rejects(call("agentflow_control", { runId, action: "continue_fix" }), /仅用于/);
    assert.equal((await call("agentflow_control", { runId, action: "stop" })).snapshot.phase, "STOPPING");
    await flow.recoverInterruptedRuns();
    assert.equal((await flow.status(runId)).gateReason, "LEGACY_EXECUTOR_UNVERIFIED");
    assert.equal((await call("agentflow_control", { runId, action: "stop", confirmLegacyExit: true })).snapshot.phase, "STOPPED");
  });
});
