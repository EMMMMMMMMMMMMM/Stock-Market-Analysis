import { requireController } from './progression.mjs';
import { requireRepository } from './repository-guard.mjs';
import { timeLimitScope } from './execution-time.mjs';

/** 正式迁移旧批次计时；不派发模型，不改变累计预算、轮次和历史报告。 */
export async function useExecutionTimeLimit(flow, runId, update, controllerToken) {
  if (update?.confirm !== true || typeof update.authorizationSource !== 'string'
    || update.authorizationSource.trim().length < 5) throw new Error('迁移计时需要用户明确授权。');
  if (!Number.isSafeInteger(update.maxDurationMs) || update.maxDurationMs < 1000 || update.maxDurationMs > 86_400_000) {
    throw new Error('单次执行时限必须介于1秒和24小时。');
  }
  await flow.updateState(runId, async (state) => {
    requireController(state, controllerToken);
    if (!['BLOCKED', 'ERROR', 'WAITING_USER', 'AWAITING_REVIEW'].includes(state.phase)
      || state.executor || !state.lastExecutor?.cleanupConfirmedAt) {
      throw new Error('仅允许执行器已确认退出的运行迁移计时。');
    }
    if (!state.policy || update.expectedDeadline !== (state.budgetDeadline ?? null)) {
      throw new Error('期限已变化，请重新核查时间策略。');
    }
    if (timeLimitScope(state) === 'execution' && !state.budgetDeadline) throw new Error('当前已按单次执行计时，无需重复迁移。');
    await requireRepository(flow, state);
    const previous = { scope: timeLimitScope(state), deadline: state.budgetDeadline,
      maxDurationMs: state.policy.maxDurationMs, gateReason: state.gateReason };
    state.policy.timeLimitScope = 'execution';
    state.policy.maxDurationMs = update.maxDurationMs;
    state.budgetDeadline = null;
    if (state.gateReason === 'MAX_DURATION') {
      state.gateReason = 'EXECUTION_TIME_POLICY_UPDATED';
      state.activity = '已取消批次总时长截止，当前节点可按单次执行时限恢复';
    }
    state.timePolicyUpdates ||= [];
    state.timePolicyUpdates.push({ ...update, previous, at: new Date().toISOString() });
    state.timeline.push({ at: new Date().toISOString(), type: 'execution_time_policy', message: update.authorizationSource });
    return state;
  });
  return flow.status(runId);
}
