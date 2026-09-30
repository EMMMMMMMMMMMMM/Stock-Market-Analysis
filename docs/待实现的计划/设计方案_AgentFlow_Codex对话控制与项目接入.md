# 设计方案_AgentFlow_Codex对话控制与项目接入

> 状态：对话式接入与隔离演练已验证；业务计划尚未启动，归档待用户确认。2026-09-30。

## 一、背景、目标与边界

用户希望直接在 Codex 软件的当前对话中控制 AgentFlow：查看可执行计划、理解每个节点、收到实施和验收进度，并在每个节点 PASS 后决定下一步。此前交付的本地网页控制台不符合这一交互要求。

本次将 MCP 工具及 Codex 对话作为用户控制入口。后台仍可使用本机服务承载长时间运行的 Antigravity 和 Codex 验收，不要求用户访问网址。只读取 `docs/待实现的计划/` 的活跃计划；不修改 B/S 算法、不自动启动业务计划、不自动越过人工闸门，也不为 `.agentflow/` 或令牌增加 Git 忽略规则。

## 二、方案设计

- Codex 在对话中调用 `agentflow_list_plans`，展示计划名称及未完成项，等待用户选择；`agentflow_prepare_plan` 返回节点、依赖与验收项，Codex 解释后等待用户确认开始。
- 用户确认后 `agentflow_start` 启动当前计划。新增有时限的 `agentflow_wait`，由 Codex 在本轮对话中等待重要状态变化并用文字报告；用户询问进度时调用 `agentflow_status` / `agentflow_details`。
- Antigravity 只执行当前节点，Codex 独立验收。FAIL 按现有规则自动整改；PASS 停在 `WAITING_USER`，由 Codex 说明结果及可选操作，用户在对话中回复继续、重新验收或停止，随后 Codex 调用 `agentflow_control`。
- MCP 返回的文本应包含可直接用于对话的计划、节点、状态与验收摘要。移除把网页链接和 MCP Apps 卡片当作必要入口的工具与说明。后台运行状态仍以 `.agentflow/runs/<runId>/state.json` 为权威源。

## 三、分阶段 Checklist

### 准备（依赖：项目规范和现有 AgentFlow；验收点：交互偏差明确）

- [x] 读取项目约束、方案规范、AgentFlow 接入文档与 MCP/执行引擎。（证据：`AGENTS.md`、`PROJECT_MEMORY.md`、`agentflow/index.mjs`、`agentflow/engine.mjs`）
- [x] 确认当前注册的是 Codex MCP 工具，但工具指令把网页控制台设为入口。（证据：`codex mcp get agentflow`、`agentflow/index.mjs`）

### 实现（依赖：准备完成；验收点：全流程可在对话中表达）

- [x] 将 MCP 指令和工具返回改为对话优先，移除网页入口要求；让计划、节点、状态信息直接可读。（证据：`agentflow/index.mjs`、`agentflow/conversation.mjs`；MCP 工具列表仅含对话工具）
- [x] 增加限时等待状态变化的工具，支持 Codex 在聊天中持续汇报，并保留 PASS 后的人工决定闸门。（证据：`agentflow/conversation.mjs:waitForSnapshot`、`agentflow/__tests__/engine.test.mjs`；真实隔离演练停在 `WAITING_USER`）
- [x] 更新 `AGENTS.md`、接入说明、计划台账和记忆，统一为对话控制口径。（证据：`AGENTS.md`、`agentflow/INTEGRATE.md`、两栏 README、`PROJECT_MEMORY.md`）

### 验证（依赖：实现完成；验收点：对话节点和边界可追溯）

- [x] 定向测试计划列表、节点预览、状态等待、PASS 人工闸门和异常边界；复跑原有执行闭环。（证据：`npm run agentflow:check` 3/3 通过；`node scripts/verify_agentflow_live.mjs` 真实 Antigravity→Codex PASS，停在 `WAITING_USER`）
- [x] 检查 Codex MCP 实际注册和工具返回内容，确认无需给用户打开网址；记录当前会话的工具发现限制。（证据：`codex mcp get agentflow` 显示 enabled/stdio；MCP 客户端读取 7 个对话工具及中文计划列表；本会话工具目录未动态刷新，但仍可通过同一服务在当前对话中控制）

## 四、验收准则

1. 用户只需在 Codex 对话中表达选择和决定，不需访问网页；工具文本直接包含计划、节点、进度和验收结论。
2. 未经用户选择具体文件及确认开始，不调用启动；PASS 后不自动进入下一节点。
3. 等待工具在有状态变化或时限到达时返回，不无限阻塞对话；停止和异常可明确报告。
4. 既有 Antigravity→Codex 执行闭环及运行状态持久化通过回归测试；现有未提交业务改动不受影响。

## 五、评审要点

- 后台 MCP 服务可以使用本机地址作为内部传输，但该地址不是交互入口，不发给用户作为操作步骤。
- 当前 Codex 对话不会动态载入新注册的具名 MCP 工具；本轮可通过同一 MCP 服务完成对话控制。尝试读取 Codex GUI 时本机 UI 自动化内核异常退出，因此新会话的具名工具显示尚待现场核验。
- 本机 Codex CLI 继承桌面模型 `gpt-6.1-sol` 时收到账号不支持错误；已在 AgentFlow 中为 CLI 单独指定经本机验证可用的 `gpt-5.5`，可用环境变量覆盖。未启动任何业务计划。

## 六、实施与验收记录

2026-09-30：此前网页控制台及隔离仓库闭环验证完成，但用户指出网页入口与实际需求不符。已改为 Codex 对话式 MCP（stdio 自动启动），移除网页控制工具、页面和浏览器检查脚本。MCP 客户端实际获取 7 个工具，计划列表直接返回中文文件名与未完成项；Vitest 3/3 通过；真实隔离仓库再次经 Antigravity 实施与 Codex CLI 验收 PASS，状态为 `WAITING_USER`。真实项目业务计划尚未选定或启动；方案保留在待实现计划栏，后续是否归档由用户确认。
