import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fixture, start } from "./dialogue-fixture.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("S2：模型正常退出后的脱组后代不能越过STOPPED延迟写入", async () => {
  await fixture(async ({ root, call, planPath, flow }) => {
    const escaped = path.join(root, "escaped-after-stop.txt");
    const pidFile = path.join(root, ".agentflow", "escaped.pid");
    await fs.writeFile(path.join(root, "fake-agy.mjs"), `#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(escaped)}, "遗留写入"), 1800);`)}], { detached: true, stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ modelPid: process.pid, childPid: child.pid }));
child.unref();
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS" } }));
`);
    try {
      const { runId } = await start(call, planPath);
      for (let i = 0; i < 100 && !await fs.stat(pidFile).catch(() => null); i++) await pause(20);
      await fs.access(pidFile);
      const { modelPid } = JSON.parse(await fs.readFile(pidFile, "utf8"));
      let exited = false;
      for (let i = 0; i < 100 && !exited; i++) {
        try { process.kill(modelPid, 0); }
        catch (error) { if (error.code !== "ESRCH") throw error; exited = true; }
        if (!exited) await pause(10);
      }
      assert.ok(exited, "必须先确认受控模型正常退出，才能检验停止后的后代写入");
      assert.equal((await flow.control(runId, "stop")).phase, "STOPPED");
      await pause(2000);
      await assert.rejects(fs.access(escaped), "STOPPED之后仍发生脱组后代写入");
    } finally {
      // 后代仅有一次短定时器；等其自然退出，避免拿旧PID清理时误杀无关进程。
      await pause(2000);
    }
  });
}, 20000);
