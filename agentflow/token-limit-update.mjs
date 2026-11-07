import { tokenBudget } from './task-token-budget.mjs';
import { requireController } from './progression.mjs';
import { requireRepository } from './repository-guard.mjs';
import { activeTask } from './node-history.mjs';
import { budgetReason } from './budget.mjs';

/** 登记用户明确授权的Token追加；保留原运行与计数，恢复仍走正式控制入口。 */
export async function updateRunTokenLimit(flow, runId, update, controllerToken) {
  if (update?.confirm !== true || typeof update.authorizationSource !== 'string'
    || update.authorizationSource.trim().length < 5) throw new Error('提高Token上限需要用户明确授权。');
  if (!Number.isSafeInteger(update.expectedLimit) || update.expectedLimit < 1
    || !Number.isSafeInteger(update.maxTotalTokens) || update.maxTotalTokens <= update.expectedLimit) {
    throw new Error('需要有效原上限及更高的有限Token上限。');
  }
  await flow.updateState(runId, async (state) => {
    requireController(state, controllerToken);
    if (state.phase !== 'BLOCKED' || state.gateReason !== 'MAX_TOKENS'
      || state.executor || !state.lastExecutor?.cleanupConfirmedAt) {
      throw new Error('仅允许已确认执行器退出的Token上限阻塞登记追加。');
    }
    if (state.policy?.maxTotalTokens !== update.expectedLimit
      || update.maxTotalTokens <= tokenBudget(state).usedTokens) {
      throw new Error('上限已变化或新上限未超过累计用量，请重新核查。');
    }
    const reason = budgetReason({ ...state, policy: { ...state.policy, maxTotalTokens: update.maxTotalTokens } }, { beforeExecution: true });
    if (reason) throw new Error(`其他预算限制尚未解除：${reason}`);
    await requireRepository(flow, state);
    const identity = state.lastExecutor.identity;
    const sameNode = identity?.taskId === activeTask(state)?.id && identity?.round === state.round;
    // 失败裁定后的待整改轮沿用原轮次；实施成功但未验收只恢复只读验收。
    const mode = state.lastReview?.verdict === 'FAIL' && state.pendingAction === 'execute' ? 'continue_fix'
      : sameNode && state.lastExecution?.status === 'SUCCESS' && state.lastRoundDir ? 'retry_review'
        : sameNode && state.lastExecution?.status === 'ERROR' ? 'retry_execution' : 'retry_preflight';
    state.policy.maxTotalTokens = update.maxTotalTokens;
    state.tokenLimitUpdates ||= [];
    state.tokenLimitUpdates.push({ ...update, mode, at: new Date().toISOString() });
    state.tokenLimitResumeMode = mode;
    state.gateReason = 'TOKEN_LIMIT_UPDATED';
    state.activity = '已登记Token追加授权，保留累计进度，等待恢复当前节点';
    state.timeline.push({ at: new Date().toISOString(), type: 'token_limit_updated', message: update.authorizationSource });
    return state;
  });
  return flow.status(runId);
}
