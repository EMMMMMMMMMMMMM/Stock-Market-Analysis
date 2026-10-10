# AgentFlow 在 Codex 对话中的使用

AgentFlow 的用户入口是 Codex 软件中的对话。Codex 通过 MCP 工具选择计划、解释节点、汇报 Antigravity 实施与 Codex 验收进度，并在每个节点验收通过后等待用户决定。无需打开网页。

## 接入

项目依赖安装后，将本地 MCP 以标准输入输出方式注册到 Codex。Codex 会在使用工具时启动服务：

```bash
npm install
codex mcp add agentflow -- node "/Users/guowei/Documents/trae work/Stock-Market-Analysis/agentflow/index.mjs"
```

本机已完成注册。换机时请把上面的路径改为该机器的项目绝对路径。

## 对话流程

1. 用户说“运行 AgentFlow”或“执行计划”后，Codex 从 `docs/待实现的计划/` 列出带未完成 Checklist 的文件，等待用户选择具体文件。
2. Codex 解析被选文件，在对话中说明各节点目标、依赖与验收条件；用户明确确认开始后才启动。
3. Codex 在对话中报告当前节点、实施进度和验收结论。Antigravity 只做当前节点；Codex 独立验收，FAIL 自动整改。
4. 节点 PASS 后停在人工闸门。Codex 解释结果，用户在对话中回复“继续”“重新验收”或“停止”，再进入下一步。
5. 用户随时可以问“AgentFlow 现在进度如何”，Codex 读取权威状态回答。

### 执行中断后恢复当前节点

Antigravity 返回错误状态或启动退出后，流程停在 `BLOCKED / ANTIGRAVITY_NOT_SUCCESS`。用户明确要求恢复时，Codex 调用 `agentflow_control`，使用 `action=continue_fix` 重试当前节点：保留中断轮日志和已有改动，递增轮次，使用新执行会话并附上前轮待核查报告，独立验收沿用中断前的 Git 基线。重试成功仍须 Codex 验收；PASS 后停在人工闸门，不自动进入下一节点。重复恢复请求会被拒绝。

该入口还保留原有验收失败整改能力；其他阻塞类型可以停止，但不能直接按执行中断重试。已建立的旧 stdio 连接持有旧代码，修复后须重新加载服务；可通过同一 stdio MCP 服务建立新连接恢复原运行，不需重编译计划或改写运行状态文件。

Codex 独立验收进程异常时，若当前轮 Antigravity 已成功且实施快照完整，运行会停在 `ERROR / UNEXPECTED_ERROR`。用户明确要求重试后，同样使用 `action=continue_fix`；此时只重新执行当前轮的只读独立验收，保留实施结果、轮次和原始 Git 基线。验收 PASS 后停在人工闸门，FAIL 则按原流程自动进入下一轮整改。其他通用错误不开放此入口。

若服务在当前轮 Codex 验收中重启，且已记录该轮 Antigravity 成功结果和实施快照，`ERROR / SERVICE_RESTARTED` 也允许相同的只读验收恢复。进入下一节点或重新验收时会刷新运行所属进程，防止上一服务退出后误判新节点已中断。

若 Codex 明确返回 `BLOCKED / CODEX_BLOCKED` 且本轮实施成功、快照完整，用户要求重试时也只重新执行独立验收，不再次修改项目；没有实施证据的其他阻塞仍不能按此方式恢复。

普通开发请求不会自动触发 AgentFlow。业务计划必须由用户选定并确认开始。

## 扫描口径与完成状态

计划列表统计真实 Markdown 中的未勾选 Checklist 标记，包含缩进子项，排除围栏与缩进代码示例。标记数包含阶段、子项、验收与归档条件，不等于编译后的实施节点数。

没有候选计划、没有未勾选标记或本次运行节点全部通过，都不能替代整份方案的验收与归档证据。全勾但仍待验收的方案必须先据实恢复待办；AgentFlow 不会通过扫描自动认定其完成。

本次修复版本为 `1.1.1`。stdio 服务在连接建立时加载代码；已建立的旧连接需要重新连接才会使用新解析器与工具文案。修复已通过新启动服务的真实 MCP 扫描验证。

## 执行环境

`agy` 与 `codex` CLI 必须可用。可用 `AGENTFLOW_AGY_BIN` 和 `AGENTFLOW_CODEX_BIN` 指定绝对路径。Codex CLI 独立验收默认使用本机已验证可用的 `gpt-5.5`，可用 `AGENTFLOW_CODEX_MODEL` 覆盖；桌面会话当前模型可能与 CLI 登录支持的模型不同。Antigravity 使用 `gemini-3.8-flash-high`、`effort=high`，并开启自动批准权限。

运行状态和日志保存在项目根目录 `.agentflow/`。按照项目要求，该目录没有加入 Git 忽略规则；Git 快照验收会排除运行目录。
