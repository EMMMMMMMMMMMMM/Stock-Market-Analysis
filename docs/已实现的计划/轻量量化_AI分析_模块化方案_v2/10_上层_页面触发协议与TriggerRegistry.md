# 上层：页面触发协议与 Trigger Registry

> 只解决“用户点了什么，系统应该取什么”。

# 1. AIAnalysisRequest

```ts
interface AIAnalysisRequest {
  trigger:
    | 'sector'
    | 'stock'
    | 'metric'
    | 'kline_point'
    | 'industry_chain_node'
    | 'news'
    | 'candidate_stock'

  sourcePage:
    | 'sector_rank'
    | 'sector_detail'
    | 'stock_detail'
    | 'stock_center'
    | 'workbench'

  targetType:
    | 'sector'
    | 'stock'
    | 'metric'
    | 'chain_node'
    | 'news'

  targetId: string

  parentContext?: {
    sectorCode?: string
    stockCode?: string
    chainId?: string
    chainNodeId?: string
  }

  focus?: {
    metricKey?: string
    tradeDate?: string
    newsId?: string
  }

  analysisMode:
    | 'realtime'
    | 'historical_explain'
    | 'historical_review'
}
```

# 2. 页面父上下文规则

## 从板块页进入股票

必须：

```text
primarySector = 当前页面 sectorCode
```

不允许重新猜别的板块。

## 从股票详情独立打开

没有 `parentContext.sectorCode` 时，才调用 `SectorRelationResolver`。

# 3. Trigger Registry

```ts
interface TriggerRule {
  requiredContext: string[]
  relatedContext: string[]
  historyWindow?: string
  newsWindow?: string
  keywordRuleIds: string[]
  questionRuleIds: string[]
}
```

第一版：

| Trigger | requiredContext | relatedContext | newsWindow |
|---|---|---|---|
| sector | strength,volume,breadth,structure,stage | market,chain,news | 7D |
| stock | trend,volume,rs,risk | primarySector,chain,news | 7D |
| metric | current,history | relatedMetrics,news | metric config |
| kline_point | OHLCV,before | sector,news | mode config |
| chain_node | node,strength | sectors,stocks,news | 30D |
| news | newsEntity | stocks,sectors,chain | event |
| candidate_stock | candidateReason | sector,risk,news | 7D |

# 4. Metric Registry

```ts
interface MetricRule {
  metricKey: string
  requiredMetrics: string[]
  relatedMetrics: string[]
  historyWindow: string
  newsWindow: string
  questionRuleIds: string[]
}
```

必须至少注册：

```text
rs5d
volumeRatio5d
rankChange
upRatio
newHigh20dRatio
aboveMa20Ratio
leaderStrength
centerStrength
capitalContinuity
```

# 5. K 线模式

## historical_explain

仅允许：

```text
<= 指定时点的数据
<= 指定时点已发布新闻
```

禁止 T+1/T+3/T+5。

## historical_review

允许读取 Outcome，但必须放在：

```text
【事后结果】
```

不能混入“当时原因”。

# 6. 失败降级

任一子模块失败：

```text
Context 继续生成
DataQuality 降级
warnings 写明失败模块
```

仅当核心对象本身不存在时整个请求失败。

# 7. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] 所有页面统一走 AIAnalysisRequest
- [x] 父板块优先
- [x] 每个 Trigger 有 Registry
- [x] 每个 metricKey 有 Registry
- [x] historical_explain 禁未来数据
- [x] 子模块失败可降级
- [x] 页面不自行拼 Prompt
- [x] targetId 必须 Canonical ID
