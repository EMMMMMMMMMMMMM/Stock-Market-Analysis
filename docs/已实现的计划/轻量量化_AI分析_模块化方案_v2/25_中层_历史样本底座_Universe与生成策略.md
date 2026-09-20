# 中层：历史样本底座 Universe 与生成策略

> 一句话：不靠用户点击积累，也不全市场暴力预刷；V1 只预计算“值得研究的有限池”。

# 1. 为什么单独做 Feature Pool

用户 Snapshot：

```text
数量少
字段多
适合复盘
```

历史统计底座：

```text
数量多
字段少
适合匹配
```

所以两者分开。

# 2. V1 Universe

每天构建：

## Sector Pool

```text
按 rs5d 排名前 20 的有效板块
```

保存板块轻量 Feature。

## Stock Pool

对每个 Sector Pool：

```text
取 stockRs5d 前 10 的有效成分股
同分按 turnover 降序，再按 stockCode
```

跨板块去重。

额外加入：

```text
用户自选股
用户明确关注股
```

默认规模目标：

```text
约 <= 200~300 unique stocks / trading day
```

而不是 5000 只全市场。

# 3. 历史窗口

V1：

```text
滚动 3 年
```

如果源行情不足：

```text
保留实际可用范围
并记录 availableFrom
```

# 4. Feature Row

不存完整 Context。

```ts
interface HistoricalFeatureRow {
  tradeDate: string
  stockCode?: string
  sectorCode?: string

  triggerType: 'auto_history'

  stage?: string

  rs5d?: number
  rsBucket?: string

  volumeRatio?: number
  volumeBucket?: string

  breadth?: number
  breadthBucket?: string

  rank?: number
  rankBucket?: string

  tags: string[]

  membershipMode: 'pit' | 'static_current'
  ruleVersion: string
  bucketVersion: string
}
```

不存：

```text
LLM 文本
完整新闻正文
完整产业链树
UI 字段
```

# 5. 板块成分模式

优先：

```text
pit
```

PIT 不可用时 V1 允许：

```text
static_current
```

所有相关统计必须输出：

```text
STATIC_SURVIVORSHIP_WARNING
```

不得假装无偏。

# 6. Backfill

```text
按月/季度分块
→ 可断点续跑
→ 每批固定 ruleVersion
```

规则版本变化时新建版本，不覆盖旧 Feature。

# 7. 稀疏处理

相似匹配仍按：

```text
Strict → R1 → R2 → R3 → R4
```

如果 R4 仍 `<10`：

```text
不展示统计结论
```

禁止继续无限放宽。

# 8. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] top20 sector
- [x] each top10 stock
- [x] watchlist merge
- [x] dedupe
- [x] <=300/day 目标
- [x] 3y rolling
- [x] compact row
- [x] pit/static mode
- [x] static warning
- [x] backfill resumable
- [x] no unlimited relaxation
