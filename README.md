# StockRadar · 个人炒股终端（Stock-Market-Analysis）

本地运行的个人炒股看盘终端：预警监控、K 线买卖点信号、隔夜数据汇总、多账户资金与交易管理。

> 数据说明：**真实行情已于 2026-08-24 接入**（免费公开接口，详见下方「真实数据接入」），接口不可达时自动回退模拟数据。

## 真实数据接入（2026-08-24）

- **数据源**（均为免鉴权公开接口，浏览器直连，无 CORS 问题，实测可用）：
  - 日 K（前复权）：腾讯 `web.ifzq.gtimg.cn/appstock/app/fqkline/get`，约 320 根日 K；周/月/年由前端沿用既有 `aggregateKLine` 聚合
  - 当日分时：腾讯 `web.ifzq.gtimg.cn/appstock/app/minute/query`（分钟价 + 累计量/额，均价线 = 累计额/累计量，昨收取 `qt[sym][4]`）
  - 批量实时行情：东方财富 `push2.eastmoney.com/api/qt/ulist.np/get`（现价/涨跌幅/量比/换手率）
  - 注：东财历史 K 线域名 `push2his` 在本机网络不可达，故日 K/分时改用腾讯源
- **接入范围**：
  - 个股中心 `/stock`：列表行情 30s 轮询刷新；行展开分时为真实数据，标签区分「实时分时/模拟分时」
  - 个股详情 `/stock/:code`：真实日 K + 真实分时 tab + 头部实时价；压力/支撑线、技术指标、金叉信号基于真实日 K 计算
  - 资金流向、消息面、产业链仍为模拟（页面已标注）
- **实现**：`app/src/api/market.ts` 统一封装（`fetchQuotes` / `fetchDailyKLine` / `fetchIntraday`），失败静默回退 mock，UI 用标签提示当前数据源
- 其余修复：K 线图关闭 G2 自动图例（此前会渲染出 `buy`、`triangle-down` 等无意义英文图例；B/S 三角标注本身保留）

## 功能说明（P0 已交付）

| 板块 | 路由 | 功能 |
|------|------|------|
| 今日看板 | `/` | 隔夜外盘行情 / 汇率大宗商品 / 昨日 A 股回顾 / 隔夜要闻（利多利空）/ 财经日历 / 涨停梯队 |
| 个股中心 | `/stock` | 自选股分组管理、动态添加（仅输代码自动识别名称）、行情速览 |
| 个股详情 | `/stock/:code` | K 线蜡烛图（日/周/月/年切换）+ B/S 信号标注、MACD/KDJ/RSI/布林/均线指标解读、板块上下游产业链、个股消息面、快捷设预警 |
| 预警中心 | `/alerts` | 11 种条件规则（价格/涨跌幅/金叉死叉/MACD/KDJ/RSI/量比/开板）、启停与删除、触发记录时间线、通知弹窗 |
| 账户交易 | `/account` | 多账户资金管理、买卖记录录入、税费自动计算（印花税/佣金/过户费）、持仓汇总与浮动盈亏（Tabs 分页） |

所有自选股、预警规则、账户与交易数据均通过 localStorage 本地持久化。

## 技术栈

- **前端框架**：React 18 + TypeScript + Vite
- **UI 组件**：Ant Design 5（深色主题 `darkAlgorithm` + 终端风令牌）
- **图表**：AntV G2 5.x（box mark + 自定义 candle shape 实现蜡烛图）
- **状态管理**：Zustand（persist 中间件持久化）
- **路由**：React Router 6
- **数据**：P0 阶段本地模拟生成（K 线随机游走 + 技术指标真实计算）

## 快速开始

```bash
# 克隆仓库
git clone https://github.com/EMMMMMMMMMMMMM/Stock-Market-Analysis.git
cd Stock-Market-Analysis

# 安装依赖并启动（Node 18+）
cd app
npm install
npm run dev        # 开发模式，默认 http://localhost:5173

# 检查与构建
npx tsc --noEmit   # 类型检查
npm run lint       # oxlint
npm run build      # 生产构建
```

## 项目结构

```
Stock-Market-Analysis/
├── app/                    # 前端应用（Vite + React + TS）
│   ├── src/
│   │   ├── pages/          # 四大板块页面（Dashboard/StockCenter/StockDetail/Alerts/Account）
│   │   ├── components/     # KLineChart 等组件
│   │   ├── stores/         # Zustand store（watchlist/alerts/account）
│   │   ├── mock/           # P0 模拟数据与指标计算
│   │   ├── layouts/        # 全局布局与导航
│   │   └── theme.ts        # AntD 深色主题配置
│   └── package.json
├── docs/                   # 功能全景调研、验收检查清单
├── prototype/              # 早期原型
└── data/                   # 数据文件（不入库）
```

## 开发约定

- 提交信息使用简体中文，格式：`类型: 简述`（如 `feat: 个股中心K线周期切换`）
- 代码注释、文档全部使用简体中文
- 每完成一项功能须勾选 `docs/验收检查清单.md` 对应条目，并以 `tsc --noEmit` + lint + 浏览器实测三重验收
- 数据文件、密钥、临时产物不入库，统一放入 `.gitignore` 管理的目录

## 当前已知问题（2026-08-24 复查后更新）

本轮已完成：K 线图与分时图的 tooltip 全中文化（开盘/收盘/最高/最低/涨跌额/涨跌幅/成交量、价格/均价）、十字星辅助线（浅灰虚线横竖两线，主副图联动）、成交量"万手"单位格式化、B/S 信号随 tooltip 随行展示（修复双日期标题）。

原遗留两问题已于 2026-08-24 晚间复查**关闭**，结论均为开发环境残留、非代码 bug（`tsc --noEmit` + oxlint + 浏览器冷加载实测三重验证通过）：

1. ~~分时图副图（成交量区域）tooltip 内容为空~~ **已关闭**。全新安装依赖并完整加载页面后，副图 tooltip 正常显示（时间 + 成交量/现价）。空内容仅在 Vite 依赖预构建（optimizer bundling）进行中的首次会话复现：dev server 冷启动后立刻打开页面，页面混用了优化前后的模块产物，series tooltip 的元素收集失效，只剩空壳弹层。**处理方式**：等 dev server 就绪日志稳定后再打开页面，或删 `app/node_modules/.vite` 重启 + 浏览器硬刷新。源码中透明线载体方案（interval `tooltip:false` + 透明 line 承载 `seriesItems`）经 G2 5.4.8 源码核对与运行时验证，机制正确，无需改动。
2. ~~控制台偶发 `Unknown Component: interaction.seriesTooltip` 报错~~ **已关闭**。已在 G2 源码中定位根因：`runtime/plot.js` 的 `bubbleOptions` 会把 **mark 级 `interaction` 配置冒泡合并进视图级 `interaction`**，而组件库（`lib/lib/core.js`）只注册了 `interaction.tooltip`，没有 `interaction.seriesTooltip`，一旦 mark 上写过 `interaction: { seriesTooltip: ... }` 就会抛该错。当前源码已无任何 mark 级 `interaction` 配置（G2 5.4.8 中开启联动 tooltip 的正确写法就是现有的视图级 `interaction.tooltip: { series: true, crosshairs: true }`），冷加载实测控制台零报错。此前"移除配置后仍报错"即 Vite 缓存/HMR 旧模块残留所致。
3. **低优先级优化**（不影响功能，待后续迭代）：
   - tooltip 中涨跌额/涨跌幅为中性白色，未按"红涨绿跌"着色；
   - tooltip 靠近图表右边缘时未做智能避让，可能遮挡右上角周期切换按钮；
   - 十字光标纵线与 B/S 信号圆标重叠处有轻微视觉干扰，可考虑避让间隙。

## 路线图

- **P1**：Node 本地服务 + 新浪/腾讯/东财免费行情接口、金十数据爬虫、板块产业链数据、交易工作台（盘前清单/交易日记/个股笔记）
- **P2**：信号胜率回测、盈亏报表、导入导出、多账户合并报表、微信/邮件预警推送

详见 `docs/功能全景调研.md` 与 `docs/验收检查清单.md`。
