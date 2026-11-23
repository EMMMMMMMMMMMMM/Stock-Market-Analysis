# 设计方案 · A股全市场新闻与板块轮动节奏及分批买入研究（v9 分批与出场改进方案）

> 状态：独立离线研究（isAdoptedInProduction: false） · 责任模块：backtest/ · 依赖基准：run_20261119_v8 冻结输入
> 创建时间：2026-11-23 · 适用范围：板块轮动 ETF 短线分批建仓与出场风控研究

---

## 一、背景与问题诊断

在 v8 轮动研究主实验中，分批策略采用“左侧回踩”（PYRAMID_PULLBACK：底仓 T+1 回踩开盘成本且不破止损则加仓）。实测结果表明：
1. **左侧回踩接飞刀**：在下跌波段中，回踩往往演化为破位下杀，加仓导致亏损放大，样本外 OOS 亏损达 −13.15%；
2. **止损未来信息风险**：日线颗粒度下若当日冲高后回落，若当天即刻拔高止损线，会造成“开盘按保本线卖出”的时序倒灌（Lookahead Bias）；
3. **退出期限不对齐**：若加仓笔独立持满 5 日退出，改变了基准退出期限，引入了非对称时间暴露；
4. **收益分母与权益计算失真**：若混淆单主线预算（15万）与账户总本金（30万）作为分母，会导致跨版本收益率失真；若期末直接以现金减本金，会严重漏计未平仓持仓市值。

本方案针对上述缺陷，提出 **v9 顺势浮盈加仓（PROFIT_RIDE）与前日确认移动保本止损（TRAILING_STOP）** 机制，并建立端到端无漏洞的撮合与验收体系。

---

## 二、核心数学模型与规则定义

### 2.1 顺势浮盈加仓规则 (PROFIT_RIDE)
- **准入触发**：仅当 T+1 开盘前核定底仓昨日收盘价满足：
  $$Close_{T} \ge EntryPrice \times (1 + \theta_{profit}) \quad (\theta_{profit} = 1.5\%)$$
  且昨日收盘价未破信号日最高价：$Close_{T} > SigHigh$。
- **开盘买入**：T+1 开盘以 $Open_{T+1} \times (1 + slippage)$ 撮合第二笔，预算为 7.5 万元（30万档）或 7,500 元（3万档）。
- **左侧与逆势禁令**：若昨日收盘未产生浮盈或浮亏，严禁任何形式的补仓或加仓。

### 2.2 消除未来信息的移动保本止损 (TRAILING_STOP)
- **前日收盘确认**：T 日收盘后核对持仓截至当日收盘的历史最高价 $MaxHigh_T$。若 $MaxHigh_T \ge EntryPrice \times 1.02$，则核定次日生效止损线：
  $$NextDayStopPrice = \max(StopPrice, EntryPrice)$$
- **次日开盘生效**：T+1 日开盘时，$EffectiveStopPrice \leftarrow NextDayStopPrice$。
- **盘中撮合原则**：
  - 当日盘中产生的 $High_{T+1}$ 绝不倒灌改变当日的 $EffectiveStopPrice$；
  - 若 $Low_{T+1} \le EffectiveStopPrice$，触发平仓；若开盘跳空低开（$Open_{T+1} < EffectiveStopPrice$），成交价以开盘价为准：$ExitPrice = Open_{T+1} \times (1 - slippage)$；否则以 $EffectiveStopPrice \times (1 - slippage)$ 成交。

### 2.3 退出期限严格对齐机制
- **主实验基准组**：整仓严格沿用首笔 T+5 到期退出日（$PrimaryHeldDays \ge 5$ 时全平），退出原因标注为 `HOLD_T5_EXPIRY_SYNC`；
- **敏感性对照组**：加仓笔允许独立持满 5 日退出（$t.heldDays \ge 5$ 时平仓），退出原因标注为 `HOLD_T5_EXPIRY_INDEPENDENT`。

### 2.4 双口径收益率与权益保真公式
- **期末账户总权益**：
  $$Equity = Cash + \sum_{i} Shares_i \times ClosePx_i$$
- **总盈亏与已实现/未实现浮盈**：
  $$TotalPnl = RealizedPnl + UnrealizedPnl$$
  $$RealizedPnl = \sum_{order \in Closed} PnlYuan$$
  $$UnrealizedPnl = MarketValue_{open} - Cost_{open}$$
- **双口径收益率**：
  - 策略预算收益率（以单主线预算 150k/15k 为分母，与 v8 对齐）：
    $$Return_{strategy} = \frac{Pnl}{MainlineBudget} \times 100\%$$
  - 账户总资收益率（以初始本金 300k/30k 为分母）：
    $$Return_{account} = \frac{Pnl}{InitialCapital} \times 100\%$$

---

## 三、方案对照与实验矩阵设计

| 实验编号 | 方案名称 | 加仓逻辑 | 止损机制 | 退出期限 | 资金暴露 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| EXP1 | BASE_ONCE | 不加仓 (一次性) | 硬止损 1.5 ATR | T+5 到期 | 150k 单笔 |
| EXP2 | PULLBACK_SYNC | 回踩成本线加仓 | 硬止损 1.5 ATR | 沿用首笔 T+5 (主实验) | 75k + 75k |
| EXP3 | PULLBACK_IND | 回踩成本线加仓 | 硬止损 1.5 ATR | 独立持满 5 日 (敏感性) | 75k + 75k |
| EXP4 | PROFIT_RIDE_SYNC | 顺势浮盈 >=1.5% | 移动保本 (次日生效) | 沿用首笔 T+5 (主实验) | 75k + 75k |
| EXP5 | PROFIT_RIDE_IND | 顺势浮盈 >=1.5% | 移动保本 (次日生效) | 独立持满 5 日 (敏感性) | 75k + 75k |
| EXP6 | EQUAL_EXPOSURE | 等暴露对照组 | 移动保本 (次日生效) | 沿用首笔 T+5 | 严格等金额对齐 |

---

## 四、稳健性检验与小样本降级

1. **留一复核 (Leave-One-Out Robustness)**：
   - 逐个剔除 Top 1、Top 2、Top 3 最大盈利订单；
   - 若剔除 Top 3 后盈亏转负，策略标注为 `HIGH_CONCENTRATION_RISK`；
2. **小样本明确降级**：
   - 样本外订单数 $< 10$ 笔时，自动标记 `SAMPLE_SIZE_INSUFFICIENT`；
   - 胜率评估区间置信度降低，报告中如实披露。

---

## 五、验收清单与执行状态

- [x] 消除移动止损未来信息，实现前日确认次日生效及 3 大边界测试
- [x] 恢复主实验沿用首笔退出日，并设立独立持满 5 日敏感性对照
- [x] 规范化输出策略预算与账户全资双口径收益率
- [x] 修正期末持仓估值与权益计算，分离已实现与未实现浮盈
- [x] 补齐逐笔订单、逐日净值、验收门槛及冻结清单全套验收包
- [x] 保持生产边界：`isAdoptedInProduction: false`，周 K B/S 生产体系零影响
