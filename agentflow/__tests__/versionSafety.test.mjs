import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fixture, start, ready, task, review } from "./dialogue-fixture.mjs";

async function submit(call, runId, verdict = "PASS") {
  const context = await call("agentflow_review_context", { runId });
  return call("agentflow_submit_review", { runId, requestId: context.requestId, review: review(verdict) });
}
async function reserved(call, planPath, flow) {
  const { runId } = await start(call, planPath, [task], { rotateChats: true, maxRounds: 6, userConstraints: ["保留已有代码"], authorizationSource: "本次受控演练授权" });
  await ready(call, runId); await submit(call, runId, "FAIL");
  await ready(call, runId); await submit(call, runId, "FAIL");
  const reservation = await call("agentflow_handoff", { runId, action: "reserve" });
  const packet = JSON.parse(await fs.readFile(reservation.packetFile, "utf8"));
  assert.deepEqual(packet.userConstraints, ["保留已有代码"]);
  assert.equal(packet.authorization.source, "本次受控演练授权");
  const handoff = (await flow.getState(runId)).handoff;
  return { runId, handoff, input: { action: "claim", handoffId: handoff.handoffId, claimToken: handoff.claimToken, claimRequestId: crypto.randomUUID(), receiverToken: crypto.randomUUID() } };
}

test("交接计划正文变化必须重新授权；不能用接纳代码变化绕过原计划确认", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const { runId, input } = await reserved(call, planPath, flow);
    await fs.appendFile(path.join(root, planPath), "\n新增需求：删除现有功能\n");
    await assert.rejects(flow.handoff(runId, input), /REPOSITORY_CHANGED/);
    assert.ok((await flow.status(runId)).allowedActions.includes("accept_changes"));
    await assert.rejects(call("agentflow_control", { runId, action: "accept_changes", confirmChanges: true }), /原计划内容已变化/);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("同分支外部编辑也会阻止交接，明确核查接纳后保留原轮次恢复", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const { runId, input } = await reserved(call, planPath, flow);
    await fs.writeFile(path.join(root, "probe.txt"), "暂停期间的外部修改");
    await assert.rejects(flow.handoff(runId, input), /REPOSITORY_CHANGED/);
    await assert.rejects(call("agentflow_control", { runId, action: "accept_changes" }), /明确确认/);
    await call("agentflow_control", { runId, action: "accept_changes", confirmChanges: true });
    await flow.handoff(runId, input);
    assert.equal((await ready(call, runId)).round, 3);
    const token = (await flow.handoff(runId, input)).controllerToken;
    assert.equal((await flow.getState(runId)).controllerEpoch, 1);
    await call("agentflow_control", { runId, action: "stop", controllerToken: token });
  });
});

test("Anti提交了Git commit，验收仍能看到原基线至当前的完整差异", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
import {execFileSync} from "node:child_process";
fs.writeFileSync("probe.txt", "完成");
execFileSync("git", ["add", "probe.txt"]);
execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "实现文件"]);
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS"}}));
`);
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const context = await call("agentflow_review_context", { runId });
    assert.notEqual(context.before.head, context.after.head);
    assert.match(await fs.readFile(context.after.patchFile, "utf8"), /probe.txt/);
    await call("agentflow_submit_review", { runId, requestId: context.requestId, review: review() });
    assert.ok((await flow.getState(runId)).nodeReceipts[0].files["probe.txt"]);
    await call("agentflow_control", { runId, action: "recheck" });
    await ready(call, runId);
    const recheck = await call("agentflow_review_context", { runId });
    assert.match(await fs.readFile(recheck.after.patchFile, "utf8"), /probe.txt/);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("执行按规范追加计划记录时保留批准原文，PASS必须核对仅为进度更新", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync("probe.txt", "完成");
fs.appendFileSync(${JSON.stringify(planPath)}, "\\n## 实施记录\\n文件已实现，待独立验收。\\n");
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS"}}));
`);
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const context = await call("agentflow_review_context", { runId });
    assert.equal(context.planProgressChanged, true);
    assert.doesNotMatch(await fs.readFile(context.approvedPlanFile, "utf8"), /实施记录/);
    await assert.rejects(call("agentflow_submit_review", { runId, requestId: context.requestId, review: review() }), /planUpdateVerified/);
    await call("agentflow_submit_review", { runId, requestId: context.requestId, review: { ...review(), planUpdateVerified: "对比批准原文及当前文件：仅追加实施记录，目标和验收标准未变化" } });
    assert.equal((await flow.status(runId)).phase, "WAITING_USER");
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("通过后编辑代码会显示版本变化，继续操作先复验前序而不直接实施下一节点", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task, { ...task, id: "T002", dependsOn: ["T001"] }]);
    await ready(call, runId); await submit(call, runId);
    assert.equal((await flow.status(runId)).currentVersionMatchesPassed, true);
    await fs.writeFile(path.join(root, "probe.txt"), "通过后被修改");
    assert.equal((await flow.status(runId)).currentVersionMatchesPassed, false);
    await call("agentflow_control", { runId, action: "next" });
    assert.equal((await ready(call, runId)).currentTask.id, "T001");
    assert.equal((await fs.readFile(path.join(root, ".agentflow/calls.jsonl"), "utf8")).trim().split("\n").length, 1);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("完成后外部提交造成版本漂移，接纳后仍恢复指定历史节点的验收", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task], { autoAdvance: true, rotateChats: false });
    await ready(call, runId); await submit(call, runId);
    execFileSync("git", ["add", "probe.txt"], { cwd: root });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "外部保存"], { cwd: root });
    await assert.rejects(call("agentflow_control", { runId, action: "recheck", taskId: "T001" }), /REPOSITORY_CHANGED/);
    await call("agentflow_control", { runId, action: "accept_changes", confirmChanges: true });
    await call("agentflow_control", { runId, action: "continue_fix" });
    assert.equal((await ready(call, runId)).currentTask.id, "T001");
    assert.equal((await call("agentflow_review_context", { runId })).recheck, true);
    assert.equal((await flow.status(runId)).budget.executions, 1);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("写验收报告期间外部代码变化，最终提交复核拒绝该PASS且不落通过状态", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const context = await flow.reviewContext(runId);
    const original = flow.writeRunJson.bind(flow);
    flow.writeRunJson = async (file, value) => {
      await original(file, value);
      if (file.includes("dialogue-review-")) await fs.writeFile(path.join(root, "probe.txt"), "提交过程中发生变化");
    };
    await assert.rejects(flow.submitReview(runId, context.requestId, review()), /裁定未提交/);
    assert.equal((await flow.status(runId)).phase, "AWAITING_REVIEW");
    assert.equal((await flow.status(runId)).lastReview, null);
    await call("agentflow_control", { runId, action: "stop" });
  });
});
