# 设计方案 · 实盘盈利率兑现与AI自动化复盘闭环（v1.1 修订版）

> **修订日期**：2026-09-21（根据审查意见完成观察层隔离与数据链路勘误）  
> **定位**：面向实盘交易盈利率提升的工程与人机协同闭环方案。通过「收盘 15:05 引擎自动触发 AI 批量分析与快照建档」、「开盘挂单滑点预算与实盘执行对拍」、「引擎心跳守护与漏扫自愈」三大抓手，把回测纸面收益（58.43% 胜率、+8.38% 期望）真实兑现到实盘账户，杜绝执行漏水与黑天鹅暴雷。  
> **权威与红线**：严格遵循 `docs/规范/规范_需求与设计方案.md` 与 `docs/核心算法/算法_台账_证伪红线与决策总表.md`；严禁修改周 K 信号纯量价规则，AI 分析与执行建议定位为纯观察与复盘决策辅助，绝不滑入交易规则层。

---

## 一、 背景、核心目标与隔离红线

### 1.1 核心痛点与盈利率损耗归因
实盘盈利率与回测纸面富贵存在三大核心剪刀差：
1. **信息差与黑天鹅损耗（每年约 -2% ~ -5% 净值）**：周 K MACD 零上金叉纯技术面无法感知基本面财务造假、突发重组流产、海外制裁或大股东高位减持。人工逐个点开抽屉复盘容易滞后，导致在暴雷股上产生不可逆大亏。
2. **执行摩擦与滑点损耗（每年约 -2% ~ -4% 净值）**：开盘无脑追高造成严重滑点；对易产生负滑点的股票缺乏认知；实盘计划价与实际成交价缺乏闭环复盘。
3. **系统停机静默事故**：本地 Node 服务若在交易日意外休眠或挂死，15:05 收盘扫描、卖出协议推演与 15:10 分钟落盘将全部错过，导致该止损没止损、该落盘断档。

### 1.2 明确不做什么（严格界定红线边界）
- ❌ **严禁修改 B/S 底层量价计算**：不修改周 K MACD 金叉、沪深300 MA40 过滤规则；
- ❌ **严禁将开盘高开作为拒绝入场条件**：开盘缺口过滤（P7）已彻底证伪，开盘一次性挂单是存活执行模型。高开阈值仅作滑点成本预算提示，不得写成“放弃入场/放弃追高”；
- ❌ **严禁新增任何日线/分时指标买入条件**（已证伪维度绝不回潮）。

### 1.3 观察层严格隔离硬约束（权威红线）
为防止“观察/复盘层”滑入“交易规则层”，本方案确立以下系统级硬隔离：
1. **AI 诊断零介入交易执行**：
   - AI 分析只产出 `aiReviewStatus`（`green` / `yellow` / `red` / `unknown`）与 `aiSnapshotId`；
   - **绝对不得自动改变交易计划状态**（`PlanItem.execStatus` 只能由用户手动或执行台账确认）；
   - **绝对不得写入 `rejectedSignals`**，绝对不得自动撤销交易计划或自动减仓；
   - 仓位大小（ATR A/B/C 分级）、卖出协议规则保持 100% 独立，AI 诊断零感知。
2. **状态语义与数据质量严格无歧义**：
   - `green` 的权威定义为 **「未见明确异常（本次数据源范围内）」**，严禁解释为“安全”或“保证无风险”；
   - 引入 `unknown` 状态：当 LLM 超时、网络断开或新闻/财务数据缺失时，强制标记为 `unknown`，**严禁在异常降级时误判为 green**；
   - 记录 `aiDataQuality`（`complete` / `partial` / `unavailable`），提示数据完整度。
3. **不可变快照解耦存储**：
   - 全量量化特征、产业链细节与 LLM 文本诊断一律存入 SQLite 不可变快照（`AnalysisSnapshot`）；
   - 工作台计划文件（`data/workbench.json`）仅持久化轻量引用字段（`aiSnapshotId`, `aiReviewStatus`, `aiReviewedAt`, `aiDataQuality`），保持主数据结构精简与快照不可变性。

---

## 二、 方案整体设计

```mermaid
flowchart TD
    A["15:05 引擎收盘扫描<br>(server/engine.mjs)"] --> B["生成候选 B 信号 / 卖出协议计划<br>(data/workbench.json)"]
    B --> C["【模块一】自动化 AI 批量分析流水线<br>(server/quant/batchAnalyzer.js)"]
    C --> D["构建不可变 AnalysisSnapshot 落盘 SQLite<br>调用 LLM 生成排雷诊断 & 状态 (green/yellow/red/unknown)"]
    D --> E["回写轻量引用至 PlanItem<br>(aiSnapshotId, aiReviewStatus, aiReviewedAt)"]
    
    F["交易日 09:15 盘前<br>工作台 / 计划看板"] --> G["【模块二】开盘滑点预算与执行对拍助手<br>(ExecLedgerPanel.tsx)"]
    E --> G
    G --> H["滑点预算超限提示<br>(防追高冲高、超预算人工确认)"]
    
    I["实盘交易成交后"] --> J["一键导入实际成交价/成交量<br>自动生成滑点 bp 与月度归因"]
    
    K["【模块三】引擎心跳守护与漏扫自愈<br>(EngineHeartbeatBanner.tsx)"] --> L["读取持久化 closeScanDate/lastMinutesDate<br>异常黄色警报 + 一键补扫自愈"]
```

### 2.1 模块一：收盘引擎联动 AI 批量分析流水线（服务端）
- **触发时机**：`engine.mjs` 每天 15:05 `scanClose` 完成后异步触发；
- **处理标的**：当日新触发的周 K 候选 B 信号股票 + 当前持仓中触发卖出协议/止损预警的股票（每周仅 0~3 笔）；
- **执行流程**：
  1. 调用 `quant/industryChainResolver.js` 解析赛道上下游地位；
  2. 调用 `quant/newsAdapter.js` 抓取近 7 日新闻公告；
  3. 计算基本面财务指标（ROE、负债率、净利增速）与量化异动；
  4. 生成不可变快照写入 SQLite（`db.js` 的 `insertSnapshot`）；
  5. 调用 `llmService.js` 生成 3 句话排雷摘要，确定 `reviewStatus`：
     - `red`：发现明确重大风险（财务暴雷、立案调查、清仓减持、重组失败等）；
     - `yellow`：存在中度关注点（行业下行、估值极值、舆情争议）；
     - `green`：本次数据源范围内未见明确异常；
     - `unknown`：调用失败、数据缺失或解析异常；
  6. 更新 `data/workbench.json` 对应计划项的引用字段：`aiSnapshotId`, `aiReviewStatus`, `aiReviewedAt`, `aiDataQuality`。

### 2.2 模块二：开盘滑点预算与实盘对拍助手（前端 + 核心逻辑）
- **开盘滑点预算器**（`core/executionAdvisor.ts`）：
  - 定位：**纯执行纪律与滑点成本提示，非入场过滤器**；
  - 逻辑：对比集合竞价试盘开盘价与信号收盘价 `sigClose`。若高开超过预设滑点预算（默认 $+1.5\%$ 标黄提示成本偏高，超过 $+2.5\%$ 标橙提示“滑点超预算，需人工确认”）；
  - 界面呈现：给出安全挂单限价建议（例如以收盘价 $+1.0\%$ 挂限价单），帮助用户把控买入摩擦成本，绝不自动撤销或阻止买入。
- **对拍录入增强**（`components/ExecLedgerPanel.tsx`）：
  - 增加快捷成交对拍录入模态框，用户成交后填入成交价与时间，自动核算滑点 bp；
  - 聚合月度滑点分布，对经常产生严重正滑点的品种进行成本提示。

### 2.3 模块三：引擎心跳守护与漏扫自愈
- **接口扩展（`server/engine.mjs`）**：
  - 在 `getStatus()` 中显式暴露 `data/engine.json` 中的持久化日期字段：
    ```json
    {
      "persisted": {
        "closeScanDate": "2026-09-18",
        "lastMinutesDate": "2026-09-18",
        "lastMinutesAuditDate": "2026-09-18",
        "lastSellProtoDate": "2026-09-18"
      }
    }
    ```
- **前端心跳组件（`components/EngineHeartbeatBanner.tsx`）**：
  - 挂载于工作台顶部或全局布局；
  - 若在交易日 15:15 后检测到 `persisted.closeScanDate` 或 `persisted.lastMinutesDate` 滞后于今天，且 `tradingDay === true`，触发醒目黄色告警横幅；
  - 提供「一键补跑收盘扫描（`/api/engine/scan {"type":"close"}`）」与「一键 5 分钟回补（`/api/engine/scan {"type":"backfill"}`）」按钮，彻底解决停机漏扫隐患。

---

## 三、 Checklist 实施节点（分阶段可勾选）

### 阶段 1：数据结构与隔离边界准备
- [x] 1.1 在 `app/src/api/workbench.ts` 扩展 `PlanItem` 接口，增加 AI 引用字段（`aiSnapshotId?: string`, `aiReviewStatus?: 'green'|'yellow'|'red'|'unknown'`, `aiReviewedAt?: string`, `aiDataQuality?: 'complete'|'partial'|'unavailable'`）；
- [x] 1.2 在 `app/src/api/engine.ts` 扩展 `engineScan` 类型支持 `'backfill'`，并更新 `EngineStatus.persisted` 类型；
- [x] 1.3 审查 `server/engine.mjs` 状态返回，确认持久化字段暴露方式；
- [x] 1.4 确立 `data/workbench.json` 异步回写安全规则：批处理回写时必须执行“读磁盘最新文件 → 按 `plan.id` 精准合并 4 个 AI 引用字段 → 原子写回临时文件重命名”，严禁覆盖用户实时编辑的 `done` / `execStatus` / `planPrice` / `planQty` / `missReason` 等业务字段。

### 阶段 2：服务端收盘批处理与心跳状态暴露
- [x] 2.1 修改 `server/engine.mjs` 的 `getStatus()`，暴露持久化日期字段 `persisted: { closeScanDate, lastMinutesDate, lastSellProtoDate, lastMinutesAuditDate }`；
- [x] 2.2 新建 `server/quant/batchAnalyzer.js`：实现候选 B 信号与持仓股票的批量快照与 LLM 排雷诊断，支持异常安全兜底（返回 `unknown` 与 `unavailable`）；
- [x] 2.3 在 `server/engine.mjs` 收盘流程末端挂接异步批处理，按 1.4 规则安全合并回写至 `data/workbench.json`；
- [x] 2.4 编写批处理定向单测（`server/__tests__/batchAnalyzer.test.mjs`），断言异常降级为 `unknown` 且不可变快照正确写入 SQLite。

### 阶段 3：开盘滑点预算与实盘对拍助手
- [x] 3.1 新建 `app/src/core/executionAdvisor.ts`：实现滑点预算超限提示与挂单限价建议纯逻辑（明确排除入场过滤语义）；
- [x] 3.2 编写单测 `app/src/core/__tests__/executionAdvisor.test.ts`，验证正常平开、小幅高开、超预算高开的提示文案与区间计算；
- [x] 3.3 在 `ExecLedgerPanel.tsx` 增加快捷成交对拍录入交互，显示滑点预算建议；
- [x] 3.4 在 `TradePlanSelect.tsx` 或计划卡片展示 AI 审计状态徽章（未见明确异常 / 需人工复核 / 重大排雷风险 / 状态未知）；点击徽章时按 `aiSnapshotId` 调用 API 拉取快照并作为 `preloadedSnapshot` 传给 `AIAnalysisDrawer` 呈现，严格只读不可变快照，严禁重新触发实时分析。

### 阶段 4：引擎心跳守护与漏扫自愈
- [x] 4.1 新建 `app/src/components/EngineHeartbeatBanner.tsx`：基于 `persisted` 日期与当前交易日历判断漏扫状态；
- [x] 4.2 接入一键补跑收盘扫描与 Backfill 接口；
- [x] 4.3 在 `app/src/pages/Workbench.tsx` 挂载心跳横幅，验证三态渲染（正常静默/异常高亮/补扫中）。

### 阶段 5：端到端验证、冒烟与总台账收口
- [x] 5.1 全量自动化单测回归（前端 vitest + 服务端 node --test），保证 0 失败；
- [x] 5.2 浏览器自动化端到端验证：工作台卡片展示、执行偏差录入、心跳横幅状态正常，控制台 0 报错；
- [x] 5.3 编写 Walkthrough 记录，按规范更新两栏台账与领域记忆。

---

## 四、 验收准则

1. **观察层隔离验证（最高硬指标）**：
   - 无论 AI 诊断为 `red`、`yellow` 还是 `unknown`，工作台生成的交易计划条数、计划状态（`pending`）与 B/S 信号绝对不受任何修改；
   - 高开超过阈值时仅改变提示文案（“滑点超预算，需人工确认”），计划依然保持可执行状态，不触发自动放弃。
2. **单测硬指标**：
   - 服务端批处理与前端开盘建议纯逻辑单测 100% 通过；
   - 存量 482 个前端单测与 24 个服务端单测全部通过，无回退。
3. **心跳自愈与性能**：
   - 心跳组件精准识别漏扫日期，点击补跑能真实触发服务端补扫并刷新状态；
   - 批处理任务异步执行，单次耗时不超过 60 秒，不阻塞主服务 HTTP 响应。
