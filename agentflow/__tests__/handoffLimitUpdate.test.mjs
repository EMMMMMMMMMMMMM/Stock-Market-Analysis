import { test } from 'vitest';
import assert from 'node:assert/strict';
import { fixture, start, ready } from './dialogue-fixture.mjs';
test('仅追加一次正规接力，保留原轮次预算与已用次数，不派发模型，拒绝重复/过期/无授权', async () => {
 await fixture(async ({call,planPath,flow}) => {
  const {runId}=await start(call,planPath,undefined,{rotateChats:false});await ready(call,runId);
  await flow.updateState(runId,s=>{s.phase='BLOCKED';s.gateReason='MAX_HANDOFFS';s.policy.rotateChats=true;s.policy.maxHandoffs=6;s.handoffCount=6;s.chatStats={reviews:3,failureStreak:2};s.pendingAction='execute';return s;});
  const before=await flow.getState(runId);
  const update={confirm:true,expectedLimit:6,maxHandoffs:7,authorizationSource:'用户明确仅追加一次并继续'};
  const invoke=handoffLimitUpdate=>call('agentflow_control',{runId,action:'update_handoff_limit',handoffLimitUpdate});
  await assert.rejects(invoke(undefined),/授权/);await assert.rejects(invoke({...update,maxHandoffs:8}),/一次/);
  await flow.updateState(runId,s=>{s.executor={kind:'test'};return s;});await assert.rejects(invoke(update),/退出/);await flow.updateState(runId,s=>{s.executor=null;return s;});
  await invoke(update);const after=await flow.getState(runId);
  assert.equal(after.phase,'HANDOFF_REQUIRED');assert.equal(after.handoff.action,'execute');assert.equal(after.policy.maxHandoffs,7);assert.equal(after.handoffCount,6);
  for(const key of ['runId','round','budget','tokenUsage','budgetDeadline','tasks'])assert.deepEqual(after[key],before[key]);
  assert.equal(after.handoffLimitUpdates.length,1);assert.equal(after.handoffLimitUpdates[0].used,6);
  await assert.rejects(invoke(update),/阻塞/);
 });
});
