# 下层：Research Sandbox 与生产 B/S 体系隔离

> 一句话：新轻量回测是研究工具，只验证新 Context/Signal，不替代现有周K B/S 生产体系。

# 1. 定位

```text
Production:
现有周K B/S + sellProtocol + 既有组合回测

Research Sandbox:
轻量 Quant Signal → 独立 Entry/Exit → 独立 P&L
```

# 2. 允许复用

只读复用：

```text
行情数据适配器
交易日历
通用复权函数
纯函数型统计工具
```

# 3. 禁止

Sandbox 禁止：

```text
修改生产 B/S 公式
修改 sellProtocol
修改生产配置默认值
写入生产持仓/交易状态
覆盖生产回测结果
```

# 4. 目录边界

建议：

```text
server/research/quantSandbox/
server/data/quant/
```

不要把实验规则塞进生产 B/S 模块。

# 5. 未来结合

只有在独立验证完成后，才能提出：

```text
将某个 Quant 特征作为生产系统“可选输入”
```

也必须走独立设计/回测/审计。

不能直接把 Sandbox 策略升级为生产规则。

# 6. 输出标识

每个结果：

```text
engineType = research_quant_sandbox
productionCompatible = false
```

# 7. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] physical namespace separated
- [x] read-only reuse only
- [x] no B/S modification
- [x] no sellProtocol modification
- [x] no production state write
- [x] result clearly labeled research
