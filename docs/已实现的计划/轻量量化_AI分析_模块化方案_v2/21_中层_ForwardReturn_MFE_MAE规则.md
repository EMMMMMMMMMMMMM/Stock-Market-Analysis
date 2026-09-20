# 中层：Forward Return、MFE、MAE 规则

# 1. 基准价格

必须保留：

```text
basePrice
basePriceType
baseTime
```

默认：

## 收盘 Snapshot

```text
basePrice = 当日复权收盘价
```

## 盘中 Snapshot

```text
basePrice = 当时 triggerPrice
basePriceType = last
```

不得偷偷改成收盘价。

# 2. Forward Return

```text
returnNd = (adjustedClose_T+N / basePrice - 1) * 100
```

N 指有效交易日。

# 3. MFE

```text
mfeNd = (max(adjustedHigh from next tradable point to T+N) / basePrice - 1) * 100
```

# 4. MAE

```text
maeNd = (min(adjustedLow from next tradable point to T+N) / basePrice - 1) * 100
```

MAE 通常为负。

# 5. 相对收益

```text
excessVsMarketNd = stockReturnNd - marketReturnNd
excessVsSectorNd = stockReturnNd - sectorReturnNd
```

必须记录 benchmark ID。

# 6. 复权

同一 Outcome 内：

```text
base / close / high / low
```

必须使用同一复权序列。

遇到除权除息时不得用未调整价格直接相除。

# 7. 停牌

如果未来第 N 个“市场交易日”股票停牌：

V1 建议：

```text
horizon 按股票有效可交易日计数
```

同时增加：

```text
calendarTradingDaysElapsed
stockTradingDaysElapsed
```

避免误解。

# 8. 未完成 horizon

例如今天只有 T+3：

```text
return5d = null
status = partial
```

不能用当前值提前填充。

# 9. 输出

```ts
interface ForwardOutcome {
  basePrice: number
  basePriceType: string

  return1d?: number
  return3d?: number
  return5d?: number
  return10d?: number
  return20d?: number

  mfe5d?: number
  mae5d?: number

  marketReturn5d?: number
  sectorReturn5d?: number

  excessVsMarket5d?: number
  excessVsSector5d?: number
}
```

# 10. Checklist

- [ ] basePrice 固定
- [ ] basePriceType
- [ ] 交易日不是自然日
- [ ] OHLC 同复权
- [ ] MFE
- [ ] MAE
- [ ] benchmark ID
- [ ] 停牌计数规则
- [ ] incomplete = null
- [ ] 不把 Outcome 叫策略 P&L
