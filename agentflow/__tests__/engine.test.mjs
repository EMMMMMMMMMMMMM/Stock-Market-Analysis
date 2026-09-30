import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgentFlow } from "../engine.mjs";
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
const output = process.argv[process.argv.indexOf("-o") + 1];
const workflow = { planTitle: "测试计划", tasks: [{ id: "T001", title: "实现文件", objective: "创建文件", sourceSections: ["测试计划"], acceptanceCriteria: [{ id: "A1", text: "文件存在", source: "测试计划" }], dependsOn: [], maxRounds: 2 }] };
const review = { verdict: "PASS", summary: "文件已存在", criteriaResults: [{ id: "A1", status: "PASS", evidence: "implemented.txt" }], issues: [], nonBlockingNotes: [] };
const failed = { verdict: "FAIL", summary: "重新验收失败", criteriaResults: [{ id: "A1", status: "FAIL", evidence: "模拟失败" }], issues: [{ id: "I1", severity: "high", criterionId: "A1", title: "重新验收失败", expected: "文件存在", actual: "模拟失败", evidence: "模拟失败", requiredAction: "重新验证文件" }], nonBlockingNotes: [] };
fs.writeFileSync(output, JSON.stringify(output.includes("workflow") ? workflow : output.includes("codex-recheck-") && process.env.FAKE_RECHECK_FAIL ? failed : review));
`, "utf8");
  const agy = path.join(root, "fake-agy.mjs");
  await fs.writeFile(agy, `#!/usr/bin/env node
import fs from "node:fs";
await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_AGY_DELAY || 0)));
fs.writeFileSync("implemented.txt", "完成");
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
    const plans = await flow.listPlans();
    assert.equal(plans.length, 1);
    assert.equal(plans[0].path, f.planPath);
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

test("立刻停止后不会启动迟到的执行或覆盖停止状态", async () => {
  const f = await fixture();
  const old = { root: process.env.AGENTFLOW_PROJECT_ROOT, codex: process.env.AGENTFLOW_CODEX_BIN, agy: process.env.AGENTFLOW_AGY_BIN, delay: process.env.FAKE_AGY_DELAY };
  Object.assign(process.env, { AGENTFLOW_PROJECT_ROOT: f.root, AGENTFLOW_CODEX_BIN: f.codex, AGENTFLOW_AGY_BIN: f.agy, FAKE_AGY_DELAY: "400" });
  try {
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    const prepared = await flow.prepare(f.planPath);
    const started = await flow.start(prepared.preparedId);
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
