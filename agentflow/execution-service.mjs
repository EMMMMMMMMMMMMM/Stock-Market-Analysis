import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { withStateLock } from "./state-lock.mjs";
import { executionIdentity, sameExecution } from "./execution-identity.mjs";
import { acquireImplementationLease, releaseImplementationLease } from "./repository-lease.mjs";

const helper = fileURLToPath(new URL("./executor-supervisor.mjs", import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function removeMarkers(record) {
  for (const suffix of ["heartbeat", "group-heartbeat", "done"]) {
    await fs.rm(path.join(record.markerDir || os.tmpdir(), `agentflow-${record.executionId}.${suffix}`), { force: true });
  }
}
export const statePath = (cwd, key) => path.join(cwd, ".agentflow", "runs", key.split(":")[0], "state.json");
export async function mutateFile(file, operation) {
  const changed = await withStateLock(file, async () => {
    const s = JSON.parse(await fs.readFile(file, "utf8"));
    const result = await operation(s);
    s.updatedAt = new Date().toISOString();
    return { state: s, result };
  }, { file, serialize: (value) => JSON.stringify(value.state, null, 2) });
  return changed.result;
}
export async function executorStatus(record) {
  if (!record?.pid) return "unknown";
  const heartbeatFile = path.join(record.markerDir || os.tmpdir(), `agentflow-${record.executionId}.heartbeat`);
  try {
    process.kill(record.pid, 0);
    const heartbeat = JSON.parse(await fs.readFile(heartbeatFile, "utf8"));
    return heartbeat.executionId === record.executionId && heartbeat.pid === record.pid && Date.now() - heartbeat.at < 3000
      ? "alive" : "unknown";
  } catch {
    try { process.kill(record.pid, 0); return "unknown"; }
    catch (error) { return error.code === "ESRCH" ? "exited" : "unknown"; }
  }
}
export async function executorAlive(record) { return await executorStatus(record) === "alive"; }
export async function startManaged(command, args, { cwd, key, identity }) {
  const file = statePath(cwd, key);
  const executionId = crypto.randomUUID();
  const markerDir = path.join(path.dirname(file), "executors");
  await acquireImplementationLease(cwd, key.split(":")[0], executionId);
  try {
    await mutateFile(file, async (s) => {
      if (["STOPPING", "STOPPED", "PAUSING"].includes(s.phase)) throw new Error("运行已停止。");
      if (identity && !sameExecution(s, identity)) throw new Error("执行身份已过期，拒绝启动模型。");
      const kind = key.split(":")[1];
      if (kind === "agy" && s.phase !== "ANTIGRAVITY_EXECUTING") throw new Error("实施阶段已变化，拒绝启动模型。");
      if (kind === "codex" && !["CODEX_REVIEWING", "CODEX_RECHECKING"].includes(s.phase)) {
        throw new Error("验收阶段已变化，拒绝启动模型。");
      }
      if (s.executor) throw new Error("已有执行器，不能重复派发。");
      s.budget ||= { executions: 0 };
      if (s.policy?.maxExecutions && s.budget.executions >= s.policy.maxExecutions) throw new Error("达到批次总执行次数上限。");
      s.budget.executions += 1;
      s.executor = { executionId, identity: identity || executionIdentity(s), markerDir, pid: null, ownerPid: process.pid,
        kind, command, startedAt: new Date().toISOString() };
    });
  } catch (error) { await releaseImplementationLease(cwd, executionId); throw error; }
  const child = spawn(process.execPath, [helper, executionId, file, String(process.pid)], { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  // 在发送执行参数前登记PID；辅助进程此时不会启动模型。
  const closed = new Promise((resolve, reject) => { child.once("close", (code, signal) => resolve({ code, signal })); child.once("error", reject); });
  closed.catch(() => {});
  child.stdin.on("error", () => {});
  try {
    await mutateFile(file, (s) => { if (s.executor?.executionId === executionId) s.executor.pid = child.pid; });
  } catch (error) { child.kill("SIGKILL"); await closed.catch(() => {}); throw error; }
  return {
    child, closed,
    begin: (input = null) => child.stdin.end(JSON.stringify({ command, args, input, cwd })),
    release: async () => {
      const outcome = await closed;
      if (outcome.signal || outcome.code === 125) throw new Error("实施监督进程异常退出，进程树尚未确认清理，保留执行身份。");
      await mutateFile(file, (s) => {
        if (s.executor?.executionId === executionId) { s.lastExecutor = s.executor; s.executor = null; }
      });
      await releaseImplementationLease(cwd, executionId);
      await removeMarkers({ executionId, markerDir });
    }
  };
}
export async function stopManaged(cwd, key) {
  const file = statePath(cwd, key);
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const s = JSON.parse(await fs.readFile(file, "utf8"));
    const record = s.executor;
    if (!record) return true;
    if (!record.pid) {
      let ownerAlive = true;
      try { process.kill(record.ownerPid, 0); } catch (error) { ownerAlive = error.code === "EPERM"; }
      if (!ownerAlive) {
        await mutateFile(file, (current) => { if (current.executor?.executionId === record.executionId) current.executor = null; });
        await releaseImplementationLease(cwd, record.executionId);
        await removeMarkers(record);
        return true;
      }
      await pause(30); continue;
    }
    const status = await executorStatus(record);
    if (status === "unknown") { await pause(50); continue; }
    if (status === "exited") {
      if (record.groupPid) {
        let groupAlive;
        try { process.kill(-record.groupPid, 0); groupAlive = true; }
        catch (error) { groupAlive = error.code === "EPERM"; }
        if (groupAlive) {
          const heartbeat = await fs.readFile(path.join(record.markerDir || os.tmpdir(), `agentflow-${record.executionId}.group-heartbeat`), "utf8")
            .then(JSON.parse).catch(() => null);
          if (heartbeat?.executionId !== record.executionId || heartbeat.pid !== record.groupPid
            || Date.now() - heartbeat.at > 3000) return false;
          try { process.kill(-record.groupPid, "SIGKILL"); }
          catch (error) { if (error.code !== "ESRCH") return false; }
          await pause(50);
          try { process.kill(-record.groupPid, 0); return false; }
          catch (error) { if (error.code !== "ESRCH") return false; }
        }
      }
      await mutateFile(file, (current) => { if (current.executor?.executionId === record.executionId) current.executor = null; });
      await releaseImplementationLease(cwd, record.executionId);
      await removeMarkers(record);
      return true;
    }
    try { process.kill(record.pid, "SIGTERM"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    await pause(100);
  }
  return false;
}
