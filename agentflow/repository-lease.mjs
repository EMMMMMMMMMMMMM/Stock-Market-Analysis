import fs from "node:fs/promises";
import path from "node:path";
import { withStateLock } from "./state-lock.mjs";

// 仓库真实路径共用一个持久租约，租约由锁所有者提交后才能登记执行器。
function leaseFile(root) { return path.join(root, ".agentflow", "implementation-lease.json"); }
async function readLease(file) {
  return fs.readFile(file, "utf8").then(JSON.parse).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}
function ownerAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}
async function busyOwner(root, prior) {
  if (!prior?.executionId) return false;
  const stateFile = path.join(root, ".agentflow", "runs", prior.runId, "state.json");
  const state = await fs.readFile(stateFile, "utf8").then(JSON.parse).catch(() => null);
  return prior.requiresConfirmation === true
    || state?.executor?.executionId === prior.executionId || ownerAlive(prior.ownerPid);
}
export async function assertRepositoryAvailable(cwd, runId = null) {
  const root = await fs.realpath(cwd);
  const file = leaseFile(root);
  await withStateLock(file, async () => {
    const prior = await readLease(file);
    if (prior?.runId !== runId && await busyOwner(root, prior)) {
      throw new Error(`REPOSITORY_BUSY：运行 ${prior.runId} 持有实施租约。`);
    }
  });
}
export async function acquireImplementationLease(cwd, runId, executionId) {
  const root = await fs.realpath(cwd);
  const file = leaseFile(root);
  return withStateLock(file, async () => {
    const prior = await readLease(file);
    if (prior?.executionId) {
      if (await busyOwner(root, prior)) {
        throw new Error(`REPOSITORY_BUSY：运行 ${prior.runId} 持有实施租约。`);
      }
    }
    return { runId, executionId, ownerPid: process.pid, requiresConfirmation: true,
      acquiredAt: new Date().toISOString() };
  }, { file, serialize: JSON.stringify });
}
export async function releaseImplementationLease(cwd, executionId) {
  const root = await fs.realpath(cwd);
  const file = leaseFile(root);
  await withStateLock(file, async () => {
    const prior = await readLease(file);
    return prior?.executionId === executionId ? {} : prior || {};
  }, { file, serialize: JSON.stringify });
}
