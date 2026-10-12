import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { createReadStream } from "node:fs";

export function activeTask(s) {
  if (!s.finalizing) return s.tasks[s.currentTaskIndex];
  return { id: "TFINAL", title: "整批组合回归验收", objective: "核对全部节点在当前代码版本上的组合结果；仅修复本批次阻塞问题",
    sourceSections: [...new Set(s.tasks.flatMap((task) => task.sourceSections))], dependsOn: s.tasks.map((task) => task.id),
    maxRounds: s.policy?.maxRounds || 3,
    acceptanceCriteria: [...s.tasks.flatMap((task) => task.acceptanceCriteria.map((criterion) => ({ ...criterion, id: `${task.id}:${criterion.id}`, text: `${task.title}：${criterion.text}` }))),
      { id: "COMPOSITION", text: "针对本批共用调用链完成必要组合冒烟，全部前序功能无回退，记录验证范围", source: "AGENTS.md §2.3关键功能冒烟" }] };
}
export async function receipt(root, s, task, reviewFile, snapshot, previous) {
  const before = s.recoveryBaseline?.files || {};
  const files = Object.fromEntries(Object.entries(snapshot.files || {}).filter(([name, value]) => before[name] !== value));
  // 历史只读复验沿用本节点涉及文件，不能把其他节点的改动算入它。
  if (previous) {
    for (const name of Object.keys(files)) delete files[name];
    for (const name of Object.keys(previous.files || {})) files[name] = await fileVersion(root, name);
  }
  return { taskId: task.id, reviewFile, valid: true, version: snapshot.fingerprint, files,
    round: s.round, roundLimit: s.roundLimit, lastExecution: s.lastExecution, lastRoundDir: s.lastRoundDir,
    recoveryBaseline: s.recoveryBaseline, lastRepairPlanFile: s.lastRepairPlanFile };
}
async function fileVersion(root, name) {
  const file = path.join(root, name);
  const stat = await fs.lstat(file).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!stat) return null;
  const hash = crypto.createHash("sha256");
  if (stat.isSymbolicLink()) hash.update(await fs.readlink(file));
  else for await (const chunk of createReadStream(file)) hash.update(chunk);
  return `${stat.mode}:${hash.digest("hex")}`;
}
export async function invalidateChanged(root, s) {
  for (const item of s.nodeReceipts || []) {
    for (const [name, expected] of Object.entries(item.files || {})) {
      if (await fileVersion(root, name) !== expected) { item.valid = false; break; }
    }
  }
  // 前序失效沿实际依赖传播，不把无关节点一并撤销。
  const invalid = new Set((s.nodeReceipts || []).filter((item) => !item.valid).map((item) => item.taskId));
  for (const task of s.tasks) if (task.dependsOn.some((id) => invalid.has(id))) invalid.add(task.id);
  for (const item of s.nodeReceipts || []) if (invalid.has(item.taskId)) item.valid = false;
  s.completedTasks = (s.nodeReceipts || []).filter((item) => item.valid).length;
  return [...invalid];
}
export async function refreshPassed(root, s, snapshot, reviewFile) {
  for (const item of s.nodeReceipts || []) {
    for (const name of Object.keys(item.files || {})) item.files[name] = await fileVersion(root, name);
    item.valid = true;
    item.version = snapshot.fingerprint;
    item.validatedBy = reviewFile;
  }
}
export function restoreNode(s, taskId) {
  const index = s.tasks.findIndex((task) => task.id === taskId);
  const item = s.nodeReceipts?.find((entry) => entry.taskId === taskId);
  if (index < 0 || !item) throw new Error("没有该节点的独立验收记录。");
  s.currentTaskIndex = index;
  s.finalizing = false;
  for (const name of ["round", "roundLimit", "lastExecution", "lastRoundDir", "recoveryBaseline", "lastRepairPlanFile"]) s[name] = item[name];
  s.antigravityConversationId = "";
  s.lastReview = { verdict: "PASS", summary: "历史节点待重新验收" };
}
export function dispatch(flow, runId) {
  flow.launch(runId, async () => {
    const s = await flow.getState(runId);
    if (s.phase !== "QUEUED") return;
    return s.pendingAction === "review" ? flow.recheck(runId) : flow.execute(runId);
  });
}
