// 仅记录执行器真实返回的用量；当前 Codex 对话和缺失字段不能当成零消耗。
export function accumulateUsage(previous, execution) {
  const raw = execution.usage;
  if (!raw || typeof raw !== "object") return previous || null;
  const fields = {
    inputTokens: "input_tokens", outputTokens: "output_tokens", thinkingTokens: "thinking_tokens",
    cacheReadTokens: "cache_read_tokens", totalTokens: "total_tokens"
  };
  const totals = { ...(previous || {}), reportedExecutions: (previous?.reportedExecutions || 0) + 1 };
  for (const [name, source] of Object.entries(fields)) {
    const value = raw[source];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) totals[name] = (totals[name] || 0) + value;
  }
  return totals;
}
