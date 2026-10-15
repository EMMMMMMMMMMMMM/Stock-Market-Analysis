// 对话动作与执行入口共用恢复条件，避免界面可选动作和实际校验不一致。
export function continueMode(state) {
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
  if (["LEGACY_EXECUTOR_UNVERIFIED", "MAX_HANDOFFS", "MAX_EXECUTIONS", "MAX_TOKENS", "MAX_DURATION", "STALLED_FAILURES"].includes(state.gateReason)) return null;
  if (state.mode === "conversation" && state.gateReason === "CODEX_BLOCKED" && state.lastExecution?.status === "SUCCESS") return "retry_review";
  if (state.gateReason === "ANTIGRAVITY_NOT_SUCCESS") return "retry_execution";
  if (state.lastReview?.verdict === "FAIL") return "continue_fix";
  return null;
}
