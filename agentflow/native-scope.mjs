import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeMarker } from "./atomic-marker.mjs";
import { nativeRequest, pythonCommand } from "./native-broker.mjs";
import { ensureMacHelper } from "./mac-helper.mjs";
export { nativeRequest, pythonCommand } from "./native-broker.mjs";

const windowsChild = fileURLToPath(new URL("./executor-windows-child.mjs", import.meta.url));
export const markerPrefix = (record) => path.join(record.markerDir, `agentflow-${record.executionId}`);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function processIdentity(pid) {
  return (await nativeRequest({ action: "identity", pid })).identity;
}

export async function instanceStatus(expected) {
  if (!expected) return "unknown";
  try {
    const current = await processIdentity(expected.pid);
    return current && current.birth === expected.birth && current.boot === expected.boot ? "alive" : "exited";
  } catch { return "unknown"; }
}

export async function requestScopeStop(record) {
  await writeMarker(`${markerPrefix(record)}.stop`, { executionId: record.executionId });
}

export async function acknowledgeNativeExit(record) {
  await requestScopeStop(record);
  const result = await nativeRequest({ action: "ack", scope: record.scope, guardian: record.guardian });
  if (!result.acknowledged) throw new Error("仍有未退出的监管成员，不能解除清理阻塞。");
}

export async function confirmScopeEmpty(record) {
  if (!record.scope || !record.guardian) return false;
  try {
    // Windows守护者不在Job内；必须先确认守护者退出，关闭未来启动窗口。
    if (await instanceStatus(record.guardian) !== "exited") return false;
    const result = await nativeRequest({ action: "probe", scope: record.scope, prefix: markerPrefix(record) });
    if (result.active !== 0) {
      // Windows最后一个Job句柄关闭后名称可能先消失；缺名不是退出证明。
      const proof = await fs.readFile(`${markerPrefix(record)}.done`, "utf8").then(JSON.parse).catch(() => null);
      if (result.active !== null || proof?.executionId !== record.executionId
        || JSON.stringify(proof.scope) !== JSON.stringify(record.scope) || proof.emptyConfirmed !== true) return false;
    }
    if (record.scope.label && result.sameBoot !== false) {
      await new Promise((resolve) => {
        const args = record.scope.domain ? ["bootout", `${record.scope.domain}/${record.scope.label}`]
          : ["remove", record.scope.label];
        const child = spawn("launchctl", args, { stdio: "ignore" });
        child.once("error", resolve); child.once("close", resolve);
      });
    }
    return true;
  } catch { return false; }
}

export async function cleanOrphanScope(record) {
  if (!record.scope || await instanceStatus(record.guardian) !== "exited") return false;
  try {
    await nativeRequest({ action: "clean", scope: record.scope, prefix: markerPrefix(record) });
    return confirmScopeEmpty(record);
  } catch { return false; }
}

export async function launchScope(record, spec, forward) {
  const prefix = markerPrefix(record);
  const specFile = `${prefix}.spec`;
  const supervisor = await processIdentity(process.pid);
  const label = `agentflow.executor.${record.executionId}`;
  const domain = process.platform === "darwin" ? `gui/${process.getuid()}` : null;
  const script = await fs.open(spec.command, "r").catch(() => null);
  let nodeScript = /\.mjs$/i.test(spec.command);
  if (script) {
    try {
      const header = Buffer.alloc(256);
      const { bytesRead } = await script.read(header, 0, header.length, 0);
      nodeScript ||= /^#![^\r\n]*\bnode(?:\s|$)/.test(header.subarray(0, bytesRead).toString());
    } finally { await script.close(); }
  }
  // launchd不继承桌面应用对文稿目录的访问授权；辅助源码放入私有运行目录。
  for (const name of ["native-scope.py", "native_macos.py", "native_windows.py", "project_access.py", "heartbeat_clock.py"]) {
    await fs.copyFile(fileURLToPath(new URL(`./${name}`, import.meta.url)), path.join(record.markerDir, name));
  }
  const guardianFile = path.join(record.markerDir, "native-scope.py");
  const env = { ...process.env };
  if (process.platform === "darwin") {
    const watchFile = path.join(record.markerDir, "node-watch.mjs");
    await fs.copyFile(fileURLToPath(new URL("./executor-node-watch.mjs", import.meta.url)), watchFile);
    const watchUrl = pathToFileURL(watchFile).href;
    const proxyDir = path.join(record.markerDir, "bin");
    await fs.mkdir(proxyDir, { mode: 0o700 });
    const proxy = path.join(proxyDir, "node");
    const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    await fs.writeFile(proxy, `#!/bin/sh\nexec ${quote(process.execPath)} --import ${quote(watchUrl)} "$@"\n`, { mode: 0o700 });
    await fs.writeFile(path.join(record.markerDir, "node-watch.json"),
      JSON.stringify({ prefix, proxy }), { mode: 0o600 });
    env.PATH = `${proxyDir}${path.delimiter}${env.PATH || ""}`;
    env.NODE_OPTIONS = `${env.NODE_OPTIONS || ""} --import ${JSON.stringify(watchUrl)}`.trim();
  }
  const supervisorCoalition = process.platform === "darwin"
    ? (await nativeRequest({ action: "coalition", pid: process.pid })).id : null;
  const helper = await ensureMacHelper(spec.cwd);
  const guardianPython = process.platform === "darwin" ? (await nativeRequest({ action: "runtime" })).python : null;
  await fs.writeFile(specFile, JSON.stringify({ ...spec, specFile, executionId: record.executionId,
    prefix, supervisor, supervisorCoalition, label, domain, nodeScript, node: process.execPath, windowsChild, env,
    ...(helper ? { guardianPython, guardianFile, nativeHostBinary: helper.binary,
      helperVersion: helper.version, ...(helper.authorization ? { authorization: helper.authorization } : {}) } : {}) }), { mode: 0o600 });
  const stdoutFile = `${prefix}.stdout`;
  const stderrFile = `${prefix}.stderr`;
  await fs.writeFile(stdoutFile, "", { mode: 0o600 });
  await fs.writeFile(stderrFile, "", { mode: 0o600 });
  let launched;
  let launchError;
  if (process.platform === "darwin") {
    const xml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
    const plist = path.join(record.markerDir, "guardian.plist");
    const argv = [helper.binary, "guard", specFile];
    // 独立资源归属且禁止失败重启，崩溃后不存在重新消费旧参数的守护者。
    await fs.writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>AssociatedBundleIdentifiers</key><array><string>${xml(helper.bundleId)}</string></array>
<key>ProgramArguments</key><array>${argv.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><false/>
<key>ProcessType</key><string>Interactive</string><key>AbandonProcessGroup</key><true/>
<key>StandardOutPath</key><string>${xml(stdoutFile)}</string>
<key>StandardErrorPath</key><string>${xml(stderrFile)}</string>
</dict></plist>`, { mode: 0o600 });
    launched = spawn("launchctl", ["bootstrap", domain, plist], { stdio: ["ignore", "ignore", "pipe"] });
    let registrationError = "";
    launched.stderr.on("data", (data) => { registrationError = `${registrationError}${data}`.slice(-500); });
    // launchctl可能在守护者就绪后仍等待系统事务；就绪证明无需等待客户端退出。
    launched.once("error", (error) => { launchError = error; });
    launched.once("close", (code) => {
      if (code) launchError = new Error(`无法注册独立原生监管任务；未启动模型：${registrationError.trim() || code}`);
    });
  } else if (process.platform === "win32") {
    const stdout = await fs.open(stdoutFile, "a");
    const stderr = await fs.open(stderrFile, "a");
    try {
      launched = spawn(pythonCommand(), ["-X", "utf8", "-B", guardianFile, "guard", specFile],
        { detached: true, stdio: ["ignore", stdout.fd, stderr.fd] });
      launched.on("error", () => {}); launched.unref();
    } finally { await stdout.close(); await stderr.close(); }
  } else throw new Error("当前原生监管仅支持Windows和macOS。");
  const positions = [0, 0];
  async function flush() {
    for (const [index, file] of [stdoutFile, stderrFile].entries()) {
      const content = await fs.readFile(file).catch((error) => {
        if (error.code === "ENOENT") return Buffer.alloc(0);
        throw error;
      });
      if (content.length > positions[index]) forward(index, content.subarray(positions[index]));
      positions[index] = content.length;
    }
  }
  async function waitAccess(cancelled = () => false) {
    while (true) {
      const result = await fs.readFile(`${prefix}.access`, "utf8").then(JSON.parse).catch(() => null);
      if (result?.executionId === record.executionId && typeof result.result?.ok === "boolean") return result.result;
      // 预检失败可能先完成清理；先消费已产生的结果，避免停止标记吞掉具体权限错误。
      if (cancelled() || await fs.access(`${prefix}.stop`).then(() => true, () => false)) return null;
      await pause(25);
    }
  }
  // 首次原生身份核查可能慢于普通临时目录；超时仍封闭许可并保留清理身份。
  for (let i = 0; i < 750; i++) {
    if (launchError) throw launchError;
    await flush();
    const ready = await fs.readFile(`${prefix}.ready`, "utf8").then(JSON.parse).catch(() => null);
    if (ready?.executionId === record.executionId) return { ...ready, flush, waitAccess };
    await pause(20);
  }
  await requestScopeStop(record);
  throw new Error("原生监管未确认就绪，保留执行身份，模型未获启动许可。");
}
