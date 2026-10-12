// 对话动作与执行入口共用恢复条件，避免界面可选动作和实际校验不一致。
export function continueMode(state) {
  if (state?.phase === "ERROR" && state.gateReason === "SERVICE_RESTARTED") {
    return state.interruptedAction === "review" ? "retry_review" : "retry_execution";
  }
  if (!state?.tasks?.[state.currentTaskIndex]) return null;
  // 兼容旧服务将执行方启动失败记为通用错误的既有运行，其他错误不得盲目重试。
  if (state.phase === "ERROR" && state.gateReason === "UNEXPECTED_ERROR"
    && /^Antigravity exited with code \d+$/.test(state.activity || "")) return "retry_execution";
  if (state.phase !== "BLOCKED") return null;
  if (["LEGACY_EXECUTOR_UNVERIFIED", "MAX_HANDOFFS", "MAX_EXECUTIONS", "MAX_TOKENS", "MAX_DURATION", "STALLED_FAILURES"].includes(state.gateReason)) return null;
  if (state.mode === "conversation" && state.gateReason === "CODEX_BLOCKED" && state.lastExecution?.status === "SUCCESS") return "retry_review";
  if (state.gateReason === "ANTIGRAVITY_NOT_SUCCESS") return "retry_execution";
  if (state.lastReview?.verdict === "FAIL") return "continue_fix";
  return null;
}
