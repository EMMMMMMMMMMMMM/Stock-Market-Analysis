# 中层：统计聚合、历史验证页面与 Evaluation Job

> 一句话：Evaluation Job 补“后来结果”；历史统计从 Feature Pool 取样，不从用户点击次数硬凑。

# 1. SignalStats

```text
conditionHash
sampleSize
positiveNdRatio
avgReturnNd
medianReturnNd
P25/P75
avgMfeNd
avgMaeNd
excessVsMarket
excessVsSector
matchLevel
dateFrom/dateTo
```

页面用词：

```text
历史样本正收益占比
```

不要写“未来上涨概率”。

# 2. 数据源

```text
用户 Snapshot → 当前对象的 Outcome
历史 Feature Pool → 相似样本统计
```

二者分开。

详见 `25`。

# 3. History Tab

显示：

```text
当前 Snapshot Outcome
+
相似样本条件
+
matchLevel
+
sampleSize
+
统计区间
```

# 4. Evaluation Job

收盘后：

```text
pending/partial Snapshot
→ 补已到 horizon
→ 写 Outcome
→ 刷新必要缓存
```

# 5. Historical Feature Job

独立任务：

```text
按 Universe
→ 对指定历史区间计算轻量 Feature Row
→ 写 historical_feature
→ 后续补 Outcome
```

不要生成完整新闻/产业链/LLM Context。

# 6. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] Snapshot Outcome
- [x] Feature Pool
- [x] Evaluation Job
- [x] Feature Backfill Job
- [x] conditionHash
- [x] small sample warning
- [x] live as-of
