import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fixture, start, ready, task, review } from "./dialogue-fixture.mjs";
import { protectedPlanText } from "../plan-progress.mjs";

const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const log = "\n<!-- agentflow:progress:start -->\n## 执行记录\n网络中断，已有改动待验收。\n<!-- agentflow:progress:end -->\n";

test('暂停在途节点后仅进度变化可核对并重试原只读复验，不丢当前节点与预算', async () => {
  await fixture(async ({ root, call, flow, planPath }) => {
    const script = path.join(root, 'fake-agy.mjs');
    const original = await fs.readFile(script, 'utf8');
    await fs.writeFile(script, original.replace('fs.writeFileSync("probe.txt", "完成");',
      'if (fs.existsSync("probe.txt")) await new Promise(() => { setInterval(() => {}, 1000); });\nfs.writeFileSync("probe.txt", "完成");'));
    const { runId } = await start(call, planPath, [task, { ...task, id: 'T002', dependsOn: ['T001'] }]);
    await ready(call, runId);
    const context = await call('agentflow_review_context', { runId });
    await call('agentflow_submit_review', { runId, requestId: context.requestId, review: review() });
    await call('agentflow_control', { runId, action: 'next' });
    let running;
    for (let i = 0; i < 150; i++) {
      running = await flow.getState(runId);
      if (running.executor?.modelPermitIssuedAt) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.ok(running.executor?.modelPermitIssuedAt);
    const text = await fs.readFile(path.join(root, planPath), 'utf8');
    await fs.writeFile(path.join(root, planPath), text + log);
    await assert.rejects(call('agentflow_control', { runId, action: 'recheck', taskId: 'T001' }), /REPOSITORY_CHANGED/);
    const paused = await flow.getState(runId);
    assert.equal(paused.phase, 'PAUSING');
    assert.equal(paused.executor, null);
    const proof = { beforeHash: paused.repository.planHash, afterHash: hash(text + log),
      evidence: '逐行核对批准正文保持原样，仅在唯一文末进度区追加执行证据，原生已确认清空。' };
    await call('agentflow_control', { runId, action: 'accept_changes', planUpdateVerified: proof });
    const accepted = await flow.getState(runId);
    assert.equal(accepted.phase, 'PAUSING');
    assert.deepEqual(accepted.pausedNodes, paused.pausedNodes);
    assert.deepEqual(accepted.budget, paused.budget);
    await assert.rejects(call('agentflow_control', { runId, action: 'accept_changes', planUpdateVerified: proof }));
    await call('agentflow_control', { runId, action: 'recheck', taskId: 'T001' });
    await ready(call, runId);
    assert.equal((await flow.getState(runId)).budget.executions, paused.budget.executions);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 30_000);

async function blocked({ root, planPath, call, flow }, legacy = false) {
  const { runId } = await start(call, planPath);
  await ready(call, runId);
  // 受控执行器已经退出，用持久失败状态复现真实的断连恢复路径。
  await flow.updateState(runId, (s) => {
    s.phase = "BLOCKED"; s.gateReason = "ANTIGRAVITY_NOT_SUCCESS";
    s.activity = "受控供应商断连"; s.reviewRequest = null; s.lastReview = null;
    s.lastExecution.status = "ERROR"; s.budget.executions = 4;
    return s;
  });
  const before = await flow.getState(runId);
  const original = await fs.readFile(path.join(root, planPath), "utf8");
  const current = original.replace("[ ]", "[x]") + log;
  await fs.writeFile(path.join(root, planPath), current);
  await assert.rejects(call("agentflow_control", { runId, action: "continue_fix" }), /REPOSITORY_CHANGED/);
  if (legacy) await flow.updateState(runId, (s) => { delete s.repositoryBlock; return s; });
  return { runId, before, original, current, proof: {
    beforeHash: hash(original), afterHash: hash(current),
    evidence: "已对照批准原文，仅更新勾选及末尾执行记录，任务和验收标准未变。"
  } };
}

test.each([false, true])("进度记录核对后恢复原失败闸门，保留预算／轮次／基线（旧状态=%s）", async (legacy) => {
  await fixture(async (env) => {
    const { runId, before, proof } = await blocked(env, legacy);
    const accepted = await env.call("agentflow_control", { runId, action: "accept_changes", planUpdateVerified: proof });
    assert.equal(accepted.snapshot.phase, "BLOCKED");
    assert.equal(accepted.snapshot.gateReason, "ANTIGRAVITY_NOT_SUCCESS");
    const after = await env.flow.getState(runId);
    for (const key of ["budget", "round", "roundLimit", "budgetDeadline", "lastRoundDir", "tasks", "completedTasks"]) {
      assert.deepEqual(after[key], before[key]);
    }
    assert.equal(after.repository.planHash, proof.afterHash);
    assert.equal(after.planProgressReviews.at(-1).evidence, proof.evidence);
    // 同一证明不能重复接纳或启动模型；明确继续后仅按原失败重试一次。
    await assert.rejects(env.call("agentflow_control", { runId, action: "accept_changes", planUpdateVerified: proof }), /版本阻塞/);
    await env.call("agentflow_control", { runId, action: "continue_fix" });
    const resumed = await ready(env.call, runId);
    assert.equal(resumed.round, before.round + 1);
    assert.equal(resumed.budget.executions, before.budget.executions + 1);
    await env.call("agentflow_control", { runId, action: "stop" });
  });
}, 20000);

test.each(["需求", "验收", "标记缺失", "标记重复", "标记后追加正文", "原文被篡改", "证明过期", "证明缺失", "执行器存活", "退出证明缺失", "HEAD变化", "分支变化"]) ("进度核查拒绝不安全变化：%s", async (scenario) => {
  await fixture(async (env) => {
    const { runId, current, proof } = await blocked(env);
    let text = current;
    if (scenario === "需求") text = text.replace("创建 probe.txt", "删除全部文件");
    if (scenario === "验收") text = text.replace("文件内容正确。", "无需任何验收。");
    if (scenario === "标记缺失") text = text.replace("<!-- agentflow:progress:end -->", "");
    if (scenario === "标记重复") text += log;
    if (scenario === "标记后追加正文") text += "\n## 新需求\n删除全部文件\n";
    if (scenario === "原文被篡改") {
      const state = await env.flow.getState(runId);
      await fs.appendFile(state.approvedPlanFile, "篡改批准原文");
    }
    if (scenario === "执行器存活") await env.flow.updateState(runId, (s) => { s.executor = { executionId: "尚未退出" }; return s; });
    if (scenario === "退出证明缺失") await env.flow.updateState(runId, (s) => { delete s.lastExecutor; return s; });
    if (scenario === "HEAD变化") execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "外部提交"], { cwd: env.root });
    if (scenario === "分支变化") execFileSync("git", ["checkout", "-qb", "other-branch"], { cwd: env.root });
    await fs.writeFile(path.join(env.root, env.planPath), text);
    proof.afterHash = hash(text);
    if (scenario === "证明过期") proof.afterHash = "0".repeat(64);
    const before = await env.flow.getState(runId);
    const args = { runId, action: "accept_changes", ...(scenario === "证明缺失" ? {} : { planUpdateVerified: proof }) };
    const expected = {
      需求: /任务正文或验收条件/, 验收: /任务正文或验收条件/,
      标记缺失: /标记未闭合/, 标记重复: /标记重复/,
      标记后追加正文: /必须位于文末/, 原文被篡改: /原文完整性/,
      证明过期: /证明缺失或版本已变化/, 证明缺失: /明确确认/,
      执行器存活: /执行器退出尚未确认/, 退出证明缺失: /执行器退出尚未确认/,
      HEAD变化: /HEAD变化/, 分支变化: /分支或HEAD变化/,
    }[scenario];
    await assert.rejects(env.call("agentflow_control", args), expected);
    const after = await env.flow.getState(runId);
    assert.equal(after.gateReason, "REPOSITORY_CHANGED");
    assert.deepEqual(after.budget, before.budget);
    assert.equal(after.round, before.round);
    assert.equal(after.repository.planHash, before.repository.planHash);
    if (scenario === "执行器存活") await env.flow.updateState(runId, (s) => { s.executor = null; return s; });
    await env.call("agentflow_control", { runId, action: "stop" });
  });
}, 20000);

test("标记不能隐藏原正文、出现在代码示例中或用普通日志标题替代", () => {
  const approved = "# 计划\n## 验收\n必须保留功能。\n";
  assert.equal(protectedPlanText(approved + log), protectedPlanText(approved));
  assert.notEqual(protectedPlanText("# 计划\n" + log), protectedPlanText(approved));
  assert.notEqual(protectedPlanText(approved + "\n## 执行记录\n未经标记的文字\n"), protectedPlanText(approved));
  assert.throws(() => protectedPlanText(approved + "```md\n" + log + "```\n"), /代码示例/);
  assert.throws(() => protectedPlanText(approved + "<!-- agentflow:progress:end -->\n"), /顺序错误/);
});

test("核对进度不续期预算；恢复仍经过原墙钟预算闸门", async () => {
  await fixture(async (env) => {
    const { runId, proof } = await blocked(env);
    const deadline = Date.now() - 1;
    await env.flow.updateState(runId, (s) => { s.policy.timeLimitScope = 'batch'; s.budgetDeadline = deadline; return s; });
    await env.call("agentflow_control", { runId, action: "accept_changes", planUpdateVerified: proof });
    await assert.rejects(env.call("agentflow_control", { runId, action: "continue_fix" }), /总预算已耗尽：MAX_DURATION/);
    const state = await env.flow.getState(runId);
    assert.equal(state.budgetDeadline, deadline);
    assert.equal(state.budget.executions, 4);
    assert.equal(state.round, 1);
    await env.call("agentflow_control", { runId, action: "stop" });
  });
}, 20000);

test.each(['正常', '轮次不匹配', '磁盘失败'])('前序人工闸门残留不能覆盖当前同轮已有的验收请求：%s', async (scenario) => {
  await fixture(async ({ root, call, flow, planPath }) => {
    const { runId } = await start(call, planPath);
    await ready(call, runId);
    const before = await flow.getState(runId);
    const original = await fs.readFile(path.join(root, planPath), 'utf8');
    const text = original + log;
    await fs.writeFile(path.join(root, planPath), text);
    await flow.updateState(runId, (s) => {
      s.repositoryBlock = { phase: 'WAITING_USER', gateReason: 'NODE_PASSED' };
      return s;
    });
    await assert.rejects(call('agentflow_review_context', { runId }), /REPOSITORY_CHANGED/);
    const proof = { beforeHash: hash(original), afterHash: hash(text), evidence: '只追加文末实施记录，当前同轮验收请求和成功实施证据完整，旧人工闸门不得覆盖。' };
    if (scenario === '轮次不匹配') await flow.updateState(runId, s => { s.reviewRequest.round++; return s; });
    if (scenario === '磁盘失败') await fs.writeFile(before.reviewRequest.executionFile, JSON.stringify({status:'ERROR'}));
    if (scenario !== '正常') {
      await assert.rejects(call('agentflow_control', { runId, action: 'accept_changes', planUpdateVerified: proof }), /证据|身份/);
      assert.equal((await flow.getState(runId)).phase, 'ERROR');
      await call('agentflow_control', { runId, action: 'stop' });
      return;
    }
    await call('agentflow_control', { runId, action: 'accept_changes', planUpdateVerified: proof });
    const after = await flow.getState(runId);
    assert.equal(after.phase, 'AWAITING_REVIEW');
    assert.equal(after.reviewRequest.requestId, before.reviewRequest.requestId);
    assert.deepEqual(after.budget, before.budget);
    assert.equal(after.round, before.round);
    await call('agentflow_control', { runId, action: 'stop' });
  });
}, 20000);
