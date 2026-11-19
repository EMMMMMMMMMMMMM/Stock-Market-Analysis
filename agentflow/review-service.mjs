import { continueAdvanceAfterPass } from './advance-request.mjs';
import { ensureRoundBudget, reviewRoundLimit } from './round-budget.mjs';
import path from "node:path";
import crypto from "node:crypto";
import { snapshotGit } from "./engine-support.mjs";
import { validateReview } from "./contracts.mjs";
import { renderRepairPlan } from "./repair-plan.mjs";
import fs from "node:fs/promises";
import { rotationReason, advanceNode, requireController } from "./progression.mjs";
import { prepareHandoff } from "./handoff-service.mjs";
import { activeTask, receipt, invalidateChanged, dispatch, refreshPassed } from "./node-history.mjs";
import { requireRepository } from "./repository-guard.mjs";
import { recordFailure, budgetReason, blockBudget } from "./budget.mjs";
import { sameExecution } from "./execution-identity.mjs";

export async function requestReview(flow, runId, { before, after, roundDir, recheck = false, identity }) {
  return flow.updateState(runId, async (state) => {
    if (identity && !sameExecution(state, identity)) return state;
    const task = activeTask(state);
    state.repository = await requireRepository(flow, state, { allowHeadChange: true, allowProgressUpdate: state.phase === "ANTIGRAVITY_EXECUTING" });
    await invalidateChanged(flow.projectRoot, state);
    state.reviewRequest = {
      requestId: crypto.randomUUID(), taskId: task.id, round: state.round,
      before, after, roundDir, recheck,
      executionFile: state.lastRoundDir ? path.join(state.lastRoundDir, "antigravity.result.json") : null
    };
    state.phase = "AWAITING_REVIEW";
    state.ownerPid = process.pid;
    state.gateReason = "DIALOGUE_REVIEW_REQUIRED";
    state.activity = `等待当前 Codex 对话独立验收 ${task.id}，请读取验收上下文并提交裁定`;
    const reason = rotationReason(state);
    if (reason) await prepareHandoff(flow, state, "review", reason);
    return state;
  });
}

export async function reviewContext(flow, runId, controllerToken) {
  const state = await flow.getState(runId);
  if (state?.phase !== "AWAITING_REVIEW" || !state.reviewRequest) throw new Error("当前没有等待对话验收的请求。");
  requireController(state, controllerToken);
  const request = state.reviewRequest;
  const current = await snapshotGit(flow.projectRoot, request.roundDir, `context-${crypto.randomUUID()}`, { baseHead: request.before?.head });
  const updated = await flow.updateState(runId, async (s) => {
    requireController(s, controllerToken);
    await requireRepository(flow, s);
    if (s.phase !== "AWAITING_REVIEW" || s.reviewRequest?.requestId !== request.requestId) {
      throw new Error("验收请求已变化，请重新读取上下文。");
    }
    if (s.reviewRequest.after.fingerprint !== current.fingerprint) {
      s.reviewRequest = { ...s.reviewRequest, requestId: crypto.randomUUID(), after: current };
    }
    return s;
  });
  if (updated.phase !== "AWAITING_REVIEW") throw new Error("验收请求已停止。");
  return {
    runId, mode: "conversation", planPath: updated.planPath,
    approvedPlanFile: updated.approvedPlanFile || null,
    planProgressChanged: !!updated.approvedPlanContractHash && (updated.verifiedPlanContractHash || updated.approvedPlanContractHash) !== updated.repository?.planContractHash,
    task: activeTask(updated),
    previousNodes: (updated.nodeReceipts || []).map(({ taskId, valid, reviewFile, version }) => ({ taskId, valid, reviewFile, version })),
    ...updated.reviewRequest,
    previousReview: updated.lastReview ? { verdict: updated.lastReview.verdict, summary: updated.lastReview.summary, issues: updated.lastReview.issues } : null,
    repairPlanFile: updated.lastRepairPlanFile || null,
    policy: updated.policy || null,
    instructions: "当前 Codex 独立只读验收：先读 AGENTS.md、PROJECT_MEMORY.md，按任务行为、改动路径和关键词联合路由读取命中模块；验收细则见 docs/规范/规范_工程开发与验收.md，流程控制见 docs/规范/规范_AgentFlow控制.md。核对清单的命中模块与已读章节／来源，无法判断先只读定位，关键记录缺失不猜测已遵守；测试前核查持久化／网络副作用。核对原计划相关章节、真实代码与调用链，按需运行必要测试；执行报告仅作线索。逐项给 PASS/FAIL/UNKNOWN 与证据，全部必须项通过且无阻塞才能PASS。涉及页面／组件展示时读取 docs/规范/规范_UI样式一致性.md、docs/记忆/记忆_用户偏好.md、app/src/styles/global.css、app/src/theme.ts 与现有参考页面；独立检查公共组件／样式复用、硬编码偏离，并实际查看同一视口参考截图，核对桌面／窄屏、加载／正常／失败重试及长文本／空数据的视觉一致性证据。仅保存截图、文案存在或控制台零报错不足以通过；已证实未经授权的偏离判FAIL，关键证据不足记UNKNOWN且不得PASS；只检查当前改动及其直接回归，纯后端记为不适用。FAIL的repairPlan须覆盖全部阻塞问题，包含文件／行号／函数、触发／成因／影响、具体步骤、正常／异常／边界验收及验证命令；建议放nonBlockingNotes。提交本requestId及领取后的controllerToken；PASS按本运行autoAdvance授权推进，否则停人工闸门。"
  };
}

export async function submitReview(flow, runId, requestId, input, controllerToken) {
  const state = await flow.getState(runId);
  if (state?.phase !== "AWAITING_REVIEW" || state.reviewRequest?.requestId !== requestId) {
    throw new Error("验收请求已失效或已提交。");
  }
  requireController(state, controllerToken);
  const task = activeTask(state);
  const review = validateReview(input, task, !!state.policy?.detailedFixes);
  let accepted = false;
  const updated = await flow.updateState(runId, async (s) => {
    requireController(s, controllerToken);
    const request = s.reviewRequest;
    if (s.phase !== "AWAITING_REVIEW" || request?.requestId !== requestId
      || request.taskId !== activeTask(s)?.id || request.round !== s.round) {
      throw new Error("验收请求已失效或已提交。");
    }
    await requireRepository(flow, s);
    // 取得状态锁后读取版本，拒绝等待锁期间产生的外部修改。
    const current = await snapshotGit(flow.projectRoot, request.roundDir, `submit-${crypto.randomUUID()}`, { baseHead: request.before?.head });
    if (request.after.fingerprint !== current.fingerprint) {
      throw new Error("工作区内容已变化，请重新读取验收上下文并核查变化后再提交。");
    }
    const reviewFile = path.join(request.roundDir, `dialogue-review-${requestId}.json`);
    if (review.verdict === "PASS" && s.approvedPlanContractHash && (s.verifiedPlanContractHash || s.approvedPlanContractHash) !== s.repository?.planContractHash && !review.planUpdateVerified) {
      throw new Error("实施更新了计划文档，请对照approvedPlanFile确认仅为进度／记录更新，PASS须提供planUpdateVerified证据；需求或验收标准变更不能沿用旧授权。");
    }
    await flow.writeRunJson(reviewFile, review);
    if (review.verdict === "FAIL" && review.repairPlan) {
      s.lastRepairPlanFile = path.join(request.roundDir, `repair-${requestId}.md`);
      await fs.writeFile(s.lastRepairPlanFile, renderRepairPlan(review, task, s.round), "utf8");
    }
    s.chatStats ||= { reviews: 0, failureStreak: 0 };
    s.chatStats.reviews += 1;
    s.chatStats.failureStreak = review.verdict === "FAIL" ? s.chatStats.failureStreak + 1 : 0;
    s.lastReview = review;
    s.reviewRequest = null;
    s.timeline.push({ at: new Date().toISOString(), type: "codex_review", message: `${review.verdict}: ${review.summary}` });
    if (review.verdict === "PASS") {
      s.verifiedPlanContractHash = s.repository?.planContractHash;
      s.phase = "WAITING_USER";
      s.gateReason = "NODE_PASSED";
      s.activity = `${task.id} 已通过当前 Codex 对话独立验收，等待用户决定`;
      s.acceptedVersion = { fingerprint: current.fingerprint, head: current.head, at: new Date().toISOString(), files: current.files };
      s.nodeReceipts ||= [];
      const previous = request.recheck ? s.nodeReceipts.find((item) => item.taskId === task.id) : null;
      s.nodeReceipts = s.nodeReceipts.filter((item) => item.taskId !== task.id);
      if (!s.finalizing) s.nodeReceipts.push(await receipt(flow.projectRoot, s, task, reviewFile, current, previous));
      else {
        s.finalReviewFile = reviewFile;
        await refreshPassed(flow.projectRoot, s, current, reviewFile);
      }
      s.completedTasks = s.nodeReceipts.filter((item) => item.valid).length;
      s.failureProgress = null;
      const resumedAdvance = await continueAdvanceAfterPass(flow, s, task);
      if (!resumedAdvance && s.policy?.autoAdvance) {
        advanceNode(s);
        const reason = rotationReason(s);
        if (s.phase === "QUEUED" && reason) await prepareHandoff(flow, s, s.pendingAction || "execute", reason);
      }
    } else {
      const interruptedAdvance = s.advanceRequest?.status === 'active';
      if (interruptedAdvance) {
        s.advanceRequest.resumeStatus = s.advanceRequest.status;
        s.advanceRequest.status = 'suspended';
      }
      for (const item of s.nodeReceipts || []) if (item.taskId === task.id) { item.valid = false; item.invalidation = { kind: 'review', verdict: review.verdict }; }
      await invalidateChanged(flow.projectRoot, s);
      if (review.verdict === "BLOCKED") {
        s.phase = "BLOCKED";
        s.gateReason = "CODEX_BLOCKED";
        s.activity = review.summary;
      } else {
        const stalled = recordFailure(s, review, current.fingerprint);
        s.round += 1;
        ensureRoundBudget(s);
        const limit = reviewRoundLimit(s, task.maxRounds || flow.config.maxReviewRounds);
        s.phase = s.round > limit ? "BLOCKED" : "QUEUED";
        s.pendingAction = "execute";
        s.gateReason = s.round > limit ? "MAX_REVIEW_ROUNDS" : "";
        s.activity = s.round > limit ? "达到自动整改上限，等待用户决定" : `Codex 未通过，自动进入第 ${s.round} 轮整改`;
        if (stalled && s.phase === "QUEUED") {
          s.failureProgress.snapshot = current;
          s.failureProgress.relevantFiles = review.repairPlan?.changes?.map((item) => item.file) || [];
          s.phase = "BLOCKED"; s.gateReason = "STALLED_FAILURES";
          s.activity = "相同代码与阻塞问题反复失败，停止自动返工，需先分析根因";
        }
        const budget = budgetReason(s);
        if (budget) blockBudget(s, budget);
        const reason = rotationReason(s);
        if (s.phase === "QUEUED" && reason && s.advanceRequest?.status !== "suspended") await prepareHandoff(flow, s, "execute", reason);
      }
    }
    if (review.verdict === 'FAIL' && s.advanceRequest?.status === 'suspended' && s.phase === 'QUEUED') {
      s.phase = 'BLOCKED'; s.gateReason = 'DEPENDENCY_REVIEW_FAILED';
      s.activity = `推进${s.advanceRequest.targetTaskId}暂停：${task.id}验收失败，保留原推进目标及整改证据`;
    }
    const committed = await snapshotGit(flow.projectRoot, request.roundDir, `commit-${crypto.randomUUID()}`);
    if (committed.fingerprint !== current.fingerprint) throw new Error("工作区内容已变化，裁定未提交，请重新验收。");
    accepted = true;
    if (s.phase === "QUEUED") s.ownerPid = process.pid;
    return s;
  });
  if (!accepted) throw new Error("验收请求已停止。");
  if (updated.phase === "QUEUED") dispatch(flow, runId);
  return flow.status(runId);
}
