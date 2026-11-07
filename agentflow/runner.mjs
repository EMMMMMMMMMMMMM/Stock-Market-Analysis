import { nextRun, resumeNext } from './advance-request.mjs';
import { ensureRoundBudget, usesRoundBudget, reviewRoundLimit } from './round-budget.mjs';
import { useRoundBudget } from './round-budget-update.mjs';
import { recordProgress } from './record-progress.mjs';
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { reviewTask, runAntigravity, stopAgent } from "./agents.mjs";
import { implementationPrompt, snapshotGit } from "./engine-support.mjs";
import { continueMode } from "./recovery.mjs";
import { requestReview } from "./review-service.mjs";
import { runWithNetworkRetry } from './network-retry.mjs';
import { reconcilePriorNetworkUsage } from './network-usage.mjs';
import { advanceNode, rotationReason, requireController } from "./progression.mjs";
import { prepareHandoff } from "./handoff-service.mjs";
import { activeTask, restoreNode, dispatch, invalidateChanged } from "./node-history.mjs";
import { requireRepository, repositoryVersion } from "./repository-guard.mjs";
import { stopManaged } from "./execution-service.mjs";
import { acknowledgeNativeExit } from "./native-scope.mjs";
import { budgetReason, blockBudget } from "./budget.mjs";
import { executionIdentity, executionStopped as stopped, updateExecution as activeUpdate } from "./execution-identity.mjs";
import { assertRepositoryAvailable } from "./repository-lease.mjs";
import { reserveAttempt, attemptDirectory } from "./node-attempts.mjs";
import { resolveStalled } from "./stalled-recovery.mjs";
import { acceptPlanProgress } from "./plan-progress.mjs";
import { extendRunBudget } from "./budget-extension.mjs";
import { extendRunRounds } from './round-extension.mjs';
import { useTaskTokenLimit } from './task-token-budget.mjs';
import { updateHandoffLimit } from './handoff-limit-update.mjs';
import { updateRunTokenLimit } from './token-limit-update.mjs';
import { useExecutionTimeLimit } from './time-policy-update.mjs';
import { completedExecutionTimeout } from './execution-time.mjs';

export async function executeRun(flow, runId, extraRounds = 0) {
  let state = await flow.getState(runId);
  let identity = executionIdentity(state);
  const task = activeTask(state);
  if (!task) return;
  let claimed = false;
  state = await activeUpdate(flow, runId, identity, (s) => {
    if (s.phase !== "QUEUED") return s;
    ensureRoundBudget(s);
    const reason = budgetReason(s, { beforeExecution: true });
    if (reason) return blockBudget(s, reason);
    s.phase = "ANTIGRAVITY_EXECUTING";
    s.ownerPid = process.pid;
    claimed = true;
    return s;
  });
  if (!claimed) return;
  await requireRepository(flow, state);
  const baseLimit = reviewRoundLimit(state, task.maxRounds || flow.config.maxReviewRounds);
  const maxRounds = extraRounds ? Math.max(baseLimit, state.round + extraRounds) : baseLimit;
  await activeUpdate(flow, runId, identity, (s) => { s.roundLimit = usesRoundBudget(s) ? null : maxRounds; return s; });

  while (state.round <= maxRounds) {
    if (await stopped(flow, runId, identity)) return;
    state = await activeUpdate(flow, runId, identity, (s) => reserveAttempt(flow, runId, s, task.id));
    state = await activeUpdate(flow, runId, executionIdentity(state), (s) => { ensureRoundBudget(s); return s; });
    identity = executionIdentity(state);
    if (state.round > maxRounds) break;
    const roundDir = attemptDirectory(flow, runId, state, task.id);
    await fs.mkdir(roundDir, { recursive: true });
    await activeUpdate(flow, runId, identity, (s) => {
      s.phase = "ANTIGRAVITY_EXECUTING";
      s.gateReason = "";
      s.activity = s.lastReview?.verdict === "FAIL"
        ? `Antigravity 正在整改 ${task.id}，Round ${s.round}`
        : `Antigravity 正在执行 ${task.id}，Round ${s.round}`;
      s.lastRoundDir = roundDir;
      return s;
    });

    const before = await snapshotGit(flow.projectRoot, roundDir, "before");
    await activeUpdate(flow, runId, identity, (s) => { s.recoveryBaseline ||= before; s.batchBaseline ||= before; return s; });
    if (await stopped(flow, runId, identity)) return;
    state = await flow.getState(runId);
    const prompt = implementationPrompt({
      planPath: state.planPath,
      task,
      round: state.round,
      continuing: !!state.antigravityConversationId,
      repairPlanFile: state.lastRepairPlanFile,
      feedback: state.lastReview?.verdict === "FAIL" ? state.lastReview : null,
      userConstraints: state.policy?.userConstraints || []
    }) + (state.lastExecution && state.lastExecution.status !== "SUCCESS"
      ? `\n\n上轮执行中断，工作区已有部分改动。请保留并核对这些改动，仅完成当前节点，重新核实测试与浏览器证据；上轮报告不是独立验收结论。\n上轮未验收报告（仅供核查，不替代原方案）：\n${(state.lastExecution.response || "无报告").slice(0, 8000)}`
      : "");
    await fs.writeFile(path.join(roundDir, "antigravity.prompt.txt"), prompt, "utf8");

    const execution = await runWithNetworkRetry({ flow, runId, identity, logDir: roundDir,
      execute: ({ logDir, conversationId, lastStepIndex, reconnecting, onConnected }) => runAntigravity({
      cwd: flow.projectRoot,
      runId,
      prompt: reconnecting ? `${prompt}\n\n网络中断后自动重连：保留已有代码、报告和已执行操作，先核对工作区，只完成当前节点尚未完成部分；不得重复已有副作用。` : prompt,
      conversationId,
      logDir, lastStepIndex, onConnected,
      autoApprove: !!flow.config.antigravityAutoApprove,
      printTimeout: state.policy?.timeLimitScope === 'execution' ? '0' : '30m',
      identity,
      onProgress: (msg) => flow.progress(runId, msg, identity)
    }) });
    if (!execution) return;
    if (await stopped(flow, runId, identity)) return;
    await fs.writeFile(path.join(roundDir, "antigravity.result.json"), JSON.stringify(execution, null, 2), { flag: "wx" });
    const reason = budgetReason(await flow.getState(runId));
    if (reason) { await activeUpdate(flow, runId, identity, (s) => blockBudget(s, reason)); return; }

    const timeout = completedExecutionTimeout(await flow.getState(runId));
    if (execution.status !== "SUCCESS" || timeout) {
      await activeUpdate(flow, runId, identity, (s) => {
        s.phase = "BLOCKED";
        s.gateReason = timeout || "ANTIGRAVITY_NOT_SUCCESS";
        s.activity = timeout ? '本次节点执行超过独立时限，执行器已清理；重试将重新计时'
          : execution.error || execution.response || `Antigravity status=${execution.status}`;
        return s;
      });
      return;
    }

    const after = await snapshotGit(flow.projectRoot, roundDir, "after", { baseHead: state.recoveryBaseline?.head });
    if (await stopped(flow, runId, identity)) return;
    if (state.mode === "conversation") {
      if (await stopped(flow, runId, identity)) return;
      await requestReview(flow, runId, { before: state.recoveryBaseline || before, after, roundDir, identity });
      return;
    }
    await activeUpdate(flow, runId, identity, (s) => {
      s.phase = "CODEX_REVIEWING";
      s.activity = `Codex 正在验收 ${task.id}`;
      return s;
    });

    const review = await reviewTask({
      cwd: flow.projectRoot,
      runId,
      planPath: state.planPath,
      task,
      executionResponse: execution.response,
      before: state.recoveryBaseline || before,
      after,
      outputFile: path.join(roundDir, "codex-review.json"),
      identity
    });
    if (await stopped(flow, runId, identity)) return;
    await activeUpdate(flow, runId, identity, (s) => {
      s.lastReview = review;
      s.timeline.push({ at: new Date().toISOString(), type: "codex_review", message: `${review.verdict}: ${review.summary}` });
      return s;
    });

    if (review.verdict === "PASS") {
      await activeUpdate(flow, runId, identity, (s) => {
        s.phase = "WAITING_USER";
        s.gateReason = "NODE_PASSED";
        s.activity = `${task.id} 已通过 Codex 验收，等待是否继续下一节点`;
        s.completedTasks = Math.max(s.completedTasks, s.currentTaskIndex + 1);
        return s;
      });
      return;
    }
    if (review.verdict === "BLOCKED") {
      await activeUpdate(flow, runId, identity, (s) => {
        s.phase = "BLOCKED";
        s.gateReason = "CODEX_BLOCKED";
        s.activity = review.summary;
        return s;
      });
      return;
    }
    state = await activeUpdate(flow, runId, identity, (s) => {
      s.round += 1;
      ensureRoundBudget(s);
      s.phase = "QUEUED";
      s.activity = `Codex 未通过，自动进入 Round ${s.round} 整改`;
      return s;
    });
    identity = executionIdentity(state);
  }

  if (await stopped(flow, runId, identity)) return;
  await activeUpdate(flow, runId, identity, (s) => {
    s.phase = "BLOCKED";
    s.gateReason = "MAX_REVIEW_ROUNDS";
    s.activity = "达到自动返工上限，可选择继续整改或停止";
    return s;
  });
}

export async function controlRun(flow, runId, action, controllerToken, options = {}) {
  let state = await flow.getState(runId);
  if (!state) throw new Error("Unknown run.");
  if (action === 'use_round_budget') return useRoundBudget(flow, runId, options.roundBudgetUpdate, controllerToken);
  if (action === 'record_progress') return recordProgress(flow, runId, options.recordUpdate, controllerToken);
  if (action === 'resume_next') return resumeNext(flow, runId, options.advanceRestore, controllerToken);
  if (action === "extend_budget") return extendRunBudget(flow, runId, options.budgetExtension, controllerToken);
  if (action === 'use_task_token_limit') return useTaskTokenLimit(flow, runId, options.tokenScopeUpdate, controllerToken);
  if (action === 'extend_rounds') return extendRunRounds(flow, runId, options.roundExtension, controllerToken);
  if (action === 'update_handoff_limit') return updateHandoffLimit(flow, runId, options.handoffLimitUpdate, controllerToken);
  if (action === 'update_token_limit') return updateRunTokenLimit(flow, runId, options.tokenLimitUpdate, controllerToken);
  if (action === "use_execution_timeout") return useExecutionTimeLimit(flow, runId, options.timePolicyUpdate, controllerToken);

  if (action === "stop") {
    const unknownLegacy = state.stopNeedsLegacyConfirmation || (!state.protocolVersion && ["ANTIGRAVITY_EXECUTING", "CODEX_REVIEWING", "CODEX_RECHECKING"].includes(state.phase));
    if (unknownLegacy && !options.confirmLegacyExit) {
      await flow.updateState(runId, (s) => { s.phase = "STOPPING"; s.stopNeedsLegacyConfirmation = true; s.activity = "旧执行器身份未知，尚不能确认停止；需核实退出后再显式确认"; return s; });
      return flow.status(runId);
    }
    if (unknownLegacy) requireController(state, controllerToken);
    await flow.updateState(runId, (s) => {
      s.phase = "STOPPING";
      s.gateReason = "USER_STOPPED";
      s.stopRequested = true;
      if (s.advanceRequest) s.advanceRequest.status = "cancelled";
      delete s.cleanupIntent;
      s.activity = "正在确认执行器及其子进程退出";
      return s;
    });
    if (options.confirmNativeExit && state.executor?.scope) await acknowledgeNativeExit(state.executor);
    const confirmed = await stopAgent(`${runId}:${state.executor?.kind || "agy"}`, flow.projectRoot);
    if (confirmed) await flow.updateState(runId, (s) => { s.phase = "STOPPED"; s.stopNeedsLegacyConfirmation = false; s.activity = "已停止，执行器退出已确认"; return s; });
    return flow.status(runId);
  }

  if (action === 'next') return nextRun(flow, runId, controllerToken);

  if (action === "continue_fix") {
    requireController(state, controllerToken);
    if (state.gateReason === 'MAX_TOKENS' && !state.executor && state.lastExecutor?.cleanupConfirmedAt) {
      await requireRepository(flow, state);
      const priorCorrections = state.networkUsageCorrections?.length || 0;
      await reconcilePriorNetworkUsage(flow, runId, executionIdentity(state), state.lastRoundDir);
      state = await flow.updateState(runId, async (s) => {
        const proofFile = path.join(s.lastRoundDir, 'network-attempt.result.json');
        const verified = s.networkUsageCorrections?.some(item => item.proof?.some(proof => proof.file === proofFile
          && proof.lastStepIndex === s.lastExecution?.last_step_index
          && JSON.stringify(proof.usage) === JSON.stringify(s.lastExecution?.usage)));
        if (((s.networkUsageCorrections?.length || 0) > priorCorrections || verified) && !budgetReason(s)) {
          if (s.lastExecution?.status === 'SUCCESS') {
            // 预算检查早于最终报告落盘时，只复制已核验成功原始回执，不重做实施。
            const reportFile = path.join(s.lastRoundDir, 'antigravity.result.json');
            const text = JSON.stringify(s.lastExecution, null, 2);
            try { await fs.writeFile(reportFile, text, { flag: 'wx' }); }
            catch (error) {
              if (error.code !== 'EEXIST' || JSON.stringify(JSON.parse(await fs.readFile(reportFile, 'utf8'))) !== JSON.stringify(s.lastExecution)) throw new Error('成功实施报告不一致，拒绝恢复');
            }
          }
          s.gateReason = s.lastExecution?.status === 'SUCCESS' ? 'CUMULATIVE_USAGE_RECONCILED' : 'ANTIGRAVITY_NOT_SUCCESS';
          s.networkProgressRecovery = { identity: executionIdentity(s) };
          s.activity = '原始逐步用量确认重复加账，保留审计后恢复网络中断闸门';
        }
        return s;
      });
    }
    if (state.executor && !await stopManaged(flow.projectRoot, `${runId}:${state.executor.kind}`)) throw new Error("遗留执行器尚未退出，不能恢复。");
    await assertRepositoryAvailable(flow.projectRoot, runId);
    let mode;
    const queued = await flow.updateState(runId, async (s) => {
      requireController(s, controllerToken);
      // 在状态写入锁内再次校验，阻止连续点击重复启动恢复任务。
      mode = continueMode(s);
      if (!mode) throw new Error("CONTINUE_FIX 仅用于当前节点执行中断或验收失败后的恢复。");
      await requireRepository(flow, s);
      const budget = usesRoundBudget(s) && ['retry_execution', 'retry_review'].includes(mode) ? null : budgetReason(s);
      if (budget) throw new Error(`总预算已耗尽：${budget}`);
      if (s.advanceRequest?.status === 'suspended') s.advanceRequest.status = s.advanceRequest.resumeStatus;
      const reason = s.gateReason;
      if (s.networkProgressRecovery) {
        s.antigravityConversationId = '';
        delete s.networkProgressRecovery;
      }
      if (reason === 'TOKEN_LIMIT_UPDATED') delete s.tokenLimitResumeMode;
      if (reason === 'MAX_REVIEW_ROUNDS' && s.pendingRoundExtension) {
        const receipt = s.roundExtensions[s.pendingRoundExtension.index];
        receipt.resumedAt = new Date().toISOString();
        delete s.pendingRoundExtension;
      }
      if (mode === "retry_execution") {
        // 独立验收沿用中断前的基线，纳入中断前已经写入的改动。
        if (!s.recoveryBaseline && s.lastRoundDir) {
          s.recoveryBaseline = {
            statusFile: path.join(s.lastRoundDir, "before.status.txt"),
            patchFile: path.join(s.lastRoundDir, "before.patch")
          };
        }
        if (!(reason === "SERVICE_RESTARTED" && s.interruptedPhase === "QUEUED")) s.round += 1;
        ensureRoundBudget(s);
        // 中断会话可能累积旧错误，重试用新会话并通过提示保留待核查报告。
        s.antigravityConversationId = "";
      }
      s.phase = "QUEUED";
      s.ownerPid = process.pid;
      s.dispatchEpoch = (s.dispatchEpoch || 0) + 1;
      s.pendingAction = mode === "retry_review" ? "review" : "execute";
      s.activity = mode === "retry_execution" ? "当前节点执行中断重试已进入队列"
        : mode === "retry_review" ? "当前节点独立验收重试已进入队列" : "继续整改已进入队列";
      s.gateReason = "";
      s.failedPhase = "";
      s.timeline.push({ at: new Date().toISOString(), type: "user_resume", message: `${reason}：恢复当前节点，第 ${s.round} 轮` });
      return s;
    });
    if (queued.phase === "STOPPED") throw new Error("已停止的运行不能恢复。");
    flow.launch(runId, () => mode === "retry_review" ? flow.recheck(runId) : flow.execute(runId, mode === "continue_fix" ? 3 : 0));
    return flow.status(runId);
  }

  if (action === "recheck") {
    requireController(state, controllerToken);
    await assertRepositoryAvailable(flow.projectRoot, runId);
    if (state.mode !== "conversation" && (state.phase !== "WAITING_USER" || state.lastReview?.verdict !== "PASS")) throw new Error("RECHECK只允许在CLI已通过节点执行。");
    const target = options.taskId || state.tasks[state.currentTaskIndex]?.id || state.nodeReceipts?.at(-1)?.taskId;
    if (state.mode === "conversation" && !state.nodeReceipts?.some((item) => item.taskId === target)) throw new Error("没有该已通过节点的验收记录。");
    const busy = ["QUEUED", "ANTIGRAVITY_EXECUTING", "AWAITING_REVIEW"].includes(state.phase);
    if (busy && state.pendingAction === "review" && state.pendingRecheck === target) throw new Error("该节点复验已在进行，不能重复派发。");
    if (busy) {
      await flow.updateState(runId, (s) => {
        requireController(s, controllerToken);
        if (!["QUEUED", "ANTIGRAVITY_EXECUTING", "AWAITING_REVIEW"].includes(s.phase)) throw new Error("运行状态已变化，请重试。");
        const current = activeTask(s);
        s.pausedNodes ||= {};
        s.pendingRecheck = target;
        s.pausedNodes[current.id] = { round: s.round, epoch: (s.dispatchEpoch || 0) + 1,
          recoveryBaseline: s.recoveryBaseline, lastExecution: s.lastExecution };
        s.phase = "PAUSING"; s.dispatchEpoch = (s.dispatchEpoch || 0) + 1; return s;
      });
      if (!await stopManaged(flow.projectRoot, `${runId}:${state.executor?.kind || "agy"}`)) throw new Error("执行器未退出，保留暂停状态。");
    }
    const queued = await flow.updateState(runId, async (s) => {
      requireController(s, controllerToken);
      if (!["WAITING_USER", "COMPLETED", "PAUSING"].includes(s.phase) || (s.mode !== "conversation" && s.lastReview?.verdict !== "PASS")) {
        throw new Error("RECHECK 只允许在已通过节点执行。");
      }
      await requireRepository(flow, s);
      if (s.advanceRequest?.status === 'arrived' && target !== s.advanceRequest.targetTaskId) s.advanceRequest.status = 'active';
      if (s.mode === "conversation") restoreNode(s, target);
      s.finalReviewPassed = false;
      s.phase = "QUEUED";
      s.pendingAction = "review";
      s.pendingRecheck = target;
      s.reviewRequest = null;
      s.dispatchEpoch = (s.dispatchEpoch || 0) + 1;
      s.ownerPid = process.pid;
      return s;
    });
    if (queued.phase === "STOPPED") throw new Error("已停止的运行不能重新验收。");
    dispatch(flow, runId);
    return flow.status(runId);
  }

  if (action === "accept_changes") {
    if (options.planUpdateVerified) return acceptPlanProgress(flow, runId, options.planUpdateVerified, controllerToken);
    requireController(state, controllerToken);
    if (!options.confirmChanges) throw new Error("接纳仓库变化需要用户明确确认并提供confirmChanges。");
    if (state.executor) throw new Error("执行器退出尚未确认，请先暂停再接纳变化。");
    await flow.updateState(runId, async (s) => {
      requireController(s, controllerToken);
      if (!["ERROR", "HANDOFF_REQUIRED", "BLOCKED"].includes(s.phase) || s.gateReason !== "REPOSITORY_CHANGED") {
        throw new Error("只有仓库漂移阻塞可以接纳变化；其他阻塞须按原原因处理。");
      }
      const current = await repositoryVersion(flow, s);
      if (s.repository?.planContractHash !== current.planContractHash) throw new Error("原计划内容已变化，须重新解析并确认，不能沿用旧节点。");
      const currentSnapshot = await snapshotGit(flow.projectRoot, path.dirname(flow.stateFile(runId)), `accept-${Date.now()}`, { persist: false });
      const priorFingerprint = s.handoff?.checkpoint?.fingerprint || s.acceptedVersion?.fingerprint;
      if (s.repository?.root === current.root && s.repository?.branch === current.branch
        && s.repository?.head === current.head && s.repository?.planHash === current.planHash
        && (!priorFingerprint || priorFingerprint === currentSnapshot.fingerprint)) {
        throw new Error("仓库没有需要接纳的变化。");
      }
      s.blockHistory ||= [];
      s.blockHistory.push({ at: new Date().toISOString(), reason: s.gateReason, activity: s.activity });
      s.repository = current;
      await invalidateChanged(flow.projectRoot, s);
      s.finalReviewPassed = false;
      if (s.phase === "HANDOFF_REQUIRED") s.handoff.checkpoint = await snapshotGit(flow.projectRoot, path.dirname(s.handoff.packetFile), `accepted-${Date.now()}`);
      else { s.phase = "ERROR"; s.gateReason = "SERVICE_RESTARTED"; s.interruptedAction = s.reviewRequest ? "review" : s.interruptedAction || "execute"; }
      s.timeline.push({ at: new Date().toISOString(), type: "accepted_changes", message: "用户显式接纳仓库变化，相关历史裁定重新核查" });
      return s;
    });
    return flow.status(runId);
  }

  if (action === "resolve_stalled") {
    await resolveStalled(flow, runId, controllerToken, options.remediation);
    dispatch(flow, runId);
    return flow.status(runId);
  }

  throw new Error(`Unknown action: ${action}`);
}

export async function recheckRun(flow, runId) {
  const state = await flow.getState(runId);
  const identity = executionIdentity(state);
  const task = activeTask(state);
  const dir = state.finalizing ? path.join(flow.runtimeDir, "runs", runId, "batch-review") : state.lastRoundDir;
  if (!task || !dir) throw new Error("没有可重新验收的完成轮次。");
  await requireRepository(flow, state);

  await activeUpdate(flow, runId, identity, (s) => {
    s.phase = "CODEX_RECHECKING";
    s.activity = `Codex 正在重新验收 ${task.id}`;
    return s;
  });

  const current = await snapshotGit(flow.projectRoot, dir, `recheck-${crypto.randomUUID()}`, { baseHead: (state.finalizing ? state.batchBaseline : state.recoveryBaseline)?.head });
  if (await stopped(flow, runId, identity)) return;
  if (state.mode === "conversation") {
    await requestReview(flow, runId, {
      identity, before: (state.finalizing ? state.batchBaseline : state.recoveryBaseline) || {
        statusFile: path.join(dir, "before.status.txt"), patchFile: path.join(dir, "before.patch")
      }, after: current, roundDir: dir, recheck: true
    });
    return;
  }
  const review = await reviewTask({
    cwd: flow.projectRoot,
    runId,
    planPath: state.planPath,
    task,
    executionResponse: state.lastExecution?.response,
    before: (state.finalizing ? state.batchBaseline : state.recoveryBaseline) || {
      statusFile: path.join(dir, "before.status.txt"),
      patchFile: path.join(dir, "before.patch")
    },
    after: current,
    outputFile: path.join(dir, `codex-recheck-${crypto.randomUUID()}.json`),
    recheck: true, identity
  });
  if (await stopped(flow, runId, identity)) return;

  await activeUpdate(flow, runId, identity, (s) => {
    s.lastReview = review;
    if (review.verdict === "PASS") {
      s.phase = "WAITING_USER";
      s.gateReason = "NODE_PASSED";
      s.completedTasks = Math.max(s.completedTasks, s.currentTaskIndex + 1);
      s.activity = `${task.id} 重新验收通过`;
    } else {
      s.phase = "BLOCKED";
      s.gateReason = review.verdict === "FAIL" ? "RECHECK_FAILED" : "CODEX_BLOCKED";
      s.activity = review.summary;
      s.completedTasks = Math.min(s.completedTasks, s.currentTaskIndex);
      if (review.verdict === "FAIL") { s.round += 1; ensureRoundBudget(s); }
    }
    return s;
  });
}
