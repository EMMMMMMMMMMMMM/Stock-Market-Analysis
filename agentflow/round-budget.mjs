import { accumulateUsage } from './usage.mjs';

/** 历史轮号只作审计；轮内额度与计数独立保存，接力不生成新账页。 */
export const usesRoundBudget = state => state.policy?.tokenLimitScope === 'round';
export const roundBudgetKey = state => `${state.finalizing ? 'TFINAL' : state.tasks?.[state.currentTaskIndex]?.id}:${state.round}`;
export const currentRoundBudget = state => state.roundBudgets?.[roundBudgetKey(state)];

export function ensureRoundBudget(state) {
  if (!usesRoundBudget(state)) return null;
  const key = roundBudgetKey(state);
  state.roundBudgets ||= {};
  state.roundBudgets[key] ||= { usage: null, executions: 0, networkRetries: 0, failures: 0 };
  if (state.activeRoundBudget !== key) {
    state.activeRoundBudget = key;
    state.networkRetry = { consecutiveRetries: 0, totalRetries: 0, nextRetryAt: null };
    state.failureProgress = null;
    state.roundLimit = null;
  }
  return state.roundBudgets[key];
}

export function recordRoundUsage(state, execution) {
  const page = ensureRoundBudget(state);
  if (page) page.usage = accumulateUsage(page.usage, execution);
}

/** 总次数保留审计，新策略仅用本轮次数判断许可。 */
export const budgetExecutions = state => usesRoundBudget(state)
  ? currentRoundBudget(state)?.executions || 0 : state.budget?.executions || 0;

export function recordExecutionPermit(state) {
  state.budget ||= { executions: 0 };
  state.budget.executions += 1;
  const page = ensureRoundBudget(state);
  if (page) page.executions += 1;
}

/** 新轮重置重试，不再用历史轮号限制下一轮；旧策略原样保留。 */
export const reviewRoundLimit = (state, fallback) => usesRoundBudget(state)
  ? Number.MAX_SAFE_INTEGER : state.roundLimit || fallback;
