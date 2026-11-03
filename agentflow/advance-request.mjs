import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { snapshotGit } from './engine-support.mjs';
import { activeTask, invalidateChanged, restoreNode, dispatch } from './node-history.mjs';
import { advanceNode, requireController, rotationReason } from './progression.mjs';
import { requireRepository } from './repository-guard.mjs';
import { prepareHandoff } from './handoff-service.mjs';

/** 一次人工继续只授权抵达一个目标，依赖复验不消费这次授权。 */
export function registerAdvance(state, sourceTaskId, authorizationSource) {
  if (state.advanceRequest && state.advanceRequest.status !== 'completed') throw new Error('已有未完成的推进请求，不能重复登记。');
  const sourceIndex = state.tasks.findIndex((task) => task.id === sourceTaskId);
  if (sourceIndex < 0) throw new Error('推进来源节点不存在。');
  let targetIndex = sourceIndex + 1;
  while (targetIndex < state.tasks.length && state.nodeReceipts?.some((item) => item.taskId === state.tasks[targetIndex].id && item.valid)) targetIndex++;
  state.advanceRequest = {
    requestId: crypto.randomUUID(), sourceTaskId, sourceIndex, targetIndex,
    targetTaskId: state.tasks[targetIndex]?.id || (state.policy.finalReview ? 'TFINAL' : 'COMPLETED'),
    authorizationSource, status: 'active', createdAt: new Date().toISOString()
  };
}

/** 总是先核验前序旧成果；有历史回执的节点绝不回到初次实施入口。 */
export async function routeAdvance(flow, state) {
  const request = state.advanceRequest;
  if (!request || request.status !== 'active') throw new Error('没有可接续的推进目标。');
  await invalidateChanged(flow.projectRoot, state);
  const prior = state.tasks.slice(0, request.targetIndex);
  const missing = prior.find((task) => !state.nodeReceipts?.some((item) => item.taskId === task.id));
  if (missing) throw new Error(`缺少前序${missing.id}的历史验收，不能跳过实施。`);
  const invalid = prior.find((task) => state.nodeReceipts.some((item) => item.taskId === task.id && !item.valid));
  if (invalid) {
    restoreNode(state, invalid.id);
    state.phase = 'QUEUED'; state.pendingAction = 'review'; state.pendingRecheck = invalid.id;
    state.reviewRequest = null;
    state.activity = `推进至${request.targetTaskId}前，只读复验${invalid.id}，原推进授权保留`;
  } else {
    // 从原来源位置恢复顺序，不能从临时复验节点重新计算下一项。
    state.currentTaskIndex = request.targetIndex - 1;
    advanceNode(state);
    const existing = state.nodeReceipts?.find((item) => item.taskId === activeTask(state)?.id);
    if (existing && state.phase === 'QUEUED' && !state.finalizing) {
      restoreNode(state, existing.taskId);
      state.pendingAction = 'review'; state.pendingRecheck = existing.taskId;
    }
    request.status = 'arrived'; request.arrivedAt = new Date().toISOString();
    if (state.phase === 'COMPLETED') request.status = 'completed';
  }
  state.ownerPid = process.pid;
  state.dispatchEpoch = (state.dispatchEpoch || 0) + 1;
  const reason = rotationReason(state);
  if (state.phase === 'QUEUED' && reason) await prepareHandoff(flow, state, state.pendingAction || 'execute', reason);
}

/** 旧批恢复必须显式指定原来源与精确目标，不从当前复验指针猜测用户意图。 */
export async function resumeNext(flow, runId, proof, token) {
  const updated = await flow.updateState(runId, async (state) => {
    requireController(state, token);
    if (state.phase !== 'WAITING_USER' || state.lastReview?.verdict !== 'PASS' || state.executor
      || !state.lastExecutor?.cleanupConfirmedAt) throw new Error('只能在执行器确认退出且PASS等待时恢复原推进请求。');
    await requireRepository(flow, state);
    if (!proof?.confirm || !proof.authorizationSource?.trim()) throw new Error('缺少原推进授权。');
    const source = state.nodeReceipts?.find((item) => item.taskId === proof.sourceTaskId);
    if (!source || source.lastExecution?.status !== 'SUCCESS') throw new Error('原来源节点缺少成功实施及历史PASS。');
    const history = JSON.parse(await fs.readFile(source.reviewFile, 'utf8'));
    const implementation = JSON.parse(await fs.readFile(path.join(source.lastRoundDir, 'antigravity.result.json'), 'utf8'));
    if (history.verdict !== 'PASS' || implementation.status !== 'SUCCESS') throw new Error('历史PASS或成功实施证据不完整。');
    const snapshot = await snapshotGit(flow.projectRoot, path.dirname(flow.stateFile(runId)), `resume-next-${crypto.randomUUID()}`);
    if (snapshot.fingerprint !== proof.expectedFingerprint) throw new Error('推进恢复版本已变化，请重新核查。');
    registerAdvance(state, proof.sourceTaskId, proof.authorizationSource);
    if (state.advanceRequest.targetTaskId !== proof.targetTaskId) throw new Error('原来源与目标不相邻或目标已通过，拒绝越过节点。');
    state.timeline.push({ at: new Date().toISOString(), type: 'advance_restored', message: `${proof.sourceTaskId}→${proof.targetTaskId}：${proof.authorizationSource}` });
    await routeAdvance(flow, state);
    return state;
  });
  if (updated.phase === 'QUEUED') dispatch(flow, runId);
  return flow.status(runId);
}

/** 历史复验PASS接续原请求；目标节点PASS才回到原人工闸门。 */
export async function continueAdvanceAfterPass(flow, state, task) {
  const request = state.advanceRequest;
  if (!request || !['active', 'arrived'].includes(request.status)) return false;
  if (request.status === 'arrived' && task.id === request.targetTaskId) {
    request.status = 'completed'; request.completedAt = new Date().toISOString();
    return false;
  }
  if (request.status === 'active') {
    await routeAdvance(flow, state);
    return true;
  }
  return false;
}

/** 在锁内消费一次人工继续，重复调用不能生成额外派发。 */
export async function nextRun(flow, runId, controllerToken) {
    const queued = await flow.updateState(runId, async (s) => {
      requireController(s, controllerToken);
      await requireRepository(flow, s);
      if (s.phase !== "WAITING_USER" || s.lastReview?.verdict !== "PASS") {
        throw new Error("NEXT 只允许在当前节点 PASS 后执行。");
      }
      if (s.mode === 'conversation') {
        registerAdvance(s, activeTask(s).id, '用户在当前PASS人工闸门明确要求继续下一节点');
        await routeAdvance(flow, s);
      } else {
        advanceNode(s);
        const reason = rotationReason(s);
        if (s.phase === 'QUEUED' && reason) await prepareHandoff(flow, s, s.pendingAction || 'execute', reason);
      }
      return s;
    });
    if (queued.phase === "STOPPED") throw new Error("已停止的运行不能继续。");
    if (queued.phase === "QUEUED") dispatch(flow, runId);
    return flow.status(runId);
}
