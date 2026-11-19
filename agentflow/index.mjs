import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgentFlow } from "./engine.mjs";
import { workflowSchema, reviewSchema, policySchema } from "./contracts.mjs";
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
AgentFlow 只能由用户在 Codex 对话中明确要求运行时触发；普通开发请求不自动进入流程。先读 AGENTS.md、PROJECT_MEMORY.md 与 docs/规范/规范_AgentFlow控制.md，按任务行为、改动路径和关键词联合路由读取其余命中模块；代码实施／验收细则见 docs/规范/规范_工程开发与验收.md。
每轮清单记录命中模块与已读章节／来源；无法判断先只读定位，必要正文缺失或冲突不实施依赖改动，续接／交接时重核。读取规则不构成启动授权；测试前核查持久化／网络副作用。
涉及页面／组件展示的编排与验收按 docs/规范/规范_UI样式一致性.md 执行，读取 app/src/styles/global.css、app/src/theme.ts 和现有参考页面，保留组件／公共样式复用及桌面／窄屏、数据三态的视觉一致性完成条件；只保存截图或功能正常不足以通过，不把通用规范清单拆为额外业务任务。
2026-11-04用户最新计数规则优先：新批默认tokenLimitScope=round。新节点、同节点新一轮的Token额度及轮内执行/网络重试/失败计数归零；历史round序号、总Token和总执行次数保留审计，不用作新策略的跨轮阻断。同一轮接力/重连不刷新额度，本轮内部网络失败仍最多重试3次。旧task/batch须use_round_budget及roundBudgetUpdate={confirm:true,expectedScope,authorizationSource}正式迁移，核验退出/凭据/仓库，不派发模型；当前轮已用额度保留，下一轮才重置。后文累计额度和extend_rounds规则仅适用旧task/batch策略。聊天轮换与人工闸门仍保留。
用户要求运行计划时：
1. 调用 agentflow_list_plans，在对话中列出 docs/待实现的计划/ 内仍有未完成 Checklist 的文件；等待用户选定具体文件，不得代选。
2. 调用 agentflow_prepare_plan。默认对话模式先返回计划路径与哈希，当前 Codex 读取原文并用同一工具提交 workflow 与 planHash，无额外编译模型调用。节点只包含未完成实施项，排除代码示例、已完成项、未来观察和可选项。用分阶段 - [ ] 清单解释节点的目标、依赖与验收条件，等待用户确认开始。
3. 确认后调用 agentflow_start。用户明确要求整批连续推进时传policy.autoAdvance=true；用户指定总整改轮数时传policy.maxRounds，默认保留计划上限。用户于2026-10-12要求失败／长上下文时自动新开Work对话，按policy.rotateChats执行。以cursor调用agentflow_wait；未发生阶段变化只续等。AWAITING_REVIEW时由当前Codex只读核查原文、代码、调用链和必要测试，逐项提交agentflow_submit_review，不再启动额外Codex CLI。
4. FAIL必须提供repairPlan：每个阻塞问题的文件／行号／函数、触发条件、成因、影响、具体步骤、正常／异常／边界验收及验证命令。服务生成整改Checklist给Anti；只整改阻塞问题，建议放nonBlockingNotes。PASS在已授权autoAdvance批次自动进入下一项，否则WAITING_USER停人工闸门。所有恢复、换对话都保留总轮次上限，不自动扩展。
5. 用户询问进度时调用 agentflow_status；需要验收证据时调用 agentflow_details。用户说继续仅在 WAITING_USER 时使用 action=next；BLOCKED 后仅在 allowedActions 包含 continue_fix 且用户确认时恢复当前节点，执行中断重试不代表验收通过。 暂时性网络中断由执行层每隔30秒自动重连最多3次，新请求有效生成后清零连续计数；保留逻辑轮次、清理与累计预算，耗尽／永久错误才停人工恢复，不把init或历史重放当作连接恢复。
6. 用户操作入口始终是当前 Codex 对话，不要给用户网页控制台地址。
7. 计划扫描只反映未勾选 Checklist（含缩进子项，排除代码示例）；候选缺失、零待办或本次运行节点结束均不得解释为整份方案已验收完成或可以归档。
8. HANDOFF_REQUIRED时调用agentflow_handoff(action=context)和reserve；通过桌面list_projects找到相同projectRoot，用create_thread创建本地项目新对话，只传交接prompt，不fork旧历史、不另建worktree。拿到threadId后bind登记并展示新任务入口，旧对话结束控制。结果不明先检查已有对话，确认失败才creation_failed；缺少桌面工具时如实停在交接状态。不要使用普通CLI进程冒充桌面新对话。
9. 接手对话读交接文件，先生成并在.agentflow/claims/保存claimRequestId与receiverToken两个UUID；用它们及handoffId、claimToken调用claim，取得controllerToken。应答丢失或接手服务重启，用同一请求凭据重试；不能重新生成。后续验收和控制带controllerToken，不重新start或编译、不清零预算，不向旧对话发消息或复制历史。
10. 多节点批次默认最后进入TFINAL，只读核查全部前序与实际共用调用链的组合冒烟，提交原任务前缀条件及COMPOSITION裁定；整批通过才完成。planProgressChanged时对照approvedPlanFile核查仅更新进度与记录，PASS附planUpdateVerified证据；更改需求或验收标准需重新确认，不能替换原授权。
11. 总执行次数、Anti供应商total_tokens默认有独立上限；用户明确要求Token不限时启动policy.maxTotalTokens=null并记录authorizationSource，省略仍为1000000，用量继续累计，其他保护保留。重复失败无进展会阻塞；换对话不清零这些累计计数。新运行默认timeLimitScope=execution、maxDurationMs=3600000，每次模型许可发放起独立计时1小时，下一节点及中断重试重新计时，人工等待不消耗下次执行时间；不设置整批墙钟截止。旧运行未声明范围仍为batch，用户明确授权后可use_execution_timeout迁移，不清零次数／Token／轮次、不派发模型；仅显式batch沿用旧续时。Token用量不含本Codex聊天，也不是计费金额。STOPPING必须等待退出确认。recheck可指定历史taskId；真实仓库版本漂移须用户核查差异后accept_changes(confirmChanges=true)，不能自行接纳需求变化。仅文末agentflow:progress标记区的执行记录变化，可由当前Codex对照批准原文核查，提交accept_changes的planUpdateVerified={beforeHash,afterHash,evidence}恢复原闸门；保护正文、分支或HEAD变化均不能使用此入口，核对不派发模型、不清零或续期预算。旧运行未登记执行器时必须核实退出，用户确认后才stop(confirmLegacyExit=true)。
12. 用户明确要求新任务／新批次／重新开始时，先正式停止未结束的旧运行并确认退出，再prepare和start创建新runId，从本批首个待办节点第1轮、完成0项、执行0次及独立新预算开始；不继承旧轮次、耗用与到期阻塞，保留旧报告、已有代码和计划已完成勾选。计划、范围及启动已明确授权时不重复询问，不得误用continue_fix。恢复同一批次及自动换对话接力才沿用原runId与累计进度；不因额度耗尽自行开新批。
13. 达到MAX_REVIEW_ROUNDS且用户已明确再重试一次时，先用extend_rounds与roundExtension登记本次单轮授权，再continue_fix恢复已登记待办。必须传confirm、expectedLimit、expectedRound及实际authorizationSource；追加本身不启动模型，不改变累计用量或其他预算，不能替代用户授权。
14. MAX_TOKENS后只有用户明确提高本批有限上限才能update_token_limit，传tokenLimitUpdate={confirm:true,expectedLimit,maxTotalTokens,authorizationSource}；要求执行器退出、新上限高于累计用量，保留原run与全部计数，不派发模型。再continue_fix恢复，实施已成功时仅恢复验收，不重做或清零。
`.trim();

function result(data, message) {
  return { structuredContent: data, content: [{ type: "text", text: message }] };
}

function snapshotResult(snapshot) {
  return result({ snapshot, cursor: cursorForSnapshot(snapshot) }, summarizeSnapshot(snapshot));
}

function makeServer() {
  const server = new McpServer(
    { name: "agentflow", version: "1.4.0" },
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
    description: "准备用户选定计划：默认先返回原文路径及哈希，由当前 Codex 读取并提交 workflow 与 planHash；返回节点后等待用户确认开始。无需额外模型调用。",
    inputSchema: {
      planPath: z.string().min(1), planHash: z.string().optional(), workflow: workflowSchema.optional()
    },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async ({ planPath, workflow, planHash }) => {
    const prepared = await flow.prepare(planPath, { workflow, planHash });
    return result(prepared, summarizePrepared(prepared));
  });

  server.registerTool("agentflow_start", {
    description: "仅在用户明确确认开始后调用；启动 Antigravity 实施与 Codex 独立验收。",
    inputSchema: { preparedId: z.string().min(1), policy: policySchema.optional() },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ preparedId, policy }) => snapshotResult(await flow.start(preparedId, policy)));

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
    return result(waited, waited.snapshot ? summarizeSnapshot(waited.snapshot) : "状态未变化，沿用 cursor 继续等待。");
  });

  server.registerTool("agentflow_control", {
    description: "按用户决定next / recheck / continue_fix / stop；next保存推进目标并完成必要依赖复验后接续。旧批用resume_next携带advanceRestore恢复明确源/目标，record_progress携带recordUpdate逐文件核对记录变化，不伪造PASS；recheck可指定历史taskId。MAX_TOKENS后用户明确提高额度才能update_token_limit，用tokenLimitUpdate登记原上限、新上限及授权；保留全部计数，实施成功只恢复验收。MAX_REVIEW_ROUNDS后明确再重试一次才能extend_rounds。MAX_HANDOFFS后用户明确追加一次接力可用update_handoff_limit与handoffLimitUpdate，保留全部计数并仅准备原动作交接。登记不派发模型。旧批计时迁移用use_execution_timeout；真实版本漂移须用户核查后accept_changes，仅文末进度变化可用planUpdateVerified。",
    inputSchema: {
      runId: z.string().min(1),
      action: z.enum(["next", "recheck", "continue_fix", "stop", "accept_changes", "resolve_stalled", "extend_budget", "use_execution_timeout", "extend_rounds", "update_token_limit", "update_handoff_limit", "use_task_token_limit", "use_round_budget", "resume_next", "record_progress"]),
      roundBudgetUpdate: z.object({ confirm: z.literal(true), expectedScope: z.enum(['task', 'batch']), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      advanceRestore: z.object({ confirm: z.literal(true), sourceTaskId: z.string(), targetTaskId: z.string(), expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      recordUpdate: z.object({ expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/), evidence: z.string().trim().min(20).max(4000), updates: z.array(z.object({ file: z.string(), beforeVersion: z.string().nullable().optional(), beforeVersions: z.array(z.string().nullable()).min(1).optional(), afterVersion: z.string().nullable(), evidence: z.string().trim().min(10).max(2000) }).strict()).min(1) }).strict().optional(),
      controllerToken: z.string().uuid().optional(), taskId: z.string().optional(), confirmChanges: z.boolean().optional(), confirmLegacyExit: z.boolean().optional(),
      confirmNativeExit: z.boolean().optional(),
      planUpdateVerified: z.object({ beforeHash: z.string().regex(/^[a-f0-9]{64}$/), afterHash: z.string().regex(/^[a-f0-9]{64}$/), evidence: z.string().trim().min(20).max(4000) }).strict().optional(),
      budgetExtension: z.object({ confirm: z.literal(true), expectedDeadline: z.number().int().positive(), extensionMs: z.number().int().min(1000).max(86400000), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      roundExtension: z.object({ confirm: z.literal(true), expectedLimit: z.number().int().positive(), expectedRound: z.number().int().positive(), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      tokenScopeUpdate: z.object({ confirm: z.literal(true), expectedScope: z.literal("batch"), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      handoffLimitUpdate: z.object({ confirm: z.literal(true), expectedLimit: z.number().int().positive(), maxHandoffs: z.number().int().min(2).max(20), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      tokenLimitUpdate: z.object({ confirm: z.literal(true), expectedLimit: z.number().int().positive(), maxTotalTokens: z.number().int().positive(), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      timePolicyUpdate: z.object({ confirm: z.literal(true), expectedDeadline: z.number().int().positive().nullable(), maxDurationMs: z.number().int().min(1000).max(86400000), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      remediation: z.object({ summary: z.string().min(10), steps: z.array(z.string().min(5)).min(1), verification: z.string().min(5) }).strict().optional()
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ runId, action, controllerToken, ...options }) => snapshotResult(await flow.control(runId, action, controllerToken, options)));

  server.registerTool("agentflow_details", {
    description: "读取执行与 Codex 验收证据，供对话中解释 PASS、FAIL 或阻塞原因。",
    inputSchema: { runId: z.string().optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false }
  }, async ({ runId }) => {
    const details = await flow.details(runId || null);
    return result({ details }, details ? "详细证据见结构化结果；完整执行报告按 executionFile 读取。" : "目前没有运行记录。");
  });

  server.registerTool("agentflow_review_context", {
    description: "在 AWAITING_REVIEW 读取当前节点、验收条件和证据文件路径；当前 Codex 独立验收，代码变化会刷新请求编号。",
    inputSchema: { runId: z.string().min(1), controllerToken: z.string().uuid().optional() },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ runId, controllerToken }) => result(await flow.reviewContext(runId, controllerToken), "按结构化上下文独立验收，完成后用 requestId 提交逐项裁定；FAIL必须附详细repairPlan。"));

  server.registerTool("agentflow_submit_review", {
    description: "提交当前 Codex 的独立验收；FAIL须附repairPlan具体整改，拒绝缺项或陈旧裁定。PASS按显式批次授权推进，否则停人工闸门；重复失败／累计验收过多交接新对话，总预算不清零。",
    inputSchema: { runId: z.string().min(1), requestId: z.string().uuid(), review: reviewSchema, controllerToken: z.string().uuid().optional() },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ runId, requestId, review, controllerToken }) => snapshotResult(await flow.submitReview(runId, requestId, review, controllerToken)));

  server.registerTool("agentflow_handoff", {
    description: "新对话交接协议：context读取短交接、reserve预约桌面创建、bind登记实际threadId、claim由新对话一次性接手；创建确实失败才creation_failed。由当前Codex调用桌面create_thread，服务不会自行创建聊天。",
    inputSchema: {
      runId: z.string().min(1), action: z.enum(["context", "reserve", "bind", "claim", "creation_failed"]),
      handoffId: z.string().uuid().optional(), claimToken: z.string().uuid().optional(),
      controllerToken: z.string().uuid().optional(), reservationId: z.string().uuid().optional(),
      claimRequestId: z.string().uuid().optional(), receiverToken: z.string().uuid().optional(),
      repositoryAcceptance: z.object({ confirm: z.literal(true), expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/), authorizationSource: z.string().trim().min(5).max(2000) }).strict().optional(),
      threadId: z.string().min(1).optional(), error: z.string().min(1).optional()
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ runId, ...input }) => result(await flow.handoff(runId, input), "按交接协议继续；创建新对话必须使用桌面工具，领取成功后旧对话停止控制。"));

  return server;
}

await flow.recoverInterruptedRuns();
await makeServer().connect(new StdioServerTransport());
