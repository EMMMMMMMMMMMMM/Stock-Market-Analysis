import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { snapshotGit } from './engine-support.mjs';
import { repositoryVersion } from './repository-guard.mjs';
import { protectedPlanText } from './plan-progress.mjs';
import { requireController } from './progression.mjs';

import { fileVersion, progressRecords } from './record-files.mjs';
const records = new Set(progressRecords);
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** 只有当前对话逐项核对并绑定精确版本的台账变化可更新回执文件基线。 */
export async function recordProgress(flow, runId, proof, token) {
  await flow.updateState(runId, async (state) => {
    requireController(state, token);
    if (state.phase !== 'WAITING_USER' || state.executor || !state.lastExecutor?.cleanupConfirmedAt) throw new Error('记录核对只能在确认退出的人工闸门执行。');
    if (!proof?.updates?.length || !proof.evidence?.trim()) throw new Error('缺少逐文件记录核查证据。');
    const current = await repositoryVersion(flow, state);
    if (['root', 'branch', 'head'].some((key) => current[key] !== state.repository?.[key])) throw new Error('记录核对不能接纳仓库、分支或HEAD变化。');
    const dir = path.dirname(flow.stateFile(runId));
    const snapshot = await snapshotGit(flow.projectRoot, dir, `records-${crypto.randomUUID()}`);
    if (snapshot.fingerprint !== proof.expectedFingerprint) throw new Error('记录证明版本已变化。');
    const names = new Set();
    for (const update of proof.updates) {
      const oldVersions = update.beforeVersions || [update.beforeVersion];
      if (names.has(update.file)) throw new Error('记录文件不能重复。');
      names.add(update.file);
      if (!records.has(update.file) && update.file !== state.planPath) throw new Error('此路径不是可核对的进度台账。');
      if ((await fs.lstat(path.join(flow.projectRoot, update.file))).isSymbolicLink()) throw new Error('记录核对不接受符号链接。');
      if (!update.evidence?.trim() || snapshot.files[update.file] !== update.afterVersion) throw new Error('记录文件版本或逐项证据不匹配。');
      const candidates = [state.acceptedVersion?.files?.[update.file], ...(state.nodeReceipts || []).map((item) => item.files?.[update.file])];
      if (!oldVersions.length || oldVersions.some((version) => version === undefined || !candidates.includes(version) || version === update.afterVersion)) throw new Error('记录旧版本不匹配或没有变化。');
    }
    // 计划始终核对不可变批准原文，不允许把需求／验收变化登记为日志。
    const approved = await fs.readFile(state.approvedPlanFile, 'utf8');
    const text = await fs.readFile(path.join(flow.projectRoot, state.planPath), 'utf8');
    if (hash(approved.replace(/\[[ xX]\]/g, '[ ]')) !== state.approvedPlanContractHash
      || protectedPlanText(approved) !== protectedPlanText(text)) throw new Error('批准原文或任务正文／验收条件发生变化。');
    if (state.repository.planHash !== current.planHash && !names.has(state.planPath)) throw new Error('计划变化必须单独提供记录证明。');
    for (const update of proof.updates) {
      for (const item of state.nodeReceipts || []) {
        if ((update.beforeVersions || [update.beforeVersion]).includes(item.files?.[update.file])) item.files[update.file] = update.afterVersion;
      }
    }
    // 仅恢复可证明由本次记录更新引起的失效；真实FAIL和旧版不明原因保持失效。
    for (const task of state.tasks) {
      const item = state.nodeReceipts?.find((entry) => entry.taskId === task.id);
      const reason = item?.invalidation;
      if (!item || item.valid || !reason || reason.kind === 'review') continue;
      if (reason.kind === 'files' && !reason.files.every((name) => names.has(name))) continue;
      if (task.dependsOn.some((id) => !state.nodeReceipts?.some((entry) => entry.taskId === id && entry.valid))) continue;
      let matching = true;
      for (const [name, expected] of Object.entries(item.files || {})) if (await fileVersion(flow.projectRoot, name) !== expected) matching = false;
      if (matching) { item.valid = true; delete item.invalidation; }
    }
    state.completedTasks = (state.nodeReceipts || []).filter((item) => item.valid).length;
    // 不改写业务裁定，也不掩盖同时发生的源码变化。
    const accepted = state.acceptedVersion;
    if (accepted?.files) {
      const expected = { ...accepted.files };
      for (const update of proof.updates) if (expected[update.file] === undefined || (update.beforeVersions || [update.beforeVersion]).includes(expected[update.file])) expected[update.file] = update.afterVersion;
      if (JSON.stringify(Object.entries(expected).sort()) === JSON.stringify(Object.entries(snapshot.files).sort())) {
        state.acceptedVersion = { ...accepted, files: snapshot.files, fingerprint: snapshot.fingerprint };
      }
    }
    const final = await snapshotGit(flow.projectRoot, dir, `records-commit-${crypto.randomUUID()}`);
    const finalRepository = await repositoryVersion(flow, state);
    if (final.fingerprint !== snapshot.fingerprint || finalRepository.planHash !== current.planHash
      || ['root', 'branch', 'head'].some((key) => current[key] !== finalRepository[key])) throw new Error('记录核查期间发生新变化。');
    state.repository = current;
    state.recordProgressReviews ||= [];
    state.recordProgressReviews.push({ ...proof, at: new Date().toISOString() });
    state.timeline.push({ at: new Date().toISOString(), type: 'record_progress_verified', message: proof.evidence });
    return state;
  });
  return flow.status(runId);
}
