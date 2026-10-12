import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { mutateFile } from "./execution-service.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeMarker } from "./atomic-marker.mjs";

// 实施命令独占进程组；监督者正常退出和中断都先确认后代清理。
const [executionId, stateFile, parent] = process.argv.slice(2);
const markerDir = path.join(path.dirname(stateFile), "executors");
await fs.mkdir(markerDir, { recursive: true });
const heartbeatFile = path.join(markerDir, `agentflow-${executionId}.heartbeat`);
const groupFile = fileURLToPath(new URL("./executor-group.mjs", import.meta.url));
const doneFile = path.join(markerDir, `agentflow-${executionId}.done`);
const groupHeartbeat = path.join(markerDir, `agentflow-${executionId}.group-heartbeat`);
async function heartbeat() {
  await writeMarker(heartbeatFile, { executionId, pid: process.pid, at: Date.now() });
}
await heartbeat();
let child;
let stopping = false;
let done = false;
let timer;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function groupExists(pid) {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}
async function cleanup(code = 1) {
  if (done) return;
  done = true;
  stopping = true;
  clearInterval(timer);
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    for (let i = 0; i < 10 && groupExists(child.pid); i++) await pause(30);
    if (groupExists(child.pid)) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    for (let i = 0; i < 20 && groupExists(child.pid); i++) await pause(30);
    if (groupExists(child.pid)) { console.error("实施进程组退出尚未确认"); process.exitCode = 125; return; }
  }
  await fs.rm(heartbeatFile, { force: true });
  await fs.rm(doneFile, { force: true });
  await fs.rm(groupHeartbeat, { force: true });
  process.exit(code);
}
process.on("SIGTERM", () => { cleanup().catch((error) => { console.error(error); process.exitCode = 1; }); });
process.on("SIGINT", () => { cleanup().catch((error) => { console.error(error); process.exitCode = 1; }); });
timer = setInterval(async () => {
  try {
    await heartbeat();
    const finished = await fs.readFile(doneFile, "utf8").then(JSON.parse).catch(() => null);
    if (finished) { await cleanup(finished.code); return; }
    process.kill(Number(parent), 0);
    const s = JSON.parse(await fs.readFile(stateFile, "utf8"));
    if (s.executor?.executionId !== executionId || ["STOPPING", "STOPPED", "PAUSING"].includes(s.phase)
      || (s.budgetDeadline && Date.now() >= s.budgetDeadline)) await cleanup();
  } catch { await cleanup().catch((error) => { console.error(error); process.exitCode = 1; }); }
}, 75);
let input = "";
for await (const chunk of process.stdin) input += chunk;
if (!stopping) {
  const spec = JSON.parse(input);
  const s = JSON.parse(await fs.readFile(stateFile, "utf8"));
  const same = s.executor?.executionId === executionId && (!s.executor.identity ||
    Object.entries(s.executor.identity).every(([key, value]) => {
      const current = key === "taskId" ? (s.finalizing ? "TFINAL" : s.tasks?.[s.currentTaskIndex]?.id) : key === "runId" ? s.runId : (s[key] || 0);
      return current === value;
    }));
  if (!same || ["STOPPING", "STOPPED", "PAUSING"].includes(s.phase)) await cleanup();
  else {
    child = spawn(process.execPath, [groupFile, executionId, String(process.pid), markerDir],
      { cwd: spec.cwd, detached: true, stdio: ["pipe", "inherit", "inherit"] });
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code ?? 1)));
    child.on("error", (error) => { console.error(error.message); cleanup().catch(() => {}); });
    await mutateFile(stateFile, (current) => {
      if (current.executor?.executionId !== executionId) throw new Error("执行身份已失效。");
      current.executor.groupPid = child.pid;
    });
    exited.then((code) => cleanup(code).catch((error) => { console.error(error); process.exitCode = 1; }));
    child.stdin.end(JSON.stringify(spec));
    child.stdin.on("error", () => {});
  }
}
