import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fixture, start, ready, review, task, moduleDir } from "./dialogue-fixture.mjs";
import { validateReview } from "../contracts.mjs";

async function secondService() {
  const client = new Client({ name: "new-chat-simulation", version: "1.0.0" });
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
async function submit(call, runId, verdict, token) {
  const context = await call("agentflow_review_context", { runId, ...(token ? { controllerToken: token } : {}) });
  const result = review(verdict);
  if (context.task.id === "TFINAL") result.criteriaResults = context.task.acceptanceCriteria.map(({ id }) => ({ id, status: verdict, evidence: "独立核对全部节点及组合回归" }));
  return call("agentflow_submit_review", { runId, requestId: context.requestId, review: result, ...(token ? { controllerToken: token } : {}) });
}
async function reserve(call, runId, token) {
  const context = await call("agentflow_handoff", { runId, action: "context", ...(token ? { controllerToken: token } : {}) });
  const reserved = await call("agentflow_handoff", { runId, action: "reserve", ...(token ? { controllerToken: token } : {}) });
  const packet = JSON.parse(await fs.readFile(context.packetFile, "utf8"));
  return { context, reserved, packet };
}
function claimArgs(runId, packet) {
  return { runId, action: "claim", handoffId: packet.handoffId, claimToken: packet.claimToken };
}

test("首次FAIL输出详细整改，第二次FAIL暂停；两个真实MCP进程并发接手只成功一次，旧凭据不能继续控制", async () => {
  await fixture(async ({ call, root, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task], { rotateChats: true, maxRounds: 6 });
    await ready(call, runId);
    const baseline = (await call("agentflow_review_context", { runId })).before.patchFile;
    await submit(call, runId, "FAIL");
    await ready(call, runId);
    const state2 = await flow.getState(runId);
    const plan = await fs.readFile(state2.lastRepairPlanFile, "utf8");
    for (const word of ["probe.txt:1", "函数／入口", "触发", "成因", "影响", "正常场景", "异常场景", "边界场景", "- [ ]"]) assert.ok(plan.includes(word), word);
    const calls2 = (await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(calls2.length, 2);
    assert.ok(calls2[1][calls2[1].indexOf("-p") + 1].includes(state2.lastRepairPlanFile));
    await submit(call, runId, "FAIL");
    const paused = await flow.status(runId);
    assert.equal(paused.phase, "HANDOFF_REQUIRED");
    assert.equal(paused.round, 3);
    await assert.rejects(call("agentflow_handoff", { runId, action: "bind", threadId: "unreserved" }), /凭据/);
    assert.equal((await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").length, 2);
    const { context, reserved, packet } = await reserve(call, runId);
    assert.ok(context.prompt.length < 1800);
    assert.ok(JSON.stringify(packet).length < 8000);
    assert.equal(packet.baseline.patchFile, baseline);
    assert.ok(packet.repairPlanFile);
    assert.equal(packet.executionResponse, undefined);
    await assert.rejects(call("agentflow_handoff", { runId, action: "reserve" }), /已被领取/);
    const next = await secondService();
    try {
      const claimed = await Promise.allSettled([
        call("agentflow_handoff", claimArgs(runId, packet)),
        next.call("agentflow_handoff", claimArgs(runId, packet))
      ]);
      assert.equal(claimed.filter((item) => item.status === "fulfilled").length, 1);
      const token = claimed.find((item) => item.status === "fulfilled").value.controllerToken;
      await ready(next.call, runId);
      const calls3 = (await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
      assert.equal(calls3.length, 3);
      assert.equal(calls3[2].includes("--conversation"), false);
      await assert.rejects(call("agentflow_review_context", { runId }), /控制凭据/);
      await assert.rejects(next.call("agentflow_handoff", claimArgs(runId, packet)), /已失效/);
      // 创建返回可能晚于新对话领取，登记只用创建预约凭据，不要求旧控制凭据。
      await call("agentflow_handoff", { runId, action: "bind", handoffId: packet.handoffId, reservationId: reserved.reservationId, threadId: "simulated-work-chat" });
      const context3 = await next.call("agentflow_review_context", { runId, controllerToken: token });
      assert.equal(context3.before.patchFile, baseline);
      await submit(next.call, runId, "PASS", token);
      assert.equal((await flow.status(runId)).phase, "WAITING_USER");
      assert.equal((await flow.status(runId)).controllerThreadId, "simulated-work-chat");
      await assert.rejects(call("agentflow_control", { runId, action: "next" }), /控制凭据/);
      await next.call("agentflow_control", { runId, action: "next", controllerToken: token });
      assert.equal((await flow.status(runId)).phase, "COMPLETED");
    } finally { await next.close(); }
  });
});

test("授权三节点连续推进：累计两次验收后第三节点交给新对话，未接手前不执行，最终通过结束", async () => {
  await fixture(async ({ call, root, planPath, flow }) => {
    const tasks = [task, { ...task, id: "T002", dependsOn: ["T001"] }, { ...task, id: "T003", dependsOn: ["T002"] }];
    const { runId } = await start(call, planPath, tasks, { autoAdvance: true, rotateChats: true, maxReviewsPerChat: 2 });
    await ready(call, runId);
    await submit(call, runId, "PASS");
    assert.equal((await ready(call, runId)).currentTask.id, "T002");
    await submit(call, runId, "PASS");
    const paused = await flow.status(runId);
    assert.equal(paused.phase, "HANDOFF_REQUIRED");
    assert.equal(paused.currentTask.id, "T003");
    assert.equal(paused.completedTasks, 2);
    assert.equal((await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").length, 2);
    const { packet } = await reserve(call, runId);
    const next = await secondService();
    try {
      const claimed = await next.call("agentflow_handoff", claimArgs(runId, packet));
      await ready(next.call, runId);
      await submit(next.call, runId, "PASS", claimed.controllerToken);
      assert.equal((await ready(next.call, runId)).currentTask.id, "TFINAL");
      await submit(next.call, runId, "PASS", claimed.controllerToken);
      const done = await flow.status(runId);
      assert.equal(done.phase, "COMPLETED");
      assert.equal(done.completedTasks, 3);
      assert.equal(done.policy.autoAdvance, true);
    } finally { await next.close(); }
  });
});

test("轮换预算与总整改预算不被新对话清零，未授权自动推进仍保留人工闸门", async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task], { rotateChats: true, maxRounds: 5, maxHandoffs: 1, maxStalledFailures: 10 });
    await ready(call, runId); await submit(call, runId, "FAIL");
    await ready(call, runId); await submit(call, runId, "FAIL");
    const { packet } = await reserve(call, runId);
    const claimed = await call("agentflow_handoff", claimArgs(runId, packet));
    const token = claimed.controllerToken;
    assert.equal((await ready(call, runId)).round, 3);
    await submit(call, runId, "FAIL", token);
    assert.equal((await ready(call, runId)).round, 4);
    await submit(call, runId, "FAIL", token);
    const blocked = await flow.status(runId);
    assert.equal(blocked.phase, "BLOCKED");
    assert.equal(blocked.gateReason, "MAX_HANDOFFS");
    assert.equal(blocked.round, 5);
    assert.equal((await flow.getState(runId)).handoffCount, 1);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("创建预约失败可显式重试，结果不明不可盲目重复，停止后的领取被拒绝", async () => {
  await fixture(async ({ call, planPath }) => {
    const { runId } = await start(call, planPath, [task], { rotateChats: true, maxRounds: 6 });
    await ready(call, runId); await submit(call, runId, "FAIL");
    await ready(call, runId); await submit(call, runId, "FAIL");
    const { packet, reserved } = await reserve(call, runId);
    await assert.rejects(call("agentflow_handoff", { runId, action: "reserve" }), /已被领取/);
    await assert.rejects(call("agentflow_handoff", { runId, action: "creation_failed", reservationId: "00000000-0000-4000-8000-000000000000", error: "失败" }), /匹配/);
    await call("agentflow_handoff", { runId, action: "creation_failed", reservationId: reserved.reservationId, error: "明确创建失败" });
    await call("agentflow_handoff", { runId, action: "reserve" });
    await call("agentflow_control", { runId, action: "stop" });
    await assert.rejects(call("agentflow_handoff", claimArgs(runId, packet)), /停止/);
  });
});

test("重新验收达到累计阈值时仅交接验收，不重复Anti实施；领取后代码变化仍拒绝旧裁定", async () => {
  await fixture(async ({ call, root, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task], { rotateChats: true, maxReviewsPerChat: 1 });
    await ready(call, runId); await submit(call, runId, "PASS");
    await call("agentflow_control", { runId, action: "recheck" });
    for (let i = 0; i < 100 && (await flow.status(runId)).phase !== "HANDOFF_REQUIRED"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    const { packet } = await reserve(call, runId);
    assert.equal(packet.action, "review");
    const claimed = await call("agentflow_handoff", claimArgs(runId, packet));
    const token = claimed.controllerToken;
    assert.equal((await ready(call, runId)).phase, "AWAITING_REVIEW");
    assert.equal((await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").length, 1);
    const context = await call("agentflow_review_context", { runId, controllerToken: token });
    await fs.writeFile(path.join(root, "probe.txt"), "变更后重新验收");
    await assert.rejects(call("agentflow_submit_review", { runId, requestId: context.requestId, review: review(), controllerToken: token }), /内容已变化/);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test.each(["缺失计划", "遗漏问题", "越界位置", "没有步骤", "没有边界验收", "没有验证命令"])("详细整改拒绝：%s", (name) => {
  const input = review("FAIL");
  const change = input.repairPlan.changes[0];
  if (name === "缺失计划") delete input.repairPlan;
  if (name === "遗漏问题") change.issueId = "I2";
  if (name === "越界位置") change.file = "../other-project/file.mjs";
  if (name === "没有步骤") change.steps = [];
  if (name === "没有边界验收") change.acceptance.boundary = "";
  if (name === "没有验证命令") change.verification = [];
  assert.throws(() => validateReview(input, task, true));
});

test("连续两次轮换后第一代真实控制凭据失效，新代沿用第5轮而不是重新开始", async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task], { rotateChats: true, maxRounds: 6, maxHandoffs: 2, maxStalledFailures: 10 });
    await ready(call, runId); await submit(call, runId, "FAIL");
    await ready(call, runId); await submit(call, runId, "FAIL");
    const first = await reserve(call, runId);
    const token1 = (await call("agentflow_handoff", claimArgs(runId, first.packet))).controllerToken;
    await ready(call, runId); await submit(call, runId, "FAIL", token1);
    await ready(call, runId); await submit(call, runId, "FAIL", token1);
    const second = await reserve(call, runId, token1);
    const token2 = (await call("agentflow_handoff", claimArgs(runId, second.packet))).controllerToken;
    assert.notEqual(token1, token2);
    assert.equal((await ready(call, runId)).round, 5);
    await assert.rejects(call("agentflow_review_context", { runId, controllerToken: token1 }), /控制凭据/);
    await submit(call, runId, "PASS", token2);
    assert.equal((await flow.status(runId)).phase, "WAITING_USER");
    await assert.rejects(call("agentflow_control", { runId, action: "next", controllerToken: token1 }), /控制凭据/);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("换对话后第3轮仍未通过时按原总轮次阻塞，不因接力继续第4轮", async () => {
  await fixture(async ({ call, root, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task], { rotateChats: true });
    await ready(call, runId); await submit(call, runId, "FAIL");
    await ready(call, runId); await submit(call, runId, "FAIL");
    const { packet } = await reserve(call, runId);
    const token = (await call("agentflow_handoff", claimArgs(runId, packet))).controllerToken;
    await ready(call, runId); await submit(call, runId, "FAIL", token);
    const blocked = await flow.status(runId);
    assert.equal(blocked.phase, "BLOCKED");
    assert.equal(blocked.gateReason, "MAX_REVIEW_ROUNDS");
    assert.equal((await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").length, 3);
    await call("agentflow_control", { runId, action: "stop" });
  });
});
