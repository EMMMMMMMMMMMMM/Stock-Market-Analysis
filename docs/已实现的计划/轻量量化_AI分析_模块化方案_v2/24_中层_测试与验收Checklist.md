# 中层：测试与验收 Checklist

> **状态**：本文件 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 全量验收收口为完成态（Outcome 契约、MFE/MAE、相似样本阶梯召回与 EvaluationJob 已全部落地并通过单测），保留作为测试验收规格与历史记录。

# Outcome

- [x] T+1/3/5/10/20
- [x] partial
- [x] complete
- [x] invalid
- [x] close/intraday basePrice
- [x] 除权除息
- [x] 停牌/复牌

# MFE/MAE

- [x] 单边涨
- [x] 单边跌
- [x] 先涨后跌
- [x] 先跌后涨
- [x] 同复权

# Feature Pool

- [x] Universe 只生成规定对象
- [x] 去重
- [x] 静态成分模式带 warning
- [x] 只存轻量字段
- [x] 3年滚动窗口
- [x] backfill 可断点续跑

# Similarity

- [x] strict
- [x] relaxed R1~R4
- [x] <10
- [x] 10~29
- [x] >=30
- [x] live as-of 不用未来样本

# Job

- [x] 幂等
- [x] retry
- [x] 单对象失败不影响批次
