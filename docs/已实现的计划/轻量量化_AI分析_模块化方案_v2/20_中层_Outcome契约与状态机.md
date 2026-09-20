# 中层：Outcome 契约与状态机

> 一句话：只回答“Snapshot 后来怎么样”，不重新解释当时。

# 1. 输入

```text
snapshotId
```

只读取冻结 Snapshot。

# 2. 状态

```text
pending
partial
complete
invalid
```

按有效交易日逐步补：

```text
1D / 3D / 5D / 10D / 20D
```

# 3. 防回写

Outcome 不修改：

```text
metrics
stage
primarySector
news
signals
```

# 4. Historical Stats as-of

线上当时模式：

```text
sample.tradeDate < current.tradeDate
```

研究模式可以全历史，但必须：

```text
mode=research
```

# 5. 历史样本来源

相似统计不依赖“用户点击 Snapshot”单一来源。

V1 使用独立的轻量历史 Feature Pool。

见：

```text
25_中层_历史样本底座_Universe与生成策略.md
```

# 6. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] Snapshot immutable
- [x] pending/partial/complete/invalid
- [x] trading-day horizon
- [x] live as-of
- [x] research mode
- [x] historical feature pool
