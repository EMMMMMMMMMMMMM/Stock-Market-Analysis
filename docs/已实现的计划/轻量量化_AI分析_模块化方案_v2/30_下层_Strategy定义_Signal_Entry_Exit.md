# 下层：Strategy 定义、Signal、Entry、Exit

> 一句话：这是独立 Research Sandbox 的交易规则，不是生产 B/S 系统的新版本。

完整隔离规则见 `35`。

# 1. Strategy

```text
Universe
Signal
Entry
Exit
Risk
Position
Cost
Benchmark
```

# 2. Signal

优先复用中层：

```text
stage
tags
metricBuckets
riskTags
```

信号只使用当时可见数据。

# 3. Signal Time

依赖收盘数据：

```text
earliest tradable time = T+1
```

禁止用 T 收盘价假装成交。

# 4. Entry V1

默认：

```text
next_open
```

支持：

```text
maxGapUpPct
skipIfLimitUp
skipIfNoLiquidity
```

# 5. Exit

支持：

```text
maxHoldingDays
stopLossPct
takeProfitPct
maBreak
exitOnSectorStage
exitOnRelativeWeakness
```

# 6. 重复信号

V1：

```text
同股同日只保留1个
已持仓忽略新信号
退出后最早下一交易日再入
```

# 7. 候选超过持仓数

排序：

```text
signalScore desc
dataQuality desc
liquidity desc
stockCode asc
```

# 8. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] sandboxOnly=true
- [x] no production B/S modification
- [x] signal time
- [x] next_open
- [x] repeated signal
- [x] deterministic ranking
