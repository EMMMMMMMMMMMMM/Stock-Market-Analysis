import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentFlow } from "../engine.mjs";

export const moduleDir = path.dirname(fileURLToPath(new URL("../index.mjs", import.meta.url)));
export const task = {
  id: "T001", title: "实现文件", objective: "创建 probe.txt", sourceSections: ["实现"],
  acceptanceCriteria: [{ id: "A1", text: "文件内容正确", source: "验收" }], dependsOn: [], maxRounds: 3
};
export const workflow = { planTitle: "对话演练", tasks: [task] };
export function review(verdict = "PASS") {
  return {
    verdict, summary: verdict === "PASS" ? "真实文件已核对" : "当前文件待核查",
    criteriaResults: [{ id: "A1", status: verdict === "BLOCKED" ? "UNKNOWN" : verdict, evidence: "probe.txt 内容与定向检查" }],
    issues: verdict === "FAIL" ? [{
      id: "I1", severity: "high", criterionId: "A1", title: "内容偏差", expected: "完成", actual: "待修正",
      evidence: "probe.txt:1", requiredAction: "修正 probe.txt 后检查内容和相关边界"
    }] : [], nonBlockingNotes: [],
    ...(verdict === "FAIL" ? { repairPlan: { summary: "修正文件内容", changes: [{
      issueId: "I1", file: "probe.txt", line: 1, symbol: "文件内容", trigger: "读取文件时", cause: "内容偏差", impact: "验收内容不符合预期",
      steps: ["按当前节点规范修正文件第一行"], acceptance: { normal: "内容为完成", abnormal: "不存在时明确失败", boundary: "忽略末尾换行" },
      verification: [{ command: "读取 probe.txt 并严格比较内容", expected: "内容与完成一致" }]
    }] } } : {})
  };
}

export async function fixture(verify) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-dialogue-"));
  const planPath = "docs/待实现的计划/设计方案_对话演练.md";
  const agy = path.join(root, "fake-agy.mjs");
  const codex = path.join(root, "forbidden-codex.mjs");
  const old = { ...process.env };
  const client = new Client({ name: "dialogue-test", version: "1.0.0" });
  let transport;
  try {
    await fs.mkdir(path.dirname(path.join(root, planPath)), { recursive: true });
    await fs.writeFile(path.join(root, planPath), "# 对话演练\n## 实现\n- [ ] 创建 probe.txt\n## 验收\n文件内容正确。\n");
    await fs.writeFile(path.join(root, "AGENTS.md"), "# 演练规范\n");
    await fs.writeFile(path.join(root, "PROJECT_MEMORY.md"), "# 演练记忆\n");
    await fs.writeFile(agy, `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(".agentflow/calls.jsonl", JSON.stringify(process.argv.slice(2)) + "\\n");
fs.writeFileSync("probe.txt", "完成");
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "完成报告".repeat(10000), conversation_id: "node-session", usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 100, total_tokens: 15 } } }));
`);
    await fs.writeFile(codex, '#!/usr/bin/env node\nimport fs from "node:fs";\nfs.writeFileSync("unexpected-codex.txt", "不应调用");\nprocess.exit(1);\n');
    await fs.chmod(agy, 0o755);
    await fs.chmod(codex, 0o755);
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init"], { cwd: root });
    Object.assign(process.env, { AGENTFLOW_PROJECT_ROOT: root, AGENTFLOW_AGY_BIN: agy, AGENTFLOW_CODEX_BIN: codex, AGENTFLOW_MODE: "conversation" });
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    transport = new StdioClientTransport({ command: process.execPath, args: [path.join(moduleDir, "index.mjs")], env: { ...process.env }, stderr: "pipe" });
    await client.connect(transport);
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return result.structuredContent;
    };
    try { await verify({ root, planPath, flow, client, call }); }
    catch (error) {
      const runs = await fs.readdir(path.join(root, ".agentflow", "runs")).catch(() => []);
      for (const runId of runs) {
        const state = await flow.getState(runId).catch(() => null);
        if (!state?.lastRoundDir) continue;
        const stderr = await fs.readFile(path.join(state.lastRoundDir, "antigravity.stderr.log"), "utf8").catch(() => "");
        if (stderr) error.message += `\n受控执行器错误：${stderr.slice(-2000)}`;
      }
      throw error;
    }
    await assert.rejects(fs.access(path.join(root, "unexpected-codex.txt")));
  } finally {
    await client.close();
    if (transport) await transport.close();
    for (const key of ["AGENTFLOW_PROJECT_ROOT", "AGENTFLOW_AGY_BIN", "AGENTFLOW_CODEX_BIN", "AGENTFLOW_MODE"]) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}
export async function ready(call, runId) {
  let last;
  // 首次本地编译原生入口会增加启动耗时，仍要求真实状态进入验收且不接受错误。
  for (let i = 0; i < 200; i++) {
    const { snapshot } = await call("agentflow_status", { runId });
    last = snapshot;
    if (snapshot.phase === "AWAITING_REVIEW") return snapshot;
    if (["ERROR", "BLOCKED"].includes(snapshot.phase)) throw new Error(snapshot.activity);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`未收到对话验收请求：${JSON.stringify(last)}`);
}
export async function start(call, planPath, tasks = [task], policy = { rotateChats: false }) {
  const source = await call("agentflow_prepare_plan", { planPath });
  assert.equal(source.mode, "conversation");
  assert.equal(source.preparedId, undefined);
  const prepared = await call("agentflow_prepare_plan", { planPath, planHash: source.planHash, workflow: { ...workflow, tasks } });
  // 存量套件验证旧策略兼容；新默认策略由roundBudget套件直接通过MCP验证。
  return (await call("agentflow_start", { preparedId: prepared.preparedId, policy: { tokenLimitScope: 'task', ...policy } })).snapshot;
}
