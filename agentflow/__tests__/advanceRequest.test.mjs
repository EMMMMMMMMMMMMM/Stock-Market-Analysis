import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture, start, ready, task, review } from './dialogue-fixture.mjs';
import { snapshotGit } from '../engine-support.mjs';
import { AgentFlow } from '../engine.mjs';

const tasks = [task, { ...task, id: 'T002', dependsOn: ['T001'] }, { ...task, id: 'T003', dependsOn: ['T002'] }];
async function pass(env, runId, verdict = 'PASS') {
  const context = await env.call('agentflow_review_context', { runId });
  return env.call('agentflow_submit_review', { runId, requestId: context.requestId, review: review(verdict) });
}
async function twoPassed(env, policy = {}) {
  const file = path.join(env.root, 'fake-agy.mjs');
  const original = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, original.replace('fs.writeFileSync("probe.txt", "完成");', `
const id = process.argv[process.argv.indexOf('-p') + 1].match(/"id":"(T[0-9]+)"/)[1];
if (id !== 'T003') fs.writeFileSync('probe.txt', id === 'T002' ? '共用实现更新' : '完成');
if (id === 'T002') fs.writeFileSync('two.txt', '第二节点完成');
fs.writeFileSync('PROJECT_MEMORY.md', '# 演练记忆\\n节点记录：' + id);
`));
  const { runId } = await start(env.call, env.planPath, tasks, { autoAdvance: false, rotateChats: false, ...policy });
  await ready(env.call, runId); await pass(env, runId);
  await env.call('agentflow_control', { runId, action: 'next' });
  assert.equal((await ready(env.call, runId)).currentTask.id, 'T002');
  await pass(env, runId);
  return runId;
}

// 复现本批次：第二节点改共同文件，继续第三节点须依赖复验且不能重复实施。
test('T002→T003授权跨T001/T002复验保持，目标PASS才停人工闸门', async () => {
  await fixture(async (env) => {
    const runId = await twoPassed(env);
    const clicks = await Promise.allSettled([1, 2].map(() => env.call('agentflow_control', { runId, action: 'next' })));
    assert.equal(clicks.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal((await ready(env.call, runId)).currentTask.id, 'T001');
    await assert.rejects(env.call('agentflow_control', { runId, action: 'next' }), /NEXT/);
    const pending = (await env.flow.getState(runId)).advanceRequest;
    assert.equal(pending.targetTaskId, 'T003');
    assert.equal((await env.flow.status(runId)).budget.executions, 2);
    // 同一服务重建读取持久状态，不能丢失用户的原目标。
    const restarted = new AgentFlow({ moduleDir: env.flow.moduleDir });
    await restarted.init();
    assert.deepEqual((await restarted.getState(runId)).advanceRequest, pending);
    await pass(env, runId);
    assert.equal((await ready(env.call, runId)).currentTask.id, 'T002');
    assert.equal((await env.flow.status(runId)).budget.executions, 2);
    await pass(env, runId);
    const third = await ready(env.call, runId);
    assert.equal(third.currentTask.id, 'T003');
    assert.equal(third.budget.executions, 3);
    await pass(env, runId);
    const final = await env.flow.getState(runId);
    assert.equal(final.phase, 'WAITING_USER');
    assert.equal(final.advanceRequest.status, 'completed');
    assert.equal(final.currentTaskIndex, 2);
    assert.equal((await fs.readFile(path.join(env.root, '.agentflow/calls.jsonl'), 'utf8')).trim().split('\n').length, 3);
    await env.call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('历史复验FAIL暂停原推进，不派发旧节点整改或T003，保留完整修复证据', async () => {
  await fixture(async (env) => {
    const runId = await twoPassed(env);
    await env.call('agentflow_control', { runId, action: 'next' });
    await ready(env.call, runId); await pass(env, runId, 'FAIL');
    const state = await env.flow.getState(runId);
    assert.equal(state.phase, 'BLOCKED');
    assert.equal(state.advanceRequest.status, 'suspended');
    assert.equal(state.advanceRequest.targetTaskId, 'T003');
    assert.equal(state.budget.executions, 2);
    assert.ok(state.lastRepairPlanFile);
    await env.call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('旧批通过正式resume_next恢复T002→T003，不按临时T001指针重新实施T002', async () => {
  await fixture(async (env) => {
    const runId = await twoPassed(env);
    // 通过旧版显式历史复验复现当前真实运行位置，迁移不直接改运行状态。
    await env.call('agentflow_control', { runId, action: 'recheck', taskId: 'T001' });
    await ready(env.call, runId); await pass(env, runId);
    const snapshot = await snapshotGit(env.root, path.dirname(env.flow.stateFile(runId)), 'migration');
    const proof = { confirm: true, sourceTaskId: 'T002', targetTaskId: 'T003', expectedFingerprint: snapshot.fingerprint, authorizationSource: '用户明确要求在T002通过后进入下一节点T003' };
    await assert.rejects(env.call('agentflow_control', { runId, action: 'resume_next', advanceRestore: { ...proof, targetTaskId: 'T004' } }), /目标/);
    await assert.rejects(env.call('agentflow_control', { runId, action: 'resume_next', advanceRestore: { ...proof, expectedFingerprint: '0'.repeat(64) } }), /版本/);
    await env.call('agentflow_control', { runId, action: 'resume_next', advanceRestore: proof });
    assert.equal((await ready(env.call, runId)).currentTask.id, 'T002');
    assert.equal((await env.flow.status(runId)).budget.executions, 2);
    await pass(env, runId);
    assert.equal((await ready(env.call, runId)).currentTask.id, 'T003');
    await env.call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('记录逐项核对不撤销PASS，未核对源码变化仍触发历史复验', async () => {
  await fixture(async (env) => {
    const { runId } = await start(env.call, env.planPath, tasks, { rotateChats: false });
    await ready(env.call, runId);
    await fs.appendFile(path.join(env.root, 'PROJECT_MEMORY.md'), '\n本节点已验证，正式裁定待提交。');
    await pass(env, runId);
    const before = await env.flow.getState(runId);
    await fs.appendFile(path.join(env.root, 'PROJECT_MEMORY.md'), '\n本节点正式PASS，等待继续。');
    const snapshot = await snapshotGit(env.root, path.dirname(env.flow.stateFile(runId)), 'record-proof');
    const proof = { expectedFingerprint: snapshot.fingerprint, evidence: '逐行核对本次只追加本节点通过状态，没有新增需求、规则或授权。', updates: [{ file: 'PROJECT_MEMORY.md', beforeVersion: before.acceptedVersion.files['PROJECT_MEMORY.md'], afterVersion: snapshot.files['PROJECT_MEMORY.md'], evidence: '仅追加正式PASS状态，原硬约束保持不变。' }] };
    await assert.rejects(env.call('agentflow_control', { runId, action: 'record_progress', recordUpdate: { ...proof, updates: [{ ...proof.updates[0], file: 'AGENTS.md' }] } }), /路径/);
    await assert.rejects(env.call('agentflow_control', { runId, action: 'record_progress', recordUpdate: { ...proof, expectedFingerprint: '0'.repeat(64) } }), /版本/);
    await env.call('agentflow_control', { runId, action: 'record_progress', recordUpdate: proof });
    assert.equal((await env.flow.status(runId)).currentVersionMatchesPassed, true);
    assert.deepEqual((await env.flow.getState(runId)).budget, before.budget);
    await fs.writeFile(path.join(env.root, 'probe.txt'), '实际源码变化必须复验');
    await env.call('agentflow_control', { runId, action: 'next' });
    assert.equal((await ready(env.call, runId)).currentTask.id, 'T001');
    await env.call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('依赖复验触发真实MCP接力后继续原T003目标，领取重试不重复派发', async () => {
  await fixture(async (env) => {
    const runId = await twoPassed(env, { rotateChats: true, maxReviewsPerChat: 3 });
    await env.call('agentflow_control', { runId, action: 'next' });
    await ready(env.call, runId); await pass(env, runId);
    assert.equal((await env.flow.status(runId)).phase, 'HANDOFF_REQUIRED');
    const reserved = await env.call('agentflow_handoff', { runId, action: 'reserve' });
    const packet = JSON.parse(await fs.readFile(reserved.packetFile, 'utf8'));
    assert.equal(packet.advanceRequest.targetTaskId, 'T003');
    assert.equal(packet.action, 'review');
    assert.equal(packet.task.id, 'T002');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const { randomUUID } = await import('node:crypto');
    const client = new Client({ name: 'advance-receiver', version: '1.0.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(env.flow.moduleDir, 'index.mjs')], env: { ...process.env }, stderr: 'pipe' });
    await client.connect(transport);
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return result.structuredContent;
    };
    try {
      const claim = { runId, action: 'claim', handoffId: packet.handoffId, claimToken: packet.claimToken, claimRequestId: randomUUID(), receiverToken: randomUUID() };
      const first = await call('agentflow_handoff', claim);
      const repeated = await call('agentflow_handoff', claim);
      assert.equal(first.controllerToken, repeated.controllerToken);
      assert.equal((await ready(call, runId)).currentTask.id, 'T002');
      assert.equal((await env.flow.status(runId)).budget.executions, 2);
      const context = await call('agentflow_review_context', { runId, controllerToken: first.controllerToken });
      await call('agentflow_submit_review', { runId, controllerToken: first.controllerToken, requestId: context.requestId, review: review() });
      const third = await ready(call, runId);
      assert.equal(third.currentTask.id, 'T003');
      assert.equal(third.budget.executions, 3);
      await call('agentflow_control', { runId, action: 'stop', controllerToken: first.controllerToken });
    } finally { await client.close(); await transport.close(); }
  });
}, 30000);

test.each(['未提供旧版本', '批准需求被改', '核查中再变化', '执行器未退出'])('记录核对拒绝异常：%s', async (scenario) => {
  await fixture(async (env) => {
    const { runId } = await start(env.call, env.planPath, tasks, { rotateChats: false });
    await ready(env.call, runId); await pass(env, runId);
    const before = await env.flow.getState(runId);
    const file = scenario === '批准需求被改' ? env.planPath : 'PROJECT_MEMORY.md';
    await fs.appendFile(path.join(env.root, file), scenario === '批准需求被改' ? '\n新增需求：跳过真实验收。\n' : '\n本节点已完成，等待继续。\n');
    const snapshot = await snapshotGit(env.root, path.dirname(env.flow.stateFile(runId)), 'invalid-record');
    const proof = { expectedFingerprint: snapshot.fingerprint, evidence: '本次核查只允许正式进度记录，任何需求变化均必须继续阻断。', updates: [{ file, beforeVersion: before.nodeReceipts[0].files[file], afterVersion: snapshot.files[file], evidence: '核对当前文件和原始版本，拒绝未知修改。' }] };
    if (scenario === '未提供旧版本') delete proof.updates[0].beforeVersion;
    if (scenario === '核查中再变化') await fs.appendFile(path.join(env.root, file), '再次修改');
    if (scenario === '执行器未退出') await env.flow.updateState(runId, (s) => { s.executor = { executionId: '受控活实例' }; return s; });
    await assert.rejects(env.call('agentflow_control', { runId, action: 'record_progress', recordUpdate: proof }));
    const after = await env.flow.getState(runId);
    assert.deepEqual(after.nodeReceipts, before.nodeReceipts);
    assert.deepEqual(after.budget, before.budget);
    if (scenario === '执行器未退出') await env.flow.updateState(runId, (s) => { s.executor = null; return s; });
    await env.call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);

test('后序仅更新记录导致前序失效，精确核对后恢复原回执且直接进入T003', async () => {
  await fixture(async (env) => {
    const script = path.join(env.root, 'fake-agy.mjs');
    const original = await fs.readFile(script, 'utf8');
    await fs.writeFile(script, original.replace('fs.writeFileSync("probe.txt", "完成");', `
fs.writeFileSync('probe.txt', '完成');
fs.appendFileSync('PROJECT_MEMORY.md', '\\n节点完成记录');
`));
    const { runId } = await start(env.call, env.planPath, tasks, { rotateChats: false });
    await ready(env.call, runId); await pass(env, runId);
    const first = (await env.flow.getState(runId)).nodeReceipts[0];
    await env.call('agentflow_control', { runId, action: 'next' });
    await ready(env.call, runId); await pass(env, runId);
    const before = await env.flow.getState(runId);
    assert.equal(before.nodeReceipts.find((item) => item.taskId === 'T001').valid, false);
    const snapshot = await snapshotGit(env.root, path.dirname(env.flow.stateFile(runId)), 'known-record');
    await env.call('agentflow_control', { runId, action: 'record_progress', recordUpdate: {
      expectedFingerprint: snapshot.fingerprint, evidence: '逐行核对后序仅追加节点完成记录，所有原任务定义、数据约束及代码保持完全一致。',
      updates: [{ file: 'PROJECT_MEMORY.md', beforeVersion: first.files['PROJECT_MEMORY.md'], afterVersion: snapshot.files['PROJECT_MEMORY.md'], evidence: '精确对照原版本只追加一行完成状态，不包含需求或规则调整。' }]
    } });
    assert.equal((await env.flow.getState(runId)).completedTasks, 2);
    await env.call('agentflow_control', { runId, action: 'next' });
    const third = await ready(env.call, runId);
    assert.equal(third.currentTask.id, 'T003');
    assert.equal(third.budget.executions, 3);
    await env.call('agentflow_control', { runId, action: 'stop' });
  });
}, 30000);
