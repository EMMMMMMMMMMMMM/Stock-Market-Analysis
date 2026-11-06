import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { budgetExecutions } from './round-budget.mjs';
import { projectAccessSpec, accessError } from "./project-access.mjs";
import { withStateLock } from "./state-lock.mjs";
import { executionIdentity, sameExecution } from "./execution-identity.mjs";
import { acquireImplementationLease, releaseImplementationLease } from "./repository-lease.mjs";
import { processIdentity, instanceStatus, markerPrefix, requestScopeStop,
  confirmScopeEmpty, cleanOrphanScope } from "./native-scope.mjs";

const helper = fileURLToPath(new URL("./executor-supervisor.mjs", import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function removeMarkers(record) {
  for (const suffix of ["heartbeat", "group-heartbeat", "done", "ready", "stop", "permit",
    "scope-error", "launch-closed", "spec", "stdout", "stderr", "access"]) {
    await fs.rm(`${markerPrefix(record)}.${suffix}`, { force: true });
  }
  if (record.cleanupVersion === 2) await fs.rm(record.markerDir, { recursive: true, force: true });
}
async function cleanupConfirmed(record) {
  if (record.scope) return confirmScopeEmpty(record);
  if (record.cleanupVersion !== 2) return false;
  const proof = await fs.readFile(`${markerPrefix(record)}.launch-closed`, "utf8")
    .then(JSON.parse).catch(() => null);
  return proof?.executionId === record.executionId && proof.unstarted === true
    && await instanceStatus(record.processIdentity) === "exited";
}
async function retainExecution(file, record, message) {
  await mutateFile(file, (s) => {
    if (s.executor?.executionId === record.executionId) {
      s.cleanupIntent ||= s.phase;
      s.phase = "STOPPING";
      s.activity = message;
    }
  });
}
async function finishExecution(file, cwd, record) {
  if (await executorStatus(record) !== "exited") return false;
  if (!await cleanupConfirmed(record)) return false;
  await mutateFile(file, (s) => {
    if (s.executor?.executionId === record.executionId) {
      s.lastExecutor = { ...s.executor, cleanupConfirmedAt: new Date().toISOString() };
      s.executor = null;
    }
  });
  await releaseImplementationLease(cwd, record.executionId);
  await removeMarkers(record);
  return true;
}
export const statePath = (cwd, key) => path.join(cwd, ".agentflow", "runs", key.split(":")[0], "state.json");
export async function mutateFile(file, operation, marker = null) {
  const changed = await withStateLock(file, async () => {
    const s = JSON.parse(await fs.readFile(file, "utf8"));
    const result = await operation(s);
    s.updatedAt = new Date().toISOString();
    return { state: s, result };
  }, { file, serialize: (value) => JSON.stringify(value.state, null, 2), marker });
  return changed.result;
}
export async function executorStatus(record) {
  if (!record?.pid) return "unknown";
  if (record.processIdentity) {
    const status = await instanceStatus(record.processIdentity);
    if (status !== "alive") return status;
  }
  const heartbeatFile = `${record.markerDir || ""}/agentflow-${record.executionId}.heartbeat`;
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
  let access;
  const markerDir = process.platform === "darwin"
    ? path.join("/private/tmp", `agentflow-${executionId}`)
    : path.join(os.tmpdir(), "agentflow-executors", executionId);
  await fs.mkdir(markerDir, { recursive: process.platform !== "darwin", mode: 0o700 });
  try { await acquireImplementationLease(cwd, key.split(":")[0], executionId); }
  catch (error) { await fs.rm(markerDir, { recursive: true, force: true }); throw error; }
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
      if (s.policy?.maxExecutions && budgetExecutions(s) >= s.policy.maxExecutions) throw new Error("达到当前额度范围的执行次数上限。");
      access = projectAccessSpec(cwd, s, args);
      s.executor = { executionId, identity: identity || executionIdentity(s), markerDir, pid: null, ownerPid: process.pid,
        kind, command, cleanupVersion: 2, startedAt: new Date().toISOString() };
    });
  } catch (error) {
    await releaseImplementationLease(cwd, executionId);
    await fs.rm(markerDir, { recursive: true, force: true });
    throw error;
  }
  const child = spawn(process.execPath, [helper, executionId, file, String(process.pid)], { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  // 在发送执行参数前登记PID；辅助进程此时不会启动模型。
  const closed = new Promise((resolve, reject) => { child.once("close", (code, signal) => resolve({ code, signal })); child.once("error", reject); });
  closed.catch(() => {});
  child.stdin.on("error", () => {});
  try {
    const fingerprint = await processIdentity(child.pid);
    if (!fingerprint) throw new Error("监督进程出生身份未确认。");
    await mutateFile(file, (s) => {
      if (s.executor?.executionId !== executionId) throw new Error("执行身份已失效。");
      s.executor.pid = child.pid;
      s.executor.processIdentity = fingerprint;
    });
  } catch (error) {
    // 执行参数尚未发送，辅助进程不可能启动模型；确认其退出后回收本次登记。
    child.kill("SIGKILL");
    await closed.catch(() => {});
    await mutateFile(file, (s) => {
      if (s.executor?.executionId === executionId) {
        s.lastExecutor = { ...s.executor, unstarted: true, cleanupConfirmedAt: new Date().toISOString() };
        s.executor = null;
      }
    });
    await releaseImplementationLease(cwd, executionId);
    await removeMarkers({ executionId, markerDir, cleanupVersion: 2 });
    throw error;
  }
  return {
    child, closed,
    begin: (input = null) => child.stdin.end(JSON.stringify({ command, args, input, cwd, access })),
    release: async () => {
      const outcome = await closed;
      const current = JSON.parse(await fs.readFile(file, "utf8"));
      if (current.executor?.executionId !== executionId) return;
      const record = current.executor;
      if (outcome.signal || outcome.code === 125 || !await finishExecution(file, cwd, record)) {
        await retainExecution(file, record, "原生监管清理未确认，保留执行身份与仓库租约");
        throw new Error("实施监督进程异常退出或原生作用域未知，清理尚未确认。");
      }
      if (record.accessResult?.ok === false) throw accessError(record.accessResult);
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
    // 重启后临时目录可能已回收；先以原有身份和内核清空证明完成已退出执行器的清理。
    if (await finishExecution(file, cwd, record)) return true;
    await requestScopeStop(record);
    if (await finishExecution(file, cwd, record)) return true;
    if (record.scope && await cleanOrphanScope(record)
      && await finishExecution(file, cwd, record)) return true;
    await pause(50);
  }
  const s = JSON.parse(await fs.readFile(file, "utf8"));
  if (s.executor) await retainExecution(file, s.executor, "原生监管清理未确认，不能转移实施租约");
  return false;
}
