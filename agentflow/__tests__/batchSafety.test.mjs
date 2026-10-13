import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fixture, start, ready, task, review } from "./dialogue-fixture.mjs";

async function submit(call, runId, verdict = "PASS") {
  const context = await call("agentflow_review_context", { runId });
  const result = review(verdict);
  if (context.task.id === "TFINAL") {
    result.criteriaResults = context.task.acceptanceCriteria.map(({ id }) => ({ id, status: verdict === "FAIL" && id === "T001:A1" ? "FAIL" : "PASS", evidence: "逐项读取实际文件及组合结果" }));
    if (verdict === "FAIL") result.issues[0].criterionId = "T001:A1";
  }
  return call("agentflow_submit_review", { runId, requestId: context.requestId, review: result });
}

test("第三节点改坏第一节点后旧裁定失效，整批验收FAIL只修复TFINAL，通过前不完成", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
const prompt = process.argv[process.argv.indexOf("-p") + 1];
const id = prompt.match(/"id":"(T[0-9]+|TFINAL)"/)[1];
fs.appendFileSync(".agentflow/calls.jsonl", JSON.stringify(id) + "\\n");
if(id === "T001" || id === "TFINAL") fs.writeFileSync("probe.txt", "完成");
if(id === "T002") fs.writeFileSync("two.txt", "第二节点完成");
if(id === "T003") { fs.writeFileSync("three.txt", "第三节点完成"); fs.writeFileSync("probe.txt", "第一节点被破坏"); }
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",usage:{total_tokens:15}}}));
`);
    const tasks = [task, { ...task, id: "T002", dependsOn: ["T001"] }, { ...task, id: "T003", dependsOn: ["T002"] }];
    const { runId } = await start(call, planPath, tasks, { autoAdvance: true, rotateChats: false });
    for (const id of ["T001", "T002", "T003"]) {
      assert.equal((await ready(call, runId)).currentTask.id, id);
      await submit(call, runId);
    }
    assert.equal((await ready(call, runId)).currentTask.id, "TFINAL");
    assert.equal((await flow.getState(runId)).nodeReceipts.find((item) => item.taskId === "T001").valid, false);
    assert.equal(await fs.readFile(path.join(root, "probe.txt"), "utf8"), "第一节点被破坏");
    assert.equal((await fs.readFile(path.join(root, ".agentflow/calls.jsonl"), "utf8")).trim().split("\n").length, 3);
    await submit(call, runId, "FAIL");
    await ready(call, runId);
    assert.equal(await fs.readFile(path.join(root, "probe.txt"), "utf8"), "完成");
    await submit(call, runId);
    const done = await flow.status(runId);
    assert.equal(done.phase, "COMPLETED");
    assert.equal(done.finalReviewPassed, true);
    assert.equal(done.budget.executions, 4);
  });
});

test("历史节点复验FAIL撤销相关后序PASS，无关节点仍保留", async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const tasks = [task, { ...task, id: "T002", dependsOn: ["T001"] }, { ...task, id: "T003" }];
    const { runId } = await start(call, planPath, tasks, { autoAdvance: true, rotateChats: false });
    for (let i = 0; i < 4; i++) { await ready(call, runId); await submit(call, runId); }
    assert.equal((await flow.status(runId)).phase, "COMPLETED");
    await call("agentflow_control", { runId, action: "recheck", taskId: "T001" });
    await ready(call, runId);
    const context = await call("agentflow_review_context", { runId });
    await call("agentflow_submit_review", { runId, requestId: context.requestId, review: review("BLOCKED") });
    const receipts = (await flow.getState(runId)).nodeReceipts;
    assert.equal(receipts.find((item) => item.taskId === "T001").valid, false);
    assert.equal(receipts.find((item) => item.taskId === "T002").valid, false);
    assert.equal(receipts.find((item) => item.taskId === "T003").valid, true);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("达到执行次数上限仍可验收本轮，但不再派发下一次Anti", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const tasks = [task, { ...task, id: "T002" }];
    const { runId } = await start(call, planPath, tasks, { autoAdvance: true, rotateChats: false, maxExecutions: 1 });
    await ready(call, runId);
    await submit(call, runId);
    for (let i = 0; i < 100 && (await flow.status(runId)).phase !== "BLOCKED"; i++) await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await flow.status(runId)).gateReason, "MAX_EXECUTIONS");
    assert.equal((await flow.status(runId)).budget.executions, 1);
    assert.equal((await fs.readFile(path.join(root, ".agentflow/calls.jsonl"), "utf8")).trim().split("\n").length, 1);
    await assert.rejects(call("agentflow_control", { runId, action: "continue_fix" }), /仅用于/);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("相同问题与代码连续失败不会因换对话预算重新开始而无限返工", async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task], { rotateChats: false, maxRounds: 6 });
    for (let i = 0; i < 3; i++) { await ready(call, runId); await submit(call, runId, "FAIL"); }
    assert.equal((await flow.status(runId)).gateReason, "STALLED_FAILURES");
    assert.equal((await flow.status(runId)).budget.executions, 3);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("总Token达到阈值停止自动返工，用量缺失仍显示未知", async () => {
  await fixture(async ({ call, planPath, flow }) => {
    const { runId } = await start(call, planPath, [task], { rotateChats: false, maxTotalTokens: 10 });
    for (let i = 0; i < 100 && (await flow.status(runId)).phase !== "BLOCKED"; i++) await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await flow.status(runId)).gateReason, "MAX_TOKENS");
    assert.equal((await flow.status(runId)).tokenUsage.totalTokens, 15);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("实施第二节点时复验第一节点，终止旧代次并保存第二节点的部分改动与原基线", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
const prompt = process.argv[process.argv.indexOf("-p") + 1];
const id = prompt.match(/"id":"(T[0-9]+|TFINAL)"/)[1];
fs.appendFileSync(".agentflow/calls.jsonl", JSON.stringify(id) + "\\n");
if (id === "T002" && !fs.existsSync("partial.txt")) {
  fs.writeFileSync("partial.txt", "第二节点部分改动");
  process.on("SIGTERM", () => {});
  setTimeout(() => fs.writeFileSync("late-change.txt", "暂停后旧代次仍写入"), 2500);
} else {
  fs.writeFileSync("probe.txt", "完成");
  console.log(JSON.stringify({event:"result",result:{status:"SUCCESS"}}));
}
`);
    const { runId } = await start(call, planPath, [task, { ...task, id: "T002", dependsOn: ["T001"] }], { autoAdvance: true, rotateChats: false });
    await ready(call, runId); await submit(call, runId);
    for (let i = 0; i < 100 && !await fs.stat(path.join(root, "partial.txt")).catch(() => null); i++) await new Promise((resolve) => setTimeout(resolve, 30));
    const before = (await flow.getState(runId)).recoveryBaseline.patchFile;
    await call("agentflow_control", { runId, action: "recheck", taskId: "T001" });
    assert.equal((await ready(call, runId)).currentTask.id, "T001");
    await submit(call, runId);
    const second = await ready(call, runId);
    assert.equal(second.currentTask.id, "T002");
    assert.equal(second.round, 2);
    assert.equal((await flow.getState(runId)).recoveryBaseline.patchFile, before);
    assert.equal(await fs.readFile(path.join(root, "partial.txt"), "utf8"), "第二节点部分改动");
    await new Promise((resolve) => setTimeout(resolve, 2600));
    await assert.rejects(fs.access(path.join(root, "late-change.txt")));
    assert.equal((await flow.status(runId)).currentTask.id, "T002");
    await call("agentflow_control", { runId, action: "stop" });
  });
});
