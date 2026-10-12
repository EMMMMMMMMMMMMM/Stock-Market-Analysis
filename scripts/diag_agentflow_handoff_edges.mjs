import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { fixture, start, ready, task, review } from "../agentflow/__tests__/dialogue-fixture.mjs";
import { withStateLock } from "../agentflow/state-lock.mjs";

// 隔离仓库与受控执行器核对修复；可原生运行，也供Vitest逐项调用。
export const edgeCases = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await pause(30);
  }
  throw new Error("隔离诊断等待超时");
}
async function capture(name, operation) {
  edgeCases.push({ name, operation });
}
async function isolated(operation) {
  let evidence;
  await fixture(async (context) => { evidence = await operation(context); });
  return evidence;
}
async function submit(call, runId, verdict = "PASS") {
  const context = await call("agentflow_review_context", { runId });
  return call("agentflow_submit_review", { runId, requestId: context.requestId, review: review(verdict) });
}
async function reviewHandoff(call, planPath, flow) {
  const { runId } = await start(call, planPath, [task], { rotateChats: true, maxReviewsPerChat: 1 });
  await ready(call, runId);
  await submit(call, runId);
  await call("agentflow_control", { runId, action: "recheck" });
  await until(async () => (await flow.status(runId)).phase === "HANDOFF_REQUIRED");
  await flow.handoff(runId, { action: "reserve" });
  return { runId, handoff: (await flow.getState(runId)).handoff };
}

await capture("R1：跨服务停止确认后不再写文件", () => isolated(async ({ root, call, planPath, flow }) => {
  await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync("started.txt", String(process.pid));
setTimeout(() => {
  fs.writeFileSync("late-change.txt", "停止之后仍执行");
  console.log(JSON.stringify({event:"result",result:{status:"SUCCESS"}}));
}, 1800);
`);
  const { runId } = await start(call, planPath);
  await until(async () => !!(await fs.stat(path.join(root, "started.txt")).catch(() => null)));
  // MCP 子进程持有执行器，本进程调用同一控制实现，模拟另一对话停止。
  assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
  await pause(1850);
  const phase = (await flow.status(runId)).phase;
  assert.equal(phase, "STOPPED");
  await assert.rejects(fs.access(path.join(root, "late-change.txt")));
  return { phase, lateWrite: false };
}));

await capture("R2：中断恢复入口可用且原节点不重复派发", () => isolated(async ({ call, planPath, flow }) => {
  const { runId } = await start(call, planPath);
  await ready(call, runId);
  const firstReport = (await flow.getState(runId)).lastRoundDir;
  const original = await fs.readFile(path.join(firstReport, "antigravity.result.json"), "utf8");
  await flow.updateState(runId, (s) => { s.phase = "QUEUED"; s.ownerPid = 2147483647; return s; });
  await flow.recoverInterruptedRuns();
  const state = await flow.status(runId);
  assert.equal(state.gateReason, "SERVICE_RESTARTED");
  assert.ok(state.allowedActions.includes("continue_fix"));
  await flow.control(runId, "continue_fix");
  await ready(call, runId);
  assert.equal((await flow.status(runId)).round, 2);
  assert.equal((await flow.status(runId)).budget.executions, 2);
  assert.equal(await fs.readFile(path.join(firstReport, "antigravity.result.json"), "utf8"), original);
  return { phase: state.phase, gateReason: state.gateReason, allowedActions: state.allowedActions };
}));

await capture("R3：交接期间切换分支必须拒绝执行", () => isolated(async ({ root, call, planPath, flow }) => {
  const { runId } = await start(call, planPath, [task], { rotateChats: true });
  await ready(call, runId);
  await submit(call, runId, "FAIL");
  await ready(call, runId);
  await submit(call, runId, "FAIL");
  await flow.handoff(runId, { action: "reserve" });
  const { handoff } = await flow.getState(runId);
  execFileSync("git", ["switch", "-qc", "unexpected-branch"], { cwd: root });
  await fs.writeFile(path.join(root, "probe.txt"), "本分支内容");
  await assert.rejects(flow.handoff(runId, { action: "claim", handoffId: handoff.handoffId, claimToken: handoff.claimToken }), /REPOSITORY_CHANGED/);
  const branch = execFileSync("git", ["branch", "--show-current"], { cwd: root, encoding: "utf8" }).trim();
  const content = await fs.readFile(path.join(root, "probe.txt"), "utf8");
  assert.equal(branch, "unexpected-branch");
  assert.equal(content, "本分支内容");
  assert.equal((await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").length, 2);
  return { branch, content, phase: (await flow.status(runId)).phase };
}));

await capture("R4：同接收方重试领取取得同凭据且不增加代次", () => isolated(async ({ call, planPath, flow }) => {
  const { runId, handoff } = await reviewHandoff(call, planPath, flow);
  const input = { action: "claim", handoffId: handoff.handoffId, claimToken: handoff.claimToken, claimRequestId: crypto.randomUUID(), receiverToken: crypto.randomUUID() };
  const first = await flow.handoff(runId, input);
  const retry = await flow.handoff(runId, input);
  assert.equal(retry.controllerToken, first.controllerToken);
  await assert.rejects(flow.handoff(runId, { ...input, receiverToken: crypto.randomUUID() }), /已失效/);
  await assert.rejects(flow.reviewContext(runId), /控制凭据/);
  await flow.reviewContext(runId, retry.controllerToken);
  const state = await flow.status(runId);
  return { phase: state.phase, epoch: state.controllerEpoch, publicTokenAvailable: !!state.controllerToken };
}));

await capture("R5：自动批次结束后可复验历史节点", () => isolated(async ({ call, planPath, flow }) => {
  const { runId } = await start(call, planPath, [task], { autoAdvance: true, rotateChats: false });
  await ready(call, runId);
  await submit(call, runId);
  assert.equal((await flow.status(runId)).phase, "COMPLETED");
  await flow.control(runId, "recheck", undefined, { taskId: "T001" });
  await ready(call, runId);
  const state = await flow.status(runId);
  assert.equal(state.phase, "AWAITING_REVIEW");
  assert.equal((await flow.reviewContext(runId)).recheck, true);
  return { phase: state.phase, allowedActions: state.allowedActions };
}));

await capture("R6：等待状态锁期间的修改拒绝旧PASS", () => isolated(async ({ root, call, planPath, flow }) => {
  const { runId } = await start(call, planPath);
  await ready(call, runId);
  const context = await flow.reviewContext(runId);
  const original = flow.updateState.bind(flow);
  let changed = false;
  // 精确注入外部写入时序：提交快照已生成，尚未获得状态锁。
  flow.updateState = async (...args) => {
    if (!changed) { changed = true; await fs.writeFile(path.join(root, "probe.txt"), "验收之后被修改"); }
    return original(...args);
  };
  await assert.rejects(flow.submitReview(runId, context.requestId, review()), /内容已变化/);
  const state = await flow.status(runId);
  assert.equal(state.phase, "AWAITING_REVIEW");
  return { phase: state.phase, content: await fs.readFile(path.join(root, "probe.txt"), "utf8") };
}));

await capture("R7：崩溃遗留的空锁与损坏锁不再卡住运行", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-lock-review-"));
  const stateFile = path.join(dir, "state.json");
  try {
    await fs.writeFile(`${stateFile}.lock`, "");
    assert.equal(await withStateLock(stateFile, () => "已取得锁"), "已取得锁");
    await fs.writeFile(`${stateFile}.lock`, "{损坏");
    assert.equal(await withStateLock(stateFile, () => "再次取得锁"), "再次取得锁");
    return { lockRecovered: true };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const { name, operation } of edgeCases) console.log(JSON.stringify({ name, evidence: await operation() }));
  console.log(JSON.stringify({ verifiedRepairs: edgeCases.length, realModelCalls: 0 }));
}
