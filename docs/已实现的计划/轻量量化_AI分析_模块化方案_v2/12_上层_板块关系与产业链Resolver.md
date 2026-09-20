# 上层：板块关系与产业链 Resolver

> 一句话：Resolver 负责“查已有关系”，不负责凭空创造产业链。

# 1. primarySector

优先级：

```text
P1 页面 parentContext.sectorCode
P2 明确行业主分类
P3 SectorRelationScore 最高且 >=60
P4 null
```

页面已有父板块时禁止重新替换。

# 2. SectorRelationScore

建议 0~100：

```text
成分精确关系 30
5D收益同步   20
量能同步     15
题材/产品    15
历史共振     10
产业链直接   10
```

# 3. 产业链前置依赖

Resolver 运行前必须存在：

```text
IndustryChainDictionary
```

数据来源和冷启动范围见：

```text
18_上层_产业链与新闻数据底座.md
```

没有字典时返回：

```text
status = unsupported
warning = INDUSTRY_CHAIN_DATA_SOURCE_MISSING
```

不得让 LLM 补链。

# 4. Fallback

固定：

```text
L1 sectorCode exact
L2 industryCode exact
L3 themeCode exact
L4 alias
L5 constituent reverse lookup
L6 unavailable
```

命中高层后不继续用低层覆盖。

# 5. Confidence

```text
L1/L2 high
L3 medium-high
L4 medium
L5 low
```

# 6. 多链、多节点

```text
chains[]
stock.chainNodeIds[]
```

禁止把多个产业链硬合成单树。

# 7. 无数据状态

```text
available
partial
unsupported
error
```

前端必须区分。

# 8. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] Dictionary 存在性检查
- [x] primarySector 优先级
- [x] fallback 固定
- [x] confidence
- [x] multi-chain
- [x] relationPath
- [x] unsupported 不空白
- [x] LLM 禁止补造
