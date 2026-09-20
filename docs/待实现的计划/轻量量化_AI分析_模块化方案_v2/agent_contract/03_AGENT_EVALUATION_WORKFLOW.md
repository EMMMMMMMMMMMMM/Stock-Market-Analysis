# Agent Evaluation Workflow

# INPUT

```text
snapshotId
```

# STEPS

```text
1 Load immutable Snapshot
2 Validate basePrice/basePriceType
3 Determine available trading horizons
4 Calculate Return
5 Calculate MFE/MAE
6 Calculate benchmark excess
7 Write Outcome
8 Update pending/partial/complete
9 If history query requested, query Historical Feature Pool
10 Strict → R1 → R2 → R3 → R4
```

# IF / THEN

```text
IF horizon not reached
THEN field=null, status=partial

IF feature sample <10 at R4
THEN no statistical conclusion

IF membershipMode=static_current
THEN include STATIC_SURVIVORSHIP_WARNING
```

# FORBIDDEN

```text
Do not rewrite Snapshot.
Do not use future samples in live as-of mode.
Do not call Forward Return "strategy P&L".
```
