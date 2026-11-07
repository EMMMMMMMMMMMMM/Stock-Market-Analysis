# AgentFlow 在 Codex 对话中的使用

2026-11-03补修：网络重连前因计划记录保护中断，且本轮尚无最终实施报告时，正式进度核查可凭同轮执行／原生退出／网络重试身份和磁盘ERROR结果恢复实施中断闸门；上一轮FAIL保留。核查不派发模型；continue_fix消费一次恢复凭据后沿原轮次重试，累计预算不清零。当前轮已有验收请求、最终报告、身份不符或非网络失败仍拒绝，不将错误报告转换为SUCCESS。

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
2. `agentflow_prepare_plan` 默认先返回原计划路径与内容哈希。当前 Codex 读取原文，再用同一工具提交 `workflow` 与 `planHash`；程序校验结构、顺序依赖和哈希后保存节点，不启动额外编译模型。Codex 说明目标、依赖与验收条件；用户明确确认开始后才启动。
3. Antigravity 只做当前节点；实施完成进入 `AWAITING_REVIEW`。当前 Codex 调用 `agentflow_review_context`，按原计划相关章节、真实代码和必要测试独立验收，再调用 `agentflow_submit_review` 提交 `runId`、`requestId` 和逐项裁定。FAIL 必须附结构化 `repairPlan`，服务生成中文分阶段整改文件交给 Anti。执行报告仅作线索；默认沿用计划的 3 轮上限，启动时可按用户明确要求调整 `policy.maxRounds`。
4. 未授权批次在 PASS 后停人工闸门，用户选择继续、重新验收或停止；用户明确要求批次连续推进时，启动保存 `policy.autoAdvance=true`，PASS 自动下一节点。新多节点批次最后还须TFINAL组合验收，全部通过才结束运行。
5. 用户随时可以问“AgentFlow 现在进度如何”，Codex 读取权威状态回答。

### 新批次与恢复旧批次

用户明确要求新任务／新批次／重新开始时，走prepare→start建立新runId：从本批首个待办节点第1轮开始，completedTasks=0、budget.executions=0，独立计算本批用量与期限，不继承旧批次阻塞、轮次或已耗用预算。任务编号可保留T004等原计划编号，第1轮不等于退回T001。原有代码、已完成Checklist和历史报告保留；不删除旧state.json或改写旧批次统计。存在未结束运行时，先正式stop并确认退出，再启动新批。

计划、节点范围和新批启动已获用户明确授权时，沿用该授权，不重复选计划或询问开始，也不得用continue_fix冒充新批。用户仅说恢复／继续同一批次时才保留原runId；自动换对话接力也属于恢复，不自动重置。不能仅因旧批次额度耗尽就自行创建新批绕过限制，须以用户明确的新批意图为依据。

### 执行中断后恢复当前节点

达到`MAX_REVIEW_ROUNDS`且用户获知上限后明确再重试一次时，使用正式`agentflow_control(action="extend_rounds",roundExtension={confirm:true,expectedLimit,expectedRound,authorizationSource})`登记本次单轮授权。要求当前待办恰为原上限加一、执行器已确认清空、控制凭据及仓库版本一致、其他预算未耗尽；登记只增加一轮上限，不派发模型，不更改累计用量、任务原上限或下一节点。再通过`continue_fix`消费该待办，不再次递增；重复或失效参数拒绝。旧stdio连接需重连加载新字段。此入口不能代替用户授权，也不因换对话自动追加。

本轮许可发放前，本机身份探测被沙箱拒绝时，必须保留该轮、累计次数与错误。仅旧执行器已核实清空且其身份轮次早于当前轮、当前无执行器登记的精确“系统启动身份探测失败”可按原轮重试；本轮已有许可、未知身份或其他原生错误均不据此放行。需要沙箱外运行时按审批执行，审批拒绝不得改用间接入口绕过。

2026-10-16起新运行默认`timeLimitScope="execution"`、`maxDurationMs=3600000`：从每个执行器取得模型许可起，单独最多1小时；下一节点及中断后的新派发重新计时。整批`budgetDeadline=null`，前一节点用55分钟，后一节点仍有完整1小时。人工等待／当前Codex对话验收没有模型执行器，不占下一次时长；执行器内部的网络等待仍计入本次时长，无法从供应商流式协议精确扣除。真正单次超时会清理本执行器，记为`EXECUTION_TIMEOUT`，用户要求重试时走continue_fix，无需批次续时。

旧运行缺少`timeLimitScope`仍按历史batch约定解释。用户授权取消旧截止后，调用正式`agentflow_control(action="use_execution_timeout",timePolicyUpdate={confirm:true,expectedDeadline,maxDurationMs:3600000,authorizationSource})`；要求执行器已确认退出、期限与版本匹配，在锁内记录迁移审计、清空批次deadline。保留运行／节点／轮次／Token／次数及报告，不启动模型，不解除其他阻塞；仅原MAX_DURATION转换为可恢复闸门。旧MCP连接须重新连接加载新参数。

只有显式`timeLimitScope="batch"`或尚未迁移的旧运行仍支持`extend_budget`：用户明确追加后校验旧期限、退出证明及其他累计预算，记录授权后续时。默认单次执行模式不再需要重复续时，也拒绝使用旧续时接口。

旧连接中的start仍可能使用旧默认值。Codex应检查工具是否暴露timeLimitScope／use_execution_timeout；若没有，自行通过Client与StdioClientTransport连接同一agentflow/index.mjs并执行正式工具，不直接改state.json。新批启动后必须核对policy.timeLimitScope=execution、budgetDeadline=null；当前已通过该新连接完成真实批次迁移，无需用户手工续时。

Antigravity 返回可辨认的暂时性网络错误（EOF、连接重置／拒绝／超时或502～504）时，先确认原生执行器清空，再每隔30秒自动重连，首次失败最多追加3次。初始化、工具执行或历史重放不清零；当前新请求的有效模型生成响应或SUCCESS会清零连续重试计数，之后再次断线从1开始。自动重连保留当前逻辑轮次与已有改动，每次重连创建新执行会话，避免CLI累计错误／Token重放；每次模型许可仍累计执行次数和Token并独立计时，日志写入该轮network-retry子目录。等待期间可停止，派发前复核代次、仓库／批准正文、租约与预算。执行开始已收到真实生成后出现的地区错误也按中断重连；启动即地区拒绝、永久性鉴权及业务错误不自动重试；未知原生清理与单次执行超时也不自动重跑。三次重连耗尽或非网络失败后，流程停在 `BLOCKED / ANTIGRAVITY_NOT_SUCCESS`（显式超时仍保留EXECUTION_TIMEOUT）。用户明确要求恢复时，Codex 调用 `agentflow_control`，使用 `action=continue_fix` 重试当前节点：保留中断轮日志和已有改动，递增轮次，使用新执行会话并附上前轮待核查报告，独立验收沿用中断前的 Git 基线。重试成功仍须 Codex 验收；PASS 后停在人工闸门，不自动进入下一节点。重复恢复请求会被拒绝。

该入口还保留原有验收失败整改能力；其他阻塞类型可以停止，但不能直接按执行中断重试。已建立的旧 stdio 连接持有旧代码，修复后须重新加载服务；可通过同一 stdio MCP 服务建立新连接恢复原运行，不需重编译计划或改写运行状态文件。

Codex 独立验收进程异常时，若当前轮 Antigravity 已成功且实施快照完整，运行会停在 `ERROR / UNEXPECTED_ERROR`。用户明确要求重试后，同样使用 `action=continue_fix`；此时只重新执行当前轮的只读独立验收，保留实施结果、轮次和原始 Git 基线。验收 PASS 后停在人工闸门；FAIL 按复验流程撤回通过进度，用户确认继续整改后再进入实施。其他通用错误不开放此入口。

若服务在当前轮 Codex 验收中重启，且已记录该轮 Antigravity 成功结果和实施快照，`ERROR / SERVICE_RESTARTED` 也允许相同的只读验收恢复。进入下一节点或重新验收时会刷新运行所属进程，防止上一服务退出后误判新节点已中断。

若 Codex 明确返回 `BLOCKED / CODEX_BLOCKED` 且本轮实施成功、快照完整，用户要求重试时也只重新执行独立验收，不再次修改项目；没有实施证据的其他阻塞仍不能按此方式恢复。

普通开发请求不会自动触发 AgentFlow。业务计划必须由用户选定并确认开始。

### 对话验收与用量

新运行默认 `mode=conversation`，计划理解与独立验收都由当前对话完成，额外 Codex CLI 调用为 0。`AWAITING_REVIEW` 是程序等待 Codex 核查的阶段，不是已通过；Codex 应继续验收，只有未开启批次连续推进的 `WAITING_USER / NODE_PASSED` 才停在用户闸门。当前对话暂停或服务重启时，请求保留，可重新读取上下文。

每个裁定绑定节点、轮次、请求编号及 Git 内容指纹（包含未跟踪文件内容和 HEAD）。代码变化后旧裁定被拒绝，重新读取上下文获得新请求并核查变化。验收条件必须完整且证据非空；UNKNOWN、遗漏或阻塞问题不能 PASS；重复提交及停止后的提交会被拒绝。BLOCKED 后用户明确要求恢复时，`continue_fix` 只重做对话验收，不再次实施。重新验收 FAIL 会撤销原通过进度并进入整改。

同节点整改继续原 Antigravity 会话，只发送当前阻塞反馈；进入下一节点清空会话，避免跨节点历史不断累积。状态默认只含短摘要，时间线、验收条件与问题按需读取。`agentflow_wait` 在没有阶段变化时返回 `snapshot=null` 和续等 cursor，细碎工具进度不会反复唤醒对话；要查即时进度可调用 `agentflow_status`。`agentflow_details` 返回执行报告文件路径，不重复灌入全文；完整错误和历史可按 `stateFile` 读取。

`tokenUsage` 仅累计 Antigravity 实际返回的 `inputTokens / outputTokens / thinkingTokens / cacheReadTokens / totalTokens`，缺失表示未知。缓存和思考单列，不再加进供应商 total；该字段不含当前 Codex 对话，也不是计费金额。实际节省需要同类真实任务对比，输出字符量只用于衡量上下文大小。

### 详细整改与全新对话接力

默认新对话模式要求 FAIL 的 `repairPlan` 对应全部阻塞问题。每个改动项含 `issueId / file / line / symbol / trigger / cause / impact / steps`，`acceptance` 含正常、异常、边界，`verification` 含实际验证操作及预期结果；不能用“优化一下”代替修法。文件位置使用项目相对路径。程序生成 `repair-<请求编号>.md`，Anti读取后按准备／实现／验证清单整改；旧CLI裁定保持兼容。

默认 `policy.rotateChats=true`、`rotateAfterFailures=2`、`maxReviewsPerChat=3`、`maxHandoffs=6`。连续2次FAIL或单对话累计3次验收时，在下一次执行／验收前进入 `HANDOFF_REQUIRED`，总轮次先检查上限，换对话不会让失败预算归零。验收次数是上下文长度的代理，程序无法读取当前聊天的精确上下文Token；阈值可按任务调整。

1. 当前 Codex 调用 `agentflow_handoff(action=context)` 获取交接提示与文件路径，再 `reserve` 领取一次桌面创建预约。
2. 调用桌面 `list_projects` 找到交接文件内 `projectRoot` 对应项目，`create_thread` 创建本地项目新对话，只传短提示。不 fork、不复制旧历史、不另建 worktree；没有桌面能力则保留交接状态如实说明。服务端只提供协议，不自行操作桌面。
3. 得到桌面实际 `threadId` 后 `bind` 登记，`wait_threads` 核实接手进度，再展示新对话入口并结束旧对话控制。创建结果不明时先查询已有对话，确认失败才能 `creation_failed` 释放预约重试；不能盲目连开对话。
4. 新对话读取项目规范与交接 JSON，以文件内 `runId / handoffId / claimToken` 调用 `claim`。领取一次性交接后服务自动恢复当前节点，返回 `controllerToken`；后续验收和控制带此凭据。不能重新 start、重新编译、清零总轮次或重做已通过节点。
5. 新对话继续相同循环；接手同时清空 Anti 会话。代码变化仍需重新取得验收请求；有足够证据才能PASS。没有批次连续授权仍停在人工闸门。

不同对话通常对应不同 MCP 进程，运行状态使用文件锁协调；一次交接只领取一次，控制代次更新后旧凭据失效。凭据用于协调任务，服务无法独立验证调用者的桌面身份；创建成功与否以桌面工具返回为准。完整状态、整改及证据保存在 `.agentflow/runs/`，交接文件只传当前任务和必要前序证据引用。

### 兼容原 CLI 流程

设置 `AGENTFLOW_MODE=cli` 可显式采用额外 Codex CLI 编译与验收。没有 `mode` 字段的旧运行及旧准备记录继续采用 CLI 流程，避免执行中改变验收方式；旧运行沿用原任务上限。历史真实双 CLI 演练脚本 `scripts/verify_agentflow_live.mjs` 显式选择 CLI，手动运行仍会调用真实模型。

## 扫描口径与完成状态

计划列表统计真实 Markdown 中的未勾选 Checklist 标记，包含缩进子项，排除围栏与缩进代码示例。标记数包含阶段、子项、验收与归档条件，不等于编译后的实施节点数。

没有候选计划、没有未勾选标记或本次运行节点全部通过，都不能替代整份方案的验收与归档证据。全勾但仍待验收的方案必须先据实恢复待办；AgentFlow 不会通过扫描自动认定其完成。

当前版本为 `1.4.0`，提供 10 个 MCP 工具。stdio 服务在连接建立时加载代码；升级须关闭旧连接并重新连接，避免同时运行不同锁协议的服务。新启动服务的扫描及对话闭环经真实 stdio 隔离验证，执行器采用受控替身，未启动生产业务计划。

## 执行环境

### macOS项目目录授权核查（2026-10-13）

本机已复现：当前桌面进程能读Documents下的项目，`launchd`独立启动的进程读取同一文件却被系统拒绝。原生监管的隔离测试通过不能证明真实项目授权可用。遇到模型启动立即报`Operation not permitted`时，先核验独立执行器对项目路径的系统授权；更换CLI路径不能自动继承桌面应用授权。授权修复前保留原运行、证据与预算，不反复盲目重跑，不直接改状态伪造通过，也不自行变更旧CLI运行的验收模式。

本机TCC记录将此次Codex访问归属到CommandLineTools的 `com.apple.python3`（`Python3.framework/Versions/3.9/bin/python3.9`），请求服务为文稿目录；系统授权操作须由用户确认。排查时仅按实际执行进程及请求编号读取对应记录，不输出无关应用日志。

2026-10-14已修复为项目专用原生App→Python→CLI：按项目与源码版本在私有临时目录构建并签名，标识使用自身`org.stockradar.agentflow.native.p...`。本机系统日志确认文稿授权归属该助手，真实目录、计划、schema读入和输出探针通过，无完全磁盘访问授权。`scripts/diag_agentflow_native_access.mjs`仅运行真实预检并核实清空，不创建模型许可。首次授权可能显示系统文稿请求，等待期间作用域身份已登记；拒绝时不启动模型。可选`scripts/prepare_agentflow_project_access.mjs`生成当前项目目录选择App，书签存放于Git忽略的`data/agentflow-project-access.json`，不进入模型提示；本次没有保存书签，选择器交互未实测。源码／签名变更可能需重新授权。

每次派发在真实守护者读取AGENTS、PROJECT_MEMORY、计划及schema，核验项目和指定输出目录可写；结果绑定executionId。失败清空确认后进入`BLOCKED / PROJECT_ACCESS_DENIED`，`continue_fix`只恢复原验收或同逻辑轮的未实施任务，尝试编号防止覆盖旧证据。执行次数在预检通过、状态锁持久化并发放模型许可时增加，预检失败不扣次数；既有历史预算不回退。macOS原生宿主与Python均核验出生身份和内核归属，最终必须全部退出；未知成员仍阻塞。完整受控回归14文件／124项通过，Windows实机及可选选择器交互尚待验，不据此认定业务节点通过。

同日真实CLI补修：守护者仅向其持有且尚未回收的直接主子进程发停止并等待回收，原生CLI也必须在停止后退出；不能把该通道用于任意缓存后代PID。未知后代仍独立阻塞，未确认清空的CLI输出文件不能作为权威PASS。新增真实原生命令停止回归后，最终14文件／125项通过。旧中断实例待CLI及辅助进程自然退出后核实内核只剩可信守护者，再通过既有确认API清空；新代码不热替换旧守护者。

休眠补修：本机首次中断与09:58休眠／10:08唤醒对应。macOS心跳现在绑定系统启动身份与不计休眠的mach_absolute_time，Node墙钟疑似超时通过原守护者复核；真实失联及停止证明不放宽。Node24的process.hrtime计入休眠，不能直接替换。15文件／127项完整回归及不同Python进程时钟复核通过；未强制休眠实机重放，Windows与可选书签交互仍待验。业务FAIL后不能自动超轮；本次用户明确授权原T001第6～9轮，继续同一runId和累计预算，不扩至第10轮。

模型执行命令：默认对话模式使用`agy`，CLI兼容模式另需`codex`。可用 `AGENTFLOW_AGY_BIN` 和 `AGENTFLOW_CODEX_BIN` 指定绝对路径。CLI 编译／验收先通过 `codex debug models` 核对当前账户目录，默认按目录优先级选择可见模型，不再固定旧模型名或套用桌面缓存。`AGENTFLOW_CODEX_MODEL` 可显式覆盖，但必须存在于账户目录；查询失败、超时、刷新失败后的回退缓存或无可见模型均阻塞，不盲目尝试其他名称。选模证据保存为验收输出旁的 `.model.json`，不改用户全局默认模型。Antigravity 使用 `gemini-3.8-flash-high`，模型标识已选定高推理档位；2026-11-03核实当前CLI不接受该模型额外传入`--effort high`，现已移除重复参数，继续开启原自动批准权限；状态锁的本机要求见下文。

本机登录网络核查（2026-10-14）：CLI可读取已有钥匙串凭据，但Google刷新／兑换直连超时会返回统一未登录提示；浏览器显示登录正常时先看脱敏认证错误及网络可达性，不反复要求登录。已验证当前SSRDOG代理`http://127.0.0.1:9567`下`agy models`成功；恢复MCP进程须携带HTTP_PROXY／HTTPS_PROXY，原生执行链已有环境继承。此端口仅为当前机器事实，不写为跨机器默认、不自动选择任意代理。认证码／令牌不得写入方案、运行证据或模型提示；内部交互PTY不能当作用户可见终端。

1.4状态锁由Python3持有并提交规范状态及项目租约：macOS使用flock，Windows使用msvcrt字节范围锁。持锁进程死亡时Node候选变更不会落盘，锁随进程退出释放；`.mutex`持久保留，不按PID删除文件。当前监管入口支持macOS／Windows，需Node20及Python3，可用`AGENTFLOW_PYTHON_BIN`指定绝对路径；Linux尚无此次标准的监管后端，明确拒绝启动。Windows实现尚未经过实机验收，不能视为已验证兼容。

运行状态和日志保存在项目根目录 `.agentflow/`。按照项目要求，该目录没有加入 Git 忽略规则；Git 快照验收会排除运行目录。

## 1.4异常恢复与最终验收

### 计划进度记录与版本恢复（2026-10-15）

批准正文和`approved-plan.md`保留不变，启动后的执行状态／证据写在计划文末唯一一对`<!-- agentflow:progress:start -->`、`<!-- agentflow:progress:end -->`标记内。标记后只能有空白；重复、未闭合、位于代码示例中或标记外的正文变化都不会按进度记录放行。记录区不提供新需求、不得扩大本批授权；历史自由格式记录不会仅凭标题自动被忽略。

恢复遇到REPOSITORY_CHANGED时，当前Codex须读取批准原文和当前计划，对照完整差异确认仅勾选及记录区更新。核对后通过`agentflow_control(action="accept_changes", planUpdateVerified={beforeHash,afterHash,evidence})`提交原repository.planHash、当前文件SHA256和具体核查证据。无需以用户再次批准进度记录代替核查；真实分支／HEAD／路径变化仍走用户明确确认入口，正文和验收变化仍须重新解析确认。

服务在状态锁内复核两端哈希、批准原文完整性、标记外正文、仓库身份及执行器清空，再保存证据并恢复原控制闸门；核查本身不派发模型，不改变轮次、期限、累计用量或既有裁定。旧版本已丢失原阻塞的运行，仅在1.4原生退出确认、实施ERROR、原待办execute且无验收请求／裁定时兼容恢复；其他不明状态保守拒绝。随后继续原有continue_fix及预算检查，过期预算不会自动续期。

既有MCP连接不会热加载新参数，须用新stdio连接；不要手改真实state.json、重建运行或清零预算。

- **停止确认**：实施与CLI验收先取得仓库租约、登记唯一执行身份与原生作用域，再发放一次性启动许可。正常退出、停止、暂停、超时、监督者崩溃及跨MCP恢复共用清理确认：监督者和原生守护者均退出，调用方重新核实全部受管成员为零，才能清空executor、释放租约并转为STOPPED。未知保持STOPPING。旧版本未知身份不能自动重跑；confirmLegacyExit仍只用于旧协议，不可绕过新原生作用域。
- **重启恢复**：SERVICE_RESTARTED区分待执行和待验收，continue_fix保留原基线、节点、总预算与部分改动；QUEUED未派发时保留轮次，已实施中断递增轮次。旧停止意图不会因重启变为实施；重复恢复只派发一次。
- **可重试领取**：接收方在调用claim前生成claimRequestId与receiverToken两个UUID，保存到`.agentflow/claims/`，领取时同时提供。应答丢失或接手服务重启，用同一对凭据重试；返回同一controllerToken／代次，不重新领取或清零预算。服务确认中断执行器退出后恢复原动作。旧调用缺少这两个字段仍支持一次领取，但不能重取结果；新对话按新协议操作。
- **待创建请求的只读交接（2026-10-20）**：历史节点或TFINAL在生成reviewRequest之前触发轮换时，claim核对原待办、基线及实际验收／实施文件，进入QUEUED并保持pendingAction=review，由既有只读复验生成请求；不得重新实施。已有请求仍刷新编号后进入AWAITING_REVIEW，缺失／越界证据、活执行器及不匹配节点均拒绝。
- **接收方显式接纳代码修复（2026-10-20）**：领取前若已获用户明确代码接纳授权，可在claim提供repositoryAcceptance={confirm:true,expectedFingerprint,authorizationSource}，连同已持久保存的claimRequestId／receiverToken及有效交接凭据。仅已绑定且未领取、执行器清空、真实仓库／分支／HEAD／计划契约均未变化时，锁内按精确当前指纹接纳工作区修复并记录审计，不借用旧controllerToken。指纹陈旧、无明确授权或身份变化仍拒绝；省略参数沿用原版本保护，重复领取不重复接纳或派发。此入口不代替用户核查真实分支／HEAD／需求变化。
- **版本保护**：交接与派发核对真实仓库路径、分支／detached状态、HEAD和计划；领取同时校验暂停时的完整代码指纹。REPOSITORY_CHANGED须先核查差异；用户确认代码变化后control(action=accept_changes, confirmChanges=true)。计划内容变化必须重新解析和确认，不能借接纳代码绕过。按规范更新勾选不会误判；实施追加计划记录时保留approved-plan.md，Codex对照批准原文核查仅为进度／记录更新，PASS附planUpdateVerified证据。实施自己的Git提交也纳入原基线至当前的差异。
- **裁定与复验**：提交在状态锁内检查代码指纹，并在状态落盘前再次核对；报告只有被权威运行状态引用后才是有效裁定。PASS记录fingerprint／HEAD，之后的外部修改在status中显示currentVersionMatchesPassed=false。control(action=recheck, taskId=...)支持历史节点；执行中先暂停旧代次，旧执行结果不能覆盖复验状态。FAIL／BLOCKED撤销目标及依赖节点的有效PASS，无关节点保留。人工继续前发现前序已变动时先复验，不直接启动后序。
- **整批验收**：新多节点对话批次默认finalReview=true，最后进入TFINAL只读复验，包含T001:A1等原节点条件及COMPOSITION组合冒烟。所有条件在同一版本通过才结束；失败仅实施整批回归阻塞项。单节点及旧CLI保持原闸门。当前对话完成最终验收，无新增Codex CLI调用。
- **总预算**：默认maxExecutions=30、maxTotalTokens=1000000、maxDurationMs=3600000、maxStalledFailures=3，可在启动policy按用户要求调整。用户明确授权Token不限时传maxTotalTokens=null；省略仍为1000000，正整数仍按阈值拦截，不用超大数字冒充不限。null只取消Token阈值，用量继续累计，次数／轮次／无进展及单次执行超时仍有效，授权来源写入authorizationSource。执行次数覆盖运行内模型进程；Token阈值使用Anti供应商返回的total_tokens，不含缓存的额外重复加总、当前Codex聊天或计费金额；缺失total标记budget.unknownUsage=true。默认execution仅从每次模型许可发放起计时，人工等待不消耗下次额度；显式batch才累计批次墙钟（含等待）。累计达到有效预算后停止自动实施，换对话不清零；同一代码及阻塞问题连续无进展会STALLED_FAILURES，不继续烧调用次数。
- **原批追加Token（2026-11-03）**：仅用户明确提高有限上限后，使用`agentflow_control(action=update_token_limit, tokenLimitUpdate={confirm:true,expectedLimit,maxTotalTokens,authorizationSource})`登记。要求MAX_TOKENS阻塞、执行器退出确认、原上限匹配且新上限高于累计用量；保留原run、用量、次数、轮次及其他保护，不派发模型。登记后另走continue_fix；本轮实施已成功但尚未验收时只恢复只读验收，失败裁定后的待整改轮保留原轮次，不能重做已成功实施来消耗额度。旧MCP连接必须更新，不能手改state.json或另开批次清零。
- **交接约束**：policy.userConstraints与authorizationSource保存实际本批授权、日期和额外限制，约束同时进入Anti提示和交接包；不是固定日期的通用授权声明。

真实桌面create_thread→绑定→领取与真实供应商计费仍须在用户选定并确认的业务批次实测。程序提供持久交接协议和当前Codex的操作指令；旧聊天关闭之前尚未创建新聊天时，不存在代替它运行的后台桌面代理。

### 1.4衔接修复后的控制边界

- 每次实施绑定运行、节点、轮次、派发代次及控制代次；旧代次的进度、结果、异常和执行登记均不能改变新状态或启动模型。新批次启动、恢复、接力领取、历史复验和CLI实施共享真实仓库路径的持久实施租约；别名路径归并，已有实施者时明确拒绝，停止确认后才能转移。
- macOS使用独立launchd资源coalition确认归属，脱组与清空环境不会改变内核归属。任务配置禁止自动重启；进程出生唯一身份及系统启动身份用于核对实例。Node预加载在内核归属核验后接入自终止通道，不给缓存后代PID发送信号；未接入通道的原生成员、探测失败或持续存活均阻止清理确认。Windows在CreateProcess内部原子加入禁止breakaway的Job，清理使用Job句柄与活动成员计数；守护者退出导致Job名称消失时，不能单凭缺名判为已清空。
- TFINAL独立使用自己的轮次上限、请求、会话与整批基线，保留已通过节点证据和总预算。历史暂停快照只消费一次，实施报告使用持久递增的尝试编号且不覆盖已有报告。`accept_changes`只接纳确有漂移且原阻塞为`REPOSITORY_CHANGED`的情况。`STALLED_FAILURES`只能经`resolve_stalled`恢复，须提交根因、整改步骤、验证方法，且上次失败涉及的文件确实改变；原阻塞审计与总预算保留。交接上限及旧执行器身份未知不可借此解除。
- 修复验证为临时仓库、受控执行器与真实本地进程：`npx vitest run agentflow/__tests__ --testTimeout 20000`共11文件／99项通过，包含原8个缺陷时序；CLI隔离冒烟`engine.test.mjs` 7项通过。真实Work接力与实际业务Token对照尚未测试，仍按原计划保持待实现，不据此认定生产全链路完成。


### S2原生监管接入与平台边界（2026-10-13）

正式回归先在旧实现复现STOPPED后的迟到写入，修复后通过。最终完整回归13文件／113项通过；CLI隔离冒烟7项通过。测试只使用临时Git仓库、受控执行器和真实本地进程，未调用真实模型或创建Work聊天；原99项场景、断言及等待条件保留。文件级并行数限制为3，场景内部的并发启动／恢复／停止仍是真实多进程。

macOS需能在当前桌面gui域注册launchd任务并读取内核coalition信息；配置与辅助代码放在私有临时目录，参数文件0600，确认清空后回收。launchd对子进程访问Documents等受保护目录的实际授权、真实供应商执行器尚未验证。Windows需要支持PROC_THREAD_ATTRIBUTE_JOB_LIST的系统版本（Windows10及以上）、Node20与Python3；Job、跨MCP恢复和msvcrt锁尚未在真实Windows执行。Linux入口拒绝启动，不回退进程组清理。

macOS未接入终止通道的原生成员会留下阻塞标记，即使之后自然退出也不自动解除。用户已独立核实其退出后，可调用`agentflow_control(action="stop", confirmNativeExit=true)`；后端必须核实同一出生身份的原守护者仍在同一作用域，且内核只剩该守护者。活动成员尚存时拒绝确认；成功解除阻塞后仍等待守护者退出和作用域成员为零。该参数不能跳过内核探测，也不适用于Windows或身份未知运行。

长期服务必须在独立服务管理入口启动，调用`service-handoff.mjs`的`recordServiceHandoff`保存执行身份、原生实例身份、负责人、原因、停止方式与移交时间。原作用域成员不能靠登记豁免；本轮验证的是独立服务登记，不是把既有原生成员迁出coalition。作用域外服务不会被本次清理触及，其继承的临时Node入口会解除。

整体S2保持待验收，未标为已解决：本机macOS13受控矩阵通过，但Windows实机与真实供应商／桌面链路尚缺证据。具体修改行号、正常／异常／边界结果见原方案§九最新实施记录。

### 节点独立Token额度（2026-11-03用户要求）

历史版本默认policy.tokenLimitScope=task，现仅显式task或迁移前旧批适用；缺字段旧批仍为batch。每个任务独立使用maxTotalTokens额度；切换到新任务后展示完整额度，同节点重试、对话接力及历史节点复验继续累计该节点用量，TFINAL独立。tokenUsage总账与执行次数从不清零，状态tokenBudget展示范围、任务、已用及剩余。

旧批用agentflow_control(action=use_task_token_limit,tokenScopeUpdate={confirm:true,expectedScope:"batch",authorizationSource})正式迁移；须退出确认、凭据及仓库匹配，逐次network-attempt报告重建的分任务总和与原总账完全一致，未知／缺失／不一致拒绝。保留原额度与其他闸门，不派发模型。达到当前节点额度时追加上限按节点已用量核对。网络去重同步调整所属任务账。迁移后仍须单独登记已获授权的追加轮次，不能借迁移绕过轮次保护。

### 单次接力上限追加（2026-11-04）

用户明确授权仅追加一次时，使用`agentflow_control(action="update_handoff_limit",handoffLimitUpdate={confirm:true,expectedLimit:6,maxHandoffs:7,authorizationSource})`。要求MAX_HANDOFFS、执行器退出已确认、原上限与已用次数匹配、原待办动作明确且其他预算未耗尽。锁内保存授权审计，只准备原动作交接，不启动模型；第7次在新对话正式claim时才计入。保留runId、节点、轮次、执行次数、Token和时间策略，不直接改state或全局默认。重复、越界、无授权及退出未确认均拒绝。旧stdio须重连加载新参数。


### 每轮独立额度及重试计数（2026-11-05）

**每轮独立计数（2026-11-04用户明确，2026-11-05实现）**：新批默认tokenLimitScope=round；新节点和同节点新一轮均重新获得完整Token额度，轮内执行次数、网络重试及失败计数归零。历史round序号、总Token及总执行次数继续累计审计，不用于新策略跨轮阻断。同轮接力/重连不刷新额度；本轮内部连续网络失败仍最多重试3次。聊天轮换、退出确认与PASS人工闸门保留。旧task/batch经use_round_budget正式迁移，不直接改state、不派发模型；迁移当前轮占用保留，下一轮才重置。

正式迁移参数：agentflow_control(action="use_round_budget",roundBudgetUpdate={confirm:true,expectedScope:"task"或"batch",authorizationSource})。核对控制凭据、原作用域、退出和仓库；拒绝重复/无授权/退出未确认/仓库变化。仅登记策略与历史计数快照，不提高单轮额度、不派发模型。新round不受历史maxRounds阻断；round仅作历史编号，状态roundLimit=null，roundBudget展示本轮计数，tokenUsage与budget.executions展示累计总账。旧显式task/batch保留extend_rounds等原保护。

CLI原有--print-timeout 30m已改为0，由原生执行器的单次1小时策略统一监管，避免半小时提前中断。须新建stdio连接加载修改。仅流程变更，不代表T007已通过或自动恢复。

## 每份计划完整验收后的缓存清理

整份计划的实施、独立验收及适用的 TFINAL 全部通过后，已获准归档并迁入已实现目录，或用户明确说明该计划已验收完毕，即进入该计划的缓存清理。用户确认验收可先于归档，原计划文档继续有效。单节点 PASS、终止或配额阻塞均不能替代完整验收。

在项目根目录运行下列预览命令，`--plan` 使用完整计划路径。已归档用 `--basis archived`，用户确认验收完毕且文档仍留在原处时用 `--basis confirmed`。

```sh
node agentflow/plan-cache-cleanup.mjs \
  --plan 'docs/已实现的计划/设计方案_示例.md' --basis archived
```

预览返回文件清单、字节数及 `digest`。获得用户对本次清单的确认后，使用同一计划和依据，带上 `--confirm <digest>` 与 `--authorization '<实际用户确认记录>'` 执行。运行状态、计划、引用或候选清单变化时重新预览。程序在状态锁内校验，逐项记录清理，回执位于 `.agentflow/cache-cleanup/`。

全项目批次均已结束且执行器为空时，可在预览和执行时同时传 `--include-local-artifacts`，盘点 `.agentflow/validation/` 中无正式引用的生成文件，包括任务拆分副本、重试记录、日志、补丁和截图。其他计划的输出及正式裁定、完整性回执和验收文档继续保留。

- 仅匹配同一计划在待实现与已实现目录下的完整相对路径。所有同计划运行须已结束，且最新运行的全节点与适用的最终验收通过。
- 候选包括该计划可重建的预编译工作流和验收条款副本、已结束运行中的临时补丁、状态快照、实施提示词及调试日志。接力目录内无引用的 `handoff-*` 与 `claim-*` 补丁和状态快照也纳入候选。
- `.agentflow/claims/` 中的请求、领取凭据和响应，仅在可唯一归属该计划已结束批次且无引用时纳入清理。保留归属不明、线索冲突或仍有引用的资料。
- 已结束批次中身份匹配且无引用的交接包，以及可辨识为本计划临时自测或工具输出的结构化文件，也纳入清理。自测原始记录被正式证据引用时保留。
- 引用优先按完整路径核对。仅有短文件名时，结合明确的批次和轮次定位，仍有歧义时保留所有可能目标。
- 验收报告同一行给出目录和短截图名时，按目录定位截图。通用脚本写出的同名输出和模型执行流水中出现的路径不形成正式证据引用。
- 沿保留记录的引用链保护证据。仅在同批可清理文件之间出现的引用，随清单一次收口。
- 保留原计划和批准原文、正式裁定、`state.json`、仍被引用的文件、锁入口和 Git 已跟踪文件。共享 `.agentflow/validation/` 中用途未明的证据继续保留。其他计划、应用源码和生产数据均不进入候选。
- 清理前须确认运行已结束且执行器为空。内核锁在锁持有者退出时释放，`.mutex` 文件保留为后续操作共用的锁入口。
- 旧计划缺少可核对的正式记录时，先补证据再清理。日常验收和 TFINAL 不自动触发删除。
