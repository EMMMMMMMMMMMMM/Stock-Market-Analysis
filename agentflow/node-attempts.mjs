import fs from "node:fs/promises";
import path from "node:path";

// 尝试编号与逻辑返工轮次分别持久化；任何中断都不能复用已有尝试目录。
export async function reserveAttempt(flow, runId, state, taskId) {
  const root = path.join(flow.runtimeDir, "runs", runId, taskId);
  const entries = await fs.readdir(root).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let reportedRound = 0;
  for (const name of entries) {
    const match = /^round-(\d+)(?:-attempt-\d+)?$/.exec(name);
    if (!match) continue;
    const report = path.join(root, name, "antigravity.result.json");
    if (await fs.access(report).then(() => true, () => false)) reportedRound = Math.max(reportedRound, Number(match[1]));
  }
  state.round = Math.max(state.round, reportedRound + 1);
  state.nodeAttempts ||= {};
  state.nodeAttempts[taskId] = (state.nodeAttempts[taskId] || 0) + 1;
  state.currentAttempt = state.nodeAttempts[taskId];
  return state;
}

export function attemptDirectory(flow, runId, state, taskId) {
  const round = `round-${String(state.round).padStart(2, "0")}`;
  const attempt = state.currentAttempt;
  const name = attempt === state.round ? round : `${round}-attempt-${String(attempt).padStart(2, "0")}`;
  return path.join(flow.runtimeDir, "runs", runId, taskId, name);
}
