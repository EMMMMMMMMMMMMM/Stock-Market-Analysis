import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

// 每个控制器复用一个只读／清理查询进程，避免并发场景反复创建解释器。
export const pythonCommand = () => process.env.AGENTFLOW_PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
const helper = fileURLToPath(new URL("./native-scope.py", import.meta.url));
let broker;
let serial = 0;
function connection() {
  if (broker) return broker;
  const child = spawn(pythonCommand(), ["-X", "utf8", "-u", "-B", helper, "broker"],
    { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const session = { child, pending, errors: "" };
  broker = session;
  child.unref();
  child.stdin.unref?.(); child.stdout.unref?.(); child.stderr.unref?.();
  child.stdin.on("error", () => {});
  child.stderr.on("data", (data) => { session.errors = `${session.errors}${data}`.slice(-2000); });
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let result;
    try { result = JSON.parse(line); } catch { return; }
    const request = pending.get(result.requestId);
    if (!request) return;
    pending.delete(result.requestId);
    clearTimeout(request.timer);
    if (result.ok) request.resolve(result);
    else request.reject(new Error(result.error));
  });
  const failed = (error) => {
    if (broker === session) broker = null;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error(`原生查询进程退出：${error?.message || session.errors}`));
    }
    pending.clear(); lines.close();
  };
  child.once("error", failed);
  child.once("close", () => failed());
  return session;
}
export function nativeRequest(request) {
  const session = connection();
  const requestId = ++serial;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pending.delete(requestId);
      reject(new Error("原生监管查询超时，不能确认清理"));
    }, 5000);
    session.pending.set(requestId, { resolve, reject, timer });
    session.child.stdin.write(`${JSON.stringify({ ...request, requestId })}\n`);
  });
}
