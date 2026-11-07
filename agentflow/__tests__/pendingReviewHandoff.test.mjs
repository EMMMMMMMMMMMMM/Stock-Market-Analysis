import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fixture, start, ready, task, review } from "./dialogue-fixture.mjs";
import { snapshotGit } from "../engine-support.mjs";

async function pending(context, final = false) {
  const { call, root, flow, planPath } = context;
  const tasks = [task, { ...task, id: "T002", dependsOn: ["T001"] }];
  const { runId } = await start(call, planPath, tasks, {
    rotateChats: true, maxReviewsPerChat: final ? 2 : 1, maxTotalTokens: null
  });
  for (let i = 0; i < (final ? 2 : 1); i++) {
    await ready(call, runId);
    const request = await call("agentflow_review_context", { runId });
    await call("agentflow_submit_review", { runId, requestId: request.requestId, review: review() });
    if (final && i === 0) await call("agentflow_control", { runId, action: "next" });
  }
  if (!final) await fs.writeFile(path.join(root, "probe.txt"), "通过后改动，先复验历史节点");
  await call("agentflow_control", { runId, action: "next" });
  const state = await flow.getState(runId);
  assert.equal(state.phase, "HANDOFF_REQUIRED");
  assert.equal(state.reviewRequest, null);
  const reservation = await call("agentflow_handoff", { runId, action: "reserve" });
  await call("agentflow_handoff", { runId, action: "bind", handoffId: state.handoff.handoffId,
    reservationId: reservation.reservationId, threadId: "接手测试对话" });
  return { runId, state, input: { runId, action: "claim", handoffId: state.handoff.handoffId,
    claimToken: state.handoff.claimToken, claimRequestId: crypto.randomUUID(), receiverToken: crypto.randomUUID() } };
}

async function fingerprint(root) {
  return (await snapshotGit(root, path.join(root, ".agentflow"), "版本接纳测试", { persist: false })).fingerprint;
}

test.each([false, true])("待创建请求的交接恢复只读复验，保留预算并接续明确目标；整批=%s", async (final) => {
  await fixture(async (context) => {
    const { flow, call, root } = context;
    const { runId, state, input } = await pending(context, final);
    const results = await Promise.all([
      call("agentflow_handoff", input), call("agentflow_handoff", input)
    ]);
    assert.equal(results[0].controllerToken, results[1].controllerToken);
    const token = results[0].controllerToken;
    await ready(call, runId);
    const request = await call("agentflow_review_context", { runId, controllerToken: token });
    assert.equal(request.recheck, true);
    assert.equal(request.task.id, final ? "TFINAL" : "T001");
    assert.equal(request.before.patchFile, (final ? state.batchBaseline : state.recoveryBaseline).patchFile);
    const claimed = await flow.getState(runId);
    assert.equal(claimed.controllerEpoch, (state.controllerEpoch || 0) + 1);
    assert.equal(claimed.round, state.round);
    assert.deepEqual(claimed.budget, state.budget);
    assert.deepEqual(claimed.tokenUsage, state.tokenUsage);
    assert.equal(claimed.budgetDeadline, state.budgetDeadline);
    assert.equal((await fs.readFile(path.join(root, ".agentflow/calls.jsonl"), "utf8")).trim().split("\n").length, final ? 2 : 1);
    await assert.rejects(call("agentflow_review_context", { runId }), /控制凭据/);
    const result = review();
    result.criteriaResults = request.task.acceptanceCriteria.map(({ id }) => ({ id, status: "PASS", evidence: "独立核对隔离文件与组合链路" }));
    await call("agentflow_submit_review", { runId, requestId: request.requestId, review: result, controllerToken: token });
    const after = await flow.status(runId);
    if (final) assert.equal(after.phase, "WAITING_USER");
    else {
      // 用户的next指向T002，T001内部复验不能额外消费一次人工继续。
      assert.equal(after.phase, "HANDOFF_REQUIRED");
      assert.equal(after.currentTask.id, "T002");
      assert.equal(after.advanceRequest.targetTaskId, "T002");
      assert.equal(after.advanceRequest.status, "arrived");
      assert.equal(after.budget.executions, state.budget.executions);
      const nextPacket = JSON.parse(await fs.readFile((await flow.getState(runId)).handoff.packetFile, 'utf8'));
      assert.equal(nextPacket.action, 'execute');
    }
    await call("agentflow_control", { runId, action: "stop", controllerToken: token });
  });
});

test.each(["历史记录", "基线", "结果文件", "待办", "活执行器"])("待生成复验交接拒绝不完整或不安全状态：%s", async (kind) => {
  await fixture(async (context) => {
    const { flow, call } = context;
    const { runId, input, state } = await pending(context);
    if (kind === "结果文件") await fs.rm(path.join(state.lastRoundDir, "antigravity.result.json"));
    else await flow.updateState(runId, (s) => {
      if (kind === "历史记录") s.nodeReceipts = [];
      if (kind === "基线") s.recoveryBaseline = null;
      if (kind === "待办") s.pendingRecheck = "T002";
      if (kind === "活执行器") s.executor = { kind: "agy" };
      return s;
    });
    const before = await flow.getState(runId);
    await assert.rejects(call("agentflow_handoff", input), /实施证据|复验证据|执行器/);
    const after = await flow.getState(runId);
    assert.equal(after.controllerEpoch, before.controllerEpoch);
    assert.equal(after.handoff.claimedAt, undefined);
    assert.deepEqual(after.budget, before.budget);
    if (kind === "活执行器") await flow.updateState(runId, (s) => { s.executor = null; return s; });
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("接收方显式接纳精确代码指纹后领取，不借用旧控制凭据且审计仅记录一次", async () => {
  await fixture(async (context) => {
    const { root, flow, call } = context;
    const { runId, input, state } = await pending(context);
    await fs.writeFile(path.join(root, "流程补修.txt"), "已明确授权的恢复修复");
    await assert.rejects(call("agentflow_handoff", input), /REPOSITORY_CHANGED/);
    const acceptance = { confirm: true, expectedFingerprint: await fingerprint(root), authorizationSource: "用户明确先修复再继续原批次" };
    await assert.rejects(call("agentflow_handoff", { ...input, claimToken: crypto.randomUUID(), repositoryAcceptance: acceptance }), /凭据/);
    await assert.rejects(call("agentflow_handoff", { ...input, repositoryAcceptance: { ...acceptance, expectedFingerprint: "0".repeat(64) } }), /指纹/);
    const claimed = await call("agentflow_handoff", { ...input, repositoryAcceptance: acceptance });
    const retry = await call("agentflow_handoff", { ...input, repositoryAcceptance: acceptance });
    assert.equal(claimed.controllerToken, retry.controllerToken);
    await ready(call, runId);
    const after = await flow.getState(runId);
    assert.equal(after.handoff.repositoryAcceptance.afterFingerprint, acceptance.expectedFingerprint);
    assert.equal(after.handoff.repositoryAcceptance.beforeFingerprint, state.handoff.checkpoint.fingerprint);
    assert.equal(after.handoff.repositoryAcceptance.authorizationSource, acceptance.authorizationSource);
    assert.equal(after.timeline.filter(({ type }) => type === "handoff_repository_accepted").length, 1);
    assert.deepEqual(after.budget, state.budget);
    assert.deepEqual(after.tokenUsage, state.tokenUsage);
    await call("agentflow_control", { runId, action: "stop", controllerToken: claimed.controllerToken });
  });
});

test.each(["分支", "提交", "计划"])("接收方代码接纳不能绕过仓库身份和计划保护：%s", async (kind) => {
  await fixture(async (context) => {
    const { flow, root, call, planPath } = context;
    const { runId, input, state } = await pending(context);
    if (kind === "分支") execFileSync("git", ["switch", "-qc", "越界分支"], { cwd: root });
    if (kind === "提交") execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "未经核查提交"], { cwd: root });
    if (kind === "计划") await fs.appendFile(path.join(root, planPath), "\n新增未授权需求\n");
    await assert.rejects(call("agentflow_handoff", { ...input, repositoryAcceptance: {
      confirm: true, expectedFingerprint: await fingerprint(root), authorizationSource: "只授权恢复流程源码修复"
    } }), /REPOSITORY_CHANGED/);
    const after = await flow.getState(runId);
    assert.equal(after.controllerEpoch, state.controllerEpoch);
    assert.equal(after.handoff.repositoryAcceptance, undefined);
    assert.deepEqual(after.budget, state.budget);
    await call("agentflow_control", { runId, action: "stop" });
  });
});
