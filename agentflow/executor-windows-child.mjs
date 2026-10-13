import fs from "node:fs/promises";
import crossSpawn from "cross-spawn";

// 此入口已由内核加入Job，真实命令和全部后代自动继承监管范围。
const spec = JSON.parse(await fs.readFile(process.argv[2], "utf8"));
const command = /\.mjs$/i.test(spec.command) ? process.execPath : spec.command;
const args = command === spec.command ? spec.args : [spec.command, ...spec.args];
const child = crossSpawn(command, args, { cwd: spec.cwd, env: spec.env,
  shell: false, stdio: ["pipe", "inherit", "inherit"] });
child.on("error", () => { process.exitCode = 1; });
child.on("exit", (code) => { process.exitCode = code ?? 1; });
child.stdin.on("error", () => {});
child.stdin.end(spec.input || "");
