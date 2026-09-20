# BS 胜率计算审计二次修复方案

> 状态：已完成（2026-09-12，全部验收项通过，零漂移）  
> 创建日期：2026-09-12  
> 关联审计：`docs/已实现的计划/研究报告_BS胜率计算审计.md`
> 权威算法文档：`docs/BS信号计算逻辑.md`

## 一、背景与目标

2026-09-11 已完成第一轮 B/S 胜率计算审计及 ISO 自然周修复，形成 371 笔研究基线和 L3 账户层 166 笔新总账。复核当前实现后，仍发现以下未完全收口的问题：

1. 后端共享周键和前端周 K 聚合混用了本地时区与 UTC 日期方法，当前上海时区结果正确，但跨时区运行可能产生不同周键；
2. 五口径回归测试复制了生产统计逻辑，没有直接测试 `metrics.mjs` 中的真实函数；
3. 通用报告与控制台没有完整展示五种统计口径；
4. `docs/BS信号计算逻辑.md` 中 `normalizedActual`、`dollarPnl` 数字和单位写错；
5. L3 `mainOnly` 被误称为未经账户筛选的“B 信号本身胜率”；
6. “结论全部维持”等表述覆盖了 3H 初筛翻转和 ETF 证据降级，不符合三层结论分开表达的规范。

本轮目标：消除跨设备周键风险，使五口径统计由同一生产函数计算、测试和展示，修正文档数字及口径命名，并重新验证权威总账无漂移。

### 1.1 明确不做

- 不修改 B/S 信号公式；
- 不调整 MACD、MA40、ATR 分级、N=8、T 参数或 `w=0.5`；
- 不重新搜索已关闭的七类条件维度；
- 不把 S 协议并入 15 年 B 侧账户统计；
- 不扩池、不抓取新数据；
- 不因文档勘误自行改变任何生产规则；
- 不重构与本任务无关的超长存量文件。

## 二、当前可信锚点

修复前以 `backtest/output_portfolio/final_production_audit.json` 的 L3 落盘结果为核对锚点：

| 口径 | 全期笔数 | 全期胜率 | 全期均值/期望 | 全期 PF |
|---|---:|---:|---:|---:|
| `mainOnly` | 166 | 48.19% | +9.35% | 3.31 |
| `mainPlusTActual` | 166 | 58.43% | +8.38% | 3.46 |
| `theoryCombo` | 166 | 60.84% | +10.87% | 3.58 |
| `normalizedActual` | 166 | 58.43% | +12.23% | 3.48 |
| `dollarPnl` | 166 | 58.43% | 平均 +15,267.96 元 | 2.47 |

其中：

- `mainOnly` 是该账户层已成交交易的主仓收益，不含 T；
- `mainPlusTActual` 是主仓加实际执行 T 后，按标准资金单位归一化的收益；
- `theoryCombo` 是主仓分级加全部计划 T 的理论结构收益；
- `normalizedActual` 是实际盈亏除以该笔实际投入资金；
- `dollarPnl` 是人民币盈亏，均值单位为元，不能显示为百分比。

修复 UTC 周键后，当前上海时区下的交易和统计预计零漂移。若实际重跑发生变化，必须停止沿用本节数字并重新裁定相关结论。

## 三、问题与修复设计

### 3.1 P1：ISO 周键依赖本机时区

涉及文件：

- `backtest/weekKey.mjs`
- `app/src/core/types.ts`

当前后端实现使用 `new Date(dateStr)` 创建 UTC 日期，却用 `getDay()`读取本地星期，再用 `setUTCDate()` 修改 UTC 日期。前端 `aggregateKLine()` 同样混用了本地日期方法。上海时区下测试通过，但在 UTC 负时区可能把同一个周一映射到错误的上一周。

后端统一规则：

```js
export function isoWeekKey(dateStr) {
  const dt = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`);
  const day = (dt.getUTCDay() + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - day);
  return dt.toISOString().slice(0, 10);
}
```

前端周周期分支统一使用：

```ts
const day = (dt.getUTCDay() + 6) % 7;
dt.setUTCDate(dt.getUTCDate() - day);
```

自然周边界只能由 UTC 方法计算，不得在回测周键中重新出现 `prevDow`、`dow < prevDow` 或本地 `getDay()` 回绕判断。

### 3.2 P1：五口径测试没有覆盖生产函数

涉及文件：

- `backtest/portfolio/metrics.mjs`
- `backtest/verify_week_iso.mjs`

当前测试文件复制了 `stat()`、`tradeSegBy()` 和 `computeAllCalibers()`，因此只能证明测试副本正确，不能防止生产实现漂移。

修复要求：

1. 从 `metrics.mjs` 导出真实的 `computeAllCalibers(closed)`；
2. `verify_week_iso.mjs` 直接导入并调用生产函数；
3. 删除测试文件内重复的统计实现；
4. 测试使用不同 `tier`、不同 `capital`，确保不同归一化方式能产生不同 PF；
5. 对浮点结果使用容差断言；
6. 五种口径的样本数必须与合法 `closed` 交易数一致，字段异常不得静默少算。

建议测试数据：

```js
const closed = [
  { netReturn: 0.05, pnl: -10, comboReturn: 0.02, capital: 100, tier: 'A' },
  { netReturn: -0.03, pnl: 14, comboReturn: -0.01, capital: 140, tier: 'B' },
  { netReturn: -0.02, pnl: 20, comboReturn: 0.04, capital: 20, tier: 'C' },
];
```

预期 PF：

| 口径 | 收益数组 | 预期 PF |
|---|---|---:|
| `mainOnly` | `[0.05, -0.03, -0.02]` | 1.00 |
| `mainPlusTActual` | `[-0.10, 0.07, 0.40]` | 4.70 |
| `theoryCombo` | `[0.02, -0.01, 0.04]` | 6.00 |
| `normalizedActual` | `[-0.10, 0.10, 1.00]` | 11.00 |
| `dollarPnl` | `[-10, 14, 20]` | 3.40 |

“收益同号所以 PF 相同”的旧测试说明必须删除。同号只保证胜负数量一致，不保证盈亏金额比例一致。

### 3.3 P2：通用报告没有完整输出五口径

涉及文件：

- `backtest/portfolio/metrics.mjs`
- `backtest/portfolio/run_final_production_audit.mjs`

`buildReport()` 当前在 IS/OOS/全周期中只输出：

- `mainOnly`
- `mainPlusTActual`
- `theoryCombo`

必须补充：

- `normalizedActual`
- `dollarPnl`

收益率类口径与人民币口径必须使用不同格式化函数：

```js
const fmtReturn = (seg) => seg?.n
  ? `${seg.n}笔 胜率${pct(seg.wr, 0)} 期望${pct(seg.mean)} PF${num(seg.pf)}`
  : '0笔';

const fmtDollar = (seg) => seg?.n
  ? `${seg.n}笔 胜率${pct(seg.wr, 0)} 平均盈亏${num(seg.mean)}元 PF${num(seg.pf)}`
  : '0笔';
```

最终审计脚本控制台也必须打印五种口径，使 JSON、控制台和文档能够逐项核对。

按股票、年份、等级和退出原因输出的切片若宣称“五口径”，也必须复用同一生产统计函数，禁止再次复制提取公式。若切片只保留部分口径，需在字段名或说明中明确，不得称为五口径切片。

### 3.4 P1：权威文档数字和单位错误

涉及文件：

- `docs/BS信号计算逻辑.md`
- `docs/已实现的计划/研究报告_BS胜率计算审计.md`
- `PROJECT_MEMORY.md` 中相关权威摘要

`docs/BS信号计算逻辑.md` 当前将 `normalizedActual` 和 `dollarPnl` 错写为 `mainPlusTActual` 的 +8.38%/PF3.46。

必须直接从重跑后的 `final_production_audit.json` 读取并更新：

- 五种口径的全期、IS、OOS；
- 每段的 `n/wr/mean/pf`；
- `dollarPnl.mean` 使用人民币单位；
- 不得把一个口径的数字复制给另一个口径。

文档同步后，应增加一张机读 JSON 到文档字段的核对表，避免仅用文字声明“三方一致”。

### 3.5 P1：`mainOnly` 的名称混淆

L3 `mainOnly` 的 166 笔已经经过 MA40、N=8、同股不重叠、账户资金和已平仓条件筛选，因此不能称为未经筛选的“B 信号本身胜率”。

统一命名：

```text
L3 账户筛选后已成交交易的主仓胜率
```

三个分母必须明确区分：

| 分母 | 含义 | 禁止混称 |
|---|---|---|
| 446 个候选 B 事件 | MA40 等账户门控前的候选事件 | 不能称为 166 笔 L3 交易 |
| 371 笔研究基线 | V4.1 研究口径已平仓主仓交易 | 不能称为全部候选事件 |
| 166 笔 L3 已平仓交易 | 经 MA40、N=8 等账户规则筛选后的成交交易 | 不能称为原始 B 信号总体 |

推荐统一回答：

- 问“最接近实盘的账户交易胜率”：引用 L3 `mainPlusTActual`；
- 问“L3 主仓自身胜率”：引用 L3 `mainOnly`；
- 问“V4.1 研究池主仓统计”：引用 371 笔研究基线；
- 问“候选 B 事件数量”：引用 446 个候选事件；
- 不再使用无分母定义的“B 信号本身胜率”。

### 3.6 P2：结论表述过满

当前“结论全部维持”会掩盖以下已发生的变化：

- 3H 从 `0/32` 翻转为 `19/32` 初筛通过；
- 3H 的机制解释和中间裁定已改记；
- ETF 载体证据强度下降；
- 最终不采纳决定和生产规则没有变化。

统一改为：

```text
生产规则与最终采纳决策维持不变；3H 初筛结果已翻转并改记为“初筛通过但噪声级不采纳”，ETF 载体证据强度降级。
```

所有相关报告必须分别表达：

1. 原始计算或锚点是否复现；
2. 初筛是否通过；
3. 最终是否采纳进生产。

### 3.7 周聚合共享范围说明

仓库允许针对不同字段结构保留各自的聚合循环，例如只聚合收盘价的 TR 校验脚本，但周边界必须共用 `isoWeekKey()`。

文档应写为：

```text
全项目只保留一套自然周边界判定函数 isoWeekKey；不同数据结构可保留各自聚合过程，但不得自行计算星期或周边界。
```

不得写成“全项目只有一套周 K 聚合循环”。

## 四、数据流与分层隔离

```text
日 K 日期
  → UTC isoWeekKey
  → 周 K 聚合 / weekOf / weekEnd
  → 既有 B 信号与账户引擎
  → closed 交易
  → computeAllCalibers 唯一统计入口
  → JSON / 控制台 / 研究报告 / 权威文档
```

隔离要求：

- 周键修复只处理时间边界，不改指标或信号公式；
- 五口径修复位于统计与报告层，不回流信号层；
- 文档勘误不构成新算法证据；
- S 协议继续单列短窗证据。

## 五、实施 Checklist

### 阶段 A：UTC 周键

- [x] 将 `backtest/weekKey.mjs` 改为纯 UTC 日期计算；
- [x] 将 `app/src/core/types.ts` 周聚合改为纯 UTC 日期计算；
- [x] 搜索并清理回测中的本地周边界算法（`isoWeekKey`/`toWeekly` 已无 `getDay/setDate` 本地方法残留；`run_p6_correlation.mjs` 的 `addDays` 系日期偏移用途非周边界判定，超出本方案范围不动）；
- [x] 保证定制聚合循环只复用 `isoWeekKey()`；
- [x] 补上海、UTC、美西时区一致性测试；
- [x] 人工检查：确认周 K 输出仍保留既有首个交易日日期语义，不擅自改为不存在交易的周一日期（`toWeekly` 以 `cur = {...b}` 保留周内首根日期）。

### 阶段 B：五口径唯一统计入口

- [x] 导出生产 `computeAllCalibers()`；
- [x] 删除测试文件中的统计副本；
- [x] 测试直接调用生产函数；
- [x] 使用不同 tier/capital 构造测试；
- [x] 分别断言五种口径的 `n/wr/mean/pf`；
- [x] 非法 tier、capital 或收益字段不得静默减少样本；
- [x] 切片统计复用生产统计入口或明确标注其口径范围（`groupStats` 直接调用 `computeAllCalibers`）。

### 阶段 C：报告输出

- [x] `buildReport()` 补齐 `normalizedActual`；
- [x] `buildReport()` 补齐 `dollarPnl`；
- [x] 人民币均值使用“元”，不套百分比格式（`fmtDollar` 与 `fmtReturn` 分离）；
- [x] 最终审计控制台打印五种口径；
- [x] JSON、控制台和报告字段名保持一致。

### 阶段 D：文档同步

- [x] 修正 `docs/BS信号计算逻辑.md` 五口径数字；
- [x] 修正 `mainOnly` 的名称和分母解释；
- [x] 区分 446、371、166 三种样本数量；
- [x] 将“结论全部维持”改为分层结论；
- [x] 同步 `docs/已实现的计划/研究报告_BS胜率计算审计.md`（§九）；
- [x] 若形成新的生产状态或硬约束，再同步 `PROJECT_MEMORY.md`（ISO 周键纯 UTC + 五口径唯一入口两条硬约束已追加）；
- [x] 在本文件末尾追加实施与验收记录，不另开实施台账。

### 阶段 E：重跑与验收

- [x] 运行后端 ISO 周键和五口径测试（28/28 通过）；
- [x] 运行前端周 K 聚合定向测试（11/11 通过）；
- [x] 重跑 V4.1 研究基线（`run_baseline.mjs`，模式 A 371 笔对齐）；
- [x] 重跑 L0～L3 最终总账（`run_final_production_audit.mjs`）；
- [x] 比较修复前后交易、收益和 PF（结构化 diff：仅时间戳、schema 新增五口径块、浮点尾差）；
- [x] 若关键数字变化，暂停“结论维持”声明并扩大全量重跑（未触发——零漂移）；
- [x] 完成 JSON、控制台、文档三方逐字段核对（L3 五口径 166 笔/48.19%/58.43%/60.84%/58.43%/58.43% 等逐位一致）；
- [x] 执行 Git 状态、差异统计和空白错误检查（`git diff --check` 无错误）。

## 六、测试设计

### 6.1 后端周键测试

- 普通周五到下周一分开；
- 国庆长假跨自然周分开；
- 春节长假跨自然周分开；
- 跨年但属于同一 ISO 周时合并；
- 周内缺少交易日仍合并；
- 停牌一周及跨多周恢复不误合；
- OHLCV 聚合正确；
- `weekOf/weekEnd` 与周 K 逐根对应；
- 上海、UTC、美西时区得到相同周键。

建议命令：

```powershell
node --test backtest/verify_week_iso.mjs
```

### 6.2 前端周 K 测试

- 周一到周五合并；
- 周五到下周一分开；
- 长假跨周分开；
- 跨年同 ISO 周合并；
- OHLCV 正确；
- 与后端周键样例逐项一致。

定向运行新增或对应的 Vitest 文件：

```powershell
npx vitest run app/src/core/__tests__/types.test.ts
```

若仓库当前不存在该文件，则新建同层测试文件；代码与测试注释均使用简体中文。

### 6.3 五口径测试

- 直接调用生产 `computeAllCalibers()`；
- 主仓盈利可被实际 T 翻为亏损；
- 主仓亏损可被实际 T 翻为盈利；
- `theoryCombo`、`normalizedActual`、`dollarPnl` PF 各自同源且数值可区分；
- 五种口径样本数等于合法输入交易数；
- 空数组返回统一空统计；
- 非法字段产生明确失败，不得无提示过滤。

## 七、重跑与差异归因

先运行：

```powershell
node backtest/portfolio/run_baseline.mjs
node backtest/portfolio/run_final_production_audit.mjs
```

必须比较：

- 周 K 数量；
- B 候选数；
- V4.1 已平仓交易数；
- L0～L3 已平仓、浮动和拒绝数；
- 五口径的全期、IS、OOS `n/wr/mean/pf`；
- L3 账户年化、回撤和 Calmar；
- 交易日期、退出日期和 T 执行轮次。

若 UTC 修复在上海环境下零漂移，在实施记录中明确写：

```text
UTC 修复前后权威交易、收益及 PF 零漂移，仅消除跨时区运行风险。
```

若任一权威锚点变化，则必须：

1. 停止继续引用旧权威数字；
2. 定位是时区修复、统计口径还是数据变化造成；
3. 按 `docs/已实现的计划/研究报告_BS胜率计算审计.md` 第五节重跑所有受影响研究；
4. 重新区分原始计算、初筛和最终采纳结论；
5. 同步权威文档、研究报告、JSON 和项目记忆。

## 八、验收准则

以下条件必须全部满足，才能将状态改为“已完成”：

1. `isoWeekKey()` 完全使用 UTC 日期方法；
2. 相同日期在上海、UTC、美西时区的周键一致；
3. 前端与后端自然周边界一致；
4. 回测中不存在 `prevDow` 或星期回绕周边界；
5. 五口径测试直接调用生产统计函数；
6. 五种口径均在 JSON、控制台和报告中完整输出；
7. `dollarPnl.mean` 使用人民币单位；
8. 五种口径的 `n/wr/mean/pf` 与落盘 JSON 一致；
9. 446 个候选事件、371 笔研究基线、166 笔 L3 已平仓交易不再混称；
10. L3 `mainOnly` 不再称为未经筛选的 B 信号总体胜率；
11. 3H 初筛翻转、ETF 证据降级和最终不采纳决定分层表达；
12. 后端与前端定向测试全部通过；
13. 若权威数字变化，所有受影响研究已完成重跑和重新裁定；
14. `git diff --check` 无错误；
15. 交付时以 `git status --short` 和 `git diff --stat` 实报修改范围。

## 九、评审要点与待决策项

动工前确认：

1. 是否同意将“B 信号本身胜率”从正式表述中删除，改为带分母的三种明确口径；
2. `computeAllCalibers()` 遇到非法交易字段时，是直接抛错，还是返回带异常明细的统计结果；推荐在权威回测中直接抛错，避免静默少算；
3. 定制周聚合脚本是否保留自己的字段聚合循环；推荐保留，但周边界只允许调用共享 `isoWeekKey()`；
4. UTC 修复零漂移时是否只重跑基线与最终总账；推荐先做最小权威重跑，只有锚点变化时才扩大到全部研究；
5. 是否将本方案批准为实施台账；批准后所有实施进度和验收证据追加在下方，不另建文件。

## 十、实施与验收记录（2026-09-12）

### 10.1 实际修改文件

| 文件 | 改动 |
|---|---|
| `backtest/weekKey.mjs` | `isoWeekKey` 改纯 UTC（`T00:00:00Z` 解析 + `getUTCDay/setUTCDate`），注释同步 |
| `app/src/core/types.ts` | `aggregateKLine` 周分支同规则改纯 UTC，消除前端本地时区依赖 |
| `backtest/portfolio/metrics.mjs` | 导出 `computeAllCalibers()`（五口径唯一统计入口，非法字段抛错）；`computeMetrics` 增 `calibers` 五口径分段块；`buildReport` 补齐五口径 IS/OOS/全周期输出，`fmtReturn`/`fmtDollar` 分离 |
| `backtest/verify_week_iso.mjs` | 删除统计副本，直接 import 生产 `computeAllCalibers`；新增跨时区三档（上海/UTC/美西）子进程一致性测试；五口径测试补不同 tier/capital 用例 |
| `backtest/portfolio/run_final_production_audit.mjs` | 控制台五口径逐行打印；`groupStats` 切片统计复用 `computeAllCalibers`；JSON 落盘五口径 |
| `app/src/core/__tests__/types.test.ts` | 新增：前端周 K 聚合定向单测（11 例，含跨年同 ISO 周合并、纯 UTC 实现与后端周键样例对齐）；上海/UTC/美西三档跨时区测试由 `backtest/verify_week_iso.mjs` 覆盖 |
| `backtest/output_portfolio/baseline_v41.json` | `run_baseline.mjs` 重跑落盘（权威锚点零漂移，P0 基线 10374.44/7937.40 不变） |
| `backtest/output_portfolio/final_production_audit.json` | 重跑落盘（新增五口径 `calibers` 块，既有数字零漂移） |
| `docs/BS信号计算逻辑.md` | 五口径表修正 `normalizedActual`/`dollarPnl` 数字；新增三重分母区分表；「B 信号本身胜率」改为「L3 账户筛选后已成交交易的主仓胜率」 |
| `docs/已实现的计划/研究报告_BS胜率计算审计.md` | 新增 §九 二次修复实施与验收记录；「结论全部维持」改分层结论 |
| `PROJECT_MEMORY.md` | 硬约束节追加「ISO 周键纯 UTC」与「五口径统计唯一入口」两条 |
| `docs/已实现的计划/设计方案_BS胜率计算审计二次修复.md` | 本文件：checklist 全勾选 + 本节实施记录 |

### 10.2 测试命令与结果

```powershell
node --test backtest/verify_week_iso.mjs
# 28 tests / 28 pass / 0 fail（含上海/UTC/美西三档跨时区子进程一致性）

npx vitest run src/core/__tests__/types.test.ts   # cwd: app/
# Test Files 1 passed (1) / Tests 11 passed (11)

node backtest/portfolio/run_baseline.mjs          # 模式 A 对齐验收：371 笔
node backtest/portfolio/run_final_production_audit.mjs
```

### 10.3 重跑差异（零漂移声明）

UTC 修复前后权威交易、收益及 PF 零漂移，仅消除跨时区运行风险。

结构化 JSON diff 逐字段核对：修复前后 `final_production_audit.json` 的核心数值零漂移；文件差异包括 `meta.generatedAt` 时间戳、切片统计新增 `normalizedActual`/`dollarPnl` 两种口径、切片字段 `winRate` 统一更名为 `wr`，以及个别小于 `1e-12` 的浮点尾差。顶层 `metrics.calibers` 在首次修复时已存在，本轮未重复新增；`baseline_v41.json` 主要增加通用报告中的 `normalizedActual`/`dollarPnl` 展示字段及更新时间戳。L0～L3 交易数、净值、PF、账户年化/回撤/Calmar 全部不变；V4.1 模式 A 对齐验收 371 笔复现；P0 基线 10374.44 / 7937.40 不变。连续两次重跑除时间戳外核心数值一致，判定脚本确定性成立。

### 10.4 三方一致性核对（JSON ↔ 控制台 ↔ 文档）

L3 层五口径（全期/IS/OOS）逐位核对一致：

| 口径 | 全期 | IS | OOS |
|---|---|---|---|
| mainOnly | 166 笔 48.19% +9.35% PF3.31 | 54 笔 24.07% | 112 笔 59.82% |
| mainPlusTActual | 166 笔 58.43% +8.38% PF3.46 | 54 笔 44.44% | 112 笔 65.18% |
| theoryCombo | 166 笔 60.84% +10.87% PF3.58 | 54 笔 44.44% | 112 笔 68.75% |
| normalizedActual | 166 笔 58.43% +12.23% PF3.48 | 54 笔 44.44% | 112 笔 65.18% |
| dollarPnl | 166 笔 58.43% 平均 +15,267.96 元 PF2.47 | 54 笔 44.44% 平均 −3,180.69 元 | 112 笔 65.18% 平均 +24,162.85 元 |

三个分母数量已区分引用：446（候选事件）/ 371（研究基线）/ 166（L3 已平仓）；`mainOnly` 全文不再称「B 信号本身胜率」。

### 10.5 分层结论（禁止概括为“全部维持”）

1. **原始计算/锚点复现**：全部权威锚点零漂移（§10.3）；
2. **初筛/采纳分层**：本轮为工程口径修复，不改变任何初筛结果或采纳决策；3H「初筛翻转但噪声级不采纳」、ETF 载体证据强度降级的既有分层结论（§8.6~§8.7）继续有效；
3. **最终采纳决策**：生产规则与最终采纳决策维持不变，无规则进生产。

### 10.6 遗留观察项（非本次范围）

- `run_p6_correlation.mjs` 的 `addDays` 使用本地时区日期偏移（用途为事件窗平移非周边界判定），跨时区运行存在潜在 1 天偏移风险，后续涉及该脚本改动时一并修正；
- 五口径中 `mainPlusTActual` 与 `normalizedActual` 的分母差异依赖 `tWeight` 配置，跨层对比时须注明所在层（L3 为 w=0.5）。

### 10.7 最终 Git 状态（2026-09-12 交付时实查）

```text
git status --short：10 个已跟踪文件改动 + 2 个新增未跟踪（合计 12 个）
 M PROJECT_MEMORY.md                        (+1 行)
 M app/src/core/types.ts                    (8 行变更)
 M backtest/output_portfolio/baseline_v41.json
 M backtest/output_portfolio/final_production_audit.json   (546 行变更，主为新增五口径块)
 M backtest/portfolio/metrics.mjs           (53 行变更)
 M backtest/portfolio/run_final_production_audit.mjs       (40 行变更)
 M backtest/verify_week_iso.mjs             (193 行变更)
 M backtest/weekKey.mjs                     (6 行变更)
 M docs/BS信号计算逻辑.md                    (28 行变更)
 M docs/已实现的计划/研究报告_BS胜率计算审计.md            (41 行变更)
?? app/src/core/__tests__/types.test.ts     (新增，11 例)
?? docs/已实现的计划/设计方案_BS胜率计算审计二次修复.md    (新增，即本文件)
git diff --stat 汇总：10 files changed, 671 insertions(+), 261 deletions(-)
git diff --check：无空白错误
```
