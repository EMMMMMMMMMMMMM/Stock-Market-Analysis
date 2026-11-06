import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import os from "node:os";
import { withStateLock } from "../agentflow/state-lock.mjs";
import { fixture, start, task, workflow, review, moduleDir } from "../agentflow/__tests__/dialogue-fixture.mjs";
import { AgentFlow } from "../agentflow/engine.mjs";

// 八个受控故障时序均断言修复后的正确行为。
export const seamCases = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function ready(call, runId) {
  let state;
  for (let i = 0; i < 400; i++) {
    state = (await call("agentflow_status", { runId })).snapshot;
    if (state.phase === "AWAITING_REVIEW") return state;
    if (["ERROR", "BLOCKED"].includes(state.phase)) throw new Error(JSON.stringify(state));
    await pause(30);
  }
  throw new Error(`衔接未到验收：${JSON.stringify(state)}`);
}
async function until(check) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await pause(30); }
  throw new Error("衔接诊断超时");
}
async function isolated(operation) {
  let output;
  await fixture(async (context) => {
    try { output = await operation(context); }
    finally {
      // 原生驱动也可能仍在收尾；先停止再留出清理窗口，避免测试删除目录制造伪故障。
      for (const runId of await fs.readdir(path.join(context.flow.runtimeDir, "runs"))) {
        if ((await context.flow.getState(runId))?.phase !== "STOPPED") await context.flow.control(runId, "stop");
      }
      await pause(500);
    }
  });
  return output;
}
async function nativeStart(flow, planPath, tasks = [task], policy = { rotateChats: false }) {
  const source = await flow.prepare(planPath);
  const prepared = await flow.prepare(planPath, { planHash: source.planHash, workflow: { ...workflow, tasks } });
  // 该诊断套件固定验证旧累计保护，新默认策略另有每轮预算集成测试。
  return flow.start(prepared.preparedId, { tokenLimitScope: 'task', ...policy });
}
async function submit(flow, runId, verdict = "PASS") {
  const context = await flow.reviewContext(runId);
  const input = review(verdict);
  if (context.task.id === "TFINAL") {
    input.criteriaResults = context.task.acceptanceCriteria.map(({ id }) => ({ id, status: verdict === "FAIL" && id === "T001:A1" ? "FAIL" : "PASS", evidence: "受控验收协议演练" }));
    if (verdict === "FAIL") input.issues[0].criterionId = "T001:A1";
  }
  return flow.submitReview(runId, context.requestId, input);
}

seamCases.push({ name: "S1a：旧代次的迟到异常覆盖新验收状态", operation: () => isolated(async ({ call, planPath, flow }) => {
  const { runId } = await start(call, planPath);
  await ready(call, runId);
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let rejectOld;
  flow.launch(runId, async () => { entered(); await new Promise((_resolve, reject) => { rejectOld = reject; }); });
  await started;
  await flow.updateState(runId, (s) => { s.dispatchEpoch += 1; return s; });
  rejectOld(new Error("旧代次迟到的清理错误"));
  await pause(100);
  const current = await flow.status(runId);
  assert.equal(current.phase, "AWAITING_REVIEW");
  assert.notEqual(current.activity, "旧代次迟到的清理错误");
  return { phase: current.phase, epoch: (await flow.getState(runId)).dispatchEpoch, staleErrorIgnored: true };
}) });

seamCases.push({ name: "S1b：暂停已确认后，尚未派发的旧任务仍启动Anti", operation: () => isolated(async ({ root, call, planPath, flow }) => {
  await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
const prompt = process.argv[process.argv.indexOf("-p") + 1];
const id = prompt.match(/"id":"(T[0-9]+|TFINAL)"/)[1];
if(id === "T002") fs.writeFileSync("unexpected-old-task.txt", "暂停后旧任务仍实施");
fs.writeFileSync("probe.txt", "完成");
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS"}}));
`);
  const { runId } = await nativeStart(flow, planPath, [task, { ...task, id: "T002", dependsOn: ["T001"] }], { rotateChats: false, autoAdvance: true });
  await ready(call, runId);
  const original = flow.getState.bind(flow);
  let qualified = 0;
  let entered;
  let release;
  const held = new Promise((resolve) => { entered = resolve; });
  const resumed = new Promise((resolve) => { release = resolve; });
  flow.getState = async (...args) => {
    const s = await original(...args);
    if (s.currentTaskIndex === 1 && s.phase === "ANTIGRAVITY_EXECUTING" && s.recoveryBaseline && ++qualified === 2) {
      entered(); await resumed;
    }
    return s;
  };
  await submit(flow, runId);
  await held;
  try {
    await flow.control(runId, "recheck", undefined, { taskId: "T001" });
    assert.equal((await original(runId)).pendingAction, "review");
  } finally { release(); }
  await ready(call, runId);
  await assert.rejects(fs.access(path.join(root, "unexpected-old-task.txt")));
  assert.equal((await flow.status(runId)).currentTask.id, "T001");
  return { unexpectedExecution: false, currentTask: "T001" };
}) });

seamCases.push({ name: "S2：监督进程正常退出后遗留子进程，STOPPED仍可写文件", operation: () => isolated(async ({ root, call, planPath, flow }) => {
  const descendant = path.join(root, ".agentflow", "descendant.mjs");
  await fs.writeFile(descendant, `import fs from "node:fs";
const timer = setInterval(() => { if(fs.existsSync(".agentflow/write-after-stop")) {
fs.writeFileSync("late-change.txt", "STOPPED后的遗留子进程写入"); clearInterval(timer);
} }, 20);
`);
  await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs"; import {spawn} from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(descendant)}], {stdio:"ignore"}); child.unref();
fs.writeFileSync(".agentflow/descendant.pid", String(child.pid));
fs.writeFileSync("probe.txt", "完成");
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS"}}));
`);
  const { runId } = await start(call, planPath);
  let pid;
  try {
    await ready(call, runId);
    pid = Number(await fs.readFile(path.join(root, ".agentflow/descendant.pid"), "utf8"));
    assert.equal((await flow.getState(runId)).executor, null);
    assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
    await fs.writeFile(path.join(root, ".agentflow/write-after-stop"), "触发受控写入");
    await pause(350);
    await assert.rejects(fs.access(path.join(root, "late-change.txt")));
    return { phase: (await flow.status(runId)).phase, lateWrite: false };
  } finally { if (pid) { try { process.kill(pid, "SIGKILL"); } catch {} } }
}) });

seamCases.push({ name: "S3：历史运行复验整改与新批次同时启动实现者", operation: () => isolated(async ({ root, call, planPath, flow }) => {
  await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
const prompt = process.argv[process.argv.indexOf("-p") + 1];
const id = prompt.match(/"id":"(T[0-9]+|TFINAL)"/)[1];
if(id === "T002") { fs.writeFileSync(".agentflow/new-started", "新运行实施中"); setInterval(() => {}, 1000); }
else {
if(fs.existsSync(".agentflow/new-started")) fs.writeFileSync(".agentflow/overlap", "两个运行同时实施");
fs.writeFileSync("probe.txt", "完成");
console.log(JSON.stringify({event:"result",result:{status:"SUCCESS"}}));
}
`);
  const old = await nativeStart(flow, planPath, [task], { rotateChats: false, autoAdvance: true });
  await ready(call, old.runId); await submit(flow, old.runId);
  assert.equal((await flow.status(old.runId)).phase, "COMPLETED");
  const current = await start(call, planPath, [{ ...task, id: "T002" }], { rotateChats: false });
  try {
    await until(async () => !!await fs.stat(path.join(root, ".agentflow/new-started")).catch(() => null));
    await assert.rejects(flow.control(old.runId, "recheck", undefined, { taskId: "T001" }), /REPOSITORY_BUSY/);
    assert.equal((await flow.status(current.runId)).phase, "ANTIGRAVITY_EXECUTING");
    await assert.rejects(fs.access(path.join(root, ".agentflow/overlap")));
    await flow.control(current.runId, "stop");
    await fs.rm(path.join(root, ".agentflow/new-started"));
    await flow.control(old.runId, "recheck", undefined, { taskId: "T001" });
    await ready(call, old.runId); await submit(flow, old.runId, "FAIL");
    await ready(call, old.runId);
    await assert.rejects(fs.access(path.join(root, ".agentflow/overlap")));
    return { oldRun: (await flow.status(old.runId)).phase, newRun: (await flow.status(current.runId)).phase, overlap: false };
  } finally { await flow.control(current.runId, "stop"); await flow.control(old.runId, "stop"); }
}) });

seamCases.push({ name: "S4：TFINAL继承最后节点轮次上限，且整改复用旧Anti会话", operation: () => isolated(async ({ root, call, planPath, flow }) => {
  const { runId } = await nativeStart(flow, planPath, [task, { ...task, id: "T002", maxRounds: 1 }], { rotateChats: false, autoAdvance: true });
  for (let i = 0; i < 2; i++) { await ready(call, runId); await submit(flow, runId); }
  assert.equal((await ready(call, runId)).currentTask.id, "TFINAL");
  const finalContext = await flow.reviewContext(runId);
  assert.equal(finalContext.task.maxRounds, 3);
  const before = await flow.getState(runId);
  assert.equal(before.roundLimit, 3);
  assert.equal(before.antigravityConversationId, "");
  assert.equal(before.recoveryBaseline.patchFile, before.batchBaseline.patchFile);
  await submit(flow, runId, "FAIL");
  const blocked = await ready(call, runId);
  assert.equal(blocked.currentTask.id, "TFINAL");
  assert.equal(blocked.round, 2);
  await flow.control(runId, "stop");
  const second = await nativeStart(flow, planPath, [task, { ...task, id: "T002" }], { rotateChats: false, autoAdvance: true });
  for (let i = 0; i < 2; i++) { await ready(call, second.runId); await submit(flow, second.runId); }
  await ready(call, second.runId);
  const batchBefore = (await flow.reviewContext(second.runId)).before.patchFile;
  await submit(flow, second.runId, "FAIL");
  await ready(call, second.runId);
  const args = (await fs.readFile(path.join(root, ".agentflow/calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(args.includes("--conversation"), false);
  const repairBefore = (await flow.reviewContext(second.runId)).before.patchFile;
  assert.equal(repairBefore, batchBefore);
  return { taskMaxRounds: finalContext.task.maxRounds, roundLimit: before.roundLimit, phase: blocked.phase,
    repairReusesLastConversation: false, sameBatchBaseline: true };
}) });

seamCases.push({ name: "S5：没有代码漂移也能通过accept_changes绕过无进展阻塞", operation: () => isolated(async ({ call, planPath, flow }) => {
  const { runId } = await nativeStart(flow, planPath, [task], { rotateChats: false, maxRounds: 6 });
  for (let i = 0; i < 3; i++) { await ready(call, runId); await submit(flow, runId, "FAIL"); }
  assert.equal((await flow.status(runId)).gateReason, "STALLED_FAILURES");
  await assert.rejects(flow.control(runId, "accept_changes", undefined, { confirmChanges: true }), /只有仓库漂移阻塞/);
  await assert.rejects(flow.control(runId, "continue_fix"), /仅用于/);
  assert.equal((await flow.status(runId)).gateReason, "STALLED_FAILURES");
  assert.equal((await flow.status(runId)).budget.executions, 3);
  return { gate: "STALLED_FAILURES", executions: 3 };
}) });

seamCases.push({ name: "S6：旧暂停记录重复使用，整改轮次回退并覆盖历史实施报告", operation: () => isolated(async ({ root, call, planPath, flow }) => {
  await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
const prompt = process.argv[process.argv.indexOf("-p") + 1];
const id = prompt.match(/"id":"(T[0-9]+|TFINAL)"/)[1];
const file = ".agentflow/count";
const count = Number(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : 0) + 1;
fs.writeFileSync(file, String(count));
if(id === "T002" && !fs.existsSync("partial.txt")) { fs.writeFileSync("partial.txt", "保留部分改动"); setInterval(() => {}, 1000); }
else { fs.writeFileSync("probe.txt", "完成"); console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"执行编号"+count}})); }
`);
  const { runId } = await nativeStart(flow, planPath, [task, { ...task, id: "T002", dependsOn: ["T001"] }], { rotateChats: false, autoAdvance: true });
  await ready(call, runId); await submit(flow, runId);
  await until(async () => !!await fs.stat(path.join(root, "partial.txt")).catch(() => null));
  await flow.control(runId, "recheck", undefined, { taskId: "T001" });
  await ready(call, runId); await submit(flow, runId);
  assert.equal((await ready(call, runId)).round, 2);
  const saved = await flow.getState(runId);
  const reportFile = path.join(saved.lastRoundDir, "antigravity.result.json");
  const original = await fs.readFile(reportFile, "utf8");
  const reopened = new AgentFlow({ moduleDir });
  await reopened.init();
  await reopened.recoverInterruptedRuns();
  await submit(reopened, runId);
  await ready(call, runId); await submit(reopened, runId);
  assert.equal((await reopened.status(runId)).phase, "COMPLETED");
  await fs.writeFile(path.join(root, "probe.txt"), "历史功能回退");
  await reopened.control(runId, "recheck", undefined, { taskId: "T001" });
  await ready(call, runId); await submit(reopened, runId, "FAIL");
  await ready(call, runId); await submit(reopened, runId);
  const repeated = await ready(call, runId);
  assert.equal(repeated.currentTask.id, "T002");
  assert.ok(repeated.round > saved.round);
  const preserved = await fs.readFile(reportFile, "utf8");
  assert.equal(preserved, original);
  assert.notEqual((await reopened.getState(runId)).lastRoundDir, saved.lastRoundDir);
  return { originalRound: saved.round, newRound: repeated.round, reportPreserved: true };
}) });

seamCases.push({ name: "S7：持锁辅助进程单独崩溃，原状态操作继续且另一个操作同时进入", operation: async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-lock-seam-"));
  const file = path.join(root, "state.json");
  const oldPython = process.env.AGENTFLOW_PYTHON_BIN;
  const wrapper = path.join(root, "lock-wrapper.mjs");
  const pidFile = path.join(root, "lock-child.pid");
  await fs.writeFile(wrapper, `#!/usr/bin/env node
import fs from "node:fs"; import {spawn} from "node:child_process";
const child = spawn(${JSON.stringify(oldPython || "python3")}, process.argv.slice(2), {stdio:"inherit"});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
child.on("close", (code) => process.exit(code ?? 1));
`);
  await fs.chmod(wrapper, 0o755);
  // 受控包装器只登记本次创建的持锁进程，避免读取无关系统进程列表。
  process.env.AGENTFLOW_PYTHON_BIN = wrapper;
  await fs.writeFile(file, "original");
  let enter;
  let release;
  let firstActive = false;
  const entered = new Promise((resolve) => { enter = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const first = withStateLock(file, async () => {
    firstActive = true; enter(); await gate; firstActive = false; return "过期提交";
  }, { file, serialize: (value) => value });
  try {
    await entered;
    const locker = Number(await fs.readFile(pidFile, "utf8"));
    assert.ok(locker, "仅终止本次诊断创建的持锁辅助进程");
    process.kill(locker, "SIGKILL");
    const second = await withStateLock(file, () => firstActive);
    assert.equal(second, true);
    release();
    await assert.rejects(first, /状态锁所有者已退出/);
    assert.equal(await fs.readFile(file, "utf8"), "original");
    return { secondEnteredWhileFirstActive: second, firstAborted: true, oldCommitPrevented: true };
  } finally {
    release(); await first.catch(() => {});
    if (oldPython === undefined) delete process.env.AGENTFLOW_PYTHON_BIN; else process.env.AGENTFLOW_PYTHON_BIN = oldPython;
    await fs.rm(root, { recursive: true, force: true });
  }
} });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const { name, operation } of seamCases) console.log(JSON.stringify({ name, evidence: await operation() }));
  console.log(JSON.stringify({ passingScenarios: seamCases.length, realModelCalls: 0 }));
}
