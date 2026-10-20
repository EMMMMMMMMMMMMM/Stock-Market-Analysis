import { sameExecution } from './execution-identity.mjs';

/** 未声明范围的旧运行保留原批次约定，不能静默改写已持久化的策略。 */
export const timeLimitScope = (state) => state.policy?.timeLimitScope || 'batch';

/** 仅在模型许可发放时调用，人工等待与访问探针不占用本次模型执行时间。 */
export function executionDeadline(state, now = Date.now()) {
  return timeLimitScope(state) === 'execution' ? now + state.policy.maxDurationMs : null;
}

export function executionExpired(state, now = Date.now()) {
  return timeLimitScope(state) === 'execution' && !!state.executor?.timeoutDeadline
    && now >= state.executor.timeoutDeadline;
}

/** 只接受当前派发的超时证明，旧节点或上一轮超时不能污染本轮。 */
export function completedExecutionTimeout(state) {
  const previous = state.lastExecutor;
  return previous?.timeoutReason === 'EXECUTION_TIMEOUT' && previous.timedOutAt
    && sameExecution(state, previous.identity) ? 'EXECUTION_TIMEOUT' : null;
}
