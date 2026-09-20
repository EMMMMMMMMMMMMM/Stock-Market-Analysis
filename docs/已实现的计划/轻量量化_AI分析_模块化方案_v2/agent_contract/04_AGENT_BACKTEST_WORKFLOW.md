# Agent Backtest Workflow

# PRECONDITION

```text
engineType = research_quant_sandbox
```

# STEPS

```text
1 Load Strategy Version
2 Load historical data with declared membershipMode
3 Generate eligible signals using only as-of data
4 Apply deterministic candidate ranking
5 Simulate entry
6 Update positions daily
7 Apply exit
8 Apply cost/slippage
9 Write trades
10 Update portfolio NAV
11 Calculate metrics/benchmark
12 Emit warnings
```

# EXECUTION RULES

```text
close-based signal → earliest entry T+1

limit-up no liquidity → not_filled

limit-down cannot sell → keep position

daily bar hits stop + take profit
→ stop loss first
→ executionAmbiguity=true
```

# FORBIDDEN

```text
Do not use minute-data branch in V1.
Do not modify production B/S.
Do not hide static membership bias.
Do not assume theoretical fill when not tradable.
```
