import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { ensureRoundBudget, reviewRoundLimit, usesRoundBudget } from './round-budget.mjs';
import { requireController } from "./progression.mjs";
import { requireRepository } from "./repository-guard.mjs";
import { snapshotGit } from "./engine-support.mjs";
import { activeTask, dispatch } from "./node-history.mjs";
import { stopManaged } from "./execution-service.mjs";
import { budgetReason, blockBudget } from "./budget.mjs";
import { assertRepositoryAvailable } from "./repository-lease.mjs";
import { pendingReviewHandoff, acceptHandoffRepository } from "./handoff-review.mjs";

export async function prepareHandoff(flow, state, action, reason) {
  const count = (state.handoffCount || 0) + 1;
  if (count > state.policy.maxHandoffs) {
    state.phase = "BLOCKED";
    state.gateReason = "MAX_HANDOFFS";
    state.activity = "达到新对话交接上限，等待用户决定";
    return;
  }
  const handoffId = crypto.randomUUID();
  const claimToken = crypto.randomUUID();
  const dir = path.join(flow.runtimeDir, "runs", state.runId, "handoffs");
  await fs.mkdir(dir, { recursive: true });
  const packetFile = path.join(dir, `${handoffId}.json`);
  const task = activeTask(state);
  const checkpoint = await snapshotGit(flow.projectRoot, dir, `handoff-${handoffId}`);
  const packet = {
    runId: state.runId, handoffId, claimToken, projectRoot: flow.projectRoot,
    planPath: state.planPath, planHash: state.planHash,
    approvedPlanFile: state.approvedPlanFile || null,
    task, round: state.round, roundLimit: usesRoundBudget(state) ? null : state.roundLimit || task.maxRounds,
    action, reason, policy: state.policy,
    advanceRequest: state.advanceRequest || null,
    completedTasks: state.completedTasks,
    completed: (state.nodeReceipts || []).filter((item) => task.dependsOn.includes(item.taskId)).map(({ taskId, reviewFile }) => ({ taskId, reviewFile })),
    repairPlanFile: state.lastRepairPlanFile || null,
    executionFile: state.lastRoundDir ? path.join(state.lastRoundDir, "antigravity.result.json") : null,
    reviewRequest: state.reviewRequest || null,
    baseline: state.recoveryBaseline || null,
    authorization: state.authorization || null,
    userConstraints: state.policy.userConstraints || [],
    previousAttempts: state.failureProgress || null,
    repository: state.repository, checkpoint
  };
  await flow.writeRunJson(packetFile, packet);
  state.handoff = { handoffId, claimToken, packetFile, action, reason, creationState: "ready", checkpoint };
  state.phase = "HANDOFF_REQUIRED";
  state.gateReason = reason;
  state.activity = `需要全新项目对话接手 ${task.id} 第 ${state.round} 轮，请调用交接工具`;
}

function shortPrompt(state) {
  return [
    "接手已获用户授权的 AgentFlow 运行，使用当前项目的新对话上下文。",
    `项目：${state.handoff.packetFile}`,
    "- [ ] 准备：读取 AGENTS.md、PROJECT_MEMORY.md、docs/规范/规范_AgentFlow控制.md 和上方交接JSON；按当前节点行为、改动路径和关键词联合路由补读命中模块，记录已读章节／来源，缺失或冲突不实施依赖改动；只按当前节点原文定位必要材料。",
    "- [ ] 接手：先生成并保存claimRequestId与receiverToken两个UUID到项目.agentflow/claims/的本次领取文件，再调用agentflow_handoff(action=claim)，使用它们及交接文件内runId、handoffId、claimToken。应答丢失时用同一对UUID重试；不能重新生成。结果返回controllerToken，后续验收和控制均带该凭据。",
    "- [ ] 执行／验收：接手工具恢复当前节点。用agentflow_wait等待，AWAITING_REVIEW时独立只读验收，TFINAL须验全部前序与组合回归。FAIL提交完整repairPlan。HANDOFF_REQUIRED继续按协议创建新对话；不能重新start、重编译或重复实施已通过节点。新对话缺少AgentFlow工具时保留预约，如实报告恢复缺口。",
    "- [ ] 推进目标：若交接包含advanceRequest，保留其sourceTaskId与targetTaskId；历史依赖复验PASS由服务接续原目标，不重复要求用户授权、不重新实施历史PASS。只有抵达目标节点的PASS才沿原人工闸门。",
    "- [ ] 收尾：policy.autoAdvance=true 的批次通过后由服务自动推进；否则PASS停人工闸门。总轮次、停止和阻塞按服务状态处理。",
    "用户授权来源、阈值、当前状态和证据路径均在交接文件中；不需要读取旧对话全历史。"
  ].join("\n");
}

export async function handoffAction(flow, runId, input) {
  if (input.action === "claim") return claimHandoff(flow, runId, input);
  let output;
  await flow.updateState(runId, (state) => {
    if (input.action !== "bind") requireController(state, input.controllerToken);
    const handoff = state.handoff;
    if (!handoff || (input.handoffId && input.handoffId !== handoff.handoffId)) throw new Error("交接已失效。");
    if (input.action === "bind") {
      if (!input.threadId || !input.reservationId || !handoff.reservationId || input.reservationId !== handoff.reservationId) throw new Error("创建凭据或新对话编号不匹配。");
      if (handoff.threadId && handoff.threadId !== input.threadId) throw new Error("该交接已经登记其他对话，不能重复创建。");
      handoff.threadId = input.threadId;
      handoff.creationState = "bound";
      state.controllerThreadId = input.threadId;
    } else {
      if (state.phase !== "HANDOFF_REQUIRED") throw new Error("当前不需要交接。");
      if (input.action === "reserve") {
        if (handoff.creationState !== "ready") throw new Error("交接创建已被领取；结果不明时先检查已有对话，不能重复创建。");
        handoff.reservationId = crypto.randomUUID();
        handoff.creationState = "reserved";
      } else if (input.action === "creation_failed") {
        if (handoff.creationState !== "reserved" || input.reservationId !== handoff.reservationId || !input.error) {
          throw new Error("只能在确认创建失败后释放匹配的创建凭据。");
        }
        handoff.creationState = "ready";
        handoff.creationError = input.error;
      }
    }
    output = {
      runId, handoffId: handoff.handoffId, packetFile: handoff.packetFile,
      creationState: handoff.creationState, reservationId: handoff.reservationId || null,
      threadId: handoff.threadId || null, prompt: shortPrompt(state),
      instructions: "当前Codex先reserve，再通过桌面list_projects选择packet中projectRoot对应项目，create_thread创建本地项目新对话（不用fork，不新建worktree），只发送prompt。返回threadId后bind记录，调用wait_threads确认接手进度并展示新任务入口；旧对话随即结束控制。创建结果不明时查list_threads/read_thread匹配handoffId，确认失败才creation_failed，禁止盲目重复创建。没有桌面工具时停在HANDOFF_REQUIRED如实说明。"
    };
    return state;
  });
  if (!output) throw new Error("运行已停止，不能交接。");
  return output;
}

async function claimHandoff(flow, runId, input) {
  let token;
  let firstClaim = false;
  if (!!input.claimRequestId !== !!input.receiverToken) throw new Error("领取请求编号与接收方凭据必须一起提供。");
  const prior = await flow.getState(runId);
  if (input.claimRequestId && prior?.handoff?.claimRequestId === input.claimRequestId && prior.handoff.receiverToken === input.receiverToken
    && prior.handoff.handoffId === input.handoffId && prior.handoff.claimToken === input.claimToken && prior.phase === "ERROR" && prior.gateReason === "SERVICE_RESTARTED") {
    if (!await stopManaged(flow.projectRoot, `${runId}:${prior.executor?.kind || "agy"}`)) throw new Error("中断执行器尚未退出，请用同一领取请求重试。");
  }
  await assertRepositoryAvailable(flow.projectRoot, runId);
  const state = await flow.updateState(runId, async (s) => {
    const handoff = s.handoff;
    if (handoff?.claimedAt && handoff.handoffId === input.handoffId && handoff.claimToken === input.claimToken
      && input.claimRequestId && handoff.claimRequestId === input.claimRequestId && handoff.receiverToken === input.receiverToken
      && handoff.controllerEpoch === s.controllerEpoch && handoff.controllerToken === s.controllerToken) {
      token = s.controllerToken;
      if (s.phase === "ERROR" && s.gateReason === "SERVICE_RESTARTED") {
        await requireRepository(flow, s);
        const limit = activeTask(s).maxRounds;
        if (s.interruptedAction === "execute" && s.interruptedPhase !== "QUEUED") {
          s.round += 1;
          ensureRoundBudget(s);
          s.lastExecution = { status: "ERROR", response: "接手服务中断，保留部分改动与原基线，只恢复当前节点" };
        }
        const reason = budgetReason(s, { beforeExecution: s.interruptedAction === "execute" });
        if (reason) blockBudget(s, reason);
        else if (s.round > reviewRoundLimit(s, limit)) { s.phase = "BLOCKED"; s.gateReason = "MAX_REVIEW_ROUNDS"; }
        else {
          s.ownerPid = process.pid;
          s.dispatchEpoch = (s.dispatchEpoch || 0) + 1;
          s.pendingAction = s.interruptedAction || "execute";
          s.phase = "QUEUED";
          s.gateReason = "";
          firstClaim = true;
        }
      }
      return s;
    }
    if (s.phase !== "HANDOFF_REQUIRED" || !handoff || handoff.creationState === "ready" || handoff.claimedAt
      || handoff.handoffId !== input.handoffId || handoff.claimToken !== input.claimToken) {
      throw new Error("交接领取凭据已失效、已使用或运行已停止。");
    }
    await requireRepository(flow, s);
    const checkpoint = await snapshotGit(flow.projectRoot, path.dirname(handoff.packetFile), `claim-${crypto.randomUUID()}`);
    const pendingReview = handoff.action === "review" ? await pendingReviewHandoff(flow, s) : false;
    if (handoff.checkpoint && checkpoint.fingerprint !== handoff.checkpoint.fingerprint) {
      acceptHandoffRepository(s, input, checkpoint);
    }
    token = crypto.randomUUID();
    s.controllerToken = token;
    s.controllerThreadId = handoff.threadId || null;
    s.controllerEpoch = (s.controllerEpoch || 0) + 1;
    s.handoffCount = (s.handoffCount || 0) + 1;
    s.chatStats = { reviews: 0, failureStreak: 0 };
    s.antigravityConversationId = "";
    s.ownerPid = process.pid;
    s.dispatchEpoch = (s.dispatchEpoch || 0) + 1;
    handoff.claimRequestId = input.claimRequestId || null;
    handoff.receiverToken = input.receiverToken || null;
    handoff.controllerToken = token;
    handoff.controllerEpoch = s.controllerEpoch;
    handoff.claimedAt = new Date().toISOString();
    if (handoff.action === "review") {
      if (pendingReview) {
        s.phase = "QUEUED";
        s.pendingAction = "review";
        s.gateReason = "";
      } else {
        s.reviewRequest.requestId = crypto.randomUUID();
        s.phase = "AWAITING_REVIEW";
        s.gateReason = "DIALOGUE_REVIEW_REQUIRED";
      }
    } else {
      s.phase = "QUEUED";
      s.pendingAction = "execute";
      s.gateReason = "";
    }
    s.activity = "新对话已接手，恢复当前节点";
    s.timeline.push({ at: handoff.claimedAt, type: "chat_handoff", message: `第${s.controllerEpoch}代对话接手，节点与总轮次保留` });
    firstClaim = true;
    return s;
  });
  if (!token) throw new Error("运行已停止，不能领取交接。");
  if (firstClaim && state.phase === "QUEUED") dispatch(flow, runId);
  return { controllerToken: token, snapshot: await flow.status(runId) };
}
