# AgentFlow 在 Codex 对话中的使用

AgentFlow 的用户入口是 Codex 软件中的对话。Codex 通过 MCP 工具选择计划、解释节点、汇报 Antigravity 实施与 Codex 验收进度，并在每个节点验收通过后等待用户决定。无需打开网页。

## 接入

项目依赖安装后，将本地 MCP 以标准输入输出方式注册到 Codex。Codex 会在使用工具时启动服务：

```bash
npm install
codex mcp add agentflow --env AGENTFLOW_TRANSPORT=stdio -- node "/Users/guowei/Documents/trae work/Stock-Market-Analysis/agentflow/index.mjs"
```

本机已完成注册。换机时请把上面的路径改为该机器的项目绝对路径。根目录 `npm run agentflow` 仍可启动本机 HTTP MCP 后台，供兼容旧接入或诊断使用，但不是日常对话控制的必要步骤。

## 对话流程

1. 用户说“运行 AgentFlow”或“执行计划”后，Codex 从 `docs/待实现的计划/` 列出带未完成 Checklist 的文件，等待用户选择具体文件。
2. Codex 解析被选文件，在对话中说明各节点目标、依赖与验收条件；用户明确确认开始后才启动。
3. Codex 在对话中报告当前节点、实施进度和验收结论。Antigravity 只做当前节点；Codex 独立验收，FAIL 自动整改。
4. 节点 PASS 后停在人工闸门。Codex 解释结果，用户在对话中回复“继续”“重新验收”或“停止”，再进入下一步。
5. 用户随时可以问“AgentFlow 现在进度如何”，Codex 读取权威状态回答。

普通开发请求不会自动触发 AgentFlow。业务计划尚未由用户选定或启动。

## 执行环境

`agy` 与 `codex` CLI 必须可用。可用 `AGENTFLOW_AGY_BIN` 和 `AGENTFLOW_CODEX_BIN` 指定绝对路径。Codex CLI 独立验收默认使用本机已验证可用的 `gpt-5.5`，可用 `AGENTFLOW_CODEX_MODEL` 覆盖；桌面会话当前模型可能与 CLI 登录支持的模型不同。Antigravity 使用 `gemini-3.8-flash-high`、`effort=high`，并开启自动批准权限。

运行状态、日志与 HTTP 兼容入口令牌保存在项目根目录 `.agentflow/`。按照项目要求，该目录和令牌没有加入 Git 忽略规则；Git 快照验收会排除运行目录。
