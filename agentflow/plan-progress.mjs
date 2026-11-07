import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { repositoryVersion } from "./repository-guard.mjs";
import { requireController } from "./progression.mjs";
import { restoreInterruptedProgress } from './interrupted-progress.mjs';

const START = "<!-- agentflow:progress:start -->";
const END = "<!-- agentflow:progress:end -->";
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const normalize = (text) => text.replace(/\[[ xX]\]/g, "[ ]");

/** 仅允许文末一个显式记录区；不按标题猜测需求或验收章节是不是日志。 */
export function protectedPlanText(text) {
  const lines = text.split(/\r?\n/);
  let start = -1;
  let end = -1;
  let fence = null;
  for (const [index, line] of lines.entries()) {
    if (line === START || line === END) {
      if (fence) throw new Error("进度记录标记不能位于代码示例内。");
      if (line === START) {
        if (start !== -1 || end !== -1) throw new Error("进度记录标记重复或顺序错误。");
        start = index;
      } else {
        if (start === -1 || end !== -1) throw new Error("进度记录标记重复或顺序错误。");
        end = index;
      }
    }
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    if (!fence) fence = { character: match[1][0], length: match[1].length };
    else if (match[1][0] === fence.character && match[1].length >= fence.length && !match[2].trim()) fence = null;
  }
  if ((start === -1) !== (end === -1)) throw new Error("进度记录标记未闭合。");
  if (end !== -1 && lines.slice(end + 1).some((line) => line.trim())) {
    throw new Error("进度记录区必须位于文末，标记后不能追加正文。");
  }
  return normalize((start === -1 ? text : lines.slice(0, start).join("\n")).trimEnd());
}

async function restoreGate(flow, state) {
  const prior = state.repositoryBlock;
  const request = state.reviewRequest;
  const taskId = state.tasks?.[state.currentTaskIndex]?.id;
  // 前序人工闸门残留不能覆盖当前节点已有的正式验收请求；严格绑定同轮退出与磁盘成功证据。
  if (prior?.phase === 'WAITING_USER' && prior.gateReason === 'NODE_PASSED' && request) {
    if (!(request.taskId === taskId && request.round === state.round
    && request.roundDir === state.lastRoundDir && state.lastExecution?.status === 'SUCCESS'
    && state.lastExecutor?.identity?.taskId === taskId
    && state.lastExecutor.identity.round === state.round
    && request.executionFile === path.join(request.roundDir, 'antigravity.result.json'))) {
      throw new Error('当前节点验收身份或成功证据不匹配，保留版本阻塞。');
    }
    const result = JSON.parse(await fs.readFile(request.executionFile, 'utf8'));
    if (result.status !== 'SUCCESS') throw new Error('当前节点磁盘实施证据未成功，不能恢复验收。');
    state.phase = 'AWAITING_REVIEW';
    state.gateReason = 'DIALOGUE_REVIEW_REQUIRED';
    state.pendingAction = 'review';
    state.activity = '已核对当前节点成功实施与退出证据，恢复原对话验收请求';
    delete state.repositoryBlock;
    return;
  }
  if (prior && ["BLOCKED", "ERROR", "WAITING_USER", "AWAITING_REVIEW"].includes(prior.phase)
    && prior.gateReason !== "REPOSITORY_CHANGED") {
    Object.assign(state, prior);
    delete state.repositoryBlock;
    return;
  }
  if (!prior && await restoreInterruptedProgress(flow, state)) return;
  // 兼容本次旧版本已覆盖原阻塞的情形，必须有原生退出证明及明确的实施失败证据。
  if (!prior && state.protocolVersion === "1.4.0" && state.lastExecutor?.cleanupConfirmedAt
    && state.lastExecution?.status === "ERROR" && !state.lastReview && !state.reviewRequest
    && state.interruptedAction === "execute") {
    state.phase = "BLOCKED";
    state.gateReason = "ANTIGRAVITY_NOT_SUCCESS";
    state.activity = "已核对进度记录，原实施中断仍保留，可按原预算恢复当前节点";
    return;
  }
  throw new Error("原控制状态无法安全恢复，保留版本阻塞；不得猜测原执行或验收阶段。");
}

/** 只核对进度记录，不接纳分支／提交变化，也不启动模型或生成通过裁定。 */
export async function acceptPlanProgress(flow, runId, proof, controllerToken) {
  await flow.updateState(runId, async (state) => {
    requireController(state, controllerToken);
    const pausedReview = state.phase === 'PAUSING' && state.pendingRecheck
      && state.pausedNodes?.[state.tasks?.[state.currentTaskIndex]?.id]
      && state.nodeReceipts?.some((item) => item.taskId === state.pendingRecheck && item.valid);
    if (!pausedReview && (!["ERROR", "BLOCKED"].includes(state.phase) || state.gateReason !== "REPOSITORY_CHANGED")) {
      throw new Error("进度核查仅用于已确认执行器退出的版本阻塞。");
    }
    if (state.executor || !state.lastExecutor?.cleanupConfirmedAt) throw new Error("执行器退出尚未确认，不能恢复进度记录。");
    const current = await repositoryVersion(flow, state);
    const previous = state.repository;
    if (!previous || ["root", "branch", "head"].some((key) => previous[key] !== current[key])) {
      throw new Error("进度核查不能接纳仓库路径、分支或HEAD变化，须用户核查真实版本差异。");
    }
    if (!proof || !/^[a-f0-9]{64}$/.test(proof.beforeHash || "") || !/^[a-f0-9]{64}$/.test(proof.afterHash || "")
      || proof.beforeHash !== previous.planHash || proof.afterHash !== current.planHash
      || typeof proof.evidence !== "string" || proof.evidence.trim().length < 20 || proof.evidence.length > 4000) {
      throw new Error("进度核查证明缺失或版本已变化，请重新对照批准原文核查当前文件。");
    }
    if (!state.approvedPlanFile || !state.approvedPlanContractHash) throw new Error("缺少不可变批准原文，不能核查计划进度。");
    const approved = await fs.readFile(state.approvedPlanFile, "utf8");
    if (hash(normalize(approved)) !== state.approvedPlanContractHash) throw new Error("批准原文完整性校验失败。");
    const text = await fs.readFile(path.join(current.root, state.planPath), "utf8");
    if (hash(text) !== current.planHash) throw new Error("核查期间计划已变化，请重新核查。");
    if (protectedPlanText(approved) !== protectedPlanText(text)) throw new Error("任务正文或验收条件已变化，不能按进度记录接纳。");
    if (!pausedReview) await restoreGate(flow, state);
    const finalVersion = await repositoryVersion(flow, state);
    if (["root", "head", "branch", "planHash"].some((key) => current[key] !== finalVersion[key])) {
      throw new Error("核查期间仓库或计划已变化，进度证明未接纳。");
    }
    state.repository = current;
    state.planProgressReviews ||= [];
    state.planProgressReviews.push({ ...proof, at: new Date().toISOString() });
    state.timeline.push({ at: new Date().toISOString(), type: "plan_progress_verified", message: proof.evidence });
    return state;
  });
  return flow.status(runId);
}
