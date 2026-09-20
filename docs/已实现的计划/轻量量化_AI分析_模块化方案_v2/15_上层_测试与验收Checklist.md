# 上层：测试与验收 Checklist

> **状态**：本文件 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 全量验收收口为完成态（前端 482 项单测全绿，浏览器端到端冒烟通过），保留作为测试验收规格与历史记录。

# A. Quant

- [x] close volumeRatio
- [x] intraday baseline volumeRatio
- [x] baseline 缺失 linear fallback
- [x] fallback warning
- [x] 前30分钟不因线性量比单独升级 Stage
- [x] RS
- [x] rank
- [x] Breadth
- [x] Stage reasons
- [x] Role
- [x] Resonance

# B. Trigger

- [x] sector
- [x] stock
- [x] metric
- [x] kline_point
- [x] chain_node
- [x] news
- [x] candidate_stock
- [x] parent sector 保留

# C. 产业链

- [x] Dictionary 缺失
- [x] exact
- [x] alias
- [x] reverse lookup
- [x] unsupported
- [x] partial
- [x] multi-chain
- [x] relationPath

# D. 新闻

- [x] NewsStore 缺失不阻塞 Quant
- [x] code/全称/简称
- [x] 宽泛词
- [x] 间接产业链
- [x] 去重
- [x] relationType
- [x] provenance

# E. Snapshot

- [x] SQLite 写入
- [x] freeze
- [x] dataAsOf
- [x] ruleVersion
- [x] Workbench 重读一致

# F. LLM

- [x] 无 LLM 时仍有完整 Quant UI
- [x] timeout fallback
- [x] SSE 断线 fallback
- [x] LLM 不新增数字事实
- [x] Prompt 只取已允许字段

# G. UI

- [x] loading
- [x] success
- [x] partial
- [x] error retry
- [x] 页面壳不计算 Quant
