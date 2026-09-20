# 上层：测试与验收 Checklist

# A. Quant

- [ ] close volumeRatio
- [ ] intraday baseline volumeRatio
- [ ] baseline 缺失 linear fallback
- [ ] fallback warning
- [ ] 前30分钟不因线性量比单独升级 Stage
- [ ] RS
- [ ] rank
- [ ] Breadth
- [ ] Stage reasons
- [ ] Role
- [ ] Resonance

# B. Trigger

- [ ] sector
- [ ] stock
- [ ] metric
- [ ] kline_point
- [ ] chain_node
- [ ] news
- [ ] candidate_stock
- [ ] parent sector 保留

# C. 产业链

- [ ] Dictionary 缺失
- [ ] exact
- [ ] alias
- [ ] reverse lookup
- [ ] unsupported
- [ ] partial
- [ ] multi-chain
- [ ] relationPath

# D. 新闻

- [ ] NewsStore 缺失不阻塞 Quant
- [ ] code/全称/简称
- [ ] 宽泛词
- [ ] 间接产业链
- [ ] 去重
- [ ] relationType
- [ ] provenance

# E. Snapshot

- [ ] SQLite 写入
- [ ] freeze
- [ ] dataAsOf
- [ ] ruleVersion
- [ ] Workbench 重读一致

# F. LLM

- [ ] 无 LLM 时仍有完整 Quant UI
- [ ] timeout fallback
- [ ] SSE 断线 fallback
- [ ] LLM 不新增数字事实
- [ ] Prompt 只取已允许字段

# G. UI

- [ ] loading
- [ ] success
- [ ] partial
- [ ] error retry
- [ ] 页面壳不计算 Quant
