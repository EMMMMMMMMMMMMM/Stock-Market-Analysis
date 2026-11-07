import { tokenBudget } from './task-token-budget.mjs';
import { currentRoundBudget, usesRoundBudget } from './round-budget.mjs';
import { continueMode } from "./recovery.mjs";
import { activeTask } from "./node-history.mjs";

function phaseAgent(phase) {
  if (phase === "ANTIGRAVITY_EXECUTING") return "Antigravity";
  if (["AWAITING_REVIEW", "CODEX_REVIEWING", "CODEX_RECHECKING"].includes(phase)) return "Codex";
  return null;
}

function allowedActions(state) {
  if (state.phase === "STOPPING") return ["stop", "details"];
  if (state.phase === "PAUSING") return ["recheck", "stop", "details"];
  if (state.phase === "HANDOFF_REQUIRED") return state.gateReason === "REPOSITORY_CHANGED" ? ["accept_changes", "details", "stop"] : ["handoff", "details", "stop"];
  if (state.phase === "WAITING_USER") return ["next", "recheck", "record_progress", "resume_next", "details", "stop"];
  if (state.phase === "BLOCKED" || state.phase === "ERROR") {
    if (state.gateReason === "REPOSITORY_CHANGED") return ["accept_changes", "details", "stop"];
    if (state.gateReason === "STALLED_FAILURES") return ["resolve_stalled", "details", "stop"];
    if (state.gateReason === 'MAX_TOKENS') return continueMode(state) ? ['continue_fix', 'details', 'stop'] : ['use_round_budget', 'update_token_limit', 'details', 'stop'];
    if (state.gateReason === 'MAX_REVIEW_ROUNDS' && !continueMode(state)) return ['extend_rounds', 'details', 'stop'];
    return continueMode(state) ? ["continue_fix", "details", "stop"] : ["details", "stop"];
  }
  if (["AWAITING_REVIEW","QUEUED","ANTIGRAVITY_EXECUTING","CODEX_REVIEWING","CODEX_RECHECKING"].includes(state.phase)) {
    return ["details", "stop"];
  }
  if (state.phase === "COMPLETED" && state.nodeReceipts?.length) return ["recheck", "details"];
  return ["details"];
}

export function publicState(state) {
  const total = state.tasks?.length || 0;
  const task = activeTask(state);
  return {
    runId: state.runId,
    ...(usesRoundBudget(state) ? { roundBudget: currentRoundBudget(state) || null } : {}),
    plan: { title: state.planTitle, path: state.planPath },
    phase: state.phase,
    agent: phaseAgent(state.phase),
    completedTasks: state.completedTasks || 0,
    totalTasks: total,
    currentTaskIndex: state.currentTaskIndex,
    currentTask: task ? { id: task.id, title: task.title } : null,
    mode: state.mode || "cli",
    reviewRequestId: state.reviewRequest?.requestId || null,
    tokenUsage: state.tokenUsage || null,
    advanceRequest: state.advanceRequest || null,
    budget: state.budget || null,
    tokenBudget: tokenBudget(state),
    networkRetry: state.networkRetry ? {
      consecutiveRetries: state.networkRetry.consecutiveRetries,
      totalRetries: state.networkRetry.totalRetries,
      nextRetryAt: state.networkRetry.nextRetryAt,
      connectedAt: state.networkRetry.connectedAt || null
    } : null,
    roundLimit: usesRoundBudget(state) ? null : state.roundLimit || task?.maxRounds || null,
    acceptedVersion: state.acceptedVersion || null,
    finalReviewPassed: !!state.finalReviewPassed,
    policy: state.policy || null,
    controllerEpoch: state.controllerEpoch || 0,
    controllerThreadId: state.controllerThreadId || null,
    handoff: state.phase === "HANDOFF_REQUIRED" ? { id: state.handoff.handoffId, creationState: state.handoff.creationState } : null,
    round: state.round,
    activity: brief(state.activity),
    gateReason: state.gateReason || "",
    allowedActions: allowedActions(state),
    lastReview: state.lastReview ? { verdict: state.lastReview.verdict, summary: brief(state.lastReview.summary) } : null,
    updatedAt: state.updatedAt
  };
}

export function brief(value = "") {
  value ||= "";
  return value.length > 500 ? `${value.slice(0, 500)}…（完整记录按需读取）` : value;
}
