# 下层：测试与验收 Checklist

# Sandbox Boundary

- [ ] 不修改生产 B/S 计算
- [ ] 不修改生产 sellProtocol
- [ ] 不覆盖生产 backtest result
- [ ] 研究数据目录独立

# Entry/Exit

- [ ] 收盘信号最早 T+1
- [ ] 一字涨停买不到
- [ ] 跌停卖不掉
- [ ] gap stop
- [ ] repeated signal
- [ ] max positions

# OHLC

- [ ] 同日止盈+止损 → 止损优先
- [ ] executionAmbiguity=true
- [ ] 不依赖分钟线

# Bias

- [ ] static_current mode
- [ ] STATIC_SURVIVORSHIP_WARNING
- [ ] pit mode
- [ ] future data
- [ ] ST/退市数据不完整 warning

# Result

- [ ] eligibleSignals
- [ ] filledSignals
- [ ] fillRate
- [ ] totalReturn
- [ ] maxDrawdown
- [ ] benchmark
- [ ] excessReturn
- [ ] warnings
