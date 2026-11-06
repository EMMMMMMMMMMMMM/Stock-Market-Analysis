import { sameExecution } from './execution-identity.mjs';
import { usesRoundBudget } from './round-budget.mjs';

// 对话动作与执行入口共用恢复条件，避免界面可选动作和实际校验不一致。
export function continueMode(state) {
  if (state?.phase === 'BLOCKED' && usesRoundBudget(state)
    && ['MAX_TOKENS', 'MAX_EXECUTIONS', 'MAX_REVIEW_ROUNDS', 'ROUND_BUDGET_UPDATED'].includes(state.gateReason)
    && !state.executor && state.lastExecutor?.cleanupConfirmedAt) {
    if (state.lastReview?.verdict === 'FAIL' && state.pendingAction === 'execute'
      && state.lastExecutor.identity?.round < state.round) return 'retry_preflight';
    return state.lastExecution?.status === 'SUCCESS' ? 'retry_review' : 'retry_execution';
  }
  if (state?.phase === 'BLOCKED' && state.gateReason === 'CUMULATIVE_USAGE_RECONCILED'
    && !state.executor && state.lastExecutor?.cleanupConfirmedAt
    && state.lastExecution?.status === 'SUCCESS' && state.lastRoundDir
    && sameExecution(state, state.networkProgressRecovery?.identity)) return 'retry_review';
  // 人工闸门接纳提交后只复验已有成果，不能把历史成功节点再次派发实施。
  if (state?.phase === 'ERROR' && state.gateReason === 'SERVICE_RESTARTED'
    && state.repositoryBlock?.phase === 'WAITING_USER'
    && state.repositoryBlock?.gateReason === 'NODE_PASSED'
    && state.lastReview?.verdict === 'PASS' && state.lastExecution?.status === 'SUCCESS'
    && state.lastRoundDir && !state.executor && state.lastExecutor?.cleanupConfirmedAt
    && state.nodeReceipts?.some(item => item.taskId === state.tasks?.[state.currentTaskIndex]?.id)) return 'retry_review';
  if (state?.phase === 'BLOCKED' && state.gateReason === 'ANTIGRAVITY_NOT_SUCCESS'
    && !state.executor && state.lastExecutor?.cleanupConfirmedAt
    && state.lastExecution?.status === 'ERROR'
    && sameExecution(state, state.networkProgressRecovery?.identity)) return 'retry_preflight';
  if (state?.phase === 'BLOCKED' && state.gateReason === 'TOKEN_LIMIT_UPDATED'
    && !state.executor && state.lastExecutor?.cleanupConfirmedAt
    && ['retry_review', 'retry_execution', 'retry_preflight', 'continue_fix'].includes(state.tokenLimitResumeMode)) {
    return state.tokenLimitResumeMode;
  }
  // 兼容首次登记执行器前被沙箱拒绝的本机身份探测；有本轮许可或未知身份时不放行。
  if (state?.phase === 'ERROR' && state.gateReason === 'UNEXPECTED_ERROR'
    && state.failedPhase === 'ANTIGRAVITY_EXECUTING' && !state.executor
    && state.lastExecutor?.cleanupConfirmedAt
    && (state.lastExecutor.identity?.round < state.round
      || (state.lastExecutor.identity?.round === state.round && state.lastExecutor.unstarted === true
        && !state.lastExecutor.modelPermitIssuedAt))
    && String(state.activity).startsWith('原生查询进程退出：')
    && String(state.activity).includes('系统启动身份探测失败')) return 'retry_preflight';
  if (state?.phase === 'BLOCKED' && state.gateReason === 'MAX_REVIEW_ROUNDS'
    && state.pendingRoundExtension?.taskId === (state.finalizing ? 'TFINAL' : state.tasks?.[state.currentTaskIndex]?.id)
    && state.pendingRoundExtension.round === state.round && state.round <= state.roundLimit) return 'retry_preflight';
  if (state?.phase === "BLOCKED" && state.gateReason === "PROJECT_ACCESS_DENIED"
    && !state.executor && state.lastExecutor?.cleanupConfirmedAt && state.lastExecutor.accessResult?.ok === false) {
    if (["CODEX_REVIEWING", "CODEX_RECHECKING"].includes(state.failedPhase)
      && state.lastExecution?.status === "SUCCESS" && state.lastRoundDir) return "retry_review";
    if (state.failedPhase === "ANTIGRAVITY_EXECUTING") return "retry_preflight";
    return null;
  }
  if (state?.phase === "ERROR" && state.gateReason === "SERVICE_RESTARTED" && state.interruptedAction) {
    return state.interruptedAction === "review" ? "retry_review" : "retry_execution";
  }
  if (!state?.tasks?.[state.currentTaskIndex]) return null;
  // 兼容旧服务将执行方启动失败记为通用错误的既有运行，其他错误不得盲目重试。
  if (state.phase === "ERROR" && state.gateReason === "UNEXPECTED_ERROR"
    && /^Antigravity exited with code \d+$/.test(state.activity || "")) return "retry_execution";
  // Codex 验收进程异常时保留已成功的实施轮，只重试该轮的独立验收。
  if (state.phase === "ERROR" && state.gateReason === "UNEXPECTED_ERROR"
    && state.lastExecution?.status === "SUCCESS" && state.lastRoundDir
    && (["CODEX_REVIEWING", "CODEX_RECHECKING"].includes(state.failedPhase)
      || (!state.failedPhase && /^Codex failed:\n/.test(state.activity || "")))) return "retry_review";
  // 服务在独立验收阶段重启时，已成功的实施轮同样只需重试验收。
  if (state.phase === "ERROR" && state.gateReason === "SERVICE_RESTARTED"
    && state.lastExecution?.status === "SUCCESS" && state.lastRoundDir
    && (!state.failedPhase || ["CODEX_REVIEWING", "CODEX_RECHECKING"].includes(state.failedPhase))) return "retry_review";
  if (state.phase === "BLOCKED" && state.gateReason === "CODEX_BLOCKED"
    && state.lastReview?.verdict === "BLOCKED"
    && state.lastExecution?.status === "SUCCESS" && state.lastRoundDir) return "retry_review";
  if (state.phase !== "BLOCKED") return null;
  if (state.gateReason === 'EXECUTION_TIME_POLICY_UPDATED' && state.policy?.timeLimitScope === 'execution'
    && !state.budgetDeadline && !state.executor && state.lastExecutor?.cleanupConfirmedAt) {
    if (state.lastExecution?.status === 'SUCCESS' && state.lastRoundDir) return 'retry_review';
    return state.lastExecution?.status === 'ERROR' ? 'retry_execution' : 'retry_preflight';
  }
  if (["LEGACY_EXECUTOR_UNVERIFIED", "MAX_HANDOFFS", "MAX_EXECUTIONS", "MAX_TOKENS", "MAX_DURATION", "STALLED_FAILURES"].includes(state.gateReason)) return null;
  if (state.mode === "conversation" && state.gateReason === "CODEX_BLOCKED" && state.lastExecution?.status === "SUCCESS") return "retry_review";
  if (["ANTIGRAVITY_NOT_SUCCESS", "EXECUTION_TIMEOUT"].includes(state.gateReason)) return "retry_execution";
  if (state.lastReview?.verdict === "FAIL") return "continue_fix";
  return null;
}
