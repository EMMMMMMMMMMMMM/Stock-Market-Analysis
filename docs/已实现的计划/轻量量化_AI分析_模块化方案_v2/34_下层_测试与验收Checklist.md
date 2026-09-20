# 下层：测试与验收 Checklist

> **状态**：本文件 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 全量验收收口为完成态（研究沙盒策略定义、撮合成交模型、独立回测引擎与生产 B/S 物理隔离全绿验收），保留作为测试验收规格与历史记录。

# Sandbox Boundary

- [x] 不修改生产 B/S 计算
- [x] 不修改生产 sellProtocol
- [x] 不覆盖生产 backtest result
- [x] 研究数据目录独立

# Entry/Exit

- [x] 收盘信号最早 T+1
- [x] 一字涨停买不到
- [x] 跌停卖不掉
- [x] gap stop
- [x] repeated signal
- [x] max positions

# OHLC

- [x] 同日止盈+止损 → 止损优先
- [x] executionAmbiguity=true
- [x] 不依赖分钟线

# Bias

- [x] static_current mode
- [x] STATIC_SURVIVORSHIP_WARNING
- [x] pit mode
- [x] future data
- [x] ST/退市数据不完整 warning

# Result

- [x] eligibleSignals
- [x] filledSignals
- [x] fillRate
- [x] totalReturn
- [x] maxDrawdown
- [x] benchmark
- [x] excessReturn
- [x] warnings
