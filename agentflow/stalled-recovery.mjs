import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { snapshotGit } from "./engine-support.mjs";
import { budgetReason } from "./budget.mjs";
import { requireController } from "./progression.mjs";
import { requireRepository } from "./repository-guard.mjs";
import { assertRepositoryAvailable } from "./repository-lease.mjs";

function validateRemediation(value) {
  if (!value || typeof value.summary !== "string" || value.summary.trim().length < 10
    || !Array.isArray(value.steps) || !value.steps.length
    || value.steps.some((step) => typeof step !== "string" || step.trim().length < 5)
    || typeof value.verification !== "string" || value.verification.trim().length < 5) {
    throw new Error("无进展恢复须提交具体根因、整改步骤和验证方法。");
  }
  return { summary: value.summary.trim(), steps: value.steps.map((step) => step.trim()), verification: value.verification.trim() };
}

export async function resolveStalled(flow, runId, controllerToken, remediationInput) {
  const remediation = validateRemediation(remediationInput);
  await assertRepositoryAvailable(flow.projectRoot, runId);
  const queued = await flow.updateState(runId, async (s) => {
    requireController(s, controllerToken);
    if (s.phase !== "BLOCKED" || s.gateReason !== "STALLED_FAILURES") throw new Error("只有无进展阻塞可使用此恢复入口。");
    if (s.executor) throw new Error("旧执行器退出尚未确认，不能恢复。");
    await requireRepository(flow, s);
    const budget = budgetReason(s, { beforeExecution: true });
    if (budget) throw new Error(`总预算已耗尽：${budget}`);
    const previous = s.failureProgress?.snapshot;
    const relevant = s.failureProgress?.relevantFiles || [];
    if (!previous || !relevant.length) throw new Error("缺少原失败快照或整改文件，须重新分析阻塞原因。");
    const current = await snapshotGit(flow.projectRoot, path.dirname(flow.stateFile(runId)), `stalled-${crypto.randomUUID()}`, { persist: false });
    const changed = relevant.filter((file) => previous.files?.[file] !== current.files?.[file]);
    if (!changed.length) throw new Error("阻塞问题涉及的文件没有实际变化，不能重复派发相同返工。");
    const file = path.join(path.dirname(flow.stateFile(runId)), `stalled-remediation-${crypto.randomUUID()}.md`);
    await fs.writeFile(file, ["# 无进展阻塞后的整改", "", `根因：${remediation.summary}`, "", "## 实现", "",
      ...remediation.steps.map((step) => `- [ ] ${step}`), "", "## 验证", "", `- [ ] ${remediation.verification}`, ""].join("\n"));
    s.blockHistory ||= [];
    s.blockHistory.push({ at: new Date().toISOString(), reason: "STALLED_FAILURES", activity: s.activity,
      failureProgress: s.failureProgress, changedFiles: changed, remediationFile: file });
    s.lastRepairPlanFile = file;
    s.phase = "QUEUED";
    s.gateReason = "";
    s.activity = `已核查相关文件变化和整改策略，排队执行第 ${s.round} 轮`;
    s.roundLimit = Math.max(s.roundLimit || 0, s.round);
    s.dispatchEpoch = (s.dispatchEpoch || 0) + 1;
    s.ownerPid = process.pid;
    s.pendingAction = "execute";
    s.timeline.push({ at: new Date().toISOString(), type: "stalled_remediation", message: `相关文件：${changed.join("、")}；整改：${remediation.summary}` });
    return s;
  });
  return queued;
}
