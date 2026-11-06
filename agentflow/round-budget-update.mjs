import { requireController } from './progression.mjs';
import { requireRepository } from './repository-guard.mjs';
import { tokenBudget } from './task-token-budget.mjs';
import { ensureRoundBudget } from './round-budget.mjs';

/** 迁移只登记新策略，不执行模型、不抹掉已耗额度或历史报告。 */
export async function useRoundBudget(flow, runId, update, controllerToken) {
  if (update?.confirm !== true || !['task', 'batch'].includes(update.expectedScope)
    || typeof update.authorizationSource !== 'string' || update.authorizationSource.trim().length < 5) throw new Error('每轮预算迁移需要明确授权与原作用域。');
  await flow.updateState(runId, async state => {
    requireController(state, controllerToken);
    if (!['BLOCKED', 'ERROR', 'WAITING_USER', 'AWAITING_REVIEW'].includes(state.phase)
      || state.executor || (state.lastExecution && !state.lastExecutor?.cleanupConfirmedAt)) throw new Error('执行器退出未确认或阶段不可迁移。');
    const before = tokenBudget(state);
    if (before.scope !== update.expectedScope) throw new Error('额度作用域已变化，拒绝重复迁移。');
    await requireRepository(flow, state);
    const counters = { budget: structuredClone(state.budget), networkRetry: structuredClone(state.networkRetry), failureProgress: structuredClone(state.failureProgress) };
    state.policy.tokenLimitScope = 'round';
    const page = ensureRoundBudget(state);
    // 迁移当轮保留原额度占用；真正进入下一轮才取得完整新额度。
    const prior = state.lastExecutor?.identity;
    if (!prior || (prior.round === state.round && prior.taskId === (state.finalizing ? 'TFINAL' : state.tasks[state.currentTaskIndex].id))) {
      page.usage = { totalTokens: before.usedTokens };
      page.executions = state.budget?.executions || 0;
      page.importedScope = before.scope;
      page.networkRetries = counters.networkRetry?.totalRetries || 0;
      page.failures = counters.failureProgress?.count || 0;
      state.networkRetry = counters.networkRetry;
      state.failureProgress = counters.failureProgress;
    }
    state.roundBudgetUpdates ||= [];
    state.roundBudgetUpdates.push({ ...update, at: new Date().toISOString(), round: state.round, before, counters });
    if (['MAX_TOKENS', 'MAX_EXECUTIONS', 'MAX_REVIEW_ROUNDS'].includes(state.gateReason)) {
      state.roundBudgetPreviousGate = state.gateReason;
      state.gateReason = 'ROUND_BUDGET_UPDATED';
    }
    state.timeline.push({ at: new Date().toISOString(), type: 'round_budget_enabled', message: update.authorizationSource });
    return state;
  });
  return flow.status(runId);
}
