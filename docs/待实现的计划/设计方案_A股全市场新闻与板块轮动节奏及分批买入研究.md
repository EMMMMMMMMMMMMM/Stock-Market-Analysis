# A股全市场季节与节假日轮动、个股埋伏及执行研究计划

2026-11-24 · 当前主线调整为：**季节／节假日窗口建立观察名单 → 事前可知的走势条件决定是否进入 → 个股持有 5／10／15 个交易日 → 成本与稳健性验证**。长历史目标为 2010—2025 年，各序列按实际覆盖使用；2026 年已见行情单列诊断。旧协议的 2023-11-20 至 2026-11-19、ETF、1～5 日与分批实验保留为历史研究分支，不代表当前个股季节路线已验收。

交付逐年季节窗口及失败样本、量价条件增量对照、5／10／15 日个股交易结果和独立复算包。全市场行业扫描用于发现遗漏方向；电力、零售、煤炭与供暖是入口，600744 华银电力与 601086 国芳集团是诊断案例，不是唯一股票池。新闻为辅助解释和条件研究，不是季节研究的前置门禁。执行边界为离线研究及模拟账户，**不新建独立工作台**，不改变生产股票池、周 K B/S 规则或实盘授权。

**外部能力吸收口径（2026-11-20 增补）：** 本研究在各对应分卷中吸收 [AKShare](https://github.com/akfamily/akshare)（多源行情/日历/情绪与风控情报辅助采集，官方主源仍保留 PIT 权威确权）与 [AKQuant](https://github.com/akfamily/akquant) 的架构方法论（横截面 `Rank`/`Scale` 算子与 `extra` 外部因子槽、独立 `RiskManager` 前置风控与 `Bracket/OCO` 退出抽象、暴露度/多维归因/信息比率及 Walk-Forward 滚动验证），仅以离线研究与回测脚本口径落地，不引入重型框架迁移。

**既有方案方法论吸收（2026-11-20 增补）：** 已从已收口参考方案 [基本面催化与业绩拐点雷达 v1.3](../已实现的计划/设计方案_基本面催化与业绩拐点雷达_v1.3_执行补全版.md) 与 [技术分析与形态增强研究总纲](../已实现的计划/设计方案_技术分析与形态增强研究总纲.md) 中抽离并融合对短线轮动直接有用的规则：政策两分法与事件 TTL/冲突状态机（见 `02` 卷）、板块扩散/分化量化指标与四态语义（见 `03` 卷）、MFE 捕获率诊断及已证伪红线与 RS/回撤正交变体预留（见 `04` 卷）。

**与周 K B/S 体系的边界（2026-11-20 增补）：** 周 K B/S 体系保持只读冻结，页面图表默认隐藏 B/S 标记（可按需开启），不作为短线买点触发器；在本研究中仅作为**只读绩效对比基准**，用于与短线轮动及分批买入结果的扣费收益和回撤做横向对照。

**量化与实战审查补强口径（2026-11-20 修订）：** 为避免工程过载与回测失真，本研究拆分为双轨推进——**Track A（优先落地）** 先完成纯量价 31 行业轮动、全市场成交额 Regime、板块成交占比拥挤度（Crowding）及 3 万/30 万双资金档分批买入模拟；**Track B（结构化催化优先）** 全量覆盖政策库/宏观统计/财报预约等结构化日程，N2 报刊改为异动切换周与匹配对照周定向回溯（不再强制 37 个月逐日全量爬报），并对历史新闻标注施加确定性规则初筛以隔离 LLM/人工后视镜污染。同时补齐 10～15 年指数长序列季节性检验、事件前已定价程度（Pre-Event Run-up）、`THEME_POLICY` vs `IMPLEMENTED_POLICY` 差异化退出窗、20:00→09:25 隔夜开盘缺口熔断、左侧回踩分批对照及策略/账户双口径收益。

<a id="seasonality-v2"></a>

## 当前执行协议：季节窗口与个股埋伏（2026-11-24 修订）

本节为本研究当前执行口径；与后文及 01～06 分卷旧 P0～P5 的 ETF、固定 5 日、新闻门禁冲突时，以本节和用户本轮要求为准。历史勾选和带日期记录保持原样，不自动恢复为新阶段的通过证据。v9 的不采纳结论维持，但只约束其冻结机会流和执行规则，不能外推为所有季节轮动无效。新路线同样保持 `isAdoptedInProduction=false`、`liveTradingAuthorized=false`。

### 目标、反方检验与工作边界

- 待检验假设：日历／季节先验与事前量价状态结合，能否改善未来 5～15 个交易日扣费后的收益与风险；不预设夏电、冬煤、节前零售每年上涨。
- 反方：可能只是大盘、分红季、少数牛年或幸存股票的表现；时间窗与走势参数反复挑选会产生虚假优势。2026 案例已看过，不能用它选参数再证明自己有效。
- 支持：日历事前可知，已有长历史与本批个股数据，可不依赖新闻验证重复性。初筛线索只能支持继续研究，不能代替生产验收。
- 当前选择：先验证季节增量，再验证走势增量，最后验证交易执行；分批加仓及组合优化降为后续可选分支，基础入场无优势时不继续叠规则。
- 本轮调整仅形成可审阅计划和证据入口，不改研究引擎或生产代码，不启动 AgentFlow。模板、参数、试验次数及验收阈值需先写入冻结协议，再实施新计算代码。

### 数据复用、证据与缺口分级

- 输入为用户交付的 `A股季节数据包_v1_完整.zip`、`核心文档与时间线.zip`（当前位于本机 Downloads）以及本机既有申万 31 行业、宽基和个股缓存。两个环境不共享文件；外部交付称“未取得申万”不等于本机缺失。
- 已完成的接收审计见 [本地审计与探索窗口](../../backtest/output_rotation_research/seasonality_20261124_intake/intake_audit.json)：清单内 26 文件哈希匹配，22 股三套价格各 123,866 行，主键、OHLC、日期集合检查通过；这不等于全部来源独立正确或可成交。
- 原始压缩包、历史批次和生产基线只读。后续数据适配写入独立 JSON，采用来源／抓取时间／字段数组／行数组和哈希；不新增 CSV 行情缓存，不覆盖旧运行目录。大文件本地保存，按项目规则处理体积与 Git 边界。
- 已交付收盘到收盘的前瞻收益只能作标签，不能直接作为次日开盘成交收益；前／后复权价格用于路径研究，原始价用于现金撮合，公司行动单独处理。
- **不阻塞价格研究**：新闻全量归档、天气／煤价等完整驱动序列、历史成分不足。无历史归属时限定为固定代表股研究，不声称历史全市场个股验证；不同分类指数不拼接。
- **阻塞受影响交易验收**：原始成交价缺失、无法解释的复权／公司行动冲突、ST／停复牌／涨跌停限制不明、未冻结规则。记录受影响样本并保留，不能当成亏损或擅自删除。
- 时间线只有日期而无盘前证据时，最早按下一交易日开盘使用；P09／P14 等“挂网当天可用”仍须按此补核。消息缺证不影响不使用消息的对照组。

### 分阶段清单与依赖

| 阶段 | 操作与交付 | 验收与停止条件 |
| --- | --- | --- |
| S0 数据与协议冻结 | 复用输入，固定样本选择、分类、时点、窗口、费用、试验登记和数据哈希；交付 `protocol.json`、`data_audit.json`、`sample_manifest.json` | 明确代表股与历史成分的区别；上市不足、停牌、退市及缺失状态保留；未冻结不批量跑参数 |
| S1 季节时间地图 | 行业层逐年／逐月宽扫；节日按节前最后交易日对齐；电力、零售、煤炭／供暖分别输出成功与失败年份、普通窗及双基准对照 | 不以 20 日涨幅前 8 代替提前观察；全市场后发现方向只标探索，不直接升级为确认假设 |
| S2 走势增量 | 在同一合格样本母集上比较四组，走势模板最多 2 个；记录等待、放弃与错失机会 | 没有优于季节单独／走势单独的证据，则组合条件不升级；不以少成交或少投入冒充优势 |
| S3 个股执行 | 次一交易日开盘、5／10／15 日退出；先一次进入，纳入费用、滑点、公司行动、T+1、缺失与涨跌停拒单；交付订单、拒单、现金和净值 JSON | 参数冻结后才比较提前退出；不默认继承旧“第 3 日浮亏即卖”；未知成交限制只交付价格研究，不冒充净收益 |
| S4 稳健性与独立复算 | 同输入复算、时间分段／滚动回放、逐年／逐股留一、最大贡献剔除、成本压力与多重比较 | 年度／事件簇统计；收益、PF、年化、回撤及 Calmar 同时复核；证据不足、失败与通过分开，不强求正结论 |
| S5 裁定与前向记录 | 每方向裁定“不支持／证据不足／历史阶段性支持／可进入前向观察”；冻结后新发生周期单独记录 | 完成研究不等于采纳；未通过不升级；生产采纳与实盘操作仍为独立决策 |

#### 准备

- [x] 用户目标与案例已明确：个股、5～15 个交易日、600744 的 2026 年 6～7 月、601086 及更广泛季节方向（证据：本次对话与本节）。
- [x] 数据包完成有限接收审计与探索复算（证据：上述 `intake_audit.json`；未把探索统计当正式结论）。
- [x] S0 冻结独立研究协议及数据适配（2026-11-24 已实现：`scripts/seasonality_v2/s0_protocol_and_adapt.py`，落盘 `backtest/output_rotation_research/seasonality_20261124_v2_run_a/{protocol.json,data_audit.json,sample_manifest.json,timeline_availability_fixed.json,adapted/*.json}`；39 附件验源 `a7eb23b6...`、本机申万 31 行业只读复核、71 节点中 6 个仅日期同日可用项 `P09/P14/P22/P22B/W12B/W19B` 另存修正为下一实际交易日开盘，原件零改动）。

#### 实现

- [x] S1 先交付电力、零售、煤炭／供暖的逐年时间地图，同时做全行业遗漏扫描（2026-11-24 已实现：`scripts/seasonality_v2/s1_seasonality_map.py`，落盘 `s1_seasonality_map.json`；申万 31 行业、中证 800 十大行业、同花顺 5 主题严格分表隔离；主终点 10 日电力 5–7 月 16 年 13 正 81.25%、均值 +1.58% vs 普通月 +0.64%，煤炭 8–11 月 16 年 11 正 68.75%、均值 +1.39% vs +0.80%，零售春节/五一/国庆分节日且跨节单列；2026 单列诊断）。
- [x] S2 完成四组配对及走势增量（2026-11-24 已实现：`scripts/seasonality_v2/s2_four_group_and_s4_s5.py`，落盘 `s2_four_group_compare.json`；冻结 `T1_RECLAIM_MA5` 与 `T2_PULLBACK_SHRINK_STABILIZE` 两类纯前缀走势模板，覆盖 3 方向 × 2 模板 × 5/10/15 日共 18 项预注册组合；主终点 10 日电力/煤炭 `G10` 优于 `G00`，但叠加走势后的 `G11` 均弱于 `G10`，零售 `G10/G11` 均弱于 `G00`）。
- [x] S3 完成 5／10／15 日个股独立账目（2026-11-24 R1 及 R1-补 复验通过，旧批次 `v2_run_a`/`v2_r4fix_a` 保留只读；新批次 `seasonality_20261124_v2_r4fix2_a` 经 `s3_portfolio_replay.py` 按每日真实股数×原始收盘价估值，除权日缺报价同步按除权除息公式调整估值价消除 10送10 虚假回撤，无法可靠估值标 `UNKNOWN` 并禁止风险指标通过；强校验 `cutoff_date='2025-12-31'`；全部 22 股历史 ST 仍未知 `st_history_known=false`）。

#### 验证

- [x] S4 完成簇统计、留一、成本压力和独立复算（2026-11-24 R3-P2 同市场状态严格配对收口复验通过，旧批次保留只读；新批次 `seasonality_20261124_v2_r4fix3_a` 与 `r4fix3_b` 全部 14 项产物 `run_manifest.json` SHA256 逐字节一致 `3b3c153cd1880109b2e6cf10a65b995224f1962378e90b7ebfcebbfc766b6bd6`；主比较严格仅保留同事前市场状态 1-to-1 同长配对[电力 220/220、煤炭 148/148、零售 314/314]，异状态备用对照[42/33/18 对]单列诊断不进主裁定，无合格对照标证据不足；定向测试 25/25 全绿，946 基线与 39 附件零篡改）。
- [x] S5 分方向作出裁定，明确结论失效条件（2026-11-24 R2/R3-P2 复验通过；唯一必需门槛集合 `REQUIRED_GATE_IDS` [12项] 同步生成逐项五态检查与裁定，新批次纯同状态主比较下全部 6 组主终点 10 日 `G11` 仍裁定 `NOT_SUPPORTED` [含 `st_history_verified=UNKNOWN` 单独分流]，仅约束已测固定 22 股、冻结窗口与两类模板，不外推所有季节轮动；`isAdoptedInProduction=false`、`liveTradingAuthorized=false`）。
- [ ] 外部历史 ST 状态与全市场 PIT 历史成分补齐（保持待验：当前 22 股历史 ST 均未知且非全市场 PIT 成分，阻断实盘口径净收益验收）。

### 四组对照与初始假设族

| 组别 | 日历条件 | 走势条件 | 主要用途 |
| --- | --- | --- | --- |
| G00 普通窗基准 | 不限定目标季节，按股票／年份匹配同长普通窗 | 无 | 基础行情与市场暴露 |
| G10 仅季节 | 使用事前冻结的日历观察期及固定进入锚点 | 无 | 季节本身是否有增量 |
| G01 仅走势 | 在全年运行同一走势模板 | 有 | 走势本身是否有增量 |
| G11 季节＋走势 | 在同一日历观察期等待模板首次触发，未触发保持现金 | 与 G01 完全相同 | 季节与走势结合是否优于任一单独使用 |

初始待冻结观察期为：电力 5～7 月、煤炭／供暖 8～11 月、零售在春节／五一／国庆前 20 个实际交易日至节前最后交易日；均属待检验假设而非已证规律。不同节日分别报告，跨节持有单列。宽扫形成的新时间窗需另行登记，不能与既定假设混为同一轮确认。

走势只预留两类：①止跌后重新站上短均线；②趋势内缩量回踩企稳。精确均线／ATR／成交量参数、触发定义、预热、已上涨空间限制及取消条件必须在 S0 写成公式、可达正反例和有限试验清单；本节不宣称任何模板有效，也不自动照搬 H2、F4 或周 K B/S 条件。

四组必须同时报告金额／时间加权暴露、成交与拒单、实际持有日、机会成本及相同风险预算结果；比较按股票／年份分层。重叠窗口、同一季节多股共同上涨不得算独立验证。普通窗匹配只用当时已知市场状态，不用未来涨幅挑对照。

### 时间、退出与验收口径

- 历史价格主窗 2010—2025，按可用长度标独立年度／事件数；目标 15 个以上完整周期，少于 10 个只交案例／探索，不因达到年数就宣称统计可靠。国芳上市以来历史单列，不能伪造上市前数据。
- 历史早段形成候选，后段作时间分段或滚动回放；本项目已见历史如实登记，不能重新命名为全新样本外。2026 华银与国芳窗口作诊断；未来首次出现的新周期才作为真正前向记录。
- 信号日收盘冻结决定，次一交易日原始开盘撮合，买入日为第 1 日，第 5／10／15 个实际交易日收盘退出；持有期不得按“有 bar 的下一行”跳过停牌压缩。无法卖出时保留持仓并按可知报价估值，记录延迟。
- 首轮把三档作为并列敏感性结果，正式主终点在 S0 预定；不得看完华银 2026 结果才选 15 日。允许没有合格机会，不要求季节窗口每年都成交。
- 先报告行业／个股价格层结果，再报告可执行净收益。现金流水按原始价、整手、分红／送转、适用品种费用勾稽；前复权两位小数噪声与供应商调整方法需报告，不能把供应商后复权自动等同账户总回报。
- 必报绝对收益、双基准超额、年度中位数与区间、最差年度、持有路径最大不利变动、PF、年化、账户回撤／Calmar、成交覆盖和剔除最大贡献结果。多窗口／多模板比较需登记并校正，不能只报最优组合。
- 季节优势在普通窗／大盘控制后消失，或走势组合仅通过降低暴露改善风险，或去掉一个年份／个股即失效，或加入合理成本转负，均降为“不支持／证据不足”。不以重新加参数拯救失败结果。

### 交接与当前状态

**2026-11-24 交付包可复跑入口补充（用户本轮要求）**：先实现标准库离线工具 `scripts/verify_seasonality_delivery.py`（安全解压、全附件哈希核验）与 `scripts/research_seasonality_baseline.py`（固定日历探索复算），不执行原包取数／生成脚本。原附件解压在 Git 忽略的 `backtest/data_seasonality/delivery_20261124/`，不作为新增行情缓存扩容；新结果只写独立 JSON 目录。交接入口为 [07_接手修复与复跑](./A股轮动研究/07_接手修复与复跑.md)。本轮只打通此前探索结果的可复现性，不能把它标成四组策略研究完成。

- [x] 准备：核读包内脚本的路径、依赖、网络与覆盖副作用，确认完整包与核心包的哈希。
- [x] 实现：安全解压、只读验源、离线探索复算及接手说明；任何输入篡改阻断，重复运行不得覆盖旧结果。
- [x] 验证：定向 Vitest 覆盖解压越界／哈希篡改／交易日计数与缺失 bar；两次独立复算逐字节一致，原包与旧 v9 不变。

新产物放 `backtest/output_rotation_research/seasonality_<cutoff>_<protocol>/`，旧 `run_20261119_v8` 与 v9 releases 只读；本轮仅保存接收审计，不预建正式回测结果。离线入口已完成39附件验源、两次各714条探索窗口的确定性复跑及10项定向回归，证据见 `seasonality_20261124_intake/replay_receipt.json`；这些不替代S0～S5。主交付为逐年窗口、样本／缺口、四组比较、交易流水和裁定的 JSON 及报告。细分行业／历史成分不足时缩小结论适用范围，不阻止已有数据能完成的部分。

当前已完成计划调整与数据有限验收，**S0 协议冻结、S1～S5 正式研究均待执行**。下一交付先是时间地图和基准对照，不再要求用户先补全市场新闻，也不先开发页面或优化分批。

## 按任务读取

先实际读取项目入口和按路径命中的规范，再按下表打开对应执行清单。读取验收卷时直接定位对应 P 行。已有上游数据时，从交接文件获取结果和缺口。[AGENTS.md](../../AGENTS.md) · [PROJECT_MEMORY.md](../../PROJECT_MEMORY.md)

| 当前任务 | 本轮必读分卷 | 上游输入与交付 |
| --- | --- | --- |
| 当前 S0～S5 季节与个股研究 | 优先读[当前协议](#seasonality-v2)，按行为补读 01～06；旧 P 阶段记录仅作历史依赖 | 个股 5／10／15 日、四组对照、逐年稳健性与独立裁定 |
| P0 来源与协议 | [P0-01～06](./A股轮动研究/05_交接与验收.md#p0-checklist)。补读[行情](./A股轮动研究/01_行情与交易日历.md)、[新闻](./A股轮动研究/02_新闻与催化取数.md)的数据源表，以及[研究口径、试取样例](./A股轮动研究/03_轮动与节前检验.md) | 从[现有因子入口](./A股轮动研究/06_现有因子与增量检验.md#factor-audit)盘点，再验证国庆试取，交付协议、来源和样本母表定义 |
| P1 行情、交易日历（Track A） | [P1-M01～07](./A股轮动研究/01_行情与交易日历.md#p1-market)及本卷适用数据源，[验收 P1](./A股轮动研究/05_交接与验收.md) | 读冻结协议，交付实际交易日、3 年主窗与 10～15 年季节性长序列及成交额口径 |
| P1 新闻、催化日历（Track B） | [P1-N01～08](./A股轮动研究/02_新闻与催化取数.md#p1-news)及本卷适用数据源，[验收 P1](./A股轮动研究/05_交接与验收.md) | 读实际交易日与行业母表，优先结构化日程，N2 按异动/对照周定向回溯并防后视镜污染 |
| P2 市场轮动 | [P2-01～05](./A股轮动研究/03_轮动与节前检验.md#p2-rotation)及本卷研究口径，[验收 P2](./A股轮动研究/05_交接与验收.md) | 先交付 Track A 纯量价轮动/Regime/拥挤度，再合并 Track B 新闻底稿生成市场地图 |
| P3 节前与趋势检验 | [P3-01～06](./A股轮动研究/03_轮动与节前检验.md#p3-rotation)及[因子增量清单](./A股轮动研究/06_现有因子与增量检验.md)，[验收 P3](./A股轮动研究/05_交接与验收.md) | 读 P2 结果与长序列指数，交付逐年/长窗对照、已定价分层、观察样表和候选 |
| P4 分批与组合 | [P4-01～07](./A股轮动研究/04_分批买入模拟.md#p4-positions)及本卷模拟口径，[行情](./A股轮动研究/01_行情与交易日历.md) M4/M6，[验收 P4](./A股轮动研究/05_交接与验收.md) | 读冻结候选及可成交价，交付 3 万/30 万双资金档六组独立账、缺口风控、拒单与净值 |
| P5 复算与交付 | [P5-01～05](./A股轮动研究/05_交接与验收.md#p5-checklist)及本卷验收标准，按缺口补读对应分卷 | 用冻结输入重跑，交付五项成果及复算包 |

接手时先读当前编号、对应依赖和相应验收行。交接写当前编号、已读路径和小节、未读原因、运行目录、输入输出文件与待补证据。研究产物置于 `backtest/output_rotation_research/<run_id>/`，运行编号由截止交易日和协议版本组成。相同版本在独立目录复算，协议变更另开版本。

## 阶段台账（2026-11-22 v3 复查缺陷修复与 v4 独立复算交付，状态：待复验）

> **边界声明**：本次修复范围严格限定为离线研究与回测验收，生产采纳严禁擅自越界标记，实盘授权与生产采纳按独立流程与人工控制闸门办理。保留 `backtest/output_rotation_research/run_20261119_v3/` 作为基线对照（其 -12.31% 样本外亏损与 -41,167.98 元剔除Top3亏损严格冻结留存），全新复算结果全量落盘于独立目录 `backtest/output_rotation_research/run_20261119_v4/`。尚欠外部数据证据（如N4全量历史公告归档）的项目继续保持“部分可用/待复验”状态。

- [x] 准备 P0（已解决）：M3 双基准点位对拍逻辑三元运算符修复为严格布尔断言；核验来源和国庆试取例，盘点现有因子（28项），冻结候选母表、可利用时点（20:00）、主终点（T+5）与双基准（000300/000985）。统一申万 31 行业代码（SW2021），国庆试取 T+5 为 2025-10-15。
- [x] 实施 P1（已解决）：修复 2023-11 覆盖表漏计政策问题（原写0条，现基于 `events.csv` 动态聚合为发现 1 条政策并维持 COMPLETE）；实现 `reconcileCoverageWithEvents` 覆盖成功、空结果、缺页/定向回溯、来源不可达4种情景逐月对账；全量历史公告缺失如实标记为部分可用/MISSING_ARCHIVE；calendar.csv 严格剔除 2012-01-01 周日休市，交易日闭环为 3612 日（3年主窗 727 日）；申万 31 行业历史公开接口缺失 2026-10-15、11-10 两个交易日，如实标记为 725/727 部分可用并记录缺口；交付 45 个长序列节日母表与真实查询日志（回归用例：Regression 18）。
- [x] 实施 P2（已解决）：产出纯量价全市场周轮动截面底稿（4,805行，31行业×155周）；引入全历史日成交额充分预热 250 日滚动分位，前 52 周截面拥挤度不再缺失；仅采集正值有效数据，缺失严格不填 0；事件行情窗口 PreRunup Z 使用真实 60 日波动率 Vol60；交付 37 个月时间线地图。
- [x] 实施 P3（已解决）：定位 `scripts/run_rotation_research_p2_p3.mjs:684` 与 `:845`。按表头精确匹配 ETF 收盘价（`indexOf('close')`），科技同主线日收益相关系数精准复算为 `rho = 0.4557`，单日大跌<=-3%时另一只平均下跌 `-4.26%`（纠正原写死列号4误读为 low 的 0.4681 与 -4.08%）；`evaluateFactorIncrement` 彻底移除 `Math.max` 假正数下限及固定结论，动态计算正、零、负增量（负增量真实返回且标记 FAILED_NEGATIVE_RETURN 与证伪/淘汰），样本不足（N<30）与对照不足时明确标记为 `LACK_OF_EVIDENCE` / `缺证据/样本不足`（回归用例：Regression 17）。
- [x] 实施 P4（已解决）：定位 `scripts/run_rotation_research_p4.mjs:250, :207, :436`。彻底隔离机会流状态，移除向共享 `opp.rejectReason` 写入，改为在本地 `accountRejections` 按账户与方案记录拒单，正序、反序与单组独立运行三种次序验证 HALF_POSITION 订单（1笔）、拒单与净值 100% 严格一致（Regression 15）；主实验第二笔沿用首笔到期退出日（T+5到期首笔heldDays=5，第二笔heldDays=4同时退出），敏感性组支持第二笔独立持满5日（Regression 16）；TIMING_CONTROL 基于冻结种子（20261119）在同行业同时段置换确认标记；保留 2024-03-11 512800 案例批次 T+1 回归（仅卖旧批次 64,200 份）；开盘决策与盘中 low 严格时序隔离。v4 独立复算 300k 回踩分批样本外收益实算为 -13.15%，剔除前3笔盈利后累计为 -42,371.87 元（旧版对照 v3 为 -12.31% 与 -41,167.98 元）。
- [x] 验证 P5（已解决）：定位 `scripts/run_rotation_research_p5.mjs:135` 与 `:201`。重构发布门禁覆盖全部 24 项产物与 9 项原始行情输入；从成交 `orders.csv` 和净值 `nav.csv` 深度复算 10 项账户核心指标并与 `account_compare.csv` 逐分逐厘勾稽。七大异常（30万回踩OOS改99%、单独改订单股数、nav.csv清空剩表头、删除ETF原始行情、旧版坏行、空账户表、缺订单文件）在沙箱中全部阻断抛错；原版本发布产物在异常被拒后 SHA256 哈希 100% 保持一致（Regression 11）；verdict.json 撤回全部未经审批的生产采纳标记（isAdoptedInProduction 全量为 false）；manifest.json 锁定全部 33 项产物与输入 SHA256 哈希。
- [-] 外部数据证据（仍存在 / 保持待验）：全市场公司公告（N4）全历史归档缺失，仅在样本月份存在抽样，全量归档不可达（`UNAVAILABLE_MISSING_ARCHIVE`），保持“部分可用/待复验”；科技银行互斥规则虽在 154 周主窗呈现统计显著互斥，但未经生产治理独立审批，保持“待复验/离线阶段性支持”，全套研究与周 K 生产 B/S 保持物理隔离。

> 产物证据路径：`backtest/output_rotation_research/run_20261119_v4/`（基线对照保留：`run_20261119_v3/`）  
> 离线重建命令：`node scripts/run_rotation_research_p0.mjs` && `node scripts/run_rotation_research_p1.mjs` && `node scripts/run_rotation_research_p2_p3.mjs` && `node scripts/run_rotation_research_p4.mjs` && `node scripts/run_rotation_research_p5.mjs`  
> 核心产物哈希（v4）：  
> - `manifest.json`: `c270d460e69b29e7f5e31e2789cdd85ed253008cd2ca612aef80527074e40b02` (收录 33 项核心与原始输入文件)  
> - `verdict.json`: `066f63b008cc50fc8b7729495fc0432a629e076da2d5255aac15584328bb5ad7` (rho=0.4557, avgDrop=-4.26%, pb300k OOS=-13.15%)  
> - `report.md`: `ef608bd7eb5d238ad3ed365db4a5431108c47da54266564a7eb33f39e5da4c05`  
> - `account_compare.csv`: `2f8467d81b362b4402a657758bad35d0821f789e5244b191430edcc1aabd72ea`  
> - `orders.csv`: `46dab6065291328d16b8ed8fc65ed664eb447ad64decf58aeb3af75a118fc82d` (1,977 笔订单，ETF税率严格为0)  
> - `checks/acceptance.csv`: `dc3960a3055cc1b785feea120c8375e9048efe754413864faba60b7c67a964c6` (严格四态，部分可用项真实留存)  
> 定向单测闭环：`npm run test:rotation:suite`（31/31 Vitest 用例全部通过，覆盖 18 项定向缺陷与反例）。  
> 剩余缺口与治理状态：当前全套研究与复算成果置于**待复验**状态。范围限定为离线量化研究与验收，生产采纳严禁擅自标记，实盘代码保持物理隔离。各分卷验收明细已同步就地写回。

## 阶段台账（2026-11-23 v5 复查遗留五项修复与 v6 独立复算交付，状态：离线验收通过 / 外部证据待验）

> **边界声明**：保留 `backtest/output_rotation_research/run_20261119_v4/` 与 `run_20261119_v5/` 完整冻结，全新独立复算落盘于 `backtest/output_rotation_research/run_20261119_v6/`。未触碰生产周 K B/S、实盘入口或 AgentFlow。新增逻辑按职责抽离至 `scripts/rotation_research/` 四个独立模块（`p1ReceiptCoverage.mjs`、`p3TradableFactorEval.mjs`、`p4TimingAudit.mjs`、`p5AccountVerifier.mjs`）。

- [x] **实施一｜P1 查询回执必须来自实际证据（已解决）**：删除 `scripts/run_rotation_research_p1.mjs` 按月份推导 N1 `2/2页`、N3 `1条/SUCCESS/COMPLETE` 的伪造逻辑，抽离至 `scripts/rotation_research/p1ReceiptCoverage.mjs`。离线模式仅读取已落盘真实查询回执快照（绑定 `source_id`、`year_month`、参数、`pagination_end`、`response_sha256`）；`events.csv` 新增 `source_id` 与 `query_id` 关联键，全来源按自然月与事件明细三方对账。`run_20261119_v6/coverage.csv` 离线无快照时 `COMPLETE=0/148`（全量如实标 `MISSING_RECEIPT`），`2023-11` 的 1 条 `N1_POLICY` 政策保留并与明细对账且不替代覆盖完成证明。Regression 18 验证空目录 `0` 条 `COMPLETE`、真实有效回执有结果/零结果通过、缺回执/缺页/不可达/缺哈希及“N3 回执 1 条、事件 0 条”全部阻断。
- [x] **实施二｜P3 使用可交易载体验证因子收益（已解决）**：抽离 `scripts/rotation_research/p3TradableFactorEval.mjs`，将观察日（`<= sigDate`）已知的 Regime、RS20、拥挤度关联至冻结机会键与可交易 ETF，在同一冻结机会母集上调用正式 `simulateAccount('BASE_ONCE', 'TIER_300K')` 对比基线与单因子扣费净收益；缺可交易载体、缺真实开盘价（严禁用收盘价冒充开盘价）或端点不合法时标 `LACK_OF_EVIDENCE`。纯申万行业指数结果独立落盘至 `factor_index_profile.csv`，明确标注“非可交易标的撮合，严禁作为可执行候选”。`run_20261119_v6/factor_delta.csv` 可交易 ETF 撮合结果：`DELTA_SECTOR_RS20_RANK`（N=56, +0.43%, `PASSED`）、`DELTA_MKT_TURNOVER_REGIME`（N=41, +0.37%, `SENSITIVE`）、`DELTA_SECTOR_CROWDING_SHARE`（N=78, +0.28%, `SENSITIVE`）、`EXEC_OPEN_GAP_FILTER`（N=96, -0.09%, `FAILED_NEGATIVE_RETURN`）、`DELTA_MA20_BREADTH_CHG5`（N=0, `LACK_OF_EVIDENCE`）。Regression 17 验证仅改 `2026-06-01` 之后 ETF 行情并重建候选与收益后，`<= 2026-06-01` 候选键与因子值完全不变、收益与裁定动态重算。
- [x] **实施三｜敏感性实验完整可复算账目（已解决）**：正式 P4 同步落盘 `orders_sensitivity_t5.csv`（含 `tranche_id`）、`nav_sensitivity_t5.csv` 与 `account_compare_sensitivity_t5.csv` 并全部纳入 `manifest.json` 哈希锁定（共 70 文件）。P5 通过共享校验模块 `scripts/rotation_research/p5AccountVerifier.mjs` 对主实验与敏感性实验执行相同的 18 账户唯一性、有限数值与 10 项指标深度复算勾稽。Regression 19 验证仅篡改敏感性有限盈亏 `999999999`、样本外收益、订单数、重复账户键或净值均被正式 `runP5Pipeline` 阻断，且被调用目标目录 5 个核心文件哈希保持不变。
- [x] **实施四｜P5 净值逐日对齐交易日历与订单日期校验（已解决）**：`p5AccountVerifier.mjs` 拒绝空/无效主窗 `calendar.csv`，逐行比对 `nav.csv` 与 `nav_sensitivity_t5.csv` 全部 727 日与主窗交易日历，校验订单 `entry_date`/`exit_date` 均为合法主窗交易日且满足 `entry_date < exit_date`。Regression 20 验证等行数错日（首日改 `2011-01-01` 或 `2023-11-17`）、周末、缺日替换、空日历、订单非交易日及违反 T+1 先后关系全部被正式 `runP5Pipeline` 阻断，目标目录 5 个核心文件哈希保持不变。
- [x] **实施五｜P4 等投入匹配全条件审计（已解决）**：抽离 `scripts/rotation_research/p4TimingAudit.mjs`，冻结 6 项容差（首笔基数差 `0`、实际加仓率差 `0.00pp`、二批次笔数差 `0`、批次持仓日差 `0`、资金金额差 `<= 0.01 元`、逐日资金占用最大差 `<= 0.01 元`），任一不满足即判 `matched: false`、`verdict: '待验'`。`run_20261119_v6/checks/timing_control_audit.json` 如实登记 30 万右侧组（96 首笔 / 34.38% / 33 笔 / 98 日 / 2,473,005.52 元）与择时对照（92 首笔 / 28.26% / 26 笔 / 57 日 / 1,948,926.09 元）全维度差异，择时增量保持待验。Regression 21 覆盖完全一致通过与金额/分母/逐日路径三类反例。
- [-] **外部数据证据缺口（仍存在 / 保持待验）**：离线研究目录尚未采集并冻结外部新闻真实响应快照（`receipts/query_receipts.json`），故 `coverage.csv` 保持 `0/148 COMPLETE`（`MISSING_RECEIPT` 待验）；申万成分 MA20 宽度历史数据缺失（`DELTA_MA20_BREADTH_CHG5` 保持 `LACK_OF_EVIDENCE`）；N4 全历史公告归档不可达；全部策略与因子 `isAdoptedInProduction` 保持 `false`。
- [-] **宿主 Vitest 命令复核（无法验证于沙箱内，需宿主 Node >=20.12 执行）**：沙箱内 `/usr/local/bin/node` 为 `v18.18.0`，直接运行 `npm run test:rotation:suite` 会因 Vite 8 依赖 `node:util` 的 `parseEnv` 报错退出；已在沙箱内通过临时 ESM Vitest shim 原样执行全部 3 个正式测试文件（`34/34` 用例全部通过，含新增 Regression 19~21），建议在宿主 Node 20.12+/22+ 环境运行 `npm run test:rotation:suite` 做最终确认。

> **v6 产物路径与离线重建命令**：  
> - 运行目录：`backtest/output_rotation_research/run_20261119_v6/`（冻结输入清单：`frozen_inputs.json`，41 项；发布清单：`manifest.json`，70 项）  
> - 离线重建命令：`ROTATION_RUN_ID=run_20261119_v6 node scripts/run_rotation_research_p2_p3.mjs && ROTATION_RUN_ID=run_20261119_v6 node scripts/run_rotation_research_p4.mjs && ROTATION_RUN_ID=run_20261119_v6 node scripts/run_rotation_research_p5.mjs`  
> - 干净目录 P2～P5 独立重建一致性：从仅含 P0/P1 上游冻结快照的干净目录按依赖顺序重建 P2～P5，17 项确定性产物（含 `report.md`、`orders_sensitivity_t5.csv`、`nav_sensitivity_t5.csv`、`account_compare_sensitivity_t5.csv`、`factor_index_profile.csv`、`checks/timing_control_audit.json`）SHA256 逐字节一致。  
> - 核心产物 SHA256（v6）：  
>   - `manifest.json`: `60554ad5ce848d30991f7d3b7bd72cd3d8bb27b260b247474bb20094ea7684bd`  
>   - `frozen_inputs.json`: `17ded7d41e5c081b0947b2ef66d04e672774a58f048dda0e6415d31c68196d4b`  
>   - `verdict.json`: `f287fb3b1a9b862601bba99ca639e4e102609719c5476a7b25646cbcff03695a`  
>   - `report.md`: `65cc2b1c52d75d88e6aa060487770dfca0545a5e9a485653bf2c2c2d0a4c15e2`  
>   - `checks/acceptance.csv`: `d187573080c362a212b4ce7f90a80c452ef9156b51e2c2d652c318b8654c49eb`  
>   - `account_compare_sensitivity_t5.csv`: `2aa128e2e1bd1302b2987616e4c3484b5d227a5f8bb109afe76fe8a269e0b672`  
>   - `factor_delta.csv`: `68871849f0541429248acc5cad8563e890dea26cb781224765a481dfe23b0f6f`  
>   - `coverage.csv`: `f9d29428de0e59e1a8929dbb0f02b1cc4f4741d4a7f865f1ef8dd99c8fdba4d3`  
>   - `checks/timing_control_audit.json`: `9f2abce79bf2fe1e34f4472dfc436236a6c626a2268f68769cb1df8c950b597d`

## 阶段台账（2026-11-23 v6 复查遗留三项修复与 v7 独立复算交付，状态：三项反例已失效 / 外部数据缺口仍待验）

> **边界声明**：保留 `run_20261119_v4/`、`run_20261119_v5/`、`run_20261119_v6/` 完整只读冻结（v6 manifest 70 项逐一核对 0 差异）；全新独立复算落盘于 `backtest/output_rotation_research/run_20261119_v7/`，未触碰周 K 生产 B/S、实盘入口或 AgentFlow。

- [x] **1. P1 响应内容真实校验（已解决）**：重构 `scripts/rotation_research/p1ReceiptCoverage.mjs` 与 `scripts/run_rotation_research_p1.mjs`。回执支持逐页响应文件路径、页码/游标、响应 SHA256 与分页终点；加载与校验时实际读取每页磁盘文件重算 SHA256 并核对声明值与聚合哈希，校验来源/月份/请求参数/分页连续性（拒绝缺中间页与重复页）及游标终点，从响应体真实解析返回数量并通过 `source_id + query_id` 与 `events.csv` 关联对账；回执及逐页响应文件一并纳入 `frozen_inputs.json` 与 `manifest.json`。反例重放 `fake_response_hash` 由修复前 `COMPLETE=1/148` 降级为 `COMPLETE=0/148`；Regression 18 & 22 覆盖真实有结果/确认零结果通过，以及仅 64 位哈希无响应、篡改响应、缺中间页、查询键不匹配与冻结清单篡改全部拒绝或降级。
- [x] **2. P5 从订单复算等投入审计（已解决）**：扩展 `scripts/rotation_research/p4TimingAudit.mjs`（新增 `buildTimingAuditInputFromOrders`、`verifyPersistedTimingAudit`）并在 `scripts/run_rotation_research_p5.mjs` 发布前门禁中利用已通过校验的 `orders.csv` 与主窗 `calendar.csv` 重建首笔数量、加仓率、二批次数量、持仓日、资金金额与逐日资金占用，调用共享 `auditAllTiersEqualExposure` 按冻结容差复算各档位及整体 `matched`，逐项核对 `checks/timing_control_audit.json`；`report.md` 严格消费本次订单复算结果。反例重放 `audit_tamper` 由修复前 `accepted: true` 变为发布前阻断；Regression 23 验证改 `matched`、复制两组统计、改金额、改单档结论、换入旧运行审计均被阻断，且拒发后目标目录 5 项核心文件哈希 100% 不变。
- [x] **3. P3/P4 稳定机会主键与 Regression 17（已解决）**：在 `scripts/run_rotation_research_p4.mjs` 新增 `buildDeterministicOppId`（`OPP_<代码>_<策略>_<观察日>_<入场日>_v2`）替代全历史累计编号，显式按同主键去重并保留同股同日不同策略，文件与标的枚举排序确定化；更新 `opportunities.csv`、`orders.csv`、`orders_sensitivity_t5.csv`（追加 `opp_id` 列并在 `p5AccountVerifier.mjs` 强校验）及置换映射关联键；仅在 `run_20261119_v7/opp_id_legacy_mapping.csv` 输出 218 条新旧主键对照表，历史 v6 保持原样。修正 Regression 17 比较对象纳入 `opp_id`、`strategy` 与观察日因子值；反例重放 `candidate_ids_drift` 由修复前 163 条漂移归零（`count: 0`）；Regression 24 验证修改观察日后行情、追加尾部数据、反序文件枚举均 0 漂移且后续收益正常重算。
- [-] **4. 外部真实新闻、历史公告及 MA20 宽度数据缺口（仍存在 / 保持待验）**：当前无外部新闻响应快照的月份继续如实标 `MISSING_RECEIPT`（`coverage.csv` `0/148 COMPLETE`），不补造证据；N4 全历史公告归档不可达；申万成分 MA20 宽度历史数据缺失（`DELTA_MA20_BREADTH_CHG5` 保持 `LACK_OF_EVIDENCE`）；全部策略与因子 `isAdoptedInProduction` 保持 `false`。
- [-] **5. 宿主 Node 20+ 原生 `npm run test:rotation:suite` 复核（无法验证于沙箱内，需宿主 Node >=20.12 执行）**：当前执行沙箱内仅可见 `/usr/local/bin/node`（`v18.18.0`），直接运行 `npm run test:rotation:suite` 会因 Vite 8 依赖 `node:util` 的 `parseEnv` 在启动阶段报错；已通过 ESM Vitest shim 原样执行全部 3 个正式测试文件，37/37 用例全部通过（含原 34 项及新增 Regression 22~24，日志 `/tmp/rotation-v7-suite.log`），建议在宿主 Node v20.20.2 环境补跑一次 `npm run test:rotation:suite` 做最终确认。

> **v7 产物路径与离线重建命令**：  
> - 运行目录：`backtest/output_rotation_research/run_20261119_v7/`（冻结输入清单：`frozen_inputs.json` 41 项；发布清单：`manifest.json` 70 项；新旧主键映射：`opp_id_legacy_mapping.csv` 218 条）  
> - 离线重建命令：`ROTATION_RUN_ID=run_20261119_v7 node scripts/run_rotation_research_p2_p3.mjs && ROTATION_RUN_ID=run_20261119_v7 node scripts/run_rotation_research_p4.mjs && ROTATION_RUN_ID=run_20261119_v7 node scripts/run_rotation_research_p5.mjs`  
> - 干净目录独立重建核验：从仅含 P0/P1 上游冻结快照的 `/tmp/rotation-v7-clean-rebuild` 独立重建 P2～P5，17 项确定性产物（含 `opportunities.csv`、`orders.csv`、`orders_sensitivity_t5.csv`、`nav.csv`、`account_compare.csv`、`factor_delta.csv`、`checks/timing_control_audit.json`、`checks/acceptance.csv`）与 `run_20261119_v7` SHA256 逐字节一致（`CLEAN_REBUILD_DIFFS=[]`）。  
> - 核心产物 SHA256（v7）：  
>   - `manifest.json`: `2fe42e5fd1882c2dfcca86cef6dd6cc61b817b537cd8d79ccff6dcb4292e00a2`  
>   - `frozen_inputs.json`: `6c84472ce54a2877f84aa90df60a75ec8aa8cf910896d95e36891f5f1e40fb32`  
>   - `verdict.json`: `a575802a99d153db236635010067dc24ae559e505434b9ba56bcd58b72da1850`  
>   - `report.md`: `cb7487a89349cb853f6029d2e18db8674a7da6a2ad98f848cbe0afd3eefa8000`  
>   - `opportunities.csv`: `72b23b54cfcf9187db8369b44141534e229c8e9299eeb3182d1624a191f702cf`  
>   - `orders.csv`: `a6152a3a2d208dd0518b326d54b86ff1e13eb83a53ebccc39a13f84b42df2909`  
>   - `orders_sensitivity_t5.csv`: `bea7a0f36bbe546f4fa17d13bf22367637290c4e540902f87fb2ce8a9abc3732`  
>   - `nav.csv`: `6273fcdc2a11a88ed2428b1a27c106822c10124e40d1735a752880133c830855`（与 v6 一致）  
>   - `account_compare.csv`: `2f8467d81b362b4402a657758bad35d0821f789e5244b191430edcc1aabd72ea`（与 v6 一致）  
>   - `checks/timing_control_audit.json`: `9f2abce79bf2fe1e34f4472dfc436236a6c626a2268f68769cb1df8c950b597d`（与 v6 一致）

## 阶段台账（2026-11-23 v7 复查两项遗漏修复与 v8 独立复算交付，状态：两项反例已阻断 / 外部数据缺口仍待验）

> **边界声明**：保留 `run_20261119_v4/`～`run_20261119_v7/` 完整只读冻结（v7 manifest 70 项逐一核对 0 差异）；全新独立复算落盘于 `backtest/output_rotation_research/run_20261119_v8/`，未触碰周 K 生产 B/S、实盘入口或 AgentFlow。

- [x] **1. P1 禁止信任回执自带的验证结果（已解决）**：重构 `scripts/rotation_research/p1ReceiptCoverage.mjs`。`normalizeQueryReceipts` 显式丢弃外部对象/数组/磁盘 JSON 中的 `verification` 字段；引入模块私有不可伪造 `Symbol('P1_DISK_VERIFIED_TOKEN')` 并删除“已有 `verification.verified` 跳过校验”的路径，正式 P1/P5 入口每次实际读盘重算响应文件存在性、SHA256、分页连续性、解析条数及 `source_id + query_id` 关联。反例重放 `forged_verification` 由修复前 `COMPLETE=1/148` 且 P5 放行变为 `COMPLETE=0/148`（降级 `UNCONFIRMED_NO_SNAPSHOT`）且强行声明 `COMPLETE` 时 P5 阻断拒发；Regression 25 覆盖对象/数组/磁盘 JSON 三路径、真实零结果通过及验证后修改/删除响应文件失效重验。
- [x] **2. P5 强制订单引用有效的冻结机会（已解决）**：在 `scripts/rotation_research/p5AccountVerifier.mjs` 新增 `loadAndValidateOpportunities` 校验 `opportunities.csv` 主键非空唯一，并在 `verifyAccountArtifactSet`（`scripts/run_rotation_research_p5.mjs` 同步传入主实验与敏感性实验）强制要求 `opp_id` 列存在且非空，逐笔核对机会存在性、证券代码一致、非拦截机会、首笔入场日严格等于候选入场日及第二批次按次一交易日加仓规则成交。反例重放删 `opp_id` 列与填 `OPP_NONEXISTENT` 均由修复前 P5 放行变为发布前阻断；Regression 26 对主实验与敏感性实验分别验证缺整列、空键、不存在键、跨证券真实键与机会表重复键全阻断，且每次拒发后被调用目录 5 项核心文件哈希 100% 不变。
- [-] **3. 外部真实新闻、历史公告及 MA20 宽度数据缺口（仍存在 / 保持待验）**：无外部新闻响应快照月份继续如实标 `MISSING_RECEIPT`（`coverage.csv` `0/148 COMPLETE`），N4 全历史公告不可达，申万成分 MA20 宽度缺失（`DELTA_MA20_BREADTH_CHG5` 保持 `LACK_OF_EVIDENCE`），全部 `isAdoptedInProduction` 保持 `false`。
- [-] **4. 宿主 Node 20+ 原生 `npm run test:rotation:suite` 复核（无法验证于沙箱内，需宿主 Node >=20.12 执行）**：沙箱内仅可见 `/usr/local/bin/node`（`v18.18.0`），Vite 8 启动依赖 Node 20.12+ 的 `node:util` `parseEnv`；已通过 ESM Vitest shim 原样执行全部 3 个正式测试文件 `39/39` 全绿（原 37 项 + 新增 Regression 25~26，日志 `/tmp/rotation-v8-suite.log`），建议在宿主 Node v20.20.2 补跑 `npm run test:rotation:suite` 做最终确认。

> **v8 产物路径与离线重建命令**：  
> - 运行目录：`backtest/output_rotation_research/run_20261119_v8/`（冻结输入清单：`frozen_inputs.json` 41 项；发布清单：`manifest.json` 70 项）  
> - 离线重建命令：`ROTATION_RUN_ID=run_20261119_v8 node scripts/run_rotation_research_p2_p3.mjs && ROTATION_RUN_ID=run_20261119_v8 node scripts/run_rotation_research_p4.mjs && ROTATION_RUN_ID=run_20261119_v8 node scripts/run_rotation_research_p5.mjs`  
> - 干净目录独立重建核验：从仅含 P0/P1 上游冻结快照的 `/tmp/rotation-v8-clean-rebuild` 独立重建 P2～P5，17 项确定性产物与 `run_20261119_v8` SHA256 逐字节一致（`CLEAN_REBUILD_DIFFS=[]`）。  
> - 核心产物 SHA256（v8）：  
>   - `manifest.json`: `ad60838661c2963a118579c3e737345e63503ce6b6a17cc2ff57895f507b3075`  
>   - `frozen_inputs.json`: `2ef4df594863a8cece3070a6553c9fd463269f30fd09c6c8bb772ea3f5166cc7`  
>   - `verdict.json`: `4438a21a003dad417d5a803a36f89ab1b7870e337afa8da0613961bca12dea98`  
>   - `report.md`: `ef506a16909ea6d7b1bc2e07d0cae96891e3e5bc3424a995877484ff197d428b`  
>   - `opportunities.csv`: `72b23b54cfcf9187db8369b44141534e229c8e9299eeb3182d1624a191f702cf`（与 v7 一致）  
>   - `orders.csv`: `a6152a3a2d208dd0518b326d54b86ff1e13eb83a53ebccc39a13f84b42df2909`（与 v7 一致）  
>   - `orders_sensitivity_t5.csv`: `bea7a0f36bbe546f4fa17d13bf22367637290c4e540902f87fb2ce8a9abc3732`（与 v7 一致）  
>   - `nav.csv`: `6273fcdc2a11a88ed2428b1a27c106822c10124e40d1735a752880133c830855`（与 v7 一致）  
>   - `account_compare.csv`: `2f8467d81b362b4402a657758bad35d0821f789e5244b191430edcc1aabd72ea`（与 v7 一致）  
>   - `checks/timing_control_audit.json`: `9f2abce79bf2fe1e34f4472dfc436236a6c626a2268f68769cb1df8c950b597d`（与 v7 一致）

## 阶段台账（2026-11-24 v9 验收闭环、严格等暴露对齐与 OOS 自动降级，状态：离线工程验收通过 / 策略证伪 / 外部实网待宿主补跑）

> **边界声明**：保留 `run_20261119_v4/`～`run_20261119_v8/` 完整只读冻结；v9 产物通过不可变批次目录 `backtest/output_rotation_research/exp_v9_pyramid_redesign/releases/v9_2026-11-24T02-52-10-517Z_a5adbd/` 原子发布，未触碰周 K 生产 B/S 或实盘入口。

- [x] **1. v9 模块化拆分、冻结股票池唯一交易日门禁与不可变批次原子发布（已解决）**：拆分 `research_rotation_pyramid_v9.mjs`（347 行）、`pyramidEngineV9.mjs`（388 行）、`v9AcceptanceAndReport.mjs`（384 行）、`v9FrozenAndRelease.mjs`（474 行）；递归冻结全部本地传递依赖（含 `short_term_h2_engine.mjs` 与 `protected_hashes_baseline.json`），支持旧版普通文件目录先归档后原子建链与单次切换 `current` 指针，并在首次运行与 `--rebaseline` 均按冻结 6 只 ETF 全集强校验唯一有序公历日期与主窗实际交易日覆盖（拦截空目录、缺标的、仅表头、重复日期凑数、乱序、非法日期与缺覆盖，`Regression 34~35, 37, 39`）。
- [x] **2. EXP9 时间加权等暴露精确对齐、Top3 双口径留一重放与 OOS 自动降级（已解决）**：按机会级时间加权资金占用（`capitalDays / oppHeldDays`）构建分档 EXP9 预算，三档机会数 `36/36`、机会持仓日 `100/100`、资金占用偏差收敛至 `-0.01%` / `-0.20%` / `-0.23%`（30 万档 929.59 vs 929.49 万元日，保留 `isExPostReferenceOnly: true` / `executableStrategy: false`）。Top3 留一复核同时输出静态贡献剔除（`+2,425.53 元 / +1.62%`，39 笔）与完整机会流账户重放（`+7,573.06 元 / +5.05%`，41 笔，含 1 次替补机会，最大回撤 `4.01%`，期末持仓 0 笔，`Regression 38` 覆盖有替补/无替补/期末持仓三类场景）。同等暴露下主方案 EXP8（+45,414.90 元 / 回撤 3.84% / OOS -3.04%）弱于参照 EXP9（+58,306.90 元 / 回撤 3.19% / OOS -2.10%），且全矩阵 27 行均触发 `OOS_NEGATIVE_RETURN` 自动降级，不具备升级前向观察条件。同步完成 P4 `TIMING_CONTROL` 失配实证定案：保持 `run_20261119_v8` 冻结不变，正式等暴露对照统一以 v9 EXP9 时间加权口径为准。
- [x] **3. 全量回归与 946 基线核验（已解决）**：全部 3 个正式测试文件 **53/53 通过**（新增 `Regression 36~40`），946 份受保护数据基线零篡改（`protectedDataZeroMutation: true`）。
- [-] **4. P1 外部真实新闻实网探针存证与剩余数据缺口（门禁已加固 / 全量归档仍待验）**：已在 `p1NewsLiveCollector.mjs`（509 行）与 `p1ReceiptCoverage.mjs` 新增国务院 `searchVO` 专用分页（`totalpage` / `currentPage` / `totalCount`）、完整多页中间页衔接核验（仅末页要求无下一页）与记录月份范围校验（`Regression 36, 40`）；独立目录 `backtest/output_rotation_research/p1_live_evidence_20261124/` 重验后，`QRY_N1_GOV_202402_LIVE`（原始响应 155 页且记录跨 2023/2026 年）已如实降级为 `diskVerified: false / PAGINATION_INCOMPLETE`（严禁标 `COMPLETE`），N4 东财 601398 2024-03 20 条保持 `PARTIAL_WEEK`（`diskVerified: true`），N3 统计局 HTTP 404 准确拦截为 `FAILED_INTERRUPTED`；冻结的 `run_20261119_v8` 保持 `0/148 COMPLETE` 零改动，全量 37 个月新闻归档与申万成分 MA20 宽度（缺 PIT 历史成分，保持 `LACK_OF_EVIDENCE`）继续如实登记为待验。

单项通过后在对应分卷勾选，附证据路径、关键核对值或测试结果。部分可用、失败或暂缺证据的项目保持待勾，在 `checks/acceptance.csv` 记状态、原因与影响范围。阶段结果与证据链接写回本节。不适用项登记理由，由对应阶段验收时复核。公开时点回放、真实前向观察和实盘采纳各按项目规范裁定。
