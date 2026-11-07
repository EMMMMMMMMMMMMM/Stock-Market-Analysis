import fs from 'node:fs/promises';
import path from 'node:path';
import { accumulateUsage } from './usage.mjs';
import { requireController } from './progression.mjs';
import { requireRepository } from './repository-guard.mjs';
import { currentRoundBudget, usesRoundBudget } from './round-budget.mjs';

/** 轮内额度与历史总账分离，缺范围的旧批次仍沿用整批规则。 */
export function tokenBudget(state) {
  const scope = usesRoundBudget(state) ? 'round' : state.policy?.tokenLimitScope === 'task' ? 'task' : 'batch';
  const taskId = state.finalizing ? 'TFINAL' : state.tasks?.[state.currentTaskIndex]?.id || null;
  const usedTokens = scope === 'round' ? currentRoundBudget(state)?.usage?.totalTokens || 0
    : scope === 'task' ? state.taskTokenUsage?.[taskId]?.totalTokens || 0 : state.tokenUsage?.totalTokens || 0;
  const limit = state.policy?.maxTotalTokens ?? null;
  return { scope, taskId, ...(scope === 'round' ? { round: state.round } : {}), usedTokens, limit, remainingTokens: limit === null ? null : Math.max(0, limit - usedTokens) };
}

export function recordTaskUsage(state, taskId, execution) {
  state.taskTokenUsage ||= {};
  state.taskTokenUsage[taskId] = accumulateUsage(state.taskTokenUsage[taskId], execution);
}

/** 只依据逐次结算文件重建历史节点账；没有证据时拒绝迁移，不推算为零。 */
export async function reconstructTaskUsage(directory, total, corrections = []) {
  const usage = {};
  const proof = [];
  async function walk(dir, taskId) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file, taskId);
      else if (entry.isFile() && entry.name === 'network-attempt.result.json') {
        const result = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!Number.isFinite(result.usage?.total_tokens) || result.usage.total_tokens < 0) throw new Error('历史执行用量缺失，不能迁移。');
        usage[taskId] = accumulateUsage(usage[taskId], result);
        proof.push(path.relative(directory, file));
      }
    }
  }
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && /^T(?:\d{3,}|FINAL)$/.test(entry.name)) await walk(path.join(directory, entry.name), entry.name);
  }
  // 旧会话累计报告修正必须有可归属同一任务的原始证明。
  for (const correction of corrections) {
    const ids = new Set((correction.proof || []).map(p => path.relative(directory, p.file).split(path.sep)[0]));
    const id = [...ids][0];
    if (ids.size !== 1 || !usage[id] || usage[id].totalTokens < correction.removedDuplicates?.totalTokens) throw new Error('历史去重无法归属节点，不能迁移。');
    usage[id].totalTokens -= correction.removedDuplicates.totalTokens;
  }
  const sum = Object.values(usage).reduce((n, item) => n + item.totalTokens, 0);
  if (!proof.length || sum !== total?.totalTokens) throw new Error('逐次执行报告与累计Token总账不一致，不能迁移。');
  return { usage, proof };
}

/** 正式迁移仅改变额度作用域，保持所有原闸门与累计预算，不发放执行许可。 */
export async function useTaskTokenLimit(flow, runId, update, controllerToken) {
  if (update?.confirm !== true || update.expectedScope !== 'batch' || typeof update.authorizationSource !== 'string' || update.authorizationSource.trim().length < 5) throw new Error('节点预算迁移需要明确授权及原范围。');
  await flow.updateState(runId, async state => {
    requireController(state, controllerToken);
    if (!['BLOCKED', 'ERROR', 'WAITING_USER', 'AWAITING_REVIEW'].includes(state.phase) || state.executor || !state.lastExecutor?.cleanupConfirmedAt) throw new Error('执行器退出尚未确认或当前阶段不可迁移。');
    if (tokenBudget(state).scope !== update.expectedScope) throw new Error('预算范围已变化，拒绝重复迁移。');
    await requireRepository(flow, state);
    const rebuilt = await reconstructTaskUsage(path.dirname(flow.stateFile(runId)), state.tokenUsage, state.networkUsageCorrections);
    state.taskTokenUsage = rebuilt.usage;
    state.policy.tokenLimitScope = 'task';
    state.tokenScopeUpdates ||= [];
    state.tokenScopeUpdates.push({ ...update, at: new Date().toISOString(), proof: rebuilt.proof, totalTokens: state.tokenUsage.totalTokens });
    // 仅预算本身已解除的阻塞恢复为待用户确认，其他闸门原样保留。
    if (state.gateReason === 'MAX_TOKENS' && tokenBudget(state).remainingTokens > 0) {
      state.gateReason = 'TOKEN_LIMIT_UPDATED';
      state.tokenLimitResumeMode = state.lastReview?.verdict === 'FAIL' && state.pendingAction === 'execute' ? 'continue_fix' : state.lastExecution?.status === 'SUCCESS' ? 'retry_review' : 'retry_execution';
    }
    state.timeline.push({ at: new Date().toISOString(), type: 'task_token_limit_enabled', message: update.authorizationSource });
    return state;
  });
  return flow.status(runId);
}
