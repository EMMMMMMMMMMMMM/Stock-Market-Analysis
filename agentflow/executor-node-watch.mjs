import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// 异步预加载须完成内核归属核验，模型代码才会运行；不再创建查询解释器。
const directory = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(directory, "node-watch.json"), "utf8"));
const ready = JSON.parse(fs.readFileSync(`${config.prefix}.ready`, "utf8"));
function admission(action = 'register') { return new Promise((resolve, reject) => {
  const connection = net.createConnection(path.join(directory, "control.sock"));
  let input = "";
  connection.setTimeout(5000, () => connection.destroy(new Error("原生归属核验超时")));
  connection.once("error", reject);
  connection.on("connect", () => connection.write(`${JSON.stringify({ executionId: ready.executionId, action })}\n`));
  connection.on("data", (data) => {
    input += data;
    if (!input.includes("\n")) return;
    connection.end();
    try { resolve(JSON.parse(input.trim())); } catch (error) { reject(error); }
  });
  connection.on("end", () => { if (!input) reject(new Error("原生核验连接提前结束")); });
}); }
const result = await admission();
if (!result.ok || result.identity?.pid !== process.pid) throw new Error("当前进程原生监管身份核验失败");
const watchUrl = pathToFileURL(fileURLToPath(import.meta.url)).href;
if (result.member) {
  // 已知Node入口直接继承预加载，空环境也无需经过新建脚本的系统启动检查。
  const executable = fs.realpathSync(process.execPath);
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
    const original = childProcess[name];
    childProcess[name] = function (command, args, ...rest) {
      let same = command === config.proxy || command === process.execPath;
      if (!same && typeof command === "string" && path.isAbsolute(command)) {
        try { same = fs.realpathSync(command) === executable; } catch {}
      }
      if (!same) return original.call(this, command, args, ...rest);
      const argv = Array.isArray(args) ? args : [];
      const remaining = Array.isArray(args) ? rest : [args, ...rest].filter((value) => value !== undefined);
      return original.call(this, executable, ["--import", watchUrl, ...argv], ...remaining);
    };
  }
  if (!process.execArgv.includes(watchUrl)) process.execArgv.push("--import", watchUrl);
  syncBuiltinESMExports();
  let checkingLease = false;
  const quit = () => process.kill(process.pid, "SIGKILL");
  function check() {
    try {
      const owner = JSON.parse(fs.readFileSync(`${config.prefix}.heartbeat`, "utf8"));
      if (owner.executionId !== ready.executionId || fs.existsSync(`${config.prefix}.stop`)) return quit();
      const age = Date.now() - owner.at;
      if (age >= 0 && age <= 1500) return;
      // 墙钟可能跨越休眠或校时；由同一原生守护者用系统运行时钟复核，不延长真实失联。
      if (checkingLease) return;
      checkingLease = true;
      admission('lease').then(lease => {
        if (!lease.ok || !lease.member || lease.identity?.birth !== result.identity.birth
          || lease.identity?.boot !== result.identity.boot || lease.ownerHealthy !== true) quit();
      }).catch(quit).finally(() => { checkingLease = false; });
    } catch { quit(); }
  }
  check();
  setInterval(check, 20).unref();
} else {
  // 独立服务不继承原执行器的临时入口，原作用域回收后仍能创建自己的后代。
  const option = `--import ${JSON.stringify(watchUrl)}`;
  process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS || "").replace(option, "").trim();
  process.env.PATH = (process.env.PATH || "").split(path.delimiter)
    .filter((entry) => entry !== path.dirname(config.proxy)).join(path.delimiter);
  for (let i = process.execArgv.length - 1; i > 0; i--) {
    if (process.execArgv[i] === watchUrl && process.execArgv[i - 1] === "--import") process.execArgv.splice(i - 1, 2);
  }
}
