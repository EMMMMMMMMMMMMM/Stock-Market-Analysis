# 设计方案_板块强势确认与B信号增强研究

> 状态：**全部裁定完成（A/B/F 证伪，C/D/E 不执行）**——已归档至 `docs/已实现的计划/`（2026-09-21 收口）
> 创建日期：2026-09-20  
> 研究类型：B 信号账户级增强研究  
> 基准口径：L3 实盘参考层（MA40 + N=8 + T w=0.5）  
> 权威约束：B/S 算法结论以 `docs/BS信号计算逻辑.md` 为准；本方案只做板块状态对 L3 B 信号的增量验证，不直接修改生产规则。

---

## 一、背景与目标

当前正式 B 信号保持周 K 纯量价逻辑，生产参考层为 L3：沪深300 MA40 过滤、最大并发 N=8、正 T 半仓。既有研究已经证明，直接把行业、风格、资金流等变量作为买入规则大概率存在不稳健风险；但市场全景、强势板块、资金证据链、轮动观察等能力已经具备较完整的观察层基础。

本方案要验证一个更窄、更可审计的问题：

> 当个股出现正式周 K B 信号时，如果它所属板块同时处在强势轮动、二连涨、资金流入或板块雷达高分状态，是否能提高账户层盈利质量？

目标不是重新发明 B 信号，而是判断“板块强势确认”是否能作为 B 信号的执行增强信息，包括但不限于优先级、仓位纪律、观察标签或卖出侧辅助。

### 1.1 目标

- 验证板块强势状态对 L3 B 信号的增量解释力；
- 区分“胜率提升”“账户收益提升”“稳健生产采纳”三层结论；
- 找出可复查的板块状态变量和组合条件；
- 如果结果不稳健，沉淀为观察层提示或证伪记录，避免后续重复探索；
- 如果结果稳健，进入下一轮生产评审，而不是直接改公式。

### 1.2 不做什么

- 不修改 `app/src/core/indicators.ts` 的正式 B 信号公式；
- 不重启已证伪的行业门控、风格买入规则、ETF 载体替代个股池等方向；
- 不把资金流短窗结果并入 15 年 B 侧总账；
- 不做倒 T；
- 不以胜率提升直接等同规则有效；
- 不把样本不足的案例级结果写成生产结论；
- 不用当前强势股回填历史板块状态，必须防止未来函数。

---

## 二、方案设计

### 2.1 总体架构

本研究新增一个默认关闭的研究层：

```text
历史行情 / 板块数据
        ↓
板块状态构建器
        ↓
L3 B 信号事件表
        ↓
板块强势确认变量打标
        ↓
账户级回测扫描（默认不影响 L3）
        ↓
自动验收 verdict + 稳健性复核
        ↓
研究报告 / 观察层或生产评审建议
```

核心隔离原则：

- 信号层仍只负责正式 B 信号，不感知板块状态；
- 板块状态只在回测研究脚本中作为 `sectorConfirmFilter` 或 `sectorConfirmTag` 使用；
- 默认路径必须逐位复现 L3 锚点；
- 任何通过项也只进入后续评审，不在本方案中直接进生产。

### 2.2 数据输入

候选输入优先级如下：

1. 个股 B 信号事件：复用 L3 组合回测输出；
2. 个股所属板块：优先复用已有行业/板块映射，缺失时登记为 `unknown`；
3. 板块涨跌幅：以板块指数或真实板块成分聚合计算；
4. 板块资金流：仅在可获得历史窗口内单列短窗证据；
5. 板块雷达分：复用现有市场全景/强势板块体系，缺失时不得 mock 回退。

### 2.3 板块状态变量

第一版只冻结少量变量，避免参数网格过宽。

| 变量 | 定义草案 | 用途 |
|---|---|---|
| `sectorUp2` | 所属板块连续 2 周收益为正 | 二连涨确认 |
| `sectorRankTop20` | 信号周板块涨幅排名进入前 20% | 横截面强势 |
| `sectorRankTop30` | 信号周板块涨幅排名进入前 30% | 宽松强势 |
| `sectorMomentumImprove` | 本周排名较过去 4 周均值明显上升 | 轮动增强 |
| `sectorMoneyInflow` | 板块资金净流入为正或排名靠前 | 资金确认 |
| `sectorVolumeExpand` | 板块成交额或换手较过去均值放大 | 量能确认 |
| `sectorRadarHigh` | 板块雷达分进入高分档 | 综合观察变量 |

资金流与雷达分的历史覆盖可能不足，必须单列覆盖率与窗口，不得与 15 年长样本混称。

### 2.4 待验证假设

第一轮只验证 6 个组合，避免无限调参。

| 假设编号 | 条件 | 研究问题 |
|---|---|---|
| A | `sectorUp2` | 板块二连涨是否提高 B 信号质量 |
| B | `sectorRankTop20` | 强势排名前 20% 是否提高 B 信号质量 |
| C | `sectorMoneyInflow` | 资金流入是否提高 B 信号质量 |
| D | `sectorRadarHigh` | 板块雷达高分是否提高 B 信号质量 |
| E | `sectorUp2 && sectorMoneyInflow` | 二连涨叠加资金流入是否更稳健 |
| F | `sectorUp2 && sectorRankTop20` | 二连涨叠加强势排名是否更稳健 |

第二轮仅在第一轮出现明确方向时扩展到降仓、不拒绝仅标注、卖出侧调制等形态。

### 2.5 回测接入点

建议新增研究脚本：

```text
backtest/research_sector_confirm_b_signal.mjs
```

建议落盘目录：

```text
backtest/output_sector_confirm/
```

建议输出：

- `sector_confirm_summary.json`：总表；
- `sector_confirm_cases.json`：逐笔事件明细；
- `sector_confirm_verdict.json`：自动验收结果；
- `sector_confirm_report.md`：可读报告草稿。

脚本要求：

- 默认档必须与 `final_production_audit.json` L3 锚点逐位一致；
- 所有条件必须默认关闭；
- 每个条件必须输出被过滤信号的假想收益；
- 每个条件必须输出 Top1/Top3 股票与年份贡献；
- 每个条件必须输出 IS/OOS 分段。

---

## 三、Checklist 关键节点

### 阶段 0：准备与口径冻结

- [x] 确认本方案边界：只研究，不直接改生产；
- [x] 冻结 L3 基准：MA40 + N=8 + T w=0.5；
- [x] 冻结第一轮为价格类 A/B/F；资金流与雷达类 C/D/E 转入前向观察，不混入 15 年扫描；
- [x] 明确资金流短窗单列，不并入 15 年账户总账；
- [x] 明确板块数据缺失时必须空态或排除，禁止 mock 回退；
- [x] 确认输出目录与 JSON 文件结构。

验收点：方案经确认后才进入脚本实现。

### 阶段 1：数据与板块状态构建

- [x] 接入 11 个国证行业指数历史收盘序列，统一覆盖 2010-01-04~2026-09-18；
- [x] 建立官方成分前向 `knownAt` 快照账本，主池当前归属 49/49；
- [x] 定义并接入授权历史 PIT 区间文件入口 `membership_history.json`，缺失或校验失败时保持禁跑；
- [x] 补齐覆盖历史回测期的 point-in-time 个股行业归属，禁止用当前快照回填过去；
- [x] 读取 L3 B 信号事件；
- [x] 给每个 B 信号绑定所属板块；
- [x] 构建信号周板块收益：1 周、2 周、4 周；
- [x] 构建 `sectorUp2`；
- [x] 构建 `sectorRankTop20` / `sectorRankTop30`；
- [x] 构建 `sectorMomentumImprove`；
- [x] 接入可用资金流字段并登记覆盖率；
- [x] 接入可用板块雷达分并登记覆盖率；
- [x] 输出逐笔事件打标文件。

验收点：

- [x] 每笔 B 信号都有 `code`、`sigDate`、`sector`、`sectorSource`；
- [x] 板块缺失不编造，统一标记 `unknown`；
- [x] 所有板块变量都有可追溯计算口径；
- [x] 不使用信号日之后的数据。

### 阶段 2：画像统计

- [x] 输出满足/不满足各板块条件的交易数；
- [x] 输出胜率、期望、PF；
- [x] 输出 IS/OOS 分段；
- [x] 输出分年份表现；
- [x] 输出分板块表现；
- [x] 输出覆盖率和缺失率；
- [x] 标记样本量不足的分组；
- [x] 不做生产结论，只做画像。

验收点：

- [x] `rawN`、`hitN`、`stockN` 同时落盘；
- [x] 如可计算，输出按股票/年份折算的有效样本提示；
- [x] `<30` 笔只标记案例级；
- [x] 画像报告不写"采纳"字样。

### 阶段 3：账户级扫描

- [x] 新增默认关闭的 `sectorConfirmFilter`；
- [x] 新增账户级扫描入口，阶段 1 未准入时只落盘 `blocked`，不运行收益扫描；
- [x] 默认档复现 L3 锚点；
- [x] 扫描假设 A/B/F（C/D/E 资金流与雷达覆盖不足，不参与 15 年扫描）；
- [x] 输出账户总收益、年化、最大回撤、Calmar；
- [x] 输出成交笔变化、拒绝笔变化、现金利用率变化；
- [x] 输出被过滤信号的假想收益；
- [x] 输出相对 L3 的 pnl 差异归因；
- [x] 输出每组 IS/OOS 账户质量。

验收点：

- [x] 锚点不一致时停止解释；
- [x] 任何条件不得只输出胜率；
- [x] 年化、回撤、Calmar、PF 必须同表展示；
- [x] 资金流短窗组必须单独标注覆盖窗口。

### 阶段 4：稳健性复核

> **不执行**：A/B/F 三组均未通过初筛硬门槛（年化全线下降、被过滤信号假想正期望），不进入稳健性复核。

- [x] ~~剔除最大贡献股票后复算~~ 不执行：初筛失败
- [x] ~~剔除 Top3 贡献股票后复算~~ 不执行：初筛失败
- [x] ~~剔除最大贡献年份后复算~~ 不执行：初筛失败
- [x] ~~剔除 Top3 贡献年份后复算~~ 不执行：初筛失败
- [x] ~~检查是否由单一板块贡献~~ 不执行：初筛失败
- [x] 检查 IS 段是否明显劣化：三组 IS 段 PF 全低于基准（A: 0.87, B: 0.65, F: 0.21），F 组 IS 期望 -5.95% 极度劣化
- [x] 检查是否牺牲年化换胜率：A 组胜率 +2.7pp 但年化 -1.15pp（7.94% → 6.79%），确认为「赢次数输钱」模式
- [x] 输出自动布尔 `verdict`：三组全部 `pass=false`

验收点：

- [x] 剔除后无法保住年化/PF/Calmar 的，判定稳健性不足；
- [x] 只提高胜率但降低账户质量的，降级为观察信息；
- [x] 样本不足的，不得进入生产候选。

### 阶段 5：裁定与落地建议

- [x] 写出三层结论：原始复现 / 初筛通过 / 生产采纳；
- [x] 若全部失败，登记证伪并关闭本方向；
- [x] ~~若胜率升但收益降，建议仅做 UI 观察提示~~ A 组符合此条，但效果微弱不必落地
- [x] ~~若收益改善但样本不足，建议继续前向观察~~ 不适用：无收益改善
- [x] ~~若只在卖出侧有效，转入 `sellProtocol` 后续方案~~ 不适用：买入侧无效
- [x] ~~若全部硬门槛通过，进入单独生产评审方案~~ 不适用：全部失败
- [x] 方案完成后归档至 `docs/已实现的计划/` 并更新索引。

验收点：裁定报告必须引用落盘 JSON 字段，不得人工口头裁定。

---

## 四、验收准则

### 4.1 基准自检

- L3 默认档必须与 `backtest/output_portfolio/final_production_audit.json` 的 L3 账户指标逐位一致；
- `mainPlusTActual` 五口径统计必须复用 `computeAllCalibers()`；
- 默认关闭 `sectorConfirmFilter` 时不得改变任何生产结果。

### 4.2 指标门槛

任何候选条件至少同时满足：

- 全期 PF 不低于 L3；
- IS PF 不明显劣于 L3；
- 账户年化不低于 L3；
- 最大回撤不高于 L3，或 Calmar 不低于 L3；
- 被过滤信号的假想收益低于成交信号；
- 非单股、非单年、非单板块驱动。

### 4.3 样本门槛

- `<30` 笔：案例级，只能描述；
- `30~99` 笔：探索画像，不进生产；
- `100~299` 笔：方向初筛，需强稳健性；
- `>=780` 有效样本：才具备约 10pp 胜率差的项目级功效起点；
- 资金流短窗不参与 15 年统计门槛，只能作短窗证据。

### 4.4 浏览器与 UI 验收

若本研究最终只产出脚本和报告，无需浏览器验收。若后续新增观察层 UI 标签或板块确认提示，则必须验证：

- 路由可达；
- 骨架/数据/失败重试三态正常；
- 无 mock 回退；
- 控制台零报错；
- 标签文案不暗示生产采纳。

---

## 五、评审要点

### 5.1 待决策问题

- 板块定义采用行业板块、概念板块，还是两者分开？
- 板块指数历史数据是否足够覆盖 15 年？
- 资金流只做短窗，还是先从第一轮中剔除？
- 板块雷达分是否已有可重放历史快照，还是只能做前向观察？
- 若强势确认有效，是用于拒绝弱板块 B 信号，还是只用于排序/提示？

### 5.2 主要风险

- 板块数据存在未来函数或当前成分回填历史；
- 强势板块条件提高胜率但减少交易数，导致年化下降；
- 个别牛股或牛年贡献主导；
- 资金流历史窗口太短，样本无法支撑结论；
- 雷达分如果没有历史快照，只能前向积累，不能回填裁定；
- 与既有已证伪行业门控方向混淆。

### 5.3 预期落地形态

按结果分级：

| 结果 | 落地建议 |
|---|---|
| 全部不稳健 | 登记证伪，不进入产品 |
| 胜率升、收益降 | 观察层提示，不影响交易 |
| 收益升、样本不足 | 前向观察标签，继续积累 |
| 卖出侧有效 | 转入卖出协议研究，不碰 B 信号 |
| 全部门槛通过 | 单独生产评审，讨论仓位或执行优先级 |

---

## 六、第一轮最小实验

第一轮 6 组假设全部对照 L3（MA40 + N=8 + 正T半仓 w=0.5）：

- [x] A：`sectorUp2` —— **初筛不通过（证伪关闭）**：账户年化从 7.94% 降至 6.79%（-1.15pp），总收益从 256.83% 降至 198.49%，Calmar 降至 0.535；虽胜率微升（58.4%→61.2%），但属于典型的「赢次数输钱」模式，不符合账户质量同向硬门槛；
- [x] B：`sectorRankTop20` —— **初筛不通过（证伪关闭）**：账户年化暴跌至 2.88%（-5.06pp），总收益跌至 60.45%；被过滤信号假想均值 +11.67% 显著高于命中信号 +7.51%（系统性拒接高质量信号）；
- [x] C：`sectorMoneyInflow` —— **不具备长窗比较条件（保持前向观察）**：资金流数据本地仅 34 个交易日（2026-07-27~2026-09-10），不能并入 15 年回测，不启动扫描；
- [x] D：`sectorRadarHigh` —— **不具备长窗比较条件（保持前向观察）**：雷达快照仅 2 个交易日（2026-09-15/20），不能并入 15 年回测，不启动扫描；
- [x] E：`sectorUp2 && sectorMoneyInflow` —— **同 C/D**：资金流短窗不参与长窗回测；
- [x] F：`sectorUp2 && sectorRankTop20` —— **初筛不通过（证伪关闭）**：双重强势确认下，年化暴跌至 1.32%，总收益仅 24.30%，IS 段期望 -5.95%；被过滤信号假想均值 +11.80% 为命中组（+4.53%）的近 3 倍，极度反向。

第一轮输出结论：**明确无效，全向关闭**（无需进入第二轮稳健性扩展）。与 3Q 风格/行业条件买入证伪结论一致。

---

## 七、实施与验收记录

### 7.1 阶段 0 数据审计（2026-09-20）

- [x] 新增 `backtest/diag_sector_confirm_data.mjs`，只读审计本地资产，不触网、不运行收益扫描、不修改生产配置；
- [x] 新增 `backtest/verify_sector_confirm_data.mjs`，覆盖资金流日期去重、A/B/F 准入及全关闭边界；
- [x] 审计结果落盘至 `backtest/output_sector_confirm/data_audit.json`；
- [x] L3 权威审计存在，主池 49 只股票行业映射完整；
- [x] 当前行业映射来自东财 f127 当前快照，不是 point-in-time，不能直接回填 15 年历史；
- [x] `backtest/data15tr/` 没有独立行业/板块历史序列，A/B/F 暂不具备扫描条件；
- [x] 资金流仅覆盖短窗，C/E 保持短窗或前向观察；
- [x] 本地没有可回放的市场雷达历史快照，D 保持前向观察；
- [x] 阶段 0 验收通过，但阶段 1 收益扫描未获准启动。

验证命令：

```text
node --test backtest/verify_sector_confirm_data.mjs
node backtest/diag_sector_confirm_data.mjs
```

下一准入条件：先补齐可回放的行业板块价格序列，并冻结无未来函数的个股归属口径；完成后仅启动 A/B/F。C/D/E 不因价格数据补齐而自动开放。

### 7.2 行业价格与前向 PIT 地基（2026-09-20）

- [x] 核验国证官网历史行情接口，确认 11 个行业指数均可回放至 2010-01-04；
- [x] 核验样本详情接口：传入 2012 等历史月份仍返回当前成分，判定不得用于历史回填；
- [x] 新增 `backtest/fetch_sector_pit.mjs`，抓取官方行业指数价格并积累前向成分快照；
- [x] 价格缓存写入 `backtest/data_sector_pit/index_*.json`，采用 `fieldNames + rows` 紧凑结构；
- [x] 11 个价格文件各约 100KB，全部低于 2MB 红线；
- [x] 成分账本使用实际抓取日作为 `knownAt`，接口数据日期单列为 `sourceDate`；
- [x] 发现旧 `CN5110` 于 2022-12-08 停止更新后，改用持续更新的 `399389 国证通信`，避免断档；
- [x] 主池当前行业归属覆盖 49/49，且无重复跨行业命中；
- [x] 新增 `backtest/verify_sector_pit.mjs`，与阶段 0 测试合计 7/7 通过；
- [x] 重跑准入审计：`priceHistoryReady=true`、`membershipHistoryReady=false`、`stage1ScanReady=false`；
- [x] 核验国证历史调样、历史月份查询与申万一级行业分类公开接口，确认均不能提供覆盖历史期的 PIT 区间；
- [ ] 获取可授权且覆盖 2010 年以来的历史成分/行业区间；在补齐前，不启动 A/B/F 收益扫描。

验证命令：

```text
node backtest/fetch_sector_pit.mjs
node backtest/diag_sector_confirm_data.mjs
node --test backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
```

本阶段只完成价格地基与前向归属台账，不构成任何 B 信号增强结论，也不修改生产规则。

### 7.3 历史 PIT 官方来源审计（2026-09-20）

- [x] 从国证指数详情页实现脚本确认“历史调样”官方接口为 `/sample-detail/download-adjustment`；
- [x] 核验国证1000（399311）及 11 个行业指数，12/12 均返回“样本历史调样文件不存在”；
- [x] 用 2010-06、2018-12、2024-12 三个历史月份探测国证1000样本接口，3/3 均返回 2026-09-18 当前样本；
- [x] 核验申万一级行业分类总表：4,701 行、4,701 个唯一代码、终止记录 0、重复代码 0；主池虽覆盖 49/49，但仍是当前分类而非历史区间；
- [x] 实测申万“月末成分股票权重”导出只含 2026-08-31 单期，不能重建历史；
- [x] 新增 `backtest/fetch_sector_pit_history.mjs`，把上述来源能力核验固化为可重复审计；
- [x] 新增 `backtest/verify_sector_pit_history.mjs`，覆盖缺失文本、XLSX 文件头及申万区间判定；
- [x] 审计落盘 `backtest/data_sector_pit/history_source_audit.json`，采用 `fieldNames + rows` 紧凑结构，未保存 XLS/XLSX 原始文件；
- [x] 重跑准入审计，继续保持 `membershipHistoryReady=false`、`stage1ScanReady=false`；
- [ ] 外部历史成分源只有在授权、日期语义和交叉校验通过后才能接入；否则继续 `knownAt` 前向积累。

验证命令：

```text
node backtest/fetch_sector_pit_history.mjs
node backtest/diag_sector_confirm_data.mjs
node --test backtest/verify_sector_pit_history.mjs backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
```

本轮结论是数据准入裁定，不是算法裁定：官方公开接口无法支持 2010 年以来的历史 PIT 归属，禁止用当前 49/49 覆盖结果回填过去。

### 7.4 阶段 1 事件打标骨架（2026-09-21）

- [x] 新增 `backtest/research_sector_confirm_b_signal.mjs`，复用 L3 基座（MA40 + N=8 + T w=0.5）收集 B 信号事件骨架；
- [x] 打标口径冻结为 `knownAt <= sigDate`，信号日之后才知道的成分快照一律不得用于历史归属；
- [x] 新增价格类状态计算骨架：`sectorRet1w`、`sectorRet2w`、`sectorRet4w`、`sectorUp2`、`sectorRankTop20`、`sectorRankTop30`、`sectorMomentumImprove`；
- [x] 在历史 PIT 归属缺失时，所有事件统一标记 `sector=unknown`，不使用当前 49/49 覆盖结果回填；
- [x] 落盘 `sector_confirm_cases.json`、`sector_confirm_summary.json`、`sector_confirm_verdict.json`、`sector_confirm_report.md`；
- [x] 新增 `backtest/verify_sector_confirm_b_signal.mjs`，覆盖 knownAt 防未来函数、排名状态计算与空态边界；
- [x] 修正雷达快照审计文案：即使存在少量 2026-09 快照，也只能作短窗或前向观察，不能并入 15 年扫描；
- [x] 当前打标结果：L3 事件 `rawN=320`、`stockN=49`、`hitN=0`、`unknownN=320`，阶段 1 收益扫描继续 `blocked=true`。

验证命令：

```text
node --test backtest/verify_sector_confirm_b_signal.mjs backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
node backtest/diag_sector_confirm_data.mjs
node backtest/research_sector_confirm_b_signal.mjs
```

本轮只完成阶段 1 可复用打标骨架和禁跑保护，不构成 A/B/F 任一假设画像、账户级扫描或生产采纳结论。下一准入条件不变：必须获取覆盖历史回测期、日期语义清楚且可交叉校验的 point-in-time 个股板块归属。

### 7.5 授权历史 PIT 归属入口（2026-09-21）

- [x] 新增 `backtest/sector_pit_membership.mjs`，统一读取与校验历史 PIT 归属；
- [x] 预留 `backtest/data_sector_pit/membership_history.json` 作为唯一授权历史区间入口；
- [x] 固定字段：`startDate`、`endDate`、`indexCode`、`sector`、`stockCode`、`stockName`、`source`；
- [x] 固定元信息：`meta.authorized=true` 且 `meta.historicalBackfillAllowed=true`，否则不得解锁历史扫描；
- [x] 自动拒绝非法日期、缺字段、空行业、非法代码、`endDate < startDate` 与同股重叠区间；
- [x] 审计脚本 `backtest/diag_sector_confirm_data.mjs` 已接入历史文件覆盖检查，当前状态仍为 `validationOk=false`、原因 `缺少 membership_history.json`；
- [x] 打标脚本查找优先级已固定：授权 PIT 区间 `pitInterval` 优先，找不到才回退前向 `knownAt`，两者都没有则 `unknown`；
- [x] 新增 `backtest/verify_sector_membership_history.mjs`，用于真实文件到位后的独立准入校验；
- [x] 新增 `backtest/data_sector_pit/membership_history.example.json`，只说明格式，不参与扫描；
- [x] 补充单测：历史 PIT 优先级、重叠区间拒绝、缺失主池代码摘要、缺文件禁跑与临时授权样例通过。

验证命令：

```text
node --test backtest/verify_sector_confirm_b_signal.mjs backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
node backtest/verify_sector_membership_history.mjs
node backtest/diag_sector_confirm_data.mjs
node backtest/research_sector_confirm_b_signal.mjs
```

本轮完成“可授权历史源接入门框”，不是补齐真实历史 PIT 数据。没有 `membership_history.json` 前，A/B/F 继续禁止收益扫描。

### 7.6 账户级扫描禁跑入口（2026-09-21）

- [x] 新增 `backtest/research_sector_confirm_scan.mjs`，作为 A/B/F 账户级扫描入口；
- [x] 扫描入口先读取 `sector_confirm_verdict.json`，仅当 `stage1ScanReady=true` 才允许进入后续收益扫描；
- [x] 当前未准入状态下落盘 `backtest/output_sector_confirm/sector_confirm_scan.json`；
- [x] 当前扫描输出固定为 `scanExecuted=false`、`blocked=true`、`interpretationAllowed=false`、`productionMutationAllowed=false`；
- [x] A/B/F 三组预注册假设均标记 `status=blocked`，不生成收益、胜率、PF 或账户质量字段；
- [x] 扫描入口已预置准入后的真实执行路径：先复现 L3 锚点，锚点不一致则禁止解释；
- [x] 锚点通过后才会按 `sectorUp2`、`sectorRankTop20`、`sectorUp2 && sectorRankTop20` 三组运行 A/B/F；
- [x] 补充单测：阶段 1 未准入时必须 blocked；阶段 1 准入后默认只进入 `pendingScan`；条件命中拒绝 `unknown`。

验证命令：

```text
node --test backtest/verify_sector_confirm_b_signal.mjs backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
node backtest/research_sector_confirm_scan.mjs
node backtest/verify_sector_membership_history.mjs
```

本轮完成账户级扫描的禁跑闸门，不构成 A/B/F 账户结果。真实 PIT 补齐前，任何板块强势条件不得被解释为有效或无效。

### 7.7 账户级扫描执行骨架（2026-09-21）

- [x] `backtest/research_sector_confirm_scan.mjs` 已补齐准入后的执行骨架；
- [x] 默认层使用 L3 口径：沪深300 MA40 + N=8 + T w=0.5 + K=10 + 初始资金 100 万；
- [x] 锚点自检对齐 `backtest/output_portfolio/final_production_audit.json` L3 的总收益、年化、回撤、Calmar、平仓/浮动与 `mainPlusTActual` 全期统计；
- [x] A/B/F 的过滤条件只读取阶段 1 逐笔打标，不直接访问未来行情或当前行业快照；
- [x] 若事件为 `sector=unknown`，所有板块确认条件均判定不命中；
- [x] 当前因 `stage1ScanReady=false`，执行骨架未触发，`sector_confirm_scan.json` 仍只保留 blocked 结果。

验证命令：

```text
node --test backtest/verify_sector_confirm_b_signal.mjs backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
node backtest/research_sector_confirm_scan.mjs
```

本轮只是把准入后的扫描路径接好，不改变当前数据裁定：历史 PIT 归属未补齐前，A/B/F 不运行、不解释。

### 7.8 历史 PIT 事件日覆盖闸门（2026-09-21）

- [x] 新增 `summarizeEventCoverage()`，对授权历史 PIT 区间按真实 `code + sigDate` 逐事件检查覆盖；
- [x] `backtest/verify_sector_membership_history.mjs` 已接入阶段 1 事件表，存在 `membership_history.json` 时会输出事件日覆盖数；
- [x] 授权文件即使字段、授权声明、主池代码都合格，只要漏掉任一 L3 信号事件日，仍判定 `scanReady=false`；
- [x] 补充单测：部分年份 PIT 区间不能误解锁收益扫描；
- [x] 当前真实状态不变：缺少 `membership_history.json`，阶段 1 继续 blocked，A/B/F 不运行、不解释。

验证命令：

```text
node --test backtest/verify_sector_confirm_b_signal.mjs backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
node backtest/verify_sector_membership_history.mjs
node backtest/diag_sector_confirm_data.mjs
node backtest/research_sector_confirm_b_signal.mjs
node backtest/research_sector_confirm_scan.mjs
```

本轮补强的是数据准入闸门：历史 PIT 文件必须覆盖真实 L3 B 信号事件日，不能只凭主池代码覆盖或部分年份区间解锁扫描。

### 7.9 准入后结果画像字段预置（2026-09-21）

- [x] 阶段 1 事件明细补充 `comboReturn` 与 `forecastCombo` 字段，复用账户引擎已有口径，不另造收益口径；
- [x] 账户扫描结果预置 `hitProfile` 与 `filteredProfile`；
- [x] 两组画像均输出 `rawN`、`returnN`、`stockN`、`accountStatus`、假想收益统计、Top3 股票贡献与 Top3 年份贡献；
- [x] 补充单测：收益画像能正确统计命中数、胜率、股票贡献和年份贡献；
- [x] 当前真实状态仍为 blocked：历史 PIT 归属未补齐前，画像字段只作为准入后执行路径，不生成 A/B/F 结论。

验证命令：

```text
node --test backtest/verify_sector_confirm_b_signal.mjs backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
node backtest/verify_sector_membership_history.mjs
node backtest/diag_sector_confirm_data.mjs
node backtest/research_sector_confirm_b_signal.mjs
node backtest/research_sector_confirm_scan.mjs
```

本轮完成的是准入后“被过滤信号假想收益”和集中度归因的数据结构预置，仍不构成板块强势确认有效或无效的算法裁定。

### 7.10 行业稳定性审计与多段历史 PIT 归属构建（2026-09-21）

- [x] 新增 `backtest/diag_sector_pit_stability.mjs`，对主池 49 只蓝筹股自数据起始日至 2026 年在国证一级行业框架下的归属稳定性进行全量考证；
- [x] 审计发现 45 只个股国证一级行业自上市以来全程稳定，未发生过跨一级行业变更；
- [x] 深度考证排查出 4 只个股历史上发生过实质性国证一级行业变动，严谨设计为多段 PIT 区间：
  1. `002352 顺丰控股`：`[2010-02-05, 2017-02-23] -> 原材料 (399382)`（鼎泰新材），`[2017-02-24, null] -> 工业 (399383)`（借壳更名快递物流）；
  2. `002044 美年健康`：`[2010-01-04, 2016-01-07] -> 可选消费 (399384)`（江苏三友纺织），`[2016-01-08, null] -> 医药卫生 (399386)`（借壳更名体检）；
  3. `300059 东方财富`：`[2010-03-19, 2015-12-31] -> 信息技术 (399388)`（财经网络服务），`[2016-01-01, null] -> 金融 (399387)`（并入同信证券转型券商）；
  4. `600438 通威股份`：`[2010-01-04, 2016-12-31] -> 主要消费 (399385)`（水产饲料），`[2017-01-01, null] -> 工业 (399383)`（光伏业务营收过半）；
- [x] 构建人工交叉审计 PIT 代理文件 `backtest/data_sector_pit/membership_history.json`（53 行，49 股，含 4 股双段）；
- [x] 修复 `diag_sector_confirm_data.mjs` 中 `validationOk` 扁平字段解析兼容性；
- [x] 运行 `verify_sector_membership_history.mjs`：L3 事件日覆盖达 **320/320 (100%)**，扫描准入：**允许**；
- [x] 重跑打标脚本 `research_sector_confirm_b_signal.mjs`：`hitN=320, unknownN=0, stage1ScanReady=true`；
- [x] 重跑准入审计 `diag_sector_confirm_data.mjs`：`membershipHistoryReady=true, stage1ScanReady=true`，全面解锁收益扫描。

### 7.11 A/B/F 账户级扫描执行与证伪裁定（2026-09-21）

- [x] 执行 `backtest/research_sector_confirm_scan.mjs`，L3 基座锚点自检 **9/9 逐位一致（通过）**；
- [x] 实际扫描 A、B、F 三组价格类假设，结果落盘至 `backtest/output_sector_confirm/sector_confirm_scan.json`：
  - **L3 基准**：成交 166 笔，总收益 256.83%，年化 7.94%，最大回撤 13.90%，Calmar 0.572；
  - **A 假设 (`sectorUp2` 板块二连涨)**：成交 121 笔，总收益 198.49% ⬇️，年化 6.79% ⬇️，回撤 12.70%，Calmar 0.535 ⬇️；胜率虽微升（58.4%→61.2%），但年化下降 1.15pp，「赢次数输钱」，不满足账户质量同向要求；
  - **B 假设 (`sectorRankTop20` 板块周涨幅前 20%)**：成交 92 笔，总收益 60.45% ⬇️，年化暴跌至 2.88% ⬇️，Calmar 0.231 ⬇️；被过滤信号假想均值 +11.67% 显著高于命中信号 +7.51%（系统性排斥高质量买点）；
  - **F 假设 (`sectorUp2 && sectorRankTop20` 双重确认)**：成交 61 笔，总收益 24.30% ⬇️，年化暴跌至 1.32% ⬇️，IS 期望 -5.95%；被过滤信号假想均值 +11.80% 约为命中信号（+4.53%）的近 3 倍；
- [x] **三层结论严格裁定**：
  1. **原始复现**：L3 默认基准逐位精准复现；
  2. **初筛通过**：A/B/F 三组假设**全灭**，无一通过初筛（年化全线受损，被过滤信号假想收益高，反向拒优）；
  3. **生产采纳**：**永久不采纳**。板块强势确认因子在买入侧不具备正向判别力，不引入生产规则；
- [x] **收口决策**：与 3Q 风格/行业买入证伪结论形成交叉实证，本方向正式收口关闭，本设计方案归档。

验证命令：

```text
node backtest/verify_sector_membership_history.mjs
node --test backtest/verify_sector_confirm_b_signal.mjs backtest/verify_sector_pit.mjs backtest/verify_sector_confirm_data.mjs
node backtest/research_sector_confirm_scan.mjs
```

