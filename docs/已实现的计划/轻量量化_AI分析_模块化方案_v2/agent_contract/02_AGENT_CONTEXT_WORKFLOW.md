# Agent Context Workflow

# INPUT

```text
AIAnalysisRequest
```

# STEPS

```text
1 Validate targetId
2 Resolve tradeDate/dataAsOf/session
3 Resolve parent primarySector
4 Compute Quant by rule
5 Resolve sector relation if needed
6 Resolve industry chain if data source available
7 Match news if NewsStore available
8 Build keywords
9 Build questions with requires
10 Build Context
11 Save Snapshot
12 Optionally call LLM through dedicated Explain API
```

# IF / THEN

```text
IF parentContext.sectorCode exists
THEN use it as primarySector
DO NOT replace it

IF chain dictionary missing
THEN industryChain=unsupported
continue

IF NewsStore missing
THEN relatedNews=[]
continue

IF LLM fails
THEN keep Quant result
warning=LLM_*
```

# FORBIDDEN

```text
Do not let LLM calculate RS/Stage.
Do not create fake chain/news.
Do not use future Outcome in historical_explain.
```

# ACCEPTANCE

必须输出：

```text
contextId
snapshotId
dataAsOf
core metrics
dataQuality
warnings
```
