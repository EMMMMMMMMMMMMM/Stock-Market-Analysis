import fs from "node:fs/promises";
import path from "node:path";
import { activeTask } from "./node-history.mjs";

async function requireEvidence(flow, state, files) {
  const root = await fs.realpath(path.join(flow.runtimeDir, "runs", state.runId));
  for (const file of files) {
    if (!file || typeof file !== "string") throw new Error("待验收交接缺少复验证据。");
    const real = await fs.realpath(file).catch(() => null);
    const relative = real && path.relative(root, real);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || !(await fs.stat(real)).isFile()) throw new Error("待验收交接缺少复验证据或证据越界。");
  }
}

// 尚未创建请求的历史复验与整批复验只允许回到只读队列。
export async function pendingReviewHandoff(flow, state) {
  if (state.executor) throw new Error("执行器退出尚未确认，不能接手复验。");
  if (state.reviewRequest) {
    if (state.reviewRequest.taskId !== activeTask(state).id || state.reviewRequest.round !== state.round) {
      throw new Error("待验收交接的请求与当前节点不匹配。");
    }
    return false;
  }
  const task = activeTask(state);
  const receipt = state.nodeReceipts?.find((item) => item.taskId === task.id);
  const baseline = state.finalizing ? state.batchBaseline : state.recoveryBaseline;
  if (state.mode !== "conversation" || state.pendingAction !== "review" || !baseline
    || (!state.finalizing && (state.pendingRecheck !== task.id || !receipt
      || receipt.round !== state.round || receipt.lastRoundDir !== state.lastRoundDir
      || receipt.recoveryBaseline?.patchFile !== baseline.patchFile))) {
    throw new Error("待验收交接缺少实施证据，不能恢复只读复验。");
  }
  const receipts = state.finalizing ? state.tasks.map(({ id }) => state.nodeReceipts?.find((item) => item.taskId === id)) : [receipt];
  const files = [baseline.statusFile, baseline.patchFile];
  for (const item of receipts) {
    if (item?.lastExecution?.status !== "SUCCESS" || !item.lastRoundDir) throw new Error("待验收交接缺少实施证据。");
    files.push(item.reviewFile, path.join(item.lastRoundDir, "antigravity.result.json"));
  }
  await requireEvidence(flow, state, files);
  return true;
}

// 接收方仅能明确接纳同一仓库身份下已核查的精确代码指纹。
export function acceptHandoffRepository(state, input, checkpoint) {
  const acceptance = input.repositoryAcceptance;
  if (!acceptance || acceptance.confirm !== true || !input.claimRequestId || !input.receiverToken
    || !/^[a-f0-9]{64}$/.test(acceptance.expectedFingerprint || "")
    || typeof acceptance.authorizationSource !== "string" || acceptance.authorizationSource.trim().length < 5
    || acceptance.authorizationSource.length > 2000) {
    throw new Error("REPOSITORY_CHANGED：交接暂停后的工作区已变化，请核查后显式接纳。");
  }
  if (state.handoff.creationState !== "bound" || state.executor) throw new Error("交接尚未绑定或执行器退出未确认，不能接纳变化。");
  if (acceptance.expectedFingerprint !== checkpoint.fingerprint) throw new Error("REPOSITORY_CHANGED：接纳指纹已过期，请重新核查。");
  const at = new Date().toISOString();
  state.handoff.repositoryAcceptance = {
    at, claimRequestId: input.claimRequestId, beforeFingerprint: state.handoff.checkpoint.fingerprint,
    afterFingerprint: checkpoint.fingerprint, authorizationSource: acceptance.authorizationSource.trim()
  };
  state.handoff.checkpoint = checkpoint;
  if (state.repositoryBlock) {
    state.blockHistory ||= [];
    state.blockHistory.push({ at, reason: state.gateReason, activity: state.activity });
    delete state.repositoryBlock;
  }
  state.finalReviewPassed = false;
  state.timeline.push({ at, type: "handoff_repository_accepted", message: `接收方按明确授权接纳代码指纹${checkpoint.fingerprint}，保留原批次与预算` });
}
