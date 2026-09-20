# Agent Master Contract v2.2

> 最高目标：Agent 不替项目“做主”，只按已有事实、规则和当前任务执行。

# 1. Source of Truth

若仓库中存在，优先级：

```text
1. AGENTS.md / 项目硬约束
2. 已证伪红线与核心算法台账
3. 本方案 01/02/03 共享规范
4. 当前任务模块
5. 当前模块 Checklist
6. Agent Workflow
7. 示例
```

冲突无法消解：

```text
STOP
RULE_CONFLICT
```

# 2. AI/LLM 边界

Agent/LLM 不得生成 Quant 真值。

禁止补猜：

```text
价格
成交额
RS
Stage
Role
产业链
新闻分数
Outcome
P&L
```

# 3. 外部依赖

产业链/新闻/LLM 不可用时：

```text
核心 Quant / Snapshot / Outcome 继续
status=partial
warning 写明
```

# 4. 历史

`historical_explain`：

```text
只读 dataAsOf 及以前
```

`historical_review` 才能读 Outcome。

# 5. 生产 B/S

任何 Sandbox 任务：

```text
DO NOT modify production B/S / sellProtocol
```

# 6. 输出

每次：

```text
status
data
warnings
errors
dataQuality
schemaVersion
ruleVersion
```

# 7. 自检

- [ ] 只加载当前任务需要文件
- [ ] 未使用未来数据
- [ ] 未补造外部数据
- [ ] 未把 null 当 0
- [ ] 未修改冻结 Snapshot
- [ ] Sandbox 未越界生产 B/S

# 8. 未验证依赖

遇到 `03_共享_待项目验证与不可猜测项.md` 中的内容：先检查真实仓库；仍无法确认则停止该子步骤，不得猜测。
