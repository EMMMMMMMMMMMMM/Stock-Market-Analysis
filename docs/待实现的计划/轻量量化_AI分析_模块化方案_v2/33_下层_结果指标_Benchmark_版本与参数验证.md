# 下层：结果指标、Benchmark、版本与参数验证

# 1. BacktestResult 必须包含

```text
backtestId
strategyId
strategyVersion
membershipMode
costModelVersion

dateFrom/dateTo
initialCapital/finalCapital

totalReturn
annualizedReturn
maxDrawdown

winRate
profitLossRatio
avgTradeReturn
medianTradeReturn

eligibleSignals
filledSignals
fillRate

tradeCount
avgHoldingDays

benchmarkId
benchmarkReturn
excessReturn

warnings[]
```

# 2. Fill Rate

```text
fillRate = filledSignals / eligibleSignals
```

必须显示，避免“买不到的涨停”被默认为成交。

# 3. Benchmark

同期、同区间比较。

# 4. Version

以下变化必须新版本：

```text
Signal
Entry
Exit
Risk
Position
Cost
Bucket
Membership mode assumptions
```

# 5. 参数实验

V1 只做有限网格。

必须保存：

```text
experimentId
parameterSet
trainRange
validationRange
testRange
```

# 6. Warnings

至少支持：

```text
STATIC_SURVIVORSHIP_WARNING
HISTORICAL_ST_STATUS_INCOMPLETE
DELISTED_UNIVERSE_INCOMPLETE
EXECUTION_MODEL_CONSERVATIVE
```

# 7. Checklist

- [ ] P&L
- [ ] fillRate
- [ ] benchmark
- [ ] membershipMode
- [ ] warnings
- [ ] versions
- [ ] experiment ranges
