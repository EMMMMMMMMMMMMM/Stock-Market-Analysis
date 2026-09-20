# Agent Output Schemas

# Context

```json
{
  "status": "ok|partial|error",
  "contextId": "...",
  "snapshotId": "...",
  "target": {},
  "dataAsOf": "...",
  "data": {},
  "warnings": [],
  "errors": [],
  "dataQuality": {},
  "schemaVersion": "...",
  "ruleVersion": "..."
}
```

# Evaluation

```json
{
  "status": "pending|partial|complete|invalid",
  "snapshotId": "...",
  "outcomeId": "...",
  "outcome": {},
  "historicalStats": null,
  "warnings": [],
  "evaluationVersion": "..."
}
```

# Backtest

```json
{
  "status": "ok|partial|error",
  "engineType": "research_quant_sandbox",
  "backtestId": "...",
  "strategyId": "...",
  "strategyVersion": "...",
  "membershipMode": "pit|static_current",
  "metrics": {},
  "warnings": [],
  "productionCompatible": false
}
```
