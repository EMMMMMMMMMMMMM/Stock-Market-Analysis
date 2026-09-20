# 上层：Quant 指标公式与判定规则

> 一句话：这里定义所有可复算的硬指标；LLM 不参与计算。

# 1. 收益

```text
returnNd = (close_T / close_T-N - 1) * 100
```

同一计算必须使用统一复权口径。

# 2. RS

V1：

```text
rsNd = objectReturnNd - benchmarkReturnNd
```

单位：百分点。

横截面 0~100 强度另设：

```text
rsPercentileNd
```

禁止改变 `rsNd` 原义。

# 3. 排名

板块默认按 `rs5d` 降序：

```text
rank
rankPrev
rankChange = rankPrev - rank
rankPercentile = rank / validSectorCount * 100
```

`rankChange > 0` = 排名提升。

# 4. 成交量/成交额强弱

## 4.1 收盘口径

```text
volumeRatio5dClose =
currentFullDayTurnover
/
avgFullDayTurnoverPrevious5TradingDays
```

前5日均值不包含当前日。

## 4.2 盘中口径

禁止：

```text
currentIntradayTurnover / avgPrevious5FullDayTurnover
```

正确口径：

```text
expectedTurnoverAtMinute =
avgFullDayTurnoverPrevious5TradingDays
× historicalProgressBaseline(currentMinute)

volumeRatioIntraday =
currentIntradayTurnover
/
expectedTurnoverAtMinute
```

优先使用项目已有“同一交易分钟成交进度基线”。

## 4.3 基线缺失 fallback

若分钟进度基线不可用：

```text
historicalProgressBaseline =
elapsedEffectiveTradingMinutes / 240
```

并必须：

```text
warning = INTRADAY_BASELINE_FALLBACK
dataQuality 降级
```

前 30 个有效交易分钟内使用线性 fallback 时：

```text
Stage 不得仅凭 volumeRatioIntraday 升级
```

## 4.4 字段禁止混用

```text
volumeRatio5dClose
volumeRatioIntraday
```

必须是两个字段。

页面可统一显示“量能强度”，但原始 Context 必须保留口径。

# 5. Breadth

```text
upRatio = upCount / validMemberCount * 100
newHigh20dRatio = newHigh20dCount / eligible20dMemberCount * 100
aboveMa20Ratio = aboveMa20Count / eligibleMa20MemberCount * 100
```

默认：

- 停牌不进强弱分母。
- 历史不足者不进对应历史指标分母。
- 原始成员数单独保留。

# 6. Stage

阈值全部配置化。

## starting：至少 3 项

```text
rs5d 从 <=0 转 >0
rankPercentile 改善 >=10pp
volumeRatio >=1.05
upRatio 日变动 >=+10pp
存在 leader 候选
```

## strengthening：至少 4 项

```text
rs5d >0
rankPercentile <=20
volumeRatio >=1.05
upRatio >=55
leader + center 同时存在
```

## accelerating：至少 4 项

```text
rs5d 连续2日上升
rankPercentile <=10
volumeRatio >=1.30
newHigh20dRatio 上升
diffusionStatus = expanding/broad
```

## climax：至少 3 项

```text
upRatio >=85
volumeRatio >=1.60
短期累计收益进入高分位
大量成员同步快速上涨
```

## weakening：至少 3 项

```text
rs5d下降
rank连续下降
upRatio下降 >=10pp
volumeRatio无法继续扩张
leader仍强但follower下降
```

## retreating：至少 3 项

```text
rs5d <0 或快速下降
leader破位
upRatio <40
center/follower同步转弱
rankPercentile >50
```

否则：

```text
range / unknown
```

盘中 Stage 必须记录：

```text
session=intraday
volumeRatioSource=baseline|linear_fallback
```

# 7. Role Score

Leader：

```text
vsSector RS   25
10D持续性     20
成交额贡献    15
排名稳定性    15
新高/突破     15
涨停持续性    10
```

Center：

```text
市值/承载能力 25
成交额贡献    25
趋势稳定性    20
板块同步      20
持续性        10
```

默认 `score >=70` 才输出候选。

# 8. Resonance

```text
stock_leads_sector:
stockRs5d - sectorRs5d >=3pp 且 stockReturn5d > sectorReturn5d

sector_drives_stock:
sectorReturn5d > stockReturn5d 且方向相同

synchronous:
方向相同 + 双方量能增强 + 收益差绝对值 <=3pp

independent:
stock涨、sector弱/跌，且 stockRs 明显更强

divergent:
方向相反或趋势明显背离
```

# 9. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] close / intraday 量比字段分离
- [x] 盘中优先分钟进度基线
- [x] 线性 fallback 有 warning
- [x] 前30分钟 fallback 不单独升级 Stage
- [x] RS/Rank/Breadth 可复算
- [x] Stage 输出 reasons
- [x] Role/Resonance 阈值配置化
