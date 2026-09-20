# v2.2 审查修订记录

本版根据 `99_审查意见与待明确事项.md` 收敛。

## 硬修正

- 盘中量比改为同分钟成交进度基线；线性仅 fallback。
- 日线回测删除“历史分钟线决定同日止盈止损先后”假设。
- 同日止盈止损统一保守：止损优先。
- PIT 历史板块成分从 V1 硬要求改为 `pit|static_current` 双模式。
- 静态模式强制 `STATIC_SURVIVORSHIP_WARNING`。
- 下层明确为 Research Sandbox，禁止污染生产 B/S。

## 新增地基

- SQLite 持久化和生命周期。
- LLM 后端代理、Prompt、SSE、Token 与失败降级。
- UI Tab 拆分和三态。
- 产业链静态字典冷启动。
- News Provider Adapter / Store。
- 历史轻量 Feature Pool，避免点击样本过少和全市场暴力预刷。

## 实施顺序

改为：

```text
0 Quant + Snapshot
1 Outcome
2 UI
3 产业链/新闻/LLM
4 Research Backtest Sandbox
```
