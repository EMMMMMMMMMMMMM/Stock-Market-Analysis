# 设计方案_AgentFlow_Codex对话控制与项目接入

> 状态：对话式接入与中断恢复入口已验证；业务计划 T001 已启动但尚未独立验收，方案不归档。2026-09-30。

## 一、背景、目标与边界

用户希望直接在 Codex 软件的当前对话中控制 AgentFlow：查看可执行计划、理解每个节点、收到实施和验收进度，并在每个节点 PASS 后决定下一步。此前交付的本地网页控制台不符合这一交互要求。

本次将 MCP 工具及 Codex 对话作为用户控制入口。Codex 通过 stdio 启动 AgentFlow，承载 Antigravity 和 Codex 验收，不要求用户访问网址。只读取 `docs/待实现的计划/` 的活跃计划；不修改 B/S 算法、不自动启动业务计划、不自动越过人工闸门，也不为 `.agentflow/` 增加 Git 忽略规则。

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

- AgentFlow 仅使用 stdio MCP；旧 HTTP 兼容入口、令牌和端口配置已清理。
- 当前 Codex 对话不会动态载入新注册的具名 MCP 工具；本轮可通过同一 MCP 服务完成对话控制。尝试读取 Codex GUI 时本机 UI 自动化内核异常退出，因此新会话的具名工具显示尚待现场核验。
- 本机 Codex CLI 继承桌面模型 `gpt-6.1-sol` 时收到账号不支持错误；已在 AgentFlow 中为 CLI 单独指定经本机验证可用的 `gpt-5.5`，可用环境变量覆盖。未启动任何业务计划。

## 六、实施与验收记录

2026-09-30：此前网页控制台及隔离仓库闭环验证完成，但用户指出网页入口与实际需求不符。已改为 Codex 对话式 MCP（stdio 自动启动），移除网页控制工具、页面和浏览器检查脚本。MCP 客户端实际获取 7 个工具，计划列表直接返回中文文件名与未完成项；Vitest 3/3 通过；真实隔离仓库再次经 Antigravity 实施与 Codex CLI 验收 PASS，状态为 `WAITING_USER`。真实项目业务计划尚未选定或启动；方案保留在待实现计划栏，后续是否归档由用户确认。

## 七、旧入口清理（2026-09-30）

用户要求删除此前网页控制方案留下的无关文件。保留对话式 MCP、执行引擎、定向测试和隔离演练脚本；移除无人使用的状态页、HTTP 传输与令牌、旧启动脚本。运行数据目录在后续正式执行时仍由引擎创建，不增加 Git 忽略规则。

### 准备（依赖：确认 Codex 注册方式；验收点：无误删运行资产）

- [x] 核对当前 MCP 为 stdio，确认 `status.html`、HTTP 入口、令牌及端口只服务旧界面。（证据：`codex mcp get agentflow`、`agentflow/index.mjs`、全库引用检索）

### 实现（依赖：准备完成；验收点：只保留对话入口）

- [x] 删除旧状态页和无用令牌，移除 HTTP 传输、端口配置与旧启动脚本。（证据：`agentflow/status.html` 与 `.agentflow/mcp-token.txt` 删除；`agentflow/index.mjs` 仅保留 stdio；`agentflow/config.json`、`package.json` 不再含端口和 HTTP 启动脚本）
- [x] 同步接入说明和记忆，移除 `.gitignore` 中与用户要求冲突的 `.agentflow/` 忽略项。（证据：`agentflow/INTEGRATE.md`、`.gitignore`；`git check-ignore` 对运行目录返回未忽略）

### 验证（依赖：实现完成；验收点：Codex 对话工具与执行逻辑可用）

- [x] 复跑定向测试，检查 7 个 MCP 工具仍可列出计划并返回中文摘要。（证据：`npm run agentflow:check` 3/3；MCP stdio 客户端发现 7 个工具和候选计划）
- [x] 检查文件引用、Codex MCP 注册及 Git 差异，确认无残留旧入口。（证据：`codex mcp get agentflow` 显示 enabled/stdio、无环境变量；`node --check agentflow/index.mjs` 与 `git diff --check` 通过；全库引用仅剩历史记录）

2026-09-30 清理结果：旧状态页、HTTP 兼容接口、端口配置、旧启动脚本和令牌已移除；对话式 MCP 工具和执行引擎保留。运行目录以后会随真实流程生成并按用户要求显示在 Git 工作区中。未启动业务计划。

## 八、Checklist 扫描与完成语义修复（2026-09-30）

用户已要求修复缩进子项漏读及扫描结果被误解为整体完成的问题。本节是普通开发修复，不启动业务计划执行流程。

### 准备（依赖：已复现解析缺陷；验收点：扫描与读取规则一致）

- [x] 核对 `engine.mjs:listPlans/readPlan`、对话摘要和既有测试，确认顶层正则漏掉子项；方案全勾仅表示没有扫描到待办，不能代替独立验收。

### 实现（依赖：准备完成；验收点：真实子项被纳入，代码示例被排除）

- [x] 提取共享 Markdown Checklist 解析器，支持缩进及常见列表标记，排除围栏代码块与缩进代码示例；列表和读取共用该结果。（证据：`agentflow/plan-checklist.mjs`、`engine.mjs:listPlans/readPlan`；扫描/读取19组边界测试通过）
- [x] 对话输出明确“未勾选标记数”与“已验收完成”的区别；零待办不声明完成，本次运行节点结束也不等于整份方案完成或可归档。（证据：`conversation.mjs`、`runner.mjs`、`index.mjs`、`agents.mjs`；空列表、候选计数与运行完成摘要3组测试通过）

### 验证（依赖：实现完成；验收点：行为测试与真实 stdio MCP 通过）

- [x] 定向覆盖父项已勾/子项未勾、纯子项待办、全勾但待验收、围栏/缩进代码示例、归档目录排除与读取拒绝；回归原有执行、停止和人工闸门。（证据：Node24执行 `npm run agentflow:check`，3文件/26项通过；新增行为测试修复前18失败/1通过，最终修复后22/22通过）
- [x] 通过真实 stdio MCP 客户端读取工具列表、扫描当前 AI 诊断方案及核对摘要；不启动真实业务计划。（证据：`mcpScan.test.mjs` 真实传输测试通过，7工具、版本1.1.1、子项计数与文件修改后实时重扫正确；实际项目新服务读取AI方案含缩进标记并明确不代表验收完成，运行记录为空）
- [x] 同步接入说明、AI方案相关修复状态与项目记忆，记录验证证据。（证据：`agentflow/INTEGRATE.md`、AI方案§6.5、`PROJECT_MEMORY.md`及实现/生产记忆）

2026-09-30修复结论：解析与完成语义修复已通过上述回归及真实stdio传输验证；只改AgentFlow计划扫描、相关摘要和编译约束，不修改AI诊断业务逻辑，不启动业务计划，不归档方案。已建立的桌面MCP连接仍持有旧进程，须重新连接后加载1.1.1；新启动服务已验证新规则有效。此次没有浏览器界面改动，验收使用真实MCP协议；既有3项引擎回归使用隔离执行器验证控制流程，并非重新调用真实Antigravity/Codex业务实施。

## 九、桌面对话连接复验（2026-09-30）

- [x] 连接检查：当前对话实际调用具名 MCP 工具 `agentflow_list_plans` 正常响应。
- [x] 规则复验：AI诊断量化基准方案返回20个未勾选标记（含缩进子项），输出明确“扫描只读取 Checklist 标记，不代表整份方案已验收完成；标记数不等于实施节点数，归档还须满足项目归档闸门”。此前旧连接仅返回10项及旧版文案，当前连接已加载修复规则。
- [x] 状态同步：两栏台账、项目总索引与生产状态记忆更新为当前连接已验证；本次仅调用扫描工具，未启动业务计划，未执行归档。

## 十、执行中断恢复入口（2026-09-30）

首个业务运行 `run_munu6k4b_b7b97b73` 在 T001 第1轮因 Antigravity 服务返回 EOF 停在 `BLOCKED / ANTIGRAVITY_NOT_SUCCESS`，尚未进入独立验收。用户已明确授权修复恢复入口并继续本批。本节只补齐该中断类型的当前节点重试，不扩大到下一节点或自动归档。

- [x] 准备：核对运行状态、控制入口和执行日志；确认原入口只接受验收失败，执行中断没有可用恢复操作。
- [x] 实现：共用恢复条件判定；执行中断和启动退出允许 `continue_fix`，新增轮次保留原日志、原始验收基线与当前节点；其他阻塞仍可停止。（证据：`recovery.mjs`、`engine.mjs`、`runner.mjs`、`agents.mjs`）
- [x] 验证：隔离执行器经真实 stdio MCP 覆盖服务中断、启动退出、恢复、重复恢复拒绝、日志与原验收基线保留、未验收禁止下一节点及 PASS 人工闸门；Node24 运行 `node node_modules/vitest/vitest.mjs run agentflow/__tests__ --testTimeout 15000`，3文件/30项通过。
- [ ] 恢复：通过新加载的 stdio MCP 对原运行执行恢复并等待 T001 验收；记录实际裁定，不将执行报告当作独立 PASS。

2026-09-30恢复实测：原运行经新加载stdio MCP从第1轮恢复至第2轮；第2轮启动受本地权限限制退出，兼容入口修复后恢复至第3轮，第3轮再次返回EOF且未进入Codex验收。恢复入口工作正常，0/8节点通过。已补齐重试启用新执行会话并保留前轮报告的逻辑，30项回归再次通过；第4轮启动被自动审批拒绝，原因是向Antigravity/Google Cloud Code发送项目上下文与前轮报告缺少明确目的地授权，等待用户批准，不绕过审批。

2026-09-30授权补齐：用户明确允许 Antigravity／Google Cloud Code 处理本批必要项目代码、方案和前轮报告，并要求以后同类处理自动允许；范围已写入用户偏好分卷和项目总索引，PASS人工闸门仍保留。重新申请后自动审批放行，原运行T001第4轮已以新执行会话启动。

2026-09-30 第 4~5 轮复查与提交：第 4 轮经授权启动后，Codex 独立只读验收裁定为 FAIL，提出两项阻塞（I001: 未知阶段仍可能输出“健康同步共振”健康结论；I002: AC004 阈值边界与刷新后缺项含义测试证据不足）。第 5 轮实施已提交，在保留工作区的基础上针对两项阻塞完成专项修复、全矩阵单测（11项通过）与真实无头 Chrome 端到端验收；T001 再次进入 Codex 独立验收。此次重点复查上轮的两项阻塞；只有它们通过复验，本批才能进入人工闸门。

