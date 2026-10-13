import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("真实 stdio 工具包含未勾子项，排除示例和归档，且扫描不声明验收完成", async () => {
  // 准备隔离文档，真实启动服务，不调用计划编译或执行工具。
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-mcp-scan-"));
  const planPath = "docs/待实现的计划/设计方案_子项待办.md";
  const activeDir = path.dirname(path.join(root, planPath));
  const client = new Client({ name: "agentflow-scan-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../index.mjs", import.meta.url))],
    env: { AGENTFLOW_PROJECT_ROOT: root },
    stderr: "pipe",
  });
  try {
    await fs.mkdir(activeDir, { recursive: true });
    await fs.mkdir(path.join(root, "docs/已实现的计划"), { recursive: true });
    await fs.writeFile(path.join(root, planPath), "- [x] 实现\n  - [ ] 真实验收\n```md\n- [ ] 示例\n```\n");
    await fs.writeFile(path.join(activeDir, "设计方案_全勾待验收.md"), "# 等待验收\n- [x] 实现\n");
    await fs.writeFile(path.join(root, "docs/已实现的计划/设计方案_归档.md"), "- [ ] 归档记录\n");

    // 执行真实 MCP 协议的工具发现、列表扫描和状态查询。
    await client.connect(transport);
    const tools = await client.listTools();
    const listed = await client.callTool({ name: "agentflow_list_plans", arguments: {} });
    const status = await client.callTool({ name: "agentflow_status", arguments: {} });

    // 验收传输层输出、实时重扫和无真实业务执行的边界。
    assert.equal(client.getServerVersion().version, "1.4.0");
    assert.equal(tools.tools.length, 10);
    assert.match(client.getInstructions(), /零待办.*不得解释为.*验收完成/);
    assert.match(tools.tools.find((tool) => tool.name === "agentflow_list_plans").description, /扫描不证明.*验收完成/);
    assert.equal(listed.isError, undefined);
    assert.deepEqual(listed.structuredContent.plans.map(({ path, pendingCount }) => ({ path, pendingCount })), [{ path: planPath, pendingCount: 1 }]);
    assert.match(listed.content[0].text, /未勾选标记 1 项/);
    assert.match(listed.content[0].text, /不代表.*验收完成/);
    assert.equal(status.structuredContent.snapshot, null);

    await fs.writeFile(path.join(root, planPath), "- [x] 父项\n  - [x] 子项\n");
    const rescanned = await client.callTool({ name: "agentflow_list_plans", arguments: {} });
    assert.deepEqual(rescanned.structuredContent.plans, []);
    assert.match(rescanned.content[0].text, /未扫描到.*不代表.*验收完成/);
    assert.deepEqual(await fs.readdir(path.join(root, ".agentflow/runs")), []);
  } finally {
    await client.close();
    await transport.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
