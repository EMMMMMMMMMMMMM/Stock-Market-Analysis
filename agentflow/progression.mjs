import { ensureRoundBudget } from './round-budget.mjs';

export function requireController(state, token) {
  if (state.controllerToken && state.controllerToken !== token) throw new Error("控制凭据已失效，请由接手的新对话继续；旧对话不能重复控制。");
}

export function rotationReason(state) {
  const policy = state.policy;
  if (!policy?.rotateChats) return null;
  if ((state.chatStats?.failureStreak || 0) >= policy.rotateAfterFailures) return "REPEATED_FAILURE";
  if ((state.chatStats?.reviews || 0) >= policy.maxReviewsPerChat) return "REVIEW_COUNT_LIMIT";
  return null;
}

// 仅在已有 PASS 之后调用，轮换不会清零整个运行的已完成节点。
export function advanceNode(state) {
  if (state.finalizing) {
    state.finalizing = false;
    state.finalReviewPassed = true;
    for (const item of state.nodeReceipts || []) item.valid = true;
  }
  state.currentTaskIndex += 1;
  while (state.currentTaskIndex < state.tasks.length && state.nodeReceipts?.some((item) => item.taskId === state.tasks[state.currentTaskIndex].id && item.valid)) state.currentTaskIndex += 1;
  if (state.currentTaskIndex >= state.tasks.length) {
    if (state.mode === "conversation" && state.policy?.finalReview && state.tasks.length > 1 && !state.finalReviewPassed) {
      state.currentTaskIndex = state.tasks.length - 1;
      state.finalizing = true;
      state.round = 1;
      state.roundLimit = state.policy?.maxRounds || 3;
      state.phase = "QUEUED";
      state.pendingAction = "review";
      state.pendingRecheck = null;
      state.lastReview = null;
      state.lastExecution = null;
      state.lastRoundDir = "";
      state.lastRepairPlanFile = null;
      state.reviewRequest = null;
      state.antigravityConversationId = "";
      state.recoveryBaseline = state.batchBaseline;
      ensureRoundBudget(state);
      state.activity = "全部节点实施结束，等待整批组合回归验收";
      return;
    }
    state.completedTasks = state.tasks.length;
    state.phase = "COMPLETED";
    state.gateReason = "";
    state.activity = "本次运行节点完成";
    return;
  }
  state.ownerPid = process.pid;
  state.round = 1;
  state.phase = "QUEUED";
  state.pendingAction = "execute";
  state.pendingRecheck = null;
  state.gateReason = "";
  state.activity = "下一节点已进入队列";
  state.lastExecution = null;
  state.lastReview = null;
  state.lastRoundDir = "";
  state.lastRepairPlanFile = null;
  state.recoveryBaseline = null;
  state.antigravityConversationId = "";
  state.reviewRequest = null;
  const paused = state.pausedNodes?.[state.tasks[state.currentTaskIndex].id];
  if (paused) {
    delete state.pausedNodes[state.tasks[state.currentTaskIndex].id];
    state.recoveryBaseline = paused.recoveryBaseline;
    state.lastExecution = paused.lastExecution || { status: "ERROR", response: "上轮因历史节点复验暂停，保留已有改动" };
    const networkPause = paused.lastExecution?.status === 'ERROR'
      && state.networkRetry?.identity?.taskId === state.tasks[state.currentTaskIndex].id
      && state.networkRetry.identity.round === paused.round && state.networkRetry.totalRetries > 0;
    // 网络恢复维护只增加物理尝试目录，不消耗逻辑返工轮次；常规复验沿用原轮次规则。
    state.round = paused.round + (networkPause ? 0 : 1);
  }
  state.roundLimit = null;
  ensureRoundBudget(state);
  if (state.chatStats) state.chatStats.failureStreak = 0;
}
