import { requireController } from './progression.mjs';
import { requireRepository } from './repository-guard.mjs';
import { budgetReason } from './budget.mjs';
import { activeTask } from './node-history.mjs';

/** 只登记用户本次明确授权的一轮；恢复派发仍走原控制入口。 */
export async function extendRunRounds(flow, runId, extension, controllerToken) {
  if (extension?.confirm !== true || typeof extension.authorizationSource !== 'string'
    || extension.authorizationSource.trim().length < 5) throw new Error('追加轮次需要明确确认及用户授权来源。');
  if (!Number.isSafeInteger(extension.expectedLimit) || extension.expectedLimit < 1
    || !Number.isSafeInteger(extension.expectedRound)) throw new Error('追加轮次需要有效的原上限和当前待办轮次。');
  const prior = await flow.getState(runId);
  requireController(prior || {}, controllerToken);
  if (!prior || prior.phase !== 'BLOCKED') throw new Error('仅允许轮次上限阻塞登记追加，已停止运行不能恢复。');
  await flow.updateState(runId, async (state) => {
    requireController(state, controllerToken);
    const task = activeTask(state);
    const limit = state.roundLimit || task?.maxRounds;
    if (state.phase !== 'BLOCKED' || state.gateReason !== 'MAX_REVIEW_ROUNDS'
      || state.executor || !state.lastExecutor?.cleanupConfirmedAt || !task) {
      throw new Error('仅允许已确认执行器退出的轮次上限阻塞登记追加。');
    }
    if (limit !== extension.expectedLimit || state.round !== extension.expectedRound
      || state.round !== limit + 1 || state.pendingRoundExtension) {
      throw new Error('轮次或上限已变化，不能重复追加或跳过轮次。');
    }
    if (budgetReason(state, { beforeExecution: true })) throw new Error('其他累计预算已耗尽，追加轮次不能解除该限制。');
    await requireRepository(flow, state);
    const receipt = { ...extension, taskId: task.id, newLimit: state.round, at: new Date().toISOString() };
    state.roundLimit = receipt.newLimit;
    state.roundExtensions ||= [];
    state.roundExtensions.push(receipt);
    state.pendingRoundExtension = { taskId: task.id, round: state.round, index: state.roundExtensions.length - 1 };
    state.timeline.push({ at: receipt.at, type: 'round_extended', message: extension.authorizationSource });
    return state;
  });
  return flow.status(runId);
}
