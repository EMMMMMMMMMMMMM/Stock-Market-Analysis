# 下层：Backtest 引擎与偏差防护

> 一句话：允许 V1 不完美，但必须把偏差公开写进结果。

# 1. Event Flow

```text
T 可见数据
→ Signal
→ T+1 或策略定义时点检查 Entry
→ Position
→ Daily Exit Check
→ Trade
→ Portfolio
```

# 2. Look-ahead

禁止：

```text
未来新闻
未来财报发布时间
未来 Stage
未来价格
```

# 3. Membership Mode

支持：

```text
pit
static_current
```

## pit

有可靠历史成分时使用。

## static_current

V1 可用。

BacktestResult 必须：

```text
membershipMode = static_current
warnings += STATIC_SURVIVORSHIP_WARNING
```

# 4. Survivorship

若无法完整恢复：

```text
退市股
历史ST
历史板块成员
```

不得隐藏限制。

统一写入 `warnings[]`。

# 5. Data Snooping

参数实验保存：

```text
experimentId
trainRange
validationRange
testRange
```

# 6. Determinism

相同：

```text
dataVersion
strategyVersion
costModelVersion
membershipMode
dateRange
```

结果必须可重放。

# 7. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] look-ahead
- [x] pit/static
- [x] static warning
- [x] survivorship warnings
- [x] experiment ranges
- [x] deterministic rerun
