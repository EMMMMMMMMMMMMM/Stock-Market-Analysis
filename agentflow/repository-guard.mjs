import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { runCapture } from "./agents.mjs";
import { restoreNode } from "./node-history.mjs";

const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
export async function repositoryVersion(flow, state) {
  const [head, branch, text, root] = await Promise.all([
    runCapture("git", ["rev-parse", "HEAD"], { cwd: flow.projectRoot }),
    runCapture("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: flow.projectRoot }),
    fs.readFile(path.join(flow.projectRoot, state.planPath), "utf8"),
    fs.realpath(flow.projectRoot)
  ]);
  if (head.code !== 0 || ![0, 1].includes(branch.code)) throw new Error("无法确认仓库版本。");
  return { root, head: head.stdout.trim(), branch: branch.stdout.trim(), planHash: hash(text),
    // 允许实施按规范同步勾选；方案内容变更仍须重新授权。
    planContractHash: hash(text.replace(/\[[ xX]\]/g, "[ ]")) };
}
export async function requireRepository(flow, state, { allowHeadChange = false, allowProgressUpdate = false } = {}) {
  const current = await repositoryVersion(flow, state);
  const expected = state.repository;
  if (expected && (expected.root !== current.root || expected.branch !== current.branch
    || (!allowProgressUpdate && expected.planContractHash !== current.planContractHash) || (!allowHeadChange && expected.head !== current.head))) {
    throw new Error("REPOSITORY_CHANGED：仓库、分支或计划版本已变化，必须核查差异后显式接纳；不会自动切分支或覆盖改动。");
  }
  return current;
}
export async function guardOperation(flow, runId, operation, hint = {}) {
  try { return await operation(); }
  catch (error) {
    if (String(error.message).startsWith("REPOSITORY_CHANGED")) await flow.updateState(runId, (s) => {
      if (["STOPPED", "STOPPING", "PAUSING"].includes(s.phase)) return s;
      // 保留真实原闸门，避免日志核对后丢失恢复实施／验收所需的原因。
      if (s.gateReason !== "REPOSITORY_CHANGED" && !s.repositoryBlock) {
        const keys = ["phase", "gateReason", "activity", "failedPhase", "interruptedAction", "pendingAction"];
        s.repositoryBlock = Object.fromEntries(keys.filter((key) => s[key] !== undefined).map((key) => [key, s[key]]));
      }
      if (hint.action === "recheck") restoreNode(s, hint.taskId || s.tasks[s.currentTaskIndex]?.id || s.tasks.at(-1)?.id);
      s.interruptedAction = hint.action === "recheck" || s.reviewRequest ? "review" : s.pendingAction || "execute";
      if (s.phase !== "HANDOFF_REQUIRED") s.phase = "ERROR";
      s.gateReason = "REPOSITORY_CHANGED";
      s.activity = error.message;
      return s;
    });
    throw error;
  }
}
