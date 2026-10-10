import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgentFlow } from "./engine.mjs";
import {
  cursorForSnapshot,
  summarizePlans,
  summarizePrepared,
  summarizeSnapshot,
  waitForSnapshot
} from "./conversation.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const flow = new AgentFlow({ moduleDir: DIR });
await flow.init();

const INSTRUCTIONS = `
AgentFlow 只能由用户在 Codex 对话中明确要求运行时触发；普通开发请求不自动进入流程。先遵守项目 AGENTS.md 和 PROJECT_MEMORY.md。
用户要求运行计划时：
1. 调用 agentflow_list_plans，在对话中列出 docs/待实现的计划/ 内仍有未完成 Checklist 的文件；等待用户选定具体文件，不得代选。
2. 调用 agentflow_prepare_plan，在对话中用分阶段 - [ ] 清单解释每个节点的目标、依赖及验收条件；等待用户明确确认开始。执行中与收尾同步更新勾选状态。
3. 确认后调用 agentflow_start。随后以返回的 cursor 调用 agentflow_wait，每次最多等待 25 秒；在对话中及时报告当前节点、执行者、轮次、进度和 Codex 验收结果。运行期间持续等待，直到 WAITING_USER、BLOCKED、COMPLETED、ERROR 或 STOPPED；不要只给后台链接或让用户自行查看。
4. Antigravity 仅实施当前节点；Codex 独立验收。FAIL 会自动整改。PASS 到 WAITING_USER 后必须停下，在对话中说明验收结果，并请用户选择继续、重新验收或停止。只有用户明确选择后才调用 agentflow_control。
5. 用户询问进度时调用 agentflow_status；需要验收证据时调用 agentflow_details。用户说继续仅在 WAITING_USER 时使用 action=next；BLOCKED 或 ERROR 后仅在 allowedActions 包含 continue_fix 且用户确认时恢复当前节点，实施或验收中断重试不代表验收通过。
6. 用户操作入口始终是当前 Codex 对话，不要给用户网页控制台地址。
7. 计划扫描只反映未勾选 Checklist（含缩进子项，排除代码示例）；候选缺失、零待办或本次运行节点结束均不得解释为整份方案已验收完成或可以归档。
`.trim();

function result(data, message) {
  return { structuredContent: data, content: [{ type: "text", text: message }] };
}

function snapshotResult(snapshot) {
  return result({ snapshot, cursor: cursorForSnapshot(snapshot) }, summarizeSnapshot(snapshot));
}

function makeServer() {
  const server = new McpServer(
    { name: "agentflow", version: "1.1.1" },
    { instructions: INSTRUCTIONS }
  );

  server.registerTool("agentflow_list_plans", {
    description: "列出活跃计划的名称、路径及未勾选Checklist标记数（含子项，排除代码示例）；扫描不证明整份方案已验收完成。由Codex在对话中展示并等待用户选择。",
    inputSchema: {},
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async () => {
    const plans = await flow.listPlans();
    return result({ plans }, summarizePlans(plans));
  });

  server.registerTool("agentflow_prepare_plan", {
    description: "解析用户选定的计划，返回节点、依赖、验收条件；Codex 在对话中说明后等待用户确认开始。",
    inputSchema: { planPath: z.string().min(1) },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async ({ planPath }) => {
    const prepared = await flow.prepare(planPath);
    return result(prepared, summarizePrepared(prepared));
  });

  server.registerTool("agentflow_start", {
    description: "仅在用户明确确认开始后调用；启动 Antigravity 实施与 Codex 独立验收。",
    inputSchema: { preparedId: z.string().min(1) },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ preparedId }) => snapshotResult(await flow.start(preparedId)));

  server.registerTool("agentflow_status", {
    description: "读取当前运行状态，并在 Codex 对话中报告。",
    inputSchema: { runId: z.string().optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ runId }) => snapshotResult(await flow.status(runId || null)));

  server.registerTool("agentflow_wait", {
    description: "限时等待运行进度变化，返回对话可读的节点进度和续等 cursor；遇到人工闸门立即返回。",
    inputSchema: {
      runId: z.string().min(1),
      afterCursor: z.string().optional(),
      timeoutMs: z.number().int().min(0).max(25000).optional()
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ runId, afterCursor, timeoutMs }) => {
    const waited = await waitForSnapshot(flow, runId, afterCursor, timeoutMs);
    return result(waited, summarizeSnapshot(waited.snapshot));
  });

  server.registerTool("agentflow_control", {
    description: "只按用户在对话中的明确决定操作人工闸门：next / recheck / continue_fix / stop。",
    inputSchema: {
      runId: z.string().min(1),
      action: z.enum(["next", "recheck", "continue_fix", "stop"])
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ runId, action }) => snapshotResult(await flow.control(runId, action)));

  server.registerTool("agentflow_details", {
    description: "读取执行与 Codex 验收证据，供对话中解释 PASS、FAIL 或阻塞原因。",
    inputSchema: { runId: z.string().optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ runId }) => {
    const details = await flow.details(runId || null);
    return result({ details }, details ? JSON.stringify(details, null, 2) : "目前没有运行记录。");
  });

  return server;
}

await flow.recoverInterruptedRuns();
await makeServer().connect(new StdioServerTransport());
