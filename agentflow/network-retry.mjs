import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { updateExecution, executionStopped } from './execution-identity.mjs';
import { budgetReason, blockBudget } from './budget.mjs';
import { completedExecutionTimeout } from './execution-time.mjs';
import { requireRepository } from './repository-guard.mjs';
import { recordTaskUsage } from './task-token-budget.mjs';
import { accumulateUsage } from './usage.mjs';
import { ensureRoundBudget, recordRoundUsage } from './round-budget.mjs';
import { protectedPlanText } from './plan-progress.mjs';
import { reconcilePriorNetworkUsage } from './network-usage.mjs';

export const NETWORK_RETRY_LIMIT = 3;
export const NETWORK_RETRY_DELAY_MS = 30_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function verifyRetryRepository(flow, state) {
  if (!state.approvedPlanFile) return requireRepository(flow, state);
  const current = await requireRepository(flow, state, { allowProgressUpdate: true });
  const approved = await fs.readFile(state.approvedPlanFile, 'utf8');
  const approvedHash = crypto.createHash('sha256').update(approved.replace(/\[[ xX]\]/g, '[ ]')).digest('hex');
  const text = await fs.readFile(path.join(flow.projectRoot, state.planPath), 'utf8');
  if (approvedHash !== state.approvedPlanContractHash || protectedPlanText(approved) !== protectedPlanText(text)) {
    throw new Error('REPOSITORY_CHANGED：网络重连前原计划正文或批准原文已变化。');
  }
  return current;
}

/** 已有真实生成后的地区拒绝按执行中断恢复；启动即拒绝、业务失败不盲目重跑。 */
export function isRetryableInterruption(execution, connected = false) {
  if (execution?.status !== 'ERROR') return false;
  const error = String(execution.error || '');
  if (/user location is not supported for the API use/i.test(error)) return connected;
  if (/location.*not supported|unauthenticated|permission.denied|invalid.argument|failed.precondition|api.?key|\b(400|401|403)\b/i.test(error)) return false;
  return /\bEOF\b|unexpected end of (?:file|stream)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|connection (?:reset|refused|closed)|socket hang up|TLS handshake timeout|i\/o timeout|\b(502|503|504)\b/i.test(error);
}

export async function runWithNetworkRetry({ flow, runId, identity, logDir, execute,
  wait = pause, now = Date.now, verifyRepository = verifyRetryRepository }) {
  await reconcilePriorNetworkUsage(flow, runId, identity, logDir);
  const update = (operation) => updateExecution(flow, runId, identity, operation);
  let state = await update((s) => {
    const page = ensureRoundBudget(s);
    const sameRound = s.networkRetry?.identity?.taskId === identity.taskId && s.networkRetry.identity.round === identity.round;
    if (!page || !sameRound) s.networkRetry = { consecutiveRetries: 0, totalRetries: page?.networkRetries || 0, nextRetryAt: null, identity };
    else {
      s.networkRetry.identity = identity;
      s.networkRetry.connectedAt = null;
      s.networkRetry.nextRetryAt = null;
    }
    return s;
  });
  let conversationId = state.antigravityConversationId || null;
  let lastStepIndex = state.lastExecution?.conversation_id === conversationId
    ? state.lastExecution?.last_step_index ?? -1 : -1;
  let attempt = 0;
  while (!await executionStopped(flow, runId, identity)) {
    const directory = attempt ? path.join(logDir, `network-retry-${String(attempt).padStart(2, '0')}`) : logDir;
    await fs.mkdir(directory, { recursive: true });
    const execution = await execute({ logDir: directory, conversationId, lastStepIndex,
      reconnecting: attempt > 0,
      onConnected: () => update((s) => {
        if (s.networkRetry.consecutiveRetries) {
          s.timeline.push({ at: new Date(now()).toISOString(), type: 'network_recovered', message: '收到当前请求的有效模型响应，连续重连计数清零' });
        }
        s.networkRetry.consecutiveRetries = 0;
        s.networkRetry.nextRetryAt = null;
        s.networkRetry.connectedAt = new Date(now()).toISOString();
        return s;
      }) });
    if (await executionStopped(flow, runId, identity)) return null;
    // 每次真实派发都单独记账、保留报告；最终runner不再重复累计。
    await fs.writeFile(path.join(directory, 'network-attempt.result.json'), JSON.stringify(execution, null, 2), { flag: 'wx' });
    state = await update((s) => {
      s.antigravityConversationId = execution.conversation_id || s.antigravityConversationId;
      s.lastExecution = execution;
      s.tokenUsage = accumulateUsage(s.tokenUsage, execution);
      recordTaskUsage(s, identity.taskId, execution);
      recordRoundUsage(s, execution);
      s.budget.unknownUsage = !(Number.isFinite(execution.usage?.total_tokens) && execution.usage.total_tokens >= 0) || s.budget.unknownUsage || false;
      if (execution.status === 'SUCCESS') s.networkRetry.consecutiveRetries = 0;
      return s;
    });
    // 成功的跨轮接续也可能返回会话累计用量，预算判定前先按原始事件核账。
    await reconcilePriorNetworkUsage(flow, runId, identity, logDir);
    state = await flow.getState(runId);
    const reason = budgetReason(state);
    if (reason) { await update((s) => blockBudget(s, reason)); return null; }
    if (!isRetryableInterruption(execution, !!state.networkRetry.connectedAt) || completedExecutionTimeout(state)
      || state.networkRetry.consecutiveRetries >= NETWORK_RETRY_LIMIT) return execution;
    // runAntigravity须先完成原生清理；未知执行器绝不自动重跑。
    if (state.executor || !state.lastExecutor?.cleanupConfirmedAt) return execution;
    // CLI结果包含会话累计错误与用量；断线后新会话只接续磁盘进度，避免旧EOF与Token重放。
    conversationId = null;
    lastStepIndex = -1;
    const retry = state.networkRetry.consecutiveRetries + 1;
    const deadline = now() + NETWORK_RETRY_DELAY_MS;
    await update((s) => {
      s.networkRetry.consecutiveRetries = retry;
      s.networkRetry.totalRetries += 1;
      const page = ensureRoundBudget(s);
      if (page) page.networkRetries += 1;
      s.networkRetry.nextRetryAt = deadline;
      s.networkRetry.lastError = execution.error;
      s.activity = `网络中断，30秒后自动重连（${retry}/${NETWORK_RETRY_LIMIT}）`;
      s.timeline.push({ at: new Date(now()).toISOString(), type: 'network_retry', message: s.activity });
      return s;
    });
    while (now() < deadline) {
      if (await executionStopped(flow, runId, identity)) return null;
      await wait(Math.min(500, deadline - now()));
    }
    if (await executionStopped(flow, runId, identity)) return null;
    state = await flow.getState(runId);
    if (state.executor) return null;
    const before = budgetReason(state, { beforeExecution: true });
    if (before) { await update((s) => blockBudget(s, before)); return null; }
    await verifyRepository(flow, state);
    await update((s) => { s.networkRetry.nextRetryAt = null; s.activity = `正在自动重连（${retry}/${NETWORK_RETRY_LIMIT}）`; return s; });
    attempt += 1;
  }
  return null;
}
