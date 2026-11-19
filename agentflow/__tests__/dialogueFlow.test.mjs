import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { AgentFlow } from "../engine.mjs";
import { validateWorkflow, validateReview } from "../contracts.mjs";
import { cursorForSnapshot, waitForSnapshot } from "../conversation.mjs";
import { accumulateUsage } from "../usage.mjs";
import { fixture, start, ready, review, task, workflow, moduleDir } from "./dialogue-fixture.mjs";

test("真实 stdio 对话准备与独立验收：零额外 Codex 调用、轻量输出、PASS 人工闸门、跨节点会话隔离", async () => {
  await fixture(async ({ root, planPath, flow, call }) => {
    const tasks = [task, { ...task, id: "T002", title: "第二节点", dependsOn: ["T001"] }];
    const started = await start(call, planPath, tasks);
    const waiting = await ready(call, started.runId);
    assert.ok(JSON.stringify(waiting).length < 1500);
    assert.equal(waiting.timeline, undefined);
    assert.equal(waiting.currentTask.acceptanceCriteria, undefined);
    const context = await call("agentflow_review_context", { runId: started.runId });
    // 默认对话验收路径也须接收视觉约束，不能只更新旧版 CLI 验收描述。
    assert.match(context.instructions, /docs\/规范\/规范_UI样式一致性\.md/);
    assert.match(context.instructions, /app\/src\/styles\/global\.css/);
    assert.match(context.instructions, /app\/src\/theme\.ts/);
    assert.match(context.instructions, /桌面／窄屏/);
    assert.match(context.instructions, /关键证据不足记UNKNOWN且不得PASS/);
    assert.equal((await fs.readFile(path.join(root, "probe.txt"), "utf8")), "完成");
    assert.ok(context.after.fingerprint);
    assert.match(context.executionFile, /antigravity.result.json$/);
    const details = await flow.details(started.runId);
    assert.equal(details.lastExecution, undefined);
    const oldSize = JSON.stringify({ ...details, lastExecution: (await flow.getState(started.runId)).lastExecution }).length;
    assert.ok(JSON.stringify(details).length < oldSize / 10);
    process.stdout.write(`详细输出对比（受控长报告）：精简 ${JSON.stringify(details).length} 字符；原格式含报告 ${oldSize} 字符。\n`);
    const responses = await Promise.allSettled([
      call("agentflow_submit_review", { runId: started.runId, requestId: context.requestId, review: review() }),
      call("agentflow_submit_review", { runId: started.runId, requestId: context.requestId, review: review() })
    ]);
    assert.equal(responses.filter((item) => item.status === "fulfilled").length, 1);
    const passed = await flow.status(started.runId);
    assert.equal(passed.phase, "WAITING_USER");
    assert.equal(passed.completedTasks, 1);
    assert.equal(passed.tokenUsage.totalTokens, 15);
    assert.equal((await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").length, 1);
    const continuations = await Promise.allSettled([
      call("agentflow_control", { runId: started.runId, action: "next" }),
      call("agentflow_control", { runId: started.runId, action: "next" })
    ]);
    assert.equal(continuations.filter((item) => item.status === "fulfilled").length, 1);
    await ready(call, started.runId);
    const calls = (await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].includes("--conversation"), false);
    assert.equal((await flow.status(started.runId)).tokenUsage.totalTokens, 30);
    await call("agentflow_control", { runId: started.runId, action: "stop" });
  });
});

test("对话 FAIL 仅整改阻塞并保留节点会话和原始基线，达到上限停止；用户可扩展整改轮次", async () => {
  await fixture(async ({ root, planPath, flow, call }) => {
    const { runId } = await start(call, planPath, [{ ...task, maxRounds: 2 }]);
    await ready(call, runId);
    let context = await call("agentflow_review_context", { runId });
    const baseline = context.before.patchFile;
    await call("agentflow_submit_review", { runId, requestId: context.requestId, review: review("FAIL") });
    const round2 = await ready(call, runId);
    assert.equal(round2.round, 2);
    context = await call("agentflow_review_context", { runId });
    assert.equal(context.before.patchFile, baseline);
    const calls = (await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(calls[1].includes("--conversation"), true);
    assert.match(calls[1][calls[1].indexOf("-p") + 1], /仅整改.*阻塞/);
    await call("agentflow_submit_review", { runId, requestId: context.requestId, review: review("FAIL") });
    const stopped = await flow.status(runId);
    assert.equal(stopped.phase, "BLOCKED");
    assert.equal(stopped.gateReason, "MAX_REVIEW_ROUNDS");
    assert.equal((await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").length, 2);
    await call("agentflow_control", { runId, action: "continue_fix" });
    assert.equal((await ready(call, runId)).round, 3);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("未跟踪内容变化拒绝旧裁定，刷新请求后可重新验收；重启保持待验收，停止后拒绝提交", async () => {
  await fixture(async ({ root, planPath, flow, call }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const context = await call("agentflow_review_context", { runId });
    await fs.writeFile(path.join(root, "probe.txt"), "内容已变但文件名未变");
    await assert.rejects(call("agentflow_submit_review", { runId, requestId: context.requestId, review: review() }), /内容已变化/);
    const refreshed = await call("agentflow_review_context", { runId });
    assert.notEqual(refreshed.requestId, context.requestId);
    await assert.rejects(call("agentflow_submit_review", { runId, requestId: context.requestId, review: review() }), /失效/);
    const recovered = new AgentFlow({ moduleDir });
    await recovered.init();
    await recovered.recoverInterruptedRuns();
    assert.equal((await recovered.status(runId)).phase, "AWAITING_REVIEW");
    const blocked = await call("agentflow_submit_review", { runId, requestId: refreshed.requestId, review: review("BLOCKED") });
    assert.equal(blocked.snapshot.phase, "BLOCKED");
    await call("agentflow_control", { runId, action: "continue_fix" });
    await ready(call, runId);
    assert.equal((await fs.readFile(path.join(root, ".agentflow", "calls.jsonl"), "utf8")).trim().split("\n").length, 1);
    const retry = await call("agentflow_review_context", { runId });
    await call("agentflow_control", { runId, action: "stop" });
    await assert.rejects(call("agentflow_submit_review", { runId, requestId: retry.requestId, review: review() }), /失效/);
  });
});

test("重新验收 FAIL 撤销原通过状态并自动整改，同一旧请求不能重放", async () => {
  await fixture(async ({ planPath, flow, call }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const context = await call("agentflow_review_context", { runId });
    await call("agentflow_submit_review", { runId, requestId: context.requestId, review: review() });
    const rechecks = await Promise.allSettled([
      call("agentflow_control", { runId, action: "recheck" }),
      call("agentflow_control", { runId, action: "recheck" })
    ]);
    assert.equal(rechecks.filter((item) => item.status === "fulfilled").length, 1);
    await ready(call, runId);
    const recheck = await call("agentflow_review_context", { runId });
    assert.equal(recheck.recheck, true);
    await call("agentflow_submit_review", { runId, requestId: recheck.requestId, review: review("FAIL") });
    await ready(call, runId);
    assert.equal((await flow.status(runId)).completedTasks, 0);
    await assert.rejects(call("agentflow_submit_review", { runId, requestId: recheck.requestId, review: review() }), /失效/);
    await call("agentflow_control", { runId, action: "stop" });
  });
});

test("准备哈希和实际启动再次检查计划变化，对话模式不要求 Codex CLI 可用", async () => {
  await fixture(async ({ root, planPath, flow, call }) => {
    flow.config.mode = "conversation";
    process.env.AGENTFLOW_CODEX_BIN = "/missing/codex";
    assert.equal((await flow.preflight()).ready, true);
    const source = await call("agentflow_prepare_plan", { planPath });
    await fs.appendFile(path.join(root, planPath), "新约束\n");
    await assert.rejects(call("agentflow_prepare_plan", { planPath, planHash: source.planHash, workflow }), /哈希/);
    const latest = await call("agentflow_prepare_plan", { planPath });
    const prepared = await call("agentflow_prepare_plan", { planPath, planHash: latest.planHash, workflow });
    await fs.appendFile(path.join(root, planPath), "再次变化\n");
    await assert.rejects(call("agentflow_start", { preparedId: prepared.preparedId }), /Plan.*变化/);
  });
});

test("未改变阶段的等待只返回续等 cursor，进度变化不重复唤醒", async () => {
  const snapshot = { runId: "run_test", phase: "ANTIGRAVITY_EXECUTING", round: 1, activity: "步骤一" };
  const cursor = cursorForSnapshot(snapshot);
  assert.equal(cursorForSnapshot({ ...snapshot, activity: "步骤二" }), cursor);
  const result = await waitForSnapshot({ status: async () => snapshot }, snapshot.runId, cursor, 0);
  assert.equal(result.snapshot, null);
  assert.equal(result.changed, false);
  assert.equal(result.cursor, cursor);
});

test.each([
  ["缺少条件", { ...review(), criteriaResults: [] }],
  ["条件重复", { ...review(), criteriaResults: [...review().criteriaResults, ...review().criteriaResults] }],
  ["UNKNOWN 不能 PASS", { ...review(), criteriaResults: [{ id: "A1", status: "UNKNOWN", evidence: "尚未验证" }] }],
  ["无证据", { ...review(), criteriaResults: [{ id: "A1", status: "PASS", evidence: " " }] }],
  ["PASS 有阻塞", { ...review("FAIL"), verdict: "PASS" }],
  ["FAIL 无修法问题", { ...review("FAIL"), issues: [] }],
  ["问题越界", { ...review("FAIL"), issues: [{ ...review("FAIL").issues[0], criterionId: "A2" }] }]
])("拒绝无效裁定：%s", (_name, input) => assert.throws(() => validateReview(input, task)));

test("节点依赖必须有序、编号唯一、路径安全，复杂节点也不能突破上限", () => {
  assert.equal(validateWorkflow({ ...workflow, tasks: [{ ...task, maxRounds: 8 }] }, 3).tasks[0].maxRounds, 3);
  assert.throws(() => validateWorkflow({ ...workflow, tasks: [task, task] }, 3), /重复/);
  assert.throws(() => validateWorkflow({ ...workflow, tasks: [{ ...task, dependsOn: ["T002"] }] }, 3), /前序/);
  assert.throws(() => validateWorkflow({ ...workflow, tasks: [{ ...task, id: "../escape" }] }, 3));
});

test("用量缺失表示未知；缓存与思考单列，不重复累加供应商总量", () => {
  assert.equal(accumulateUsage(null, {}), null);
  const totals = accumulateUsage(null, { usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 100, total_tokens: 15 } });
  assert.equal(totals.totalTokens, 15);
  assert.equal(totals.cacheReadTokens, 100);
  assert.equal(totals.thinkingTokens, 2);
  const next = accumulateUsage(totals, { usage: { input_tokens: 3, total_tokens: NaN, output_tokens: -1 } });
  assert.equal(next.inputTokens, 13);
  assert.equal(next.outputTokens, 5);
  assert.equal(next.totalTokens, 15);
});
