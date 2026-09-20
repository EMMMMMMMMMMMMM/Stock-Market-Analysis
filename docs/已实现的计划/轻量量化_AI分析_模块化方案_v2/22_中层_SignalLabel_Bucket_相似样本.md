# 中层：Signal Label、Bucket 与相似样本

> 目标：把 Snapshot 从“精确数字”转换成可统计的条件。

# 1. Signal Label

```ts
interface SignalLabel {
  snapshotId: string
  trigger: string
  sectorStage?: string
  tags: string[]
  metricBuckets: Record<string, string>
  structureTags: string[]
  riskTags: string[]
  chainTags: string[]
  bucketVersion: string
}
```

# 2. 标准 Tags

建议统一枚举：

```text
RS_POSITIVE
RS_RISING
RANK_TOP3
RANK_TOP5
RANK_TOP10
VOLUME_EXPANDING
BREADTH_EXPANDING
LEADER_STRONG
CENTER_STRONG
STOCK_OUTPERFORM_SECTOR
RISK_LONG_UPPER_SHADOW
RISK_SECTOR_WEAKENING
```

禁止自由文本作为统计键。

# 3. Bucket

## rs5d

```text
NEGATIVE
0_3
3_6
6_10
GT_10
```

## volumeRatio5d

```text
LT_085
085_105
105_130
130_160
GT_160
```

## upRatio

```text
LT_40
40_55
55_70
70_85
GT_85
```

## rank

```text
TOP3
TOP5
TOP10
TOP20
OTHER
```

# 4. Strict Match

第一版固定：

```text
trigger
+ stage
+ rsBucket
+ volumeBucket
+ breadthBucket
+ rankBucket
```

# 5. Relaxed Match

固定放宽顺序：

```text
R0 全条件
R1 去 rank
R2 再去 volume
R3 保留 trigger + stage + rs + breadth
R4 保留 trigger + stage + rs
```

不得每次临时决定。

输出：

```text
matchLevel
removedConditions[]
```

# 6. 样本下限

默认：

```text
<10 不展示统计结论
10~29 小样本
30~99 可参考
>=100 相对充分
```

# 7. conditionHash

所有统计条件生成稳定 hash：

```text
conditionHash = hash(
  trigger
  stage
  bucketVersion
  orderedConditions
  matchLevel
)
```

缓存和复算都用它。

# 8. as-of

实时模式：

```text
sample.tradeDate < current.tradeDate
```

不能把当前之后的历史结果拿来辅助当时判断。

研究模式：

```text
允许全样本，但 UI 明确 research mode
```

# 9. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] tags 枚举化
- [x] bucketVersion
- [x] Strict 固定
- [x] Relaxed 顺序固定
- [x] matchLevel
- [x] removedConditions
- [x] min sample
- [x] conditionHash
- [x] live as-of
- [x] research mode 标记
