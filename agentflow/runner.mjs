import fs from "node:fs/promises";
import path from "node:path";
import { reviewTask, runAntigravity, stopAgent } from "./agents.mjs";
import { implementationPrompt, snapshotGit } from "./engine-support.mjs";

async function stopped(flow, runId) {
  return (await flow.getState(runId))?.phase === "STOPPED";
}

export async function executeRun(flow, runId, extraRounds = 0) {
  let state = await flow.getState(runId);
  const task = state.tasks[state.currentTaskIndex];
  if (!task) return;
  const maxRounds = Math.max(
    task.maxRounds || flow.config.maxReviewRounds,
    state.round + extraRounds
  );

  while (state.round <= maxRounds) {
    if (await stopped(flow, runId)) return;
    const roundDir = path.join(
      flow.runtimeDir, "runs", runId, task.id,
      `round-${String(state.round).padStart(2, "0")}`
    );
    await fs.mkdir(roundDir, { recursive: true });
    await flow.updateState(runId, (s) => {
      s.phase = "ANTIGRAVITY_EXECUTING";
      s.gateReason = "";
      s.activity = s.lastReview?.verdict === "FAIL"
        ? `Antigravity 正在整改 ${task.id}，Round ${s.round}`
        : `Antigravity 正在执行 ${task.id}，Round ${s.round}`;
      s.lastRoundDir = roundDir;
      return s;
    });

    const before = await snapshotGit(flow.projectRoot, roundDir, "before");
    if (await stopped(flow, runId)) return;
    state = await flow.getState(runId);
    const prompt = implementationPrompt({
      planPath: state.planPath,
      task,
      round: state.round,
      feedback: state.lastReview?.verdict === "FAIL" ? state.lastReview : null
    });
    await fs.writeFile(path.join(roundDir, "antigravity.prompt.txt"), prompt, "utf8");

    const execution = await runAntigravity({
      cwd: flow.projectRoot,
      runId,
      prompt,
      conversationId: state.antigravityConversationId || null,
      logDir: roundDir,
      autoApprove: !!flow.config.antigravityAutoApprove,
      onProgress: (msg) => flow.progress(runId, msg)
    });
    if (await stopped(flow, runId)) return;
    await flow.writeRunJson(path.join(roundDir, "antigravity.result.json"), execution);
    await flow.updateState(runId, (s) => {
      s.antigravityConversationId = execution.conversation_id || s.antigravityConversationId;
      s.lastExecution = execution;
      return s;
    });

    if (execution.status !== "SUCCESS") {
      await flow.updateState(runId, (s) => {
        s.phase = "BLOCKED";
        s.gateReason = "ANTIGRAVITY_NOT_SUCCESS";
        s.activity = execution.error || execution.response || `Antigravity status=${execution.status}`;
        return s;
      });
      return;
    }

    const after = await snapshotGit(flow.projectRoot, roundDir, "after");
    if (await stopped(flow, runId)) return;
    await flow.updateState(runId, (s) => {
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
      before,
      after,
      outputFile: path.join(roundDir, "codex-review.json")
    });
    if (await stopped(flow, runId)) return;
    await flow.updateState(runId, (s) => {
      s.lastReview = review;
      s.timeline.push({ at: new Date().toISOString(), type: "codex_review", message: `${review.verdict}: ${review.summary}` });
      return s;
    });

    if (review.verdict === "PASS") {
      await flow.updateState(runId, (s) => {
        s.phase = "WAITING_USER";
        s.gateReason = "NODE_PASSED";
        s.activity = `${task.id} 已通过 Codex 验收，等待是否继续下一节点`;
        s.completedTasks = Math.max(s.completedTasks, s.currentTaskIndex + 1);
        return s;
      });
      return;
    }
    if (review.verdict === "BLOCKED") {
      await flow.updateState(runId, (s) => {
        s.phase = "BLOCKED";
        s.gateReason = "CODEX_BLOCKED";
        s.activity = review.summary;
        return s;
      });
      return;
    }
    state = await flow.updateState(runId, (s) => {
      s.round += 1;
      s.phase = "QUEUED";
      s.activity = `Codex 未通过，自动进入 Round ${s.round} 整改`;
      return s;
    });
  }

  if (await stopped(flow, runId)) return;
  await flow.updateState(runId, (s) => {
    s.phase = "BLOCKED";
    s.gateReason = "MAX_REVIEW_ROUNDS";
    s.activity = "达到自动返工上限，可选择继续整改或停止";
    return s;
  });
}

export async function controlRun(flow, runId, action) {
  const state = await flow.getState(runId);
  if (!state) throw new Error("Unknown run.");

  if (action === "stop") {
    await flow.updateState(runId, (s) => {
      s.phase = "STOPPED";
      s.gateReason = "USER_STOPPED";
      s.activity = "已停止";
      return s;
    });
    await Promise.allSettled([stopAgent(`${runId}:agy`), stopAgent(`${runId}:codex`)]);
    return flow.status(runId);
  }

  if (action === "next") {
    if (state.phase !== "WAITING_USER" || state.lastReview?.verdict !== "PASS") {
      throw new Error("NEXT 只允许在当前节点 PASS 后执行。");
    }
    const nextIndex = state.currentTaskIndex + 1;
    if (nextIndex >= state.tasks.length) {
      await flow.updateState(runId, (s) => {
        s.currentTaskIndex = s.tasks.length;
        s.completedTasks = s.tasks.length;
        s.phase = "COMPLETED";
        s.activity = "全部节点完成";
        s.gateReason = "";
        return s;
      });
      return flow.status(runId);
    }
    await flow.updateState(runId, (s) => {
      s.currentTaskIndex = nextIndex;
      s.round = 1;
      s.phase = "QUEUED";
      s.activity = "下一节点已进入队列";
      s.gateReason = "";
      s.lastExecution = null;
      s.lastReview = null;
      s.lastRoundDir = "";
      return s;
    });
    flow.launch(runId, () => flow.execute(runId));
    return flow.status(runId);
  }

  if (action === "continue_fix") {
    if (state.phase !== "BLOCKED" || state.lastReview?.verdict !== "FAIL") {
      throw new Error("CONTINUE_FIX 仅用于验收失败且自动循环已停止的节点。");
    }
    await flow.updateState(runId, (s) => {
      s.phase = "QUEUED";
      s.activity = "继续整改已进入队列";
      s.gateReason = "";
      return s;
    });
    flow.launch(runId, () => flow.execute(runId, 3));
    return flow.status(runId);
  }

  if (action === "recheck") {
    if (state.phase !== "WAITING_USER" || state.lastReview?.verdict !== "PASS") {
      throw new Error("RECHECK 只允许在已通过节点执行。");
    }
    flow.launch(runId, () => flow.recheck(runId));
    return flow.status(runId);
  }

  throw new Error(`Unknown action: ${action}`);
}

export async function recheckRun(flow, runId) {
  const state = await flow.getState(runId);
  const task = state.tasks[state.currentTaskIndex];
  const dir = state.lastRoundDir;
  if (!task || !dir) throw new Error("没有可重新验收的完成轮次。");

  await flow.updateState(runId, (s) => {
    s.phase = "CODEX_RECHECKING";
    s.activity = `Codex 正在重新验收 ${task.id}`;
    return s;
  });

  const current = await snapshotGit(flow.projectRoot, dir, `recheck-${Date.now()}`);
  const review = await reviewTask({
    cwd: flow.projectRoot,
    runId,
    planPath: state.planPath,
    task,
    executionResponse: state.lastExecution?.response,
    before: {
      statusFile: path.join(dir, "before.status.txt"),
      patchFile: path.join(dir, "before.patch")
    },
    after: current,
    outputFile: path.join(dir, `codex-recheck-${Date.now()}.json`),
    recheck: true
  });
  if ((await flow.getState(runId)).phase === "STOPPED") return;

  await flow.updateState(runId, (s) => {
    s.lastReview = review;
    if (review.verdict === "PASS") {
      s.phase = "WAITING_USER";
      s.gateReason = "NODE_PASSED";
      s.activity = `${task.id} 重新验收通过`;
    } else {
      s.phase = "BLOCKED";
      s.gateReason = review.verdict === "FAIL" ? "RECHECK_FAILED" : "CODEX_BLOCKED";
      s.activity = review.summary;
      s.completedTasks = Math.min(s.completedTasks, s.currentTaskIndex);
      if (review.verdict === "FAIL") s.round += 1;
    }
    return s;
  });
}
