import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import readline from "node:readline";
import { pythonCommand } from "./native-broker.mjs";

// 规范状态由持有内核锁的进程提交；辅助进程死亡时，旧候选变更不能落盘。
const LOCKER = `
import errno, json, os, sys, time, uuid
if os.name == "nt":
    import msvcrt
else:
    import fcntl
with open(sys.argv[1], "a+") as lock:
    if os.name == "nt":
        lock.seek(0, os.SEEK_END)
        if lock.tell() == 0:
            lock.write(" ")
            lock.flush()
    deadline = time.monotonic() + float(os.environ.get("AGENTFLOW_LOCK_TIMEOUT_MS", "10000")) / 1000
    while True:
        try:
            if os.name == "nt":
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except OSError as error:
            if error.errno not in (errno.EAGAIN, errno.EACCES, errno.EDEADLK):
                raise
            if time.monotonic() >= deadline:
                sys.exit(2)
            time.sleep(0.02)
    print("locked", flush=True)
    line = sys.stdin.readline()
    if not line:
        sys.exit(3)
    request = json.loads(line)
    if request["action"] == "commit":
        destination = request["file"]
        temporary = destination + "." + uuid.uuid4().hex + ".tmp"
        try:
            with open(temporary, "w", encoding="utf-8") as output:
                output.write(request["content"])
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, destination)
            marker = request.get("marker")
            if marker:
                # 状态先持久化，再在同一内核锁中发放许可，崩溃不能让预算落后于模型。
                marker_temporary = marker["file"] + "." + uuid.uuid4().hex + ".tmp"
                try:
                    with open(marker_temporary, "w", encoding="utf-8") as output:
                        json.dump(marker["value"], output)
                        output.flush()
                        os.fsync(output.fileno())
                    os.replace(marker_temporary, marker["file"])
                finally:
                    if os.path.exists(marker_temporary): os.unlink(marker_temporary)
        finally:
            if os.path.exists(temporary): os.unlink(temporary)
    print("committed", flush=True)
`;

export async function withStateLock(stateFile, operation, commit = null) {
  const legacy = await fs.readFile(`${stateFile}.lock`, "utf8").catch(() => "");
  try {
    const owner = JSON.parse(legacy);
    if (owner.pid > 0) {
      try { process.kill(owner.pid, 0); throw new Error("旧版服务仍在持锁，请先重连旧MCP服务。"); }
      catch (error) { if (!error.code || error.code === "EPERM") throw error; }
    }
  } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const child = spawn(pythonCommand(), ["-X", "utf8", "-u", "-c", LOCKER, `${stateFile}.mutex`], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { stderr += error.message; });
  child.stdin.on("error", () => {});
  const closed = new Promise((resolve) => child.once("close", resolve));
  const failed = () => new Error(`状态锁所有者已退出：${stderr.trim() || "事务未提交"}`);
  try {
    const acquired = await lines.next();
    if (acquired.done || acquired.value !== "locked") throw failed();
    const result = await operation();
    if (child.exitCode !== null || child.signalCode !== null) throw failed();
    const request = commit ? { action: "commit", file: commit.file, content: commit.serialize(result) } : { action: "done" };
    if (commit?.marker) request.marker = commit.marker(result);
    child.stdin.end(JSON.stringify(request) + "\n");
    const acknowledged = await lines.next();
    if (acknowledged.done || acknowledged.value !== "committed") throw failed();
    const code = await closed;
    if (code !== 0) throw failed();
    return result;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end();
    await closed;
  }
}
