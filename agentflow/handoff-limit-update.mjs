import { requireController, rotationReason } from './progression.mjs';
import { requireRepository } from './repository-guard.mjs';
import { prepareHandoff } from './handoff-service.mjs';
import { budgetReason } from './budget.mjs';

/** 仅在用户明确授权后追加一次本批接力，不派发模型或清零任何计数。 */
export async function updateHandoffLimit(flow, runId, update, controllerToken) {
  if (update?.confirm !== true || typeof update.authorizationSource !== 'string' || update.authorizationSource.trim().length < 5) throw new Error('追加接力需要用户明确授权');
  if (!Number.isSafeInteger(update.expectedLimit) || update.expectedLimit < 1 || update.maxHandoffs !== update.expectedLimit + 1 || update.maxHandoffs > 20) throw new Error('仅允许在原上限基础上追加一次接力');
  await flow.updateState(runId, async state => {
    requireController(state, controllerToken);
    if (state.phase !== 'BLOCKED' || state.gateReason !== 'MAX_HANDOFFS' || state.executor || !state.lastExecutor?.cleanupConfirmedAt) throw new Error('仅允许退出已确认的接力上限阻塞追加');
    if (state.policy.maxHandoffs !== update.expectedLimit || state.handoffCount !== update.expectedLimit) throw new Error('接力上限或已用次数已变化');
    const reason = rotationReason(state);
    if (!reason || !['execute', 'review'].includes(state.pendingAction)) throw new Error('没有可安全恢复的原接力动作');
    const blocked = budgetReason(state, { beforeExecution: true });
    if (blocked) throw new Error(`其他预算限制尚未解除：${blocked}`);
    await requireRepository(flow, state);
    state.policy.maxHandoffs = update.maxHandoffs;
    state.handoffLimitUpdates ||= [];
    state.handoffLimitUpdates.push({ ...update, used: state.handoffCount, action: state.pendingAction, at: new Date().toISOString() });
    state.timeline.push({ at: new Date().toISOString(), type: 'handoff_limit_updated', message: update.authorizationSource });
    await prepareHandoff(flow, state, state.pendingAction, reason);
    return state;
  });
  return flow.status(runId);
}
