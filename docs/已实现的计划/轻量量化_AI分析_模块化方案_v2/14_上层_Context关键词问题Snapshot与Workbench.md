# 上层：Context、关键词、问题、Snapshot 与 Workbench

> 一句话：把程序计算结果固定成 AI 可读、可保存、可复盘的数据包。

# 1. Context Builder

```text
buildSectorContext
buildStockContext
buildMetricContext
buildPointContext
buildChainNodeContext
```

返回：

```text
meta
coreContext
relatedContext
relatedNews
keywords
questions
dataQuality
```

# 2. Keyword

只来自已存在数据：

```text
Target
Trigger
异常指标
Today-vs-Yesterday
Stage
产业链节点
高置信新闻实体
风险
```

默认 `<=8`。

每个 keyword 保存 `sourceKey`。

# 3. Question

每个模板必须有：

```text
requires[]
```

没有数据则不生成对应问题。

# 4. Snapshot

```ts
interface AnalysisSnapshot {
  snapshotId: string
  contextId: string

  schemaVersion: string
  ruleVersion: string

  trigger: string
  stockCode?: string
  sectorCode?: string
  chainNodeId?: string

  tradeDate: string
  session: string
  generatedAt: string
  dataAsOf: string

  triggerPrice?: number
  triggerPriceType?: 'last' | 'close' | 'custom'

  stage?: string
  signals: string[]
  metrics: Record<string, number | string | null>
  keywords: string[]

  dataQuality: DataQuality
}
```

服务端持久化见 `02`。

# 5. Freeze

Snapshot 核心字段创建后不修改。

后续 Outcome 独立保存。

# 6. Drawer

```text
摘要
指标
关联板块
产业链
新闻
问题
历史验证
原始数据
```

组件拆分见 `17`。

# 7. Workbench

```text
页面
→ 保存 Snapshot
→ contextId/snapshotId
→ Workbench 读取相同快照
```

不要在 Workbench 重新计算一份“看起来一样”的数据。

# 8. LLM

LLM 不在 Builder 内部偷偷调用。

调用必须走独立：

```text
LLM Explain API
```

详见 `16`。

# 9. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] Context 可在无 LLM 情况下完整返回
- [x] Snapshot 服务端保存
- [x] Freeze
- [x] keyword 可追溯
- [x] question requires
- [x] Workbench 同一快照
- [x] LLM 与 Builder 解耦
