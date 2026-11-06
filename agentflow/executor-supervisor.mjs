import fs from "node:fs/promises";
import path from "node:path";
import { mutateFile } from "./execution-service.mjs";
import { writeMarker } from "./atomic-marker.mjs";
import { startExecutorGroup } from "./executor-group.mjs";
import { confirmScopeEmpty, markerPrefix, requestScopeStop, nativeRequest } from "./native-scope.mjs";
import { sameExecution } from "./execution-identity.mjs";
import { budgetReason } from "./budget.mjs";
import { recordExecutionPermit } from './round-budget.mjs';
import { executionDeadline, executionExpired, timeLimitScope } from './execution-time.mjs';

// 监督者只负责启动闸门和输出转发；所有结束路径共用原生作用域退出确认。
const [executionId, stateFile, parent] = process.argv.slice(2);
const initial = JSON.parse(await fs.readFile(stateFile, "utf8"));
const record = { executionId, markerDir: initial.executor?.markerDir };
if (initial.executor?.executionId !== executionId || !record.markerDir) process.exit(125);
await fs.mkdir(record.markerDir, { recursive: true });
const prefix = markerPrefix(record);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let stopping = false;
let startup;
let scope;
let attempted = false;
let cleaning;
let ticking = false;
async function heartbeat() {
  const clock = process.platform === 'darwin' ? await nativeRequest({ action: 'clock' }) : {};
  await writeMarker(`${prefix}.heartbeat`, { executionId, pid: process.pid, at: Date.now(),
    ...(process.platform === 'darwin' ? { awakeMs: clock.awakeMs, boot: clock.boot } : {}) });
}
await heartbeat();
async function cleanup(code = 1) {
  if (cleaning) return cleaning;
  stopping = true;
  cleaning = (async () => {
    await requestScopeStop(record);
    await startup?.catch(() => {});
    if (!record.scope) {
      if (attempted) throw new Error("原生作用域尚未登记，保留执行身份");
      await writeMarker(`${prefix}.launch-closed`, { executionId, unstarted: true });
    } else {
      let confirmed = false;
      for (let i = 0; i < 70; i++) {
        await scope?.flush();
        if (await confirmScopeEmpty(record)) { confirmed = true; break; }
        await pause(30);
      }
      if (!confirmed) throw new Error("原生作用域退出未确认，保留执行身份与租约");
    }
    await scope?.flush();
    process.exit(code);
  })().catch(async (error) => {
    console.error(error.message);
    await mutateFile(stateFile, (s) => {
      if (s.executor?.executionId === executionId) {
        s.cleanupIntent ||= s.phase;
        s.phase = "STOPPING";
        s.activity = error.message;
      }
    }).catch(() => {});
    process.exit(125);
  });
  return cleaning;
}
process.on("SIGTERM", () => { void cleanup(); });
process.on("SIGINT", () => { void cleanup(); });
setInterval(async () => {
  if (ticking || stopping) return;
  ticking = true;
  try {
    await heartbeat();
    await scope?.flush();
    const finished = await fs.readFile(`${prefix}.done`, "utf8").then(JSON.parse).catch(() => null);
    if (finished?.executionId === executionId) { await cleanup(finished.code); return; }
    const failed = await fs.readFile(`${prefix}.scope-error`, "utf8").then(JSON.parse).catch(() => null);
    if (failed?.executionId === executionId) {
      // 探测缺口立即封闭实施闸门，后续清理等待不得延后STOPPING写回。
      await mutateFile(stateFile, (s) => {
        if (s.executor?.executionId === executionId) {
          s.cleanupIntent ||= s.phase;
          s.phase = "STOPPING";
          s.activity = failed.error;
        }
      });
      await cleanup(); return;
    }
    process.kill(Number(parent), 0);
    const s = JSON.parse(await fs.readFile(stateFile, "utf8"));
    if (executionExpired(s)) {
      await mutateFile(stateFile, (current) => {
        if (current.executor?.executionId === executionId && executionExpired(current)) {
          current.executor.timeoutReason = 'EXECUTION_TIMEOUT';
          current.executor.timedOutAt = new Date().toISOString();
        }
      });
      await cleanup(); return;
    }
    if (s.executor?.executionId !== executionId || ["STOPPING", "STOPPED", "PAUSING"].includes(s.phase)
      || (timeLimitScope(s) === 'batch' && s.budgetDeadline && Date.now() >= s.budgetDeadline)) await cleanup();
  } catch { await cleanup(); }
  finally { ticking = false; }
}, 75);
let input = "";
for await (const chunk of process.stdin) input += chunk;
if (!stopping) {
  startup = (async () => {
    const spec = JSON.parse(input);
    const s = JSON.parse(await fs.readFile(stateFile, "utf8"));
    const same = s.executor?.executionId === executionId && (!s.executor.identity ||
      Object.entries(s.executor.identity).every(([key, value]) => {
        const current = key === "taskId" ? (s.finalizing ? "TFINAL" : s.tasks?.[s.currentTaskIndex]?.id)
          : key === "runId" ? s.runId : (s[key] || 0);
        return current === value;
      }));
    if (!same || stopping || ["STOPPING", "STOPPED", "PAUSING"].includes(s.phase)) return;
    attempted = true;
    scope = await startExecutorGroup(record, spec);
    record.scope = scope.scope;
    record.guardian = scope.identity;
    await mutateFile(stateFile, (current) => {
      if (current.executor?.executionId !== executionId) throw new Error("执行身份已失效。");
      Object.assign(current.executor, { scope: record.scope, guardian: record.guardian, groupPid: scope.identity.pid });
    });
    const access = await scope.waitAccess(() => stopping);
    const granted = await mutateFile(stateFile, (current) => {
      if (current.executor?.executionId !== executionId) throw new Error("执行身份已失效。");
      current.executor.accessResult = access;
      if (access?.ok !== true) return false;
      if (!stopping && !["STOPPING", "STOPPED", "PAUSING"].includes(current.phase)
        && sameExecution(current, current.executor.identity) && !budgetReason(current, { beforeExecution: true })) {
        // 状态锁内发放许可，停止和启动之间不存在未登记的写入者。
        recordExecutionPermit(current);
        const grantedAt = Date.now();
        current.executor.modelPermitIssuedAt = new Date(grantedAt).toISOString();
        current.executor.timeoutDeadline = executionDeadline(current, grantedAt);
        return true;
      }
      return false;
    }, ({ result }) => result ? { file: `${prefix}.permit`, value: { executionId, scope: record.scope } } : null);
    if (!granted) await requestScopeStop(record);
  })();
  try { await startup; if (!attempted) await cleanup(); }
  catch (error) { console.error(error.message); await cleanup(); }
}
