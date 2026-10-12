import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AgentFlow } from "../agentflow/engine.mjs";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-live-"));
const planPath = "docs/待实现的计划/设计方案_流程演练.md";
let flow;
let runId;
process.env.AGENTFLOW_PROJECT_ROOT = root;
process.env.AGENTFLOW_MODE = "cli";

try {
  await fs.mkdir(path.join(root, "docs", "待实现的计划"), { recursive: true });
  await fs.writeFile(path.join(root, "AGENTS.md"), "# 演练约束\n仅修改当前计划要求的文件。代码和文档注释使用简体中文。\n", "utf8");
  await fs.writeFile(path.join(root, "PROJECT_MEMORY.md"), "# 演练记忆\n这是临时隔离仓库。\n", "utf8");
  await fs.writeFile(path.join(root, planPath), `# 设计方案_流程演练

## 背景与目标
验证 AgentFlow 调用真实 Antigravity CLI 和 Codex CLI。

## Checklist
### 准备
- [x] 创建隔离仓库。
### 实现
- [ ] 在仓库根目录创建 probe.txt，内容为 agentflow-ok，末尾可有换行。
### 验证
- [ ] 验收 probe.txt 的内容去除首尾空白后必须完全等于 agentflow-ok。

## 验收
文件必须存在且内容准确。只修改此演练所需的文件。
`, "utf8");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init"], { cwd: root });

  flow = new AgentFlow({ moduleDir: path.resolve("agentflow") });
  await flow.init();
  const prepared = await flow.prepare(planPath);
  assert.ok(prepared.tasks.length >= 1, "计划应产生节点");
  process.stdout.write(`Codex 解析得到 ${prepared.tasks.length} 个节点。\n`);
  const started = await flow.start(prepared.preparedId);
  runId = started.runId;
  let result;
  for (let i = 0; i < 120; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    result = await flow.status(runId);
    if (["WAITING_USER", "BLOCKED", "ERROR", "STOPPED"].includes(result.phase)) break;
  }
  assert.equal(result.phase, "WAITING_USER", `${result.phase}：${result.activity}`);
  assert.equal((await fs.readFile(path.join(root, "probe.txt"), "utf8")).trim(), "agentflow-ok");
  assert.equal(result.lastReview?.verdict, "PASS");
  process.stdout.write(`真实闭环通过：${result.phase}，Codex 验收 ${result.lastReview.verdict}。\n`);
} finally {
  if (flow && runId) {
    const status = await flow.status(runId);
    if (["QUEUED", "ANTIGRAVITY_EXECUTING", "CODEX_REVIEWING", "CODEX_RECHECKING"].includes(status?.phase)) {
      await flow.control(runId, "stop");
    }
  }
  await fs.rm(root, { recursive: true, force: true });
}
