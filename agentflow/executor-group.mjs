import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { writeMarker } from "./atomic-marker.mjs";

// 同组守护者在监督进程意外退出时清理模型及全部未转交的后代。
const [executionId, supervisorPid, markerDir] = process.argv.slice(2);
const prefix = path.join(markerDir, `agentflow-${executionId}`);
let model;
let stopping = false;
function terminate() {
  if (stopping) return;
  stopping = true;
  model?.kill("SIGTERM");
  setTimeout(() => { try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(1); } }, 300);
}
process.on("SIGTERM", terminate);
process.on("SIGINT", terminate);
const timer = setInterval(async () => {
  try {
    process.kill(Number(supervisorPid), 0);
    const owner = JSON.parse(await fs.readFile(`${prefix}.heartbeat`, "utf8"));
    if (owner.executionId !== executionId || owner.pid !== Number(supervisorPid)
      || Date.now() - owner.at > 3000) throw new Error("监督进程身份已失效");
    await writeMarker(`${prefix}.group-heartbeat`, { executionId, pid: process.pid, at: Date.now() });
  } catch { terminate(); }
}, 75);
let input = "";
for await (const chunk of process.stdin) input += chunk;
if (!stopping) {
  const spec = JSON.parse(input);
  model = spawn(spec.command, spec.args, { cwd: spec.cwd, stdio: ["pipe", "inherit", "inherit"] });
  model.on("error", async (error) => {
    await writeMarker(`${prefix}.done`, { code: 1, error: error.message });
  });
  model.on("exit", async (code) => {
    if (!stopping) await writeMarker(`${prefix}.done`, { code: code ?? 1 });
  });
  model.stdin.end(spec.input || "");
  model.stdin.on("error", () => {});
}
