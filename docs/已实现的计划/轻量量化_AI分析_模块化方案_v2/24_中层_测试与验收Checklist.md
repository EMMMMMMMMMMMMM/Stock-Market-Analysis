# 中层：测试与验收 Checklist

# Outcome

- [ ] T+1/3/5/10/20
- [ ] partial
- [ ] complete
- [ ] invalid
- [ ] close/intraday basePrice
- [ ] 除权除息
- [ ] 停牌/复牌

# MFE/MAE

- [ ] 单边涨
- [ ] 单边跌
- [ ] 先涨后跌
- [ ] 先跌后涨
- [ ] 同复权

# Feature Pool

- [ ] Universe 只生成规定对象
- [ ] 去重
- [ ] 静态成分模式带 warning
- [ ] 只存轻量字段
- [ ] 3年滚动窗口
- [ ] backfill 可断点续跑

# Similarity

- [ ] strict
- [ ] relaxed R1~R4
- [ ] <10
- [ ] 10~29
- [ ] >=30
- [ ] live as-of 不用未来样本

# Job

- [ ] 幂等
- [ ] retry
- [ ] 单对象失败不影响批次
