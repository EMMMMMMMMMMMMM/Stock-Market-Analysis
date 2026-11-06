import crypto from "node:crypto";
import { tokenBudget } from './task-token-budget.mjs';
import { timeLimitScope } from './execution-time.mjs';
import { budgetExecutions, ensureRoundBudget } from './round-budget.mjs';

export function budgetReason(s, { beforeExecution = false } = {}) {
  if (timeLimitScope(s) === 'batch' && s.budgetDeadline && Date.now() >= s.budgetDeadline) return "MAX_DURATION";
  if (beforeExecution && s.policy?.maxExecutions && budgetExecutions(s) >= s.policy.maxExecutions) return "MAX_EXECUTIONS";
  if (s.policy?.maxTotalTokens && tokenBudget(s).usedTokens >= s.policy.maxTotalTokens) return "MAX_TOKENS";
  return null;
}
export function blockBudget(s, reason) {
  s.phase = "BLOCKED";
  s.gateReason = reason;
  s.activity = "达到当前预算上限，停止自动实施；缺失的模型用量仍显示未知";
  return s;
}
export function recordFailure(s, review, fingerprint) {
  const page = ensureRoundBudget(s);
  if (page) page.failures += 1;
  const issues = review.issues.map(({ criterionId, title, requiredAction }) => ({ criterionId, title, requiredAction }));
  const signature = crypto.createHash("sha256").update(JSON.stringify([s.finalizing ? "TFINAL" : s.tasks[s.currentTaskIndex].id, fingerprint, issues])).digest("hex");
  const count = s.failureProgress?.signature === signature ? s.failureProgress.count + 1 : 1;
  s.failureProgress = { signature, count };
  return count >= (s.policy?.maxStalledFailures || 3);
}
