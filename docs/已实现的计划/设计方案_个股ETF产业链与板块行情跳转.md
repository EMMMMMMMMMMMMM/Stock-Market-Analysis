# 设计方案_个股ETF产业链与板块行情跳转

> 创建日期：2026-10-05。最后更新：2026-11-19。状态：已归档（2026-11-19 用户明确确认归档；T001～T006 及独立复核整改全量通过，基线零篡改）。来源：用户要求 ETF 与个股的所属板块、产业链可点击，查看对应板块涨幅。

## 一、背景与目标

当前详情页 `StockDetail.tsx` 的概念标签、产业链环节均为普通 `span`，未绑定真实板块代码与跳转；`App.tsx` 无板块详情路由。产业链仅输入概念，遗漏所属行业；同步与异步字典匹配规则不一致。ETF 不应沿用个股所属行业口径。

目标：个股所属行业/概念与已确定对应关系的产业链环节可以点击进入板块行情页，查看板块指数涨跌幅、上涨/下跌家数和成分股涨跌排名，再点击成分股返回个股详情。主题 ETF 提供明确标注的关联主题板块；宽基 ETF 展示跟踪指数入口。

用户指定样本：`515050` 与 `601398`。515050 为华夏中证5G通信主题ETF，标的为中证5G通信主题指数（来源：[华夏基金产品资料概要](https://www.chinaamc.com/upload/resources/file/2025/03/20/515050_%E5%8D%8E%E5%A4%8F%E4%B8%AD%E8%AF%815G%E9%80%9A%E4%BF%A1%E4%B8%BB%E9%A2%98%E4%BA%A4%E6%98%93%E5%9E%8B%E5%BC%80%E6%94%BE%E5%BC%8F%E6%8C%87%E6%95%B0%E8%AF%81%E5%88%B8%E6%8A%95%E8%B5%84%E5%9F%BA%E9%87%91%E5%9F%BA%E9%87%91%E4%BA%A7%E5%93%81%E8%B5%84%E6%96%99%E6%A6%82%E8%A6%81%E6%9B%B4%E6%96%B0%282025-03-21%29.pdf)、[基金产品页](https://f.chinaamc.com/fund/515050/)）。601398 为工商银行A股（来源：[工商银行投资者常见问题](https://icbc.com.cn/ICBCLtd/Investor%20Relations/IR%20Contacts%20and%20Services/FAQs/)），优先解析实时返回的银行行业板块。5G主题板块名称与BK代码、跟踪指数代码及行情覆盖仍须由真实目录和官方资料核验；不预先硬填编号。现有 `CHAIN_DB` 无5G专门条目，必要的5G环节需有资料依据并作为独立主题维护，不能直接套人工智能链。

边界：不改 B/S 信号与卖出协议，不把 ETF 关联主题冒充个股所属行业，不把板块成分股冒充 ETF 实际持仓，不用 AI 自由文本生成板块代码，不给不存在对应指数的产业环节虚构涨幅。

## 二、现状证据与修复顺序

1. `StockDetail.tsx:822–835` 仅传 `sector.concepts`；纳入真实已知行业并统一 `core/sector.ts` 本地匹配，区分数据加载、源失败、真实无覆盖及生成失败。
2. `StockDetail.tsx:1610–1645` 标签与环节无链接；新增复用组件，匹配成功后使用路由链接，支持键盘操作。股票列表 `StockResonanceBadge` 与详情顶部 `ResonanceCard` 的行业标签一并使用同一板块入口。
3. `market.ts:769–782` 的 `fetchSector` 将单标的 `stock/get` 返回的 `f3` 赋给 `sectorChangePct`，详情又标注“板块今日”。这是代码确认的口径错误，真实现场尚未核验。新显示从 `90.BK…` 板块行情读取；个股/ETF 涨幅保留各自名称；缺失显示缺项，禁止以 0 补齐。
4. `App.tsx` 无独立板块页，现有 `SectorRank`、`SectorWatch` 只在首页展开；新增 `/sector/:boardCode` 页面壳，复用真实板块行情与成分股接口。

## 三、方案设计

### 3.1 用户流程

- 个股详情：所属行业/概念显示真实板块名称与涨幅，点击进入对应板块页。
- 产业链：上/中/下游卡片保留；环节能唯一匹配真实板块时显示可点击入口与涨幅。一个环节对应多个真实板块时明确列出候选让用户选择；无对应板块保留环节文字并注明“暂无对应板块指数”。
- 主题 ETF：显示“关联主题板块”，与“跟踪指数”分开。例如半导体主题可关联真实半导体板块，ETF 自身、跟踪指数与主题板块涨幅分别标注。
- 宽基 ETF：沪深300、创业板等展示经核验的跟踪指数及其行情入口，不强行生成产业链。跨境、商品、债券和未知基金采用同样的明确关系原则，未建立映射时展示暂无关联及查询入口。
- 板块页：标题、代码、数据时间、指数涨跌幅、涨跌家数、成分股涨跌排序和返回入口。列表截取前若干名时显式标注范围，不称全量；成分股可继续进入详情。

### 3.2 分层与映射规则

- `core/sectorNavigation.ts`：板块名规范化、严格别名匹配、候选消歧、产业环节映射与 ETF 关系解析；不依赖 DOM，不复用卖出侧 `ETF_SIDE_MAP` 作为主题或跟踪指数映射。
- `api/sectorNavigation.ts`：共享分页获取行业/概念全量目录，按真实名称解析 BK 代码；有限超时、失败清缓存、支持重试；不能只查涨幅前20/40名导致非热门板块无法跳转。
- ETF 关系须携带来源及关系类型。先核对用户具体 ETF 和现有已知资料；未核验基金名称或仅模糊命中时提供候选查询，不宣称确定所属或确定跟踪。
- 产业链节点保留显示名称，别名单独维护；精确名称/已核验别名优先。多匹配不静默选第一项；通用“服务器/PCB”等复合节点可分别映射多个真实板块。
- `api/sectorDetail.ts`：复用 `fetchBoardQuotes`、现有成分接口，补齐请求限时及缺项处理；行情时间语义不足时标注“获取时间”，不能把本机请求时间冒充源报价时间。
- `components/SectorLink.tsx`、`StockSectorChainPanel.tsx`、板块行情与成分组件：提供三态和交互。`StockDetail.tsx` 已超行数红线，只替换原区块与必要 props、事件挂接，不追加大段业务逻辑。
- `pages/SectorDetail.tsx`：路由参数校验与页面组合；`App.tsx` 注册路由。AI 抽屉 `IndustryChainTab` 复用同一板块链接组件，保留历史快照语义；实时板块行情明确标为当前数据，不写入或修改历史快照。

### 3.3 数据与错误边界

详情与请求结果按股票代码/板块代码绑定；换股、换板块立即隔离旧结果，取消或丢弃在途响应。板块目录、行情、成分股和产业链分别维护加载/正常/失败重试；已有数据源的真实空结果独立解释。映射失败不能描述为 AI 未配置。涨幅缺失时显示“—”，其他可用板块链接继续可用。

## 四、分阶段 Checklist

### 阶段一：准备与确认

- [x] 定位现有详情显示、板块入口与路由缺口（证据：`StockDetail.tsx`、`StockResonanceBadge.tsx`、`ResonanceCard.tsx`、`App.tsx`）。
- [x] 确认可复用目录、行情和成分股接口（证据：`api/dashboard.ts` 的 `fetchAllBoards`、`fetchBoardQuotes`、`fetchBoardStocksBoth`，`api/industryRank.ts`）。
- [x] 形成方案并登记待实现台账。
- [x] 用户提供 515050 与 601398；已核对基金官方主题和工行身份，作为优先验收样本。
- [x] 用户确认本方案后开始编码（2026-10-09 启动实施）。

### 阶段二：实现（依赖阶段一确认）

- [x] 统一产业链字典匹配并纳入已知行业，建立可验证的 ETF/环节关系解析（证据：新增 `core/sectorNavigation.ts`，调整 `core/sector.ts` 统一 `matchLocalChain` 并补齐 5G 与银行，`StockDetail.tsx` 接通已知行业与概念统一输入，单测 `core/__tests__/sectorNavigation.test.ts` 23 项全绿，页面层 `pages/__tests__/StockDetailChain.test.tsx` 3 项全绿）。
- [x] 实现共享全量目录解析、真实板块行情和独立失败重试（证据：新增 `api/sectorNavigation.ts` 实现全量行业/概念目录分页共享拉取、上限10页杜绝截断、10秒超时、失败清理、请求代际令牌防迟到响应污染缓存与重试，并按真实名称解析BK代码；更新 `api/dashboard.ts` 的 `fetchBoardQuotes` 支持缺项返回 null、不伪造 0 也不整条丢弃；新增 `api/sectorDetail.ts` 复用真实 helper 补齐 8 秒超时与时间语义标注“获取时间”；新增 `api/sectorState.ts` 建立目录、行情、成分股、产业链四类资源独立加载、正常与失败重试状态管理器 `SectorResourceManager`，单项失败强隔离、支持单项重试、换板块 scopeId 隔离并严格丢弃慢旧请求防覆盖；2026-10-10 本地复跑 23 项定向单测及构建通过，AgentFlow 第 4 轮恢复后的 Codex 独立验收 AC001～AC006 全部 PASS）。
- [x] 新增板块详情路由与行情/成分列表组件，修正“板块今日”取数口径（证据：`App.tsx` 注册 `/sector/:boardCode` 路由；新增 `pages/SectorDetail.tsx` 页面壳与 `components/sector/SectorHeaderCard.tsx`、`SectorConstituentsTable.tsx`；成分股点击可进入个股详情；列表截取显式声明范围不称全量；`api/sectorDetail.ts` 与 `api/market.ts` 修复 `fetchSector` 从 `90.BK…` 读取真实涨跌幅、缺失为 null 禁止以 0 补齐，`StockDetail.tsx` 同步修复；定向单测 56 项全绿，浏览器自动化测试 `scripts/verify_t003_sector_detail_browser.mjs` AC001～AC006 全部 PASS，控制台零报错；补充受控故障浏览器验证：加载骨架可见，行情与成分股持续 503 时分别进入失败重试态，点击后均恢复数据，运行时错误 0）。
- [x] 替换详情产业链区块，接通详情行业、股票列表行业与 AI 抽屉产业链链接。
- [x] 完成无匹配、多匹配、宽基 ETF、换股隔离与历史快照边界。

### 阶段三：验证（依赖实现完成）

- [x] 定向 Vitest：精确/别名/歧义匹配、非热门板块、ETF类型、行业有值但概念为空、AI失败仍命中字典、缺失涨幅与迟到响应。
- [x] 构建通过；既有行业解析与共振组件定向冒烟，保证不改变 ETF 身位不适用语义。
- [x] 浏览器：从股票列表/详情/AI抽屉点击跳转正确 BK 路由，指数与关联板块语义明确；成分股继续跳详情且返回有效。
- [x] 浏览器：加载骨架、真实数据与失败重试均生效；无匹配、多候选、接口缺项、快速换股/换板块正常，控制台零未处理错误。
- [x] 如实记录真实外部源与受控接口各自的验证范围，同步记忆和方案状态；用户确认前保留待实现目录。

## 五、验收准则与评审要点

跳转依据可核验的真实板块代码；涨幅取自该板块指数，不能复用当前股票/ETF涨幅。首次直接访问与刷新板块路由可达。成分股展示范围与数据来源清楚。ETF关联板块不冒充实际持仓；宽基显示跟踪指数而非产业链。接口失败能够重试恢复，未覆盖项不得标注完成。

归档收口：2026-11-19 用户明确确认归档，已迁入 `docs/已实现的计划/` 并同步更新两栏台账与项目记忆。

## 六、T004～T006新批次授权与前序核对（2026-10-15）

用户要求核对T001～T003完成与记忆勾选，确认后直接进行T004～T006，不重复询问启动；本批在`codex/sector-agentflow-t001-t003`执行，按T004→T005→T006连续推进，Codex逐项独立验收，批末组合验收。T007以后和归档不在本次授权范围。

- [x] 准备：旧运行`run_mv0ee48h_10dbae6f`为WAITING_USER，completedTasks=3；T001第五轮、T002第四轮和T003第三轮最终Codex报告均为PASS。原方案三项已勾选，总索引、两栏台账及生产总账已有对应完成记录。旧报告限制仍保留，不能当作今日重新执行全部测试。
- [x] 准备：明确本批属于板块跳转方案，AI诊断量化基准方案是另一运行；保留其正式FAIL、累计预算与历史证据，不将两份计划的相同节点编号混为一谈。
- [x] 实现：T004接通详情行业／概念、产业链、股票列表及AI抽屉入口，复用链接组件，保留历史快照语义。
- [x] 实现：T005完成无匹配／多候选、ETF关系、换股与迟到响应边界。
- [x] 验证：T006补齐定向Vitest，覆盖匹配、非热门板块、ETF类型、行业有值但概念空、AI失败仍命中字典、缺失涨幅和迟到响应。
- [x] 验证与收尾：本批改动的构建、浏览器路由／交互／三态／控制台和前序共用调用链冒烟通过；保存独立裁定，更新方案与记忆。仅勾选实际通过范围，不自动归档。

<!-- agentflow:progress:start -->

## 七、T004第1轮连接中断（2026-10-15 17:44）

本记录区保存启动后的最新状态；其前正文保留批准时的状态快照，任务与验收标准仍按原正文和本批节点执行。

- [x] 派发：旧板块运行经正式stop确认退出，保留T001～T003的PASS与completedTasks=3；新运行`run_mv9bj5d5_6a0c8afa`采用conversation模式、autoAdvance=true，仅包含T004～T006，保留AI诊断独立运行原状。
- [x] 已有改动：新增`SectorLink.tsx`、`StockSectorChainPanel.tsx`与`SectorNavigationEntrance.test.tsx`，接入`ResonanceCard.tsx`、`StockResonanceBadge.tsx`、`IndustryChainTab.tsx`和`StockDetail.tsx`；均是未验收的中间成果，不作为T004完成证据。
- [x] 中断核实：供应商Google流式请求经本机9567代理发生connection reset by peer，执行结果ERROR；运行转BLOCKED／ANTIGRAVITY_NOT_SUCCESS，executor=null，executions=1、0/3通过。供应商totalTokens=363715，cacheReadTokens=4229656单列，不含当前Codex聊天，也不代表计费金额。
- [x] 网络短检查：普通沙箱连接本机代理失败；经许可在沙箱外只读请求Google服务根路径返回HTTP404，证明该次代理／TLS可达，不证明模型流式请求稳定或可成功完成。
- [ ] 继续实施与验收：需按阻塞恢复闸门取得用户明确继续指令后恢复原新批次，保留已有改动、运行与累计预算；当前入口测试曾发生worker终止超时和真实网络连接错误，尚未形成完整通过证据。T005、T006未派发，构建和浏览器本批验收待完成。

### 恢复校验修复核对（2026-10-15）

用户随后明确要求“恢复”，并授权修复进度记录触发版本保护的问题。将此前追加的中断记录原样保留在显式记录区，恢复正文中启动时的两处状态描述；任务、验收条件、批次范围、已有代码、正式报告和累计预算均不改动。原批次1小时墙钟期限已到，解除计划版本冲突不会自动续期或启动模型。

### 追加时限与第2轮重启中断（2026-10-16核查）

- [x] 用户在获知期限耗尽后明确要求“继续执行”；已通过正式MCP为同一运行追加1小时，截止2026-10-15 19:50:05，旧期限及授权保存在budgetExtensions中，轮次、次数、Token和基线未清零。随后正式continue_fix进入T004第2轮，累计执行1→2。
- [x] 2026-10-16服务恢复时权威状态为ERROR／SERVICE_RESTARTED，第2轮未形成正式实施结果或独立裁定，本批仍0/3；T005／T006未启动。第2轮events末尾有供应商error_message，不能把上一轮lastExecution或部分改动当作本轮完成报告。
- [x] 系统启动身份已变化，内核确认旧监督者与守护者均exited、作用域active=0；临时目录已丢失。清理入口修复为先核对既有退出／清空证明，再发送尚需发送的停止请求；正式新MCP已清空executor并记录cleanupConfirmedAt，累计执行仍2、round仍2。4文件22项定向监管／续期回归通过，未放宽退出证明。
- [ ] 后续实施与验收：此前追加期限已经到期，正式恢复仍被MAX_DURATION拒绝；未再次自动续期或启动模型。须获得新的时限授权后恢复原运行，保留全部历史证据和累计预算。

### 第3轮网络中断与独立补查（2026-10-16）

- [x] 续期与派发：用户在追加1小时选项后回复“继续修复”，正式extend_budget记录期限至2026-10-16 10:15:00；随后continue_fix进入T004第3轮，累计执行3次，未清零轮次、用量或前序报告。
- [x] 中断核实：09:34:57执行结果ERROR，原文为“There was a network issue connecting to the server, please try again.”；正式状态BLOCKED／ANTIGRAVITY_NOT_SUCCESS、executor=null，cleanupConfirmedAt已记录。本轮供应商totalTokens=514653，累计878368／1000000，cacheReadTokens累计20555648另列；未形成实施成功报告或独立PASS。
- [x] 独立补查：当前Codex补跑SectorNavigationEntrance、StockResonanceBadge、两处IndustryChainTab及StockDetailChain五个测试文件，25项通过；app类型检查通过。仅证明覆盖场景，不等于本批全部验收通过。
- [x] 浏览器证据边界：Anti最后一轮脚本记录工商银行详情行业链接键盘进入/sector/BK0475、主题及宽基ETF区块可显示；但/stock列表等待table tbody tr .sector-link失败，未验证完整列表点击与AI抽屉。脚本还存在全局选择器替代共振卡定位、AI页签缺失时可跳过、仅筛选部分console.error、缺少三态完整断言的问题；不能据此声称AC001～AC005通过或控制台零错误。当前脚本为未验收中间成果。
- [ ] 后续实施与验收：完成列表入口、三态、AI历史快照与全部控制台错误审计后，再提交独立裁定；T004仍未勾选，T005／T006未启动。10:15:00期限现已到期，剩余供应商Token额度121632；恢复须遵守原轮次和预算门槛，不自动扩额、不重建运行。

后续浏览器整改依据（静态核查，尚非正式FAIL裁定）：

- [ ] 高：`scripts/verify_t004_sector_entrances_browser.mjs:99`的console监听按错误关键词过滤，会漏记普通console.error；影响“零错误”结论可信度。改为完整收集error、pageerror和请求失败，受控故障明确分组保存，不把预期故障算入正常场景。正常场景全部错误为0；注入任意非关键词console.error必须失败；边界场景故障记录完整且恢复后无新增错误。
- [ ] 高：同文件`:271`在未找到共振卡时退回document.body，`:444`在产业链页签不存在时跳过检查，均可能假通过。移除宽松回退，精准限定共振卡／列表行／抽屉，缺元素立即失败；点击后断言准确BK路由和板块数据，历史场景前后比对快照序列化值。正常入口逐个可达；异常缺卡／缺页签必须失败；边界验证历史快照不可变、骨架→失败重试→恢复。执行`node scripts/verify_t004_sector_entrances_browser.mjs`保存逐项报告，避免启动带生产副作用的后端，使用隔离服务与受控接口。

### 用户授权重新启动T004～T006新批（2026-10-16）

用户明确新批从第1轮开始后，指令“执行T004～T006的任务”。本次建立独立运行，采用原节点顺序、依赖及验收标准，沿用连续推进授权；旧批统计、到期和第3轮不带入新批。已有部分代码仅为待核查基础，不能当作节点通过证据。

- [x] 准备：正式stop旧批run_mv9bj5d5_6a0c8afa，状态STOPPED、执行器退出已确认；保留其3次执行、878368 Token及全部历史。T001～T003正式PASS和已完成勾选保留，AI诊断独立运行不改动。
- [ ] 实现：新runId从T004第1轮开始，先核查现有入口组件与旧浏览器脚本的未通过项，再完成T004独立验收。
- [ ] 实现：T004通过后连续推进T005边界实现，完成独立验收。
- [ ] 验证：T006定向测试与批末组合验收通过后同步勾选；T007以后与归档不在本批范围。

### 新批第1轮实际结果（2026-10-16 11:40）

- [x] 正式启动：新runId为run_mvae3ov3_ead7c3c5，启动时round=1、completedTasks=0、budget.executions=0、tokenUsage=null；独立默认1小时／100万Token预算，期限12:10:11。首次派发后executions=1，旧批历史未带入。
- [x] 中断核实：11:40:28供应商流式请求经9567代理connection reset by peer，执行结果ERROR，正式状态BLOCKED／ANTIGRAVITY_NOT_SUCCESS；executor=null，cleanupConfirmedAt已确认。本批reportedExecutions=1、totalTokens=499662，cacheReadTokens=16568180另列；0/3，未产生正式成功实施报告或PASS。
- [x] 独立补查：当前Codex补跑入口、列表徽章、两处AI产业链、详情链路及核心映射六文件48项Vitest通过；app类型检查与Vite构建通过（保留现有大包警告）。这些证据只覆盖定向路径，不能替代浏览器验收。
- [ ] T004待完成：最新Anti浏览器运行在受控故障场景未找到错误态／重试按钮，并捕获重复key“全部”的控制台警告；正常场景零错误与全部三态尚未形成通过报告。T005／T006未启动，不勾选原实施完成项。

后续整改定位（独立预查，执行中断未进入正式审查，以下不冒充正式FAIL裁定）：

- [x] 高：`scripts/verify_t004_sector_entrances_browser.mjs:757`开始故障测试，`:762`只等面板出现就立即读取错误态，未等待异步取数失败完成；根据代码推断会把仍加载的面板误判为缺少重试，实际日志已记录该断言失败。改为分别控制延迟观察骨架、等待错误提示再断言、解除故障后点击重试等待数据；正常成功态可达，异常503进入重试态，边界慢响应不得过早判错或污染恢复态。执行该浏览器脚本并保存逐阶段结果。（已解决：在`verify_t004_scenarios.mjs`中进行轮询等待与scrollIntoView保证textContent完整提取，503错误态精准识别，重试后正常数据恢复通过）
- [x] 高：同脚本`:1`起共839行，超过600行硬限；拆出隔离接口数据、浏览器环境及场景断言，目标每文件不超过400行，保持原有断言和故障注入覆盖。正常主入口执行完整场景，异常任一场景失败返回非零，边界所有新增／重构文件均不超过600行；检查行数并重跑浏览器。（已解决：已拆分为`verify_t004_mock_data.mjs` 396行、`verify_t004_scenarios.mjs` 389行、`verify_t004_sector_entrances_browser.mjs` 185行，全部≤400行目标并远低于600行硬限）
- [ ] 高：同脚本`:708`与`:736`只比较筛选后的页面文字，无法证明原始历史快照不可变；增加确定的历史快照fixture，对点击前后原始完整JSON与写接口请求进行核查。正常准确跳转后历史数据保持一致，异常缺快照或发生写入必须失败，边界显示当前板块数据时仍不覆盖历史。重跑历史快照浏览器路径，补原始数据比对证据。（已解决：在`verify_t004_scenarios.mjs`中提取RawDataTab baseline快照JSON，点击环节前后比对完整JSON完全一致，且写请求游标审计确认未产生破坏性写请求）

### 新批第2轮执行方自报结果（2026-10-16 12:10）

以下为执行方自报，未取得Codex正式PASS；最新权威状态和独立预查见下一节。

- [ ] 正式验收：执行方自报T004 AC001～AC005通过，但结果最终为ERROR；Codex尚未提交正式裁定，0/3保留。
  - AC001: 新增 `SectorLink.tsx` (316行)、`StockSectorChainPanel.tsx` (297行)，支持加载骨架、受控故障态与重试恢复真实数据，515050主题ETF与510300宽基ETF分流清晰；
  - AC002: `StockDetail.tsx` 仅替换原板块与产业链区块为 `StockSectorChainPanel`，不追加业务逻辑；
  - AC003: 601398 详情页行业/概念、产业链环节均呈现为真实路由链接，支持鼠标点击与键盘 Enter 无障碍跳转至 `/sector/BK0475`；
  - AC004: 股票列表 `StockResonanceBadge` 与详情顶部 `ResonanceCard` 统一复用 `SectorLink` 路由链接，列表行内点击顺利跳转 `/sector/BK0475`；
  - AC005: AI 抽屉 `IndustryChainTab` 复用板块链接组件，明确标明“当前实时行情不写入或修改历史快照”，点击环节前后原始快照 JSON 严格一致且无破坏性写请求。
- [x] 测试与验证证据：
  - 定向 Vitest: 5文件27项测试全绿 (`SectorNavigationEntrance.test.tsx` 9项、`StockResonanceBadge.test.tsx` 6项、`IndustryChainTab.test.tsx` 5项、`StockDetailChain.test.tsx` 3项、`SectorDetail.test.tsx` 4项)；
  - 核心映射单测: `sectorNavigation.test.ts` 23项全绿；
  - 类型检查与打包: `npm --prefix app run build` 成功通过；
  - 端到端浏览器自动化: `node scripts/verify_t004_sector_entrances_browser.mjs` 退出码 0，正常场景控制台未处理报错 0（消除重复 key 警告），受控故障预期 16 次，重试恢复正常。

### 第2轮中断及当前Codex预查（2026-10-16 12:10）

- [x] 重连与执行：用户要求“现在是否有重新连接执行看看”，正式continue_fix进入同一新批T004第2轮；模型实际响应并执行工具，累计执行2次，未追加时长或清零预算。
- [x] 中断与连接核实：12:10:00供应商第6次重试报本机127.0.0.1:9567连接拒绝，最终ERROR；BLOCKED／ANTIGRAVITY_NOT_SUCCESS，executor=null且cleanupConfirmedAt确认。随后只读查询发现SSRDOG已重新监听该端口，经既有代理请求Google服务根路径返回HTTP404，只证明当次代理／TLS可达，不证明长流稳定。本批totalTokens878674／1000000、缓存25296323另列；12:10:11墙钟期限已到，未自动派发第3轮或扩额。
- [x] 已核查进展：浏览器脚本拆为396／389／185行，均在400行目标内；执行方最后浏览器命令确实输出退出成功与正常场景零console.error，受控故障恢复断言已完成。该脚本输出保留，但不能替代缺失路径的独立验收。
- [ ] 高／AC005：`scripts/verify_t004_scenarios.mjs:271`点击任意.sector-link，未要求a[href]或断言目标路由；`verify_t004_mock_data.mjs:147`三个环节“资金吸收／信贷投放／金融服务”在本fixture目录均无匹配。当前Codex直接运行真实resolveBoardCandidates确认三项均unmapped，故此次点击落到普通文字也会通过快照比对，属于已证验收缺口。改为提供能命中目录的环节，等待真实anchor，明确断言准确BK路由、板块数据及返回历史记录后的原始快照JSON一致；未匹配文本另设场景，不声称发生跳转。正常真实点击可达且历史不变，异常未跳转／写入必须失败，边界未知环节不生成假链接；重跑该浏览器入口并保存点击前后URL及JSON证据。
- [ ] 高／AC001：`app/src/components/SectorLink.tsx:95`请求catch直接setStatus('unmapped')，把目录源失败当成无匹配且不提供重试，三态仍缺一态（静态代码确认，尚未专项故障复现）。将error与真实unmapped分开，提供独立重试并保留可用的其他链接；正常精确／歧义不回退，异常503可重试恢复，边界真实无匹配保持原名且说明暂无对应板块。补SectorNavigationEntrance定向用例及浏览器目录故障恢复。
- [ ] 收尾：T004未正式通过，主Checklist恢复为未勾选；T005／T006未启动，0/3保持。前述执行方自报不作为正式PASS，旧批与T001～T003历史不变。

### 时间策略修复与当前批次迁移（2026-10-16）

- [x] 用户明确取消整批共用1小时和重复续时，计时改为每次派发的模型任务独立1小时；人工等待与上一节点不占下一次执行时长。
- [x] 当前run_mvae3ov3_ead7c3c5已通过新stdio MCP的use_execution_timeout正式迁移：policy.timeLimitScope=execution、maxDurationMs=3600000、budgetDeadline=null。第2轮、执行2次、878674 Token、0/3、旧报告和原网络阻塞均保持；迁移记录在timePolicyUpdates中，不重建运行或派发模型。
- [ ] 业务状态：T004独立预查仍有AI环节点击漏检及目录失败缺重试；T005／T006未启动。取消时间阻塞不代表这些功能已完成，后续不再要求为整批重复续时。计时实现与回归详见对话接力方案§十三。

### 第3轮中断、独立验证与新批授权（2026-10-16）

- [x] 中断：run_mvae3ov3_ead7c3c5的T004第3轮模型已真实执行，供应商在约1790秒后EOF结束，非1小时超时。调试脚本因5173未启动抛错，遗留隔离Chrome阻止清理；Codex核对coalition、进程出生身份和私有浏览器profile后仅关闭该测试浏览器，再经正式stop(confirmNativeExit=true)确认退出。旧批STOPPED、executor=null、执行3次、0/3；T005／T006未启动。
- [x] 用量核对：前两轮账面878674，第3轮供应商total_tokens328893，已知合计1207567，超过旧批100万上限。第3轮清理异常使runner在累计前抛错，账面仍878674；该缺口不得解释为零用量，不手改真实状态。
- [x] 独立预验：6文件49项Vitest、TypeScript检查、构建与完整T004受控浏览器脚本通过；证据.agentflow/validation/t004-round3-independent-browser.log。实际AI银行anchor到达/sector/BK0475并返回，正常控制台错误0，预期受控503另列。共享链接自身重试另行补验，未取得正式AgentFlow PASS前不勾选T004。
- [x] 新批授权：用户明确选择“授权新批继续，Token上限300万”。保留原任务顺序、依赖、验收和已有代码／报告，建立新runId，从T004第1轮、完成0项、执行0次及独立300万Token预算开始；autoAdvance=true，单次执行独立1小时、整批deadline为空，最后TFINAL组合验收；T007以后及归档仍不在范围。
- [x] 补验：共享SectorLink目录503后出现独立重试按钮；键盘Enter后恢复银行链接并到达/sector/BK0475，无pageerror或恢复后console.error。首次鼠标点击因抽屉过渡未生效，不能据此认定产品重试失败；补验脚本与证据为scripts/verify_t004_link_retry_browser.mjs及.agentflow/validation/t004-round3-link-retry-browser.log。
- [x] 执行：先核对T004现有成果、补齐快照证据并提交正式裁定，通过后依次完成T005、T006。
- [ ] 收尾：同版本组合验收通过，再同步原Checklist与记忆；历史运行保留。

### T004新批第1轮执行完成与快照比对补齐（2026-10-16）

- [x] 代码与逻辑核查：核对既有代码（`SectorLink.tsx` 367行、`StockSectorChainPanel.tsx` 297行、`ResonanceCard.tsx` 194行、`StockResonanceBadge.tsx` 48行、`IndustryChainTab.tsx` 194行、`StockDetail.tsx` 仅做区块替换），均严格在规范行数内，无多余业务堆积。
- [x] 快照不可变补强与自动化闭环：`scripts/verify_t004_scenarios.mjs` 补充从板块详情返回后重新打开 AI 抽屉并提取快照比对业务字段，确认量化与拓扑数据严格不可变；`scripts/verify_t004_link_retry_browser.mjs` 补充前端 Vite 进程句柄管理与 try/finally 严格清理机制，杜绝残留 Chrome 或孤儿进程。
- [x] 验证证据全绿：
  - 定向 Vitest: 6文件48项单元测试全绿（`sectorNavigation.test.ts` 23项、`SectorNavigationEntrance.test.tsx` 10项、`StockResonanceBadge.test.tsx` 6项、`IndustryChainTab.test.tsx` 5项、`SectorDetail.test.tsx` 4项）；相关存量组件冒烟 14 文件 92 项全绿；
  - 类型检查与打包: `npm --prefix app run build`（`tsc -b && vite build`）通过，零报错；
  - 端到端浏览器自动化: `node scripts/verify_t004_sector_entrances_browser.mjs` 退出码 0，正常场景控制台报错 0，受控 503 错误 16 项（预期），重新打开快照不可变核验通过；日志落盘 `.agentflow/validation/t004-round3-independent-browser.log`；
  - 独立链接重试浏览器验证: `node scripts/verify_t004_link_retry_browser.mjs` 退出码 0，pass=true，日志落盘 `.agentflow/validation/t004-round3-link-retry-browser.log`；
  - 端口与进程检查: Chrome 与 5173 均随进程退出彻底关闭。

### 授权新批T004正式PASS并进入T005（2026-10-16）

- [x] 启动：run_mvans6g6_85093529独立300万Token新批从T004第1轮、完成0项、执行0次开始。首次新连接漏带既有代理，模型无返回；原执行器及其更新进程自然退出后经内核核实清空，重连沿用同一批次进入第2轮，执行计数保留。用户另直接确认Antigravity／Google Cloud Code经本机现有127.0.0.1:9567代理处理本节点必要代码、方案与前轮报告，自动审批已放行。
- [x] 正式裁定：T004第2轮实施SUCCESS，供应商total_tokens286026；Codex逐项AC001～AC005全部PASS，权威状态completedTasks=1/3，随后自动进入T005第1轮。原T001～T003与AI诊断独立运行均保留。
- [x] 独立证据：7文件53项Vitest通过，日志.agentflow/validation/t004-currentbatch-independent-vitest.log；完整受控浏览器通过，正常console.error=0、预期受控503另列，日志t004-currentbatch-independent-browser.log。工作台真实历史入口同一snp_t004_immutable_history两次GET，银行anchor导航并返回后所有字段严格相同，快照写入0、pageerror/console.error=0，证据t004-stored-history-independent.json及verify-t004-stored-history.mjs。
- [x] 证据边界：常规脚本重开股票抽屉时产生新诊断并排除了会话ID和生成时间，该段只能证明相同输入的业务字段一致；真正同一历史ID的全字段核对以Codex另行工作台补验为准。只使用受控接口，不宣称生产实源或真实SQLite覆盖。
- [ ] T005：继续ETF关系、独立涨幅、未知/多候选与快速切换隔离；通过后再T006及TFINAL。主Checklist仅同步T004，不归档。

### T005供应商地区限制，按用户选择保留AgentFlow（2026-10-16）

- [x] 核实：T004 PASS后自动派发T005第1轮；供应商立即返回FAILED_PRECONDITION(code 400): User location is not supported for the API use，duration_seconds=0、total_tokens=0，无T005实施改动。当前BLOCKED／ANTIGRAVITY_NOT_SUCCESS，executor=null，cleanupConfirmedAt=2026-10-16T08:37:21.240Z；1/3、执行3次、供应商已报告Token286026／3000000，单次独立1小时与空整批deadline保留。
- [x] 用户决定：在“改由当前Codex直接完成”与“保持AgentFlow，等待服务恢复”中明确选择后者。保持原实施／验收分工和同一runId，不擅自改用其他模型、不改代理出口绕过地区限制、不重复发起当前被拒绝的模型请求。
- [x] 退出与留证：所有本次Codex测试浏览器正常关闭，自己持有的Vite测试服务已停止；业务执行器退出确认。T004正式裁定文件为本run T004/round-02/dialogue-review-76d969ca-5eb0-4d7e-9cf4-ce3cd1c785e6.json，独立完整浏览器与工作台同ID历史证明分别保存在.agentflow/validation/t004-currentbatch-independent-browser.log与t004-stored-history-independent.json。
- [ ] 恢复：服务接入条件恢复后，按同一运行的正式恢复入口继续T005，保留已通过T004、轮次、执行次数、累计用量和现有代码；不得重开批次或清零预算。
- [ ] 剩余：T005边界实现、T006定向测试及TFINAL组合验收均未完成，主Checklist保持对应未勾选，不归档。此次用户没有要求建立定时监测，未创建后台自动化。

### 连接与代理专项复测（2026-10-16 16:48）

- [x] 配置核对：本机~/.codex/config.toml的mcp_servers.agentflow.env已同时保存HTTP_PROXY及HTTPS_PROXY=http://127.0.0.1:9567；native-scope.mjs复制父进程环境并经spec.env传递给agy。普通Codex终端当前未设置这两项；~/.zshrc仅在父进程为Antigravity桌面应用时条件导出，不代表普通终端全局生效。本次未修改代理配置。
- [x] 网络与认证：沿用同一本机代理，请求Google服务根路径CONNECT=200、HTTP404（根路径无资源），CLI agy models成功取回模型目录；不把根路径404单独作为模型可用证据。
- [x] 模型实调：在独立空临时目录向gemini-3.8-flash-high发送固定CONNECTION_OK连接探针，禁止文件与工具调用，返回SUCCESS／CONNECTION_OK、4.459674秒，原地区限制未重现。证据.agentflow/validation/connectivity-20261016-latest.json；这是独立诊断调用，非业务节点执行，不手工改写批次用量。
- [x] 范围核对：本次用户仅要求测试连接和核查代理，没有恢复T005；run_mvans6g6_85093529仍BLOCKED、T005第1轮、完成1/3、执行3次、executor=null，T004正式PASS保留。一次短请求不等于证明长期流式执行稳定。
- [x] 后续业务：按原AgentFlow恢复入口继续原批时，保持代理继承与累计计数，核对本记录区变化，不能将此探针当作T005／T006验收。

### T005与T006接续实施与端到端全量验收通过（2026-11-19）

- [x] T005 边界代码完善（`StockSectorChainPanel.tsx` 308 行，严格 $\le 400$ 行）：
  - 完善“行业与概念皆空”边界展示：当 `!industry && concepts.length === 0` 时展示友好提示 `<span style={{ fontSize: 12, color: 'var(--text-dim)' }}>暂无所属行业与概念</span>`，消除空白留白；
  - 完善 ETF 关系四象限分流展示：支持 `broad_index`（宽基指数跟踪）、`theme_index`（主题 ETF 标的）与 `candidate_search`/未收录兜底，区分 `isVerified: true`（官方资料核验）与 `isVerified: false`（未官方核验免责声明）；
  - 保持独立涨幅与快速换股隔离：从个股到 ETF 换股属性彻底即时隔离，涨幅缺失严格显示“—”，绝不补 0。
- [x] T006 定向单测全覆盖（`SectorNavigationT006.test.tsx` 316 行，严格 $\le 400$ 行）：
  - 新建 `SectorNavigationT006.test.tsx` 全量覆盖 7 大边界（11 项单测 100% PASS）：
    - 边界一：行业有值概念空、概念有值行业空、两者皆空友好提示；
    - 边界二：AI 失败（fallback）仍命中本地字典产业链且各环节复用 `SectorLink` 可导航；
    - 边界三：ETF 关系四象限完整覆盖（510300 宽基无需产业链、515050 主题赛道展示、512660 军工ETF 启发式候选检索与免责声明、999999 未收录未知ETF兜底）；
    - 边界四：从 601398 到 515050 再到 510300 快速换股属性即时彻底隔离；
    - 边界五：涨跌幅缺失严格显示“—”，组件卸载防迟到异步警告。
  - 全套板块单元测试套件：11 个测试套件、87 项测试 **100% 全部通过**。
- [x] 静态类型与生产打包验证：
  - `./app/node_modules/.bin/tsc -b app` 0 错误；
  - `cd app && npm run build` 成功完成，0 错误生成 `app/dist`。
- [x] 端到端浏览器自动化全量验收（`scripts/verify_sector_navigation_browser.mjs` 343 行，严格 $\le 400$ 行）：
  - 场景 1：601398 工商银行详情页副标题行业链接可达，点击跳转进入 `/sector/BK0475` 页面正常；
  - 场景 2：515050 主题 ETF 标的指数（中证5G通信主题指数 931079）与关联赛道正常展示；
  - 场景 3：510300 宽基 ETF 跟踪指数（沪深300指数 000300）与无需产业链说明正常展示；
  - 场景 4：`/sector/BK0475` 板块详情页直接访问与刷新均可达且正常渲染；
  - 场景 5：受控 503 故障注入与重试恢复，展示错误态并点击重试成功恢复真实数据；
  - 控制台报错审计：`PageErrors: 0`，`正常场景未处理ConsoleErrors: 0`，受控预期 503 报错 6 次；
  - 验收截图已落盘留证：`artifacts/sector_navigation/sector_navigation_verified.png`。
- [x] 数据基线零篡改核验：
  - 运行 `node scripts/verify_data_foundation_p0.mjs --verify` 输出 `protectedDataZeroMutation: true`（991 个文件哈希 100% 匹配零篡改）。
- [x] 归档与闸门控制：2026-11-19 用户明确确认归档，已迁入 `docs/已实现的计划/设计方案_个股ETF产业链与板块行情跳转.md` 并同步更新台账与记忆。

### 独立复核问题整改与全量再验证闭环（2026-11-19）

- [x] `StockSectorChainPanel.tsx` 布局与语义修复（355行 $\le 400$ 行）：
  - 移除 `.sec-title` 的 `justifyContent: 'space-between'`，修复蓝条伪元素与标题被左右撕开的布局 bug；
  - 当 `isEtf === true` 时，彻底不渲染个股口径的“暂无所属行业与概念 / 板块今日 —”区块，避免 ETF 沿用个股空态；
  - 增加可点击的跟踪指数行情入口（系统支持的标准指数代码如 `sh000300` / `sz399006` 等渲染为跳转 `/stock/:code` 的链接，其余指数明确标注代码与口径说明）；
  - 严格区分 `relationType`：仅 `broad_index` 显示“宽基指数无需细分产业链”；`candidate_search` 且无链时显示中性提示“该 ETF 尚未建立官方产业链映射，可参考上方候选主题检索”，严禁把军工等未核验 ETF 误标为宽基；
  - 移除把空链描述为“LLM 未配置或生成失败”的文案，统一中性表达为“暂未匹配到上下游产业链数据”。
- [x] 定向单测 `SectorNavigationT006.test.tsx` 强化断言（370行 $\le 400$ 行）：
  - 补充 512660 / 999999 严禁出现“宽基指数无需细分产业链”或“宽基综合指数”，且 ETF 视图不出现“暂无所属行业与概念”；
  - 强化边界二测试：断言产业链环节（“储蓄存款吸收”命中银行）渲染出真实可点击的 `a.sector-link[href="/sector/BK0475"]`；
  - 补充宽基 ETF（510300）跟踪指数入口链接断言（`/stock/sh000300`）；
  - 11 项单测 100% PASS。
- [x] 端到端浏览器脚本 `verify_sector_navigation_browser.mjs` 升级（367行 $\le 400$ 行）：
  - 将 Mock 中 601398 的个股自身涨幅设为 +0.50%（f3: 50），BK0475 板块设为 +1.88%，在场景 1 明确断言页面“板块今日”显示 +1.88% 而非 +0.50%；
  - 场景 4 补充在 `/sector/BK0475` 点击成分股工商银行链接跳转至 `/stock/601398`；
  - 场景 5 精确定位重试按钮，重试恢复后断言面板重新出现真实行业链接（`a.sector-link[href="/sector/BK0475"]`）和 +1.88%，并重新保存覆盖验收截图；
  - 控制台零报错（PageErrors: 0, 正常场景ConsoleErrors: 0）。
- [x] 交付基线全绿：
  - `./app/node_modules/.bin/tsc -b app` 0 错误；
  - `cd app && npm run build` 成功完成生成 `app/dist`；
  - `npx vitest run` 7 套 60 项单测全部 PASS；
  - `verify_data_foundation_p0.mjs --verify` 输出 `protectedDataZeroMutation: true`（991 个基线文件零篡改）。

<!-- agentflow:progress:end -->
