import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentFlow } from "../engine.mjs";
import { continueMode } from "../recovery.mjs";
import {
  cursorForSnapshot,
  summarizePlans,
  summarizePrepared,
  summarizeSnapshot,
  waitForSnapshot
} from "../conversation.mjs";

const moduleDir = path.dirname(fileURLToPath(new URL("../index.mjs", import.meta.url)));

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-test-"));
  const planDir = path.join(root, "docs", "待实现的计划");
  await fs.mkdir(planDir, { recursive: true });
  await fs.mkdir(path.join(root, "docs", "已实现的计划"), { recursive: true });
  const planPath = "docs/待实现的计划/设计方案_测试.md";
  await fs.writeFile(path.join(root, planPath), "# 测试计划\n\n- [ ] 实现一个文件\n", "utf8");
  await fs.writeFile(path.join(root, "docs", "已实现的计划", "设计方案_已完成.md"), "# 已完成\n- [ ] 不应被列出\n", "utf8");
  await fs.writeFile(path.join(root, "AGENTS.md"), "# 项目规范\n", "utf8");
  await fs.writeFile(path.join(root, "PROJECT_MEMORY.md"), "# 项目记忆\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init"], { cwd: root });

  const codex = path.join(root, "fake-codex.mjs");
  await fs.writeFile(codex, `#!/usr/bin/env node
import fs from "node:fs";
if (process.argv[2] === "debug" && process.argv[3] === "models") {
  console.log(JSON.stringify({ models: [{ slug: "fixture-codex", visibility: "list", priority: 1 }] }));
  process.exit(0);
}
const output = process.argv[process.argv.indexOf("-o") + 1];
const prompt = fs.readFileSync(0, "utf8");
if (!output.includes("workflow")) fs.writeFileSync("review-input.txt", prompt);
if (output.includes("codex-review") && process.env.FAKE_CODEX_ERROR_ONCE && !fs.existsSync("review-error-once.txt")) {
  fs.writeFileSync("review-error-once.txt", "验收进程中断");
  console.error("模拟 Codex 用量中断");
  process.exit(1);
}
const workflow = { planTitle: "测试计划", tasks: [{ id: "T001", title: "实现文件", objective: "创建文件", sourceSections: ["测试计划"], acceptanceCriteria: [{ id: "A1", text: "文件存在", source: "测试计划" }], dependsOn: [], maxRounds: 2 }] };
const review = { verdict: "PASS", summary: "文件已存在", criteriaResults: [{ id: "A1", status: "PASS", evidence: "implemented.txt" }], issues: [], nonBlockingNotes: [] };
const failed = { verdict: "FAIL", summary: "重新验收失败", criteriaResults: [{ id: "A1", status: "FAIL", evidence: "模拟失败" }], issues: [{ id: "I1", severity: "high", criterionId: "A1", title: "重新验收失败", expected: "文件存在", actual: "模拟失败", evidence: "模拟失败", requiredAction: "重新验证文件" }], nonBlockingNotes: [] };
fs.writeFileSync(output, JSON.stringify(output.includes("workflow") ? workflow : output.includes("codex-recheck-") && process.env.FAKE_RECHECK_FAIL ? failed : review));
`, "utf8");
  const agy = path.join(root, "fake-agy.mjs");
  await fs.writeFile(agy, `#!/usr/bin/env node
import fs from "node:fs";
await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_AGY_DELAY || 0)));
if (process.argv.includes("--conversation")) fs.writeFileSync("reused-conversation.txt", "沿用旧会话");
fs.writeFileSync("implemented.txt", "完成");
if (process.env.FAKE_AGY_ERROR_ONCE && !fs.existsSync("interrupted-once.txt")) {
  fs.writeFileSync("interrupted-once.txt", "保留中断前改动");
  if (process.env.FAKE_AGY_EXIT_ONCE) process.exit(1);
  console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "模拟执行方业务失败", response: "改动已保留，未验收", conversation_id: "test-conversation" } }));
  process.exit(0);
}
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "已创建文件", conversation_id: "test-conversation" } }));
`, "utf8");
  await Promise.all([fs.chmod(codex, 0o755), fs.chmod(agy, 0o755)]);
  return { root, planPath, codex, agy };
}

async function until(flow, runId, phase) {
  for (let i = 0; i < 80; i++) {
    const state = await flow.status(runId);
    if (state.phase === phase) return state;
    if (["ERROR", "BLOCKED"].includes(state.phase)) throw new Error(`${state.phase}: ${state.activity}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`未等到 ${phase}`);
}

test("只选择活跃计划并完成节点人工 Gate", async () => {
  const f = await fixture();
  const old = { root: process.env.AGENTFLOW_PROJECT_ROOT, codex: process.env.AGENTFLOW_CODEX_BIN, agy: process.env.AGENTFLOW_AGY_BIN };
  Object.assign(process.env, { AGENTFLOW_PROJECT_ROOT: f.root, AGENTFLOW_CODEX_BIN: f.codex, AGENTFLOW_AGY_BIN: f.agy });
  try {
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    flow.config.mode = "cli";
    const plans = await flow.listPlans();
    assert.equal(plans.length, 1);
    assert.equal(path.normalize(plans[0].path), path.normalize(f.planPath));
    assert.match(summarizePlans(plans), /设计方案_测试.md/);
    await assert.rejects(flow.readPlan("docs/已实现的计划/设计方案_已完成.md"));
    const prepared = await flow.prepare(f.planPath);
    assert.equal(prepared.tasks[0].id, "T001");
    assert.match(summarizePrepared(prepared), /文件存在/);
    const started = await flow.start(prepared.preparedId);
    const secondConnection = new AgentFlow({ moduleDir });
    await secondConnection.init();
    await secondConnection.recoverInterruptedRuns();
    assert.notEqual((await flow.status(started.runId)).phase, "ERROR");
    let waited = await waitForSnapshot(flow, started.runId, cursorForSnapshot(started), 5000);
    for (let attempt = 0; attempt < 20 && waited.snapshot.phase !== "WAITING_USER"; attempt++) {
      if (["ERROR", "BLOCKED"].includes(waited.snapshot.phase)) {
        throw new Error(`${waited.snapshot.phase}: ${waited.snapshot.activity}`);
      }
      waited = await waitForSnapshot(flow, started.runId, waited.cursor, 5000);
    }
    const passed = waited.snapshot;
    assert.equal(passed.phase, "WAITING_USER");
    assert.equal(passed.completedTasks, 1);
    assert.ok(passed.allowedActions.includes("next"));
    assert.match(summarizeSnapshot(passed), /流程已暂停/);
    assert.equal((await fs.readFile(path.join(f.root, "implemented.txt"), "utf8")), "完成");
    // 核对实际派发内容，防止项目规则未进入实施与独立验收请求。
    const implementation = await fs.readFile(path.join(f.root, ".agentflow", "runs", started.runId, "T001", "round-01", "antigravity.prompt.txt"), "utf8");
    const review = await fs.readFile(path.join(f.root, "review-input.txt"), "utf8");
    for (const prompt of [implementation, review]) {
      assert.match(prompt, /docs\/规范\/规范_UI样式一致性\.md/);
      assert.match(prompt, /app\/src\/styles\/global\.css/);
      assert.match(prompt, /app\/src\/theme\.ts/);
      assert.match(prompt, /桌面／窄屏/);
      assert.match(prompt, /加载／正常／失败重试/);
      assert.match(prompt, /纯后端记为不适用/);
    }
    assert.match(review, /关键证据不足记 UNKNOWN 且不得 PASS/);
    const after = await fs.readFile(path.join(f.root, ".agentflow", "runs", started.runId, "T001", "round-01", "after.status.txt"), "utf8");
    assert.match(after, /implemented\.txt/);
    assert.doesNotMatch(after, /\.agentflow/);
    const completed = await flow.control(started.runId, "next");
    assert.equal(completed.phase, "COMPLETED");
  } finally {
    for (const [name, value] of Object.entries({ AGENTFLOW_PROJECT_ROOT: old.root, AGENTFLOW_CODEX_BIN: old.codex, AGENTFLOW_AGY_BIN: old.agy })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await fs.rm(f.root, { recursive: true, force: true });
  }
});

test("进入下一节点时刷新执行进程归属，避免旧服务退出后误判中断", async () => {
  const f = await fixture();
  const old = { root: process.env.AGENTFLOW_PROJECT_ROOT, codex: process.env.AGENTFLOW_CODEX_BIN, agy: process.env.AGENTFLOW_AGY_BIN };
  Object.assign(process.env, { AGENTFLOW_PROJECT_ROOT: f.root, AGENTFLOW_CODEX_BIN: f.codex, AGENTFLOW_AGY_BIN: f.agy });
  try {
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    flow.config.mode = "cli";
    const prepared = await flow.prepare(f.planPath);
    const started = await flow.start(prepared.preparedId);
    await until(flow, started.runId, "WAITING_USER");
    await flow.updateState(started.runId, (s) => {
      s.ownerPid = 99999999;
      s.tasks.push({ ...s.tasks[0], id: "T002", dependsOn: ["T001"] });
      return s;
    });
    await flow.control(started.runId, "next");
    assert.equal((await flow.getState(started.runId)).ownerPid, process.pid);
    const passed = await until(flow, started.runId, "WAITING_USER");
    assert.equal(passed.currentTaskIndex, 1);
    assert.equal(passed.completedTasks, 2);
  } finally {
    for (const [name, value] of Object.entries({ AGENTFLOW_PROJECT_ROOT: old.root, AGENTFLOW_CODEX_BIN: old.codex, AGENTFLOW_AGY_BIN: old.agy })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await fs.rm(f.root, { recursive: true, force: true });
  }
});

test("立刻停止后不会启动迟到的执行或覆盖停止状态", async () => {
  const f = await fixture();
  const old = { root: process.env.AGENTFLOW_PROJECT_ROOT, codex: process.env.AGENTFLOW_CODEX_BIN, agy: process.env.AGENTFLOW_AGY_BIN, delay: process.env.FAKE_AGY_DELAY };
  Object.assign(process.env, { AGENTFLOW_PROJECT_ROOT: f.root, AGENTFLOW_CODEX_BIN: f.codex, AGENTFLOW_AGY_BIN: f.agy, FAKE_AGY_DELAY: "400" });
  try {
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    flow.config.mode = "cli";
    const prepared = await flow.prepare(f.planPath);
    const started = await flow.start(prepared.preparedId);
    await assert.rejects(flow.control(started.runId, "recheck"), /RECHECK/);
    assert.notEqual((await flow.status(started.runId)).phase, "PAUSING");
    assert.equal((await flow.control(started.runId, "stop")).phase, "STOPPED");
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.equal((await flow.status(started.runId)).phase, "STOPPED");
    await assert.rejects(fs.access(path.join(f.root, "implemented.txt")));
  } finally {
    for (const [name, value] of Object.entries({ AGENTFLOW_PROJECT_ROOT: old.root, AGENTFLOW_CODEX_BIN: old.codex, AGENTFLOW_AGY_BIN: old.agy, FAKE_AGY_DELAY: old.delay })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await fs.rm(f.root, { recursive: true, force: true });
  }
});

test("重新验收失败会撤回通过进度并允许继续整改", async () => {
  const f = await fixture();
  const old = { root: process.env.AGENTFLOW_PROJECT_ROOT, codex: process.env.AGENTFLOW_CODEX_BIN, agy: process.env.AGENTFLOW_AGY_BIN, recheck: process.env.FAKE_RECHECK_FAIL };
  Object.assign(process.env, { AGENTFLOW_PROJECT_ROOT: f.root, AGENTFLOW_CODEX_BIN: f.codex, AGENTFLOW_AGY_BIN: f.agy, FAKE_RECHECK_FAIL: "1" });
  try {
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    flow.config.mode = "cli";
    const prepared = await flow.prepare(f.planPath);
    const started = await flow.start(prepared.preparedId);
    await until(flow, started.runId, "WAITING_USER");
    await flow.control(started.runId, "recheck");
    let blocked;
    for (let i = 0; i < 80; i++) {
      blocked = await flow.status(started.runId);
      if (blocked.phase === "BLOCKED") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(blocked.phase, "BLOCKED");
    assert.equal(blocked.gateReason, "RECHECK_FAILED");
    assert.equal(blocked.completedTasks, 0);
    assert.equal(blocked.round, 2);
    assert.ok(blocked.allowedActions.includes("continue_fix"));
    await flow.control(started.runId, "continue_fix");
    const passed = await until(flow, started.runId, "WAITING_USER");
    assert.equal(passed.completedTasks, 1);
  } finally {
    for (const [name, value] of Object.entries({ AGENTFLOW_PROJECT_ROOT: old.root, AGENTFLOW_CODEX_BIN: old.codex, AGENTFLOW_AGY_BIN: old.agy, FAKE_RECHECK_FAIL: old.recheck })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await fs.rm(f.root, { recursive: true, force: true });
  }
});

for (const exitOnce of [false, true]) test(`真实 stdio ${exitOnce ? "启动退出" : "服务中断"}恢复保留当前节点与原轮日志，重复恢复被拒绝且独立验收后停在人工闸门`, async () => {
  const f = await fixture();
  const client = new Client({ name: "agentflow-recovery-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(moduleDir, "index.mjs")],
    env: { ...process.env, AGENTFLOW_MODE: "cli", AGENTFLOW_PROJECT_ROOT: f.root, AGENTFLOW_CODEX_BIN: f.codex, AGENTFLOW_AGY_BIN: f.agy, FAKE_AGY_ERROR_ONCE: "1", FAKE_AGY_EXIT_ONCE: exitOnce ? "1" : "", FAKE_AGY_DELAY: "200" },
    stderr: "pipe",
  });
  const call = async (name, args) => client.callTool({ name, arguments: args });
  try {
    await client.connect(transport);
    const prepared = await call("agentflow_prepare_plan", { planPath: f.planPath });
    const started = await call("agentflow_start", { preparedId: prepared.structuredContent.preparedId });
    const runId = started.structuredContent.snapshot.runId;
    let result = started;
    for (let i = 0; i < 20 && result.structuredContent.snapshot.phase !== "BLOCKED"; i++) {
      const waited = await call("agentflow_wait", { runId, afterCursor: result.structuredContent.cursor, timeoutMs: 1000 });
      if (waited.structuredContent.snapshot) result = waited;
    }
    const blocked = result.structuredContent.snapshot;
    assert.equal(blocked.phase, "BLOCKED");
    assert.equal(blocked.gateReason, "ANTIGRAVITY_NOT_SUCCESS");
    assert.equal(blocked.lastReview, null);
    assert.equal(blocked.completedTasks, 0);
    assert.equal(blocked.currentTaskIndex, 0);
    assert.ok(blocked.allowedActions.includes("continue_fix"));
    assert.ok(blocked.allowedActions.includes("stop"));
    assert.equal((await call("agentflow_control", { runId, action: "next" })).isError, true);
    assert.equal((await call("agentflow_control", { runId, action: "recheck" })).isError, true);

    const priorDir = path.join(f.root, ".agentflow/runs", runId, "T001/round-01");
    const priorResult = await fs.readFile(path.join(priorDir, "antigravity.result.json"), "utf8");
    assert.equal(JSON.parse(priorResult).status, "ERROR");
    const responses = await Promise.all([
      call("agentflow_control", { runId, action: "continue_fix" }),
      call("agentflow_control", { runId, action: "continue_fix" }),
    ]);
    assert.equal(responses.filter((r) => !r.isError).length, 1);
    assert.equal(responses.filter((r) => r.isError).length, 1);
    result = responses.find((r) => !r.isError);
    for (let i = 0; i < 20 && result.structuredContent.snapshot.phase !== "WAITING_USER"; i++) {
      const waited = await call("agentflow_wait", { runId, afterCursor: result.structuredContent.cursor, timeoutMs: 1000 });
      if (waited.structuredContent.snapshot) result = waited;
    }
    const passed = result.structuredContent.snapshot;
    assert.equal(passed.phase, "WAITING_USER");
    assert.equal(passed.round, 2);
    assert.equal(passed.currentTaskIndex, 0);
    assert.equal(passed.completedTasks, 1);
    assert.equal(passed.lastReview.verdict, "PASS");
    assert.equal(await fs.readFile(path.join(priorDir, "antigravity.result.json"), "utf8"), priorResult);
    assert.equal(await fs.readFile(path.join(f.root, "interrupted-once.txt"), "utf8"), "保留中断前改动");
    await assert.rejects(fs.access(path.join(f.root, "reused-conversation.txt")));
    assert.match(await fs.readFile(path.join(f.root, ".agentflow/runs", runId, "T001/round-02/antigravity.prompt.txt"), "utf8"), /上轮未验收报告/);
    // 中断恢复后的新派发也必须携带视觉约束。
    assert.match(await fs.readFile(path.join(f.root, ".agentflow/runs", runId, "T001/round-02/antigravity.prompt.txt"), "utf8"), /UI 视觉一致性清单/);
    await fs.access(path.join(f.root, ".agentflow/runs", runId, "T001/round-02/codex-review.json"));
    const reviewPrompt = await fs.readFile(path.join(f.root, "review-input.txt"), "utf8");
    // 服务使用真实路径，Windows 临时目录的短文件名须先解析为同一长路径。
    assert.ok(reviewPrompt.includes(await fs.realpath(path.join(priorDir, "before.patch"))));
    assert.equal((await call("agentflow_status", { runId })).structuredContent.snapshot.phase, "WAITING_USER");
  } finally {
    await client.close();
    await transport.close();
    await fs.rm(f.root, { recursive: true, force: true });
  }
});

test("其他阻塞可停止，但不能伪装成执行中断恢复", async () => {
  const f = await fixture();
  const old = { root: process.env.AGENTFLOW_PROJECT_ROOT, codex: process.env.AGENTFLOW_CODEX_BIN, agy: process.env.AGENTFLOW_AGY_BIN };
  Object.assign(process.env, { AGENTFLOW_PROJECT_ROOT: f.root, AGENTFLOW_CODEX_BIN: f.codex, AGENTFLOW_AGY_BIN: f.agy });
  try {
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    flow.config.mode = "cli";
    const prepared = await flow.prepare(f.planPath);
    const started = await flow.start(prepared.preparedId);
    await until(flow, started.runId, "WAITING_USER");
    await flow.updateState(started.runId, (s) => {
      s.phase = "BLOCKED";
      s.gateReason = "CODEX_BLOCKED";
      s.lastReview = { verdict: "BLOCKED" };
      s.lastExecution = null;
      return s;
    });
    assert.deepEqual((await flow.status(started.runId)).allowedActions, ["details", "stop"]);
    await assert.rejects(flow.control(started.runId, "continue_fix"), /仅用于/);
    assert.equal((await flow.control(started.runId, "stop")).phase, "STOPPED");
    await assert.rejects(flow.control(started.runId, "continue_fix"), /已停止/);
  } finally {
    for (const [name, value] of Object.entries({ AGENTFLOW_PROJECT_ROOT: old.root, AGENTFLOW_CODEX_BIN: old.codex, AGENTFLOW_AGY_BIN: old.agy })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await fs.rm(f.root, { recursive: true, force: true });
  }
});

test("只兼容执行方启动退出的旧错误，不允许其他通用错误或无节点状态恢复", () => {
  const state = { phase: "ERROR", gateReason: "UNEXPECTED_ERROR", activity: "Antigravity exited with code 1", tasks: [{ id: "T001" }], currentTaskIndex: 0 };
  assert.equal(continueMode(state), "retry_execution");
  assert.equal(continueMode({ ...state, activity: "其他未知错误" }), null);
  assert.equal(continueMode({ ...state, tasks: [] }), null);
  assert.equal(continueMode({ ...state, phase: "STOPPED" }), null);
});

test("Codex 验收异常后仅重试当前轮验收，不重复实施", async () => {
  const f = await fixture();
  const old = {
    root: process.env.AGENTFLOW_PROJECT_ROOT,
    codex: process.env.AGENTFLOW_CODEX_BIN,
    agy: process.env.AGENTFLOW_AGY_BIN,
    fail: process.env.FAKE_CODEX_ERROR_ONCE
  };
  Object.assign(process.env, {
    AGENTFLOW_PROJECT_ROOT: f.root,
    AGENTFLOW_CODEX_BIN: f.codex,
    AGENTFLOW_AGY_BIN: f.agy,
    FAKE_CODEX_ERROR_ONCE: "1"
  });
  try {
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    flow.config.mode = "cli";
    const prepared = await flow.prepare(f.planPath);
    const started = await flow.start(prepared.preparedId);
    let failed;
    for (let i = 0; i < 80; i++) {
      failed = await flow.status(started.runId);
      if (failed.phase === "ERROR") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(failed.phase, "ERROR");
    assert.equal(failed.failedPhase, undefined);
    assert.equal((await flow.getState(started.runId)).failedPhase, "CODEX_REVIEWING");
    assert.equal((await flow.getState(started.runId)).lastExecution.status, "SUCCESS");
    assert.ok(failed.allowedActions.includes("continue_fix"));
    await flow.control(started.runId, "continue_fix");
    await assert.rejects(flow.control(started.runId, "continue_fix"), /仅用于/);
    const passed = await until(flow, started.runId, "WAITING_USER");
    assert.equal(passed.round, 1);
    assert.equal(passed.completedTasks, 1);
    assert.equal(passed.lastReview.verdict, "PASS");
    await assert.rejects(fs.access(path.join(f.root, ".agentflow", "runs", started.runId, "T001", "round-02")));
    const files = await fs.readdir(path.join(f.root, ".agentflow", "runs", started.runId, "T001", "round-01"));
    assert.ok(files.some((name) => /^codex-recheck-[\w-]+\.json$/.test(name)));
  } finally {
    for (const [name, value] of Object.entries({
      AGENTFLOW_PROJECT_ROOT: old.root,
      AGENTFLOW_CODEX_BIN: old.codex,
      AGENTFLOW_AGY_BIN: old.agy,
      FAKE_CODEX_ERROR_ONCE: old.fail
    })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await fs.rm(f.root, { recursive: true, force: true });
  }
});

test("旧运行只在成功实施且 Codex 验收失败时允许恢复", () => {
  const state = {
    phase: "ERROR", gateReason: "UNEXPECTED_ERROR", activity: "Codex failed:\n用量中断",
    tasks: [{ id: "T002" }], currentTaskIndex: 0,
    lastExecution: { status: "SUCCESS" }, lastRoundDir: "/tmp/round-04"
  };
  assert.equal(continueMode(state), "retry_review");
  // 重验自身失败或重启也只恢复验收，仍要求已成功实施和完整轮次证据。
  for (const gateReason of ["UNEXPECTED_ERROR", "SERVICE_RESTARTED"]) {
    const rechecking = { ...state, gateReason, failedPhase: "CODEX_RECHECKING" };
    assert.equal(continueMode(rechecking), "retry_review");
    assert.equal(continueMode({ ...rechecking, lastExecution: { status: "ERROR" } }), null);
    assert.equal(continueMode({ ...rechecking, lastRoundDir: "" }), null);
    assert.equal(continueMode({ ...rechecking, failedPhase: "ANTIGRAVITY_EXECUTING" }), null);
    assert.equal(continueMode({ ...rechecking, phase: "STOPPED" }), null);
  }
  assert.equal(continueMode({ ...state, lastExecution: { status: "ERROR" } }), null);
  assert.equal(continueMode({ ...state, lastRoundDir: "" }), null);
  assert.equal(continueMode({ ...state, activity: "其他未知错误" }), null);
  assert.equal(continueMode({ ...state, gateReason: "SERVICE_RESTARTED", activity: "服务重启中断了执行" }), "retry_review");
  assert.equal(continueMode({ ...state, gateReason: "SERVICE_RESTARTED", failedPhase: "ANTIGRAVITY_EXECUTING" }), null);
  assert.equal(continueMode({ ...state, gateReason: "SERVICE_RESTARTED", interruptedAction: "review" }), "retry_review");
  assert.equal(continueMode({ ...state, gateReason: "SERVICE_RESTARTED", interruptedAction: "execute" }), "retry_execution");
  assert.equal(continueMode({ ...state, phase: "BLOCKED", gateReason: "CODEX_BLOCKED", lastReview: { verdict: "BLOCKED" } }), "retry_review");
  assert.equal(continueMode({ ...state, phase: "BLOCKED", gateReason: "CODEX_BLOCKED", lastReview: { verdict: "BLOCKED" }, lastExecution: { status: "ERROR" } }), null);
});
