import { requireController } from './progression.mjs';
import { requireRepository } from './repository-guard.mjs';

/** 用户明确继续后只追加原运行时限，保留全部计数、基线、裁定及其他闸门。 */
export async function extendRunBudget(flow, runId, extension, controllerToken) {
  if (extension?.confirm !== true || typeof extension.authorizationSource !== 'string'
    || extension.authorizationSource.trim().length < 5) throw new Error('追加时限需要明确确认及用户授权来源。');
  if (!Number.isSafeInteger(extension.extensionMs) || extension.extensionMs < 1000 || extension.extensionMs > 86_400_000) {
    throw new Error('单次追加时长必须介于1秒和24小时。');
  }
  await flow.updateState(runId, async (state) => {
    requireController(state, controllerToken);
    if (state.policy?.timeLimitScope === 'execution') throw new Error('当前按单次执行计时，无批次期限需要续时。');
    if (!['BLOCKED', 'ERROR'].includes(state.phase) || state.executor || !state.lastExecutor?.cleanupConfirmedAt) {
      throw new Error('仅允许已确认执行器退出的阻塞运行追加时限。');
    }
    if (!state.policy || !state.budgetDeadline || state.budgetDeadline !== extension.expectedDeadline) {
      throw new Error('期限已变化或运行不支持预算追加，请重新核查。');
    }
    if (Date.now() < state.budgetDeadline) throw new Error('当前期限尚未到期，不能重复追加。');
    if ((state.policy.maxExecutions && state.budget?.executions >= state.policy.maxExecutions)
      || (state.policy.maxTotalTokens && state.tokenUsage?.totalTokens >= state.policy.maxTotalTokens)) {
      throw new Error('其他累计预算已耗尽，追加时限不能解除该限制。');
    }
    await requireRepository(flow, state);
    const previousDeadline = state.budgetDeadline;
    const deadline = Date.now() + extension.extensionMs;
    state.policy.maxDurationMs += deadline - previousDeadline;
    state.budgetDeadline = deadline;
    state.budgetExtensions ||= [];
    state.budgetExtensions.push({ ...extension, previousDeadline, deadline, at: new Date().toISOString() });
    state.timeline.push({ at: new Date().toISOString(), type: 'budget_extended', message: extension.authorizationSource });
    return state;
  });
  return flow.status(runId);
}
