# StockRadar · 个人炒股终端（Stock-Market-Analysis）

本地运行的个人炒股看盘终端：预警监控、K 线买卖点信号、隔夜数据汇总、多账户资金与交易管理。

> 数据说明：**真实行情已于 2026-08-24 接入个股中心/个股详情，2026-08-25 接入今日看板**（免费公开接口，详见下方「真实数据接入」），接口不可达时自动回退模拟数据。

## 真实数据接入（2026-08-24 / 08-25）

- **数据源**（均为免鉴权公开接口，浏览器直连，无 CORS 问题，实测可用）：
  - 日 K（前复权）：腾讯 `web.ifzq.gtimg.cn/appstock/app/fqkline/get`，约 320 根日 K；周/月/年由前端沿用既有 `aggregateKLine` 聚合
  - 当日分时：腾讯 `web.ifzq.gtimg.cn/appstock/app/minute/query`（分钟价 + 累计量/额，均价线 = 累计额/累计量，昨收取 `qt[sym][4]`）
  - 批量实时行情：东方财富 `push2.eastmoney.com/api/qt/ulist.np/get`（现价/涨跌幅/量比/换手率）
  - 个股新闻列表：东方财富 `np-listapi.eastmoney.com/comm/web/getListInfo`（东财 WAF 拦外域 Referer：直连需 `referrerPolicy: 'no-referrer'`，被拦时降级 vite `/emnews` 直连代理（转发时覆盖 Referer），再降级本地 `server/` 代理 `/api/news/:code`，均失败按三态渲染失败面板）
  - 注：东财历史 K 线域名 `push2his` 在本机网络不可达，故日 K/分时改用腾讯源
- **接入范围**：
  - 今日看板 `/`（2026-08-25 交付，`app/src/api/dashboard.ts` 六路独立拉取、任一失败仅对应区块显示空态；行情/金十每 60s、东财快讯 120s、涨停梯队 300s 自动轮询，日历当日静态，支持手动刷新与「更新于 HH:mm:ss」提示）：
    - 隔夜外盘 + 汇率商品：东财 push2 批量行情（`fltt=2` 浮点）。美股三大指数、恒指、日经、DAX、沪深300期指；离岸人民币、COMEX 黄金/白银、WTI 原油、美元指数。富时 A50 期货无公开 secid，以 IF 当月连续替代；美债收益率无免费源，以 COMEX 白银替代
    - A 股概览六格：两市成交额（push2 沪深 `f6` 合计）+ 涨跌家数/涨停跌停（push2ex 涨跌分布接口，`-11`/`11` 为跌停/涨停桶）
    - 两融余额 + 融资净买入：东财数据中心 `datacenter-web`（浏览器直连，直连失败降级本地 `server/` 代理 `/api/rzrq`，T-1 快照；北向资金自 2024-08 起停止披露，以融资净买入替代）
    - 涨停梯队（3连板+/2连板/首板）：push2ex 涨停池接口，非交易日自动回退最近交易日
    - 财经快讯 7×24：东财 np-weblist（WAF 拦外域 Referer：直连需 `referrerPolicy: 'no-referrer'`，被拦时降级本地代理 `/api/fastnews`，利多利空关键词规则标注）
    - 金十数据汇总 · 7×24 快讯流：金十 `flash_newest.js`（JSONP 文本；其 CDN 响应含重复 `Access-Control-Allow-Origin` 头，浏览器直连必被 CORS 拒绝；降级链路 vite `/jin10` 直连代理 → 本地 `server/` 代理 `/api/jin10`，前者不依赖 3210 服务；仅展示标题级信息 + 重要标记，20 条固定高度滚动）
    - 今日财经日历：华尔街见闻 `api-one-wscn` 宏观日历（Unix 时间戳日区间，importance>=2 过滤，时间/事件/前值/预期/公布五列）
  - 个股中心 `/stock`：列表行情 30s 轮询刷新；行展开分时为真实数据，标签区分「实时分时/分时加载中/分时获取失败」（失败面板可重试）
  - 个股详情 `/stock/:code`：真实日 K + 真实分时 tab + 头部实时价；压力/支撑线、技术指标、金叉信号基于真实日 K 计算
  - 个股详情七大板块（2026-08-25 P0-P2 交付）：预警引擎、五档买卖盘、资金流、板块归属、个股新闻均已真实化（拉取失败按三态渲染，不再回退模拟数据）；产业链为本地字典 + LLM 生成（按真实概念名匹配）
- **实现**：`app/src/api/market.ts` 统一封装（`fetchQuotes` / `fetchDailyKLine` / `fetchIntraday`），失败抛错由调用方三态渲染（加载中/数据/失败重试），UI 用标签提示当前数据源
- 其余修复：K 线图关闭 G2 自动图例（此前会渲染出 `buy`、`triangle-down` 等无意义英文图例；B/S 三角标注本身保留）

## 功能说明（P0 已交付）

| 板块 | 路由 | 功能 |
|------|------|------|
| 今日看板 | `/` | 隔夜外盘行情 / 汇率大宗商品 / A 股概览（成交额·涨跌家数·涨停跌停·两融）/ 7×24 快讯（利多利空）/ 金十快讯流（重要标记）/ 财经日历 / 涨停梯队；分区自动轮询 + 手动刷新 |
| 个股中心 | `/stock` | 自选股自定义分组管理（分组非必填、上限 10 个、可增删，个股行内可换组/移出，Tab 含「未分组」）、动态添加（仅输代码自动识别名称）、行情速览 |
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

### 一键启动（Windows）

双击根目录的 `start.bat`，在**同一窗口**内同时拉起 server 和 app（`concurrently` 合并输出，Ctrl+C 一键停止两者）：

- **server**：本地数据服务，http://localhost:3210
- **app**：前端 dev server（Vite），默认 http://localhost:5173

首次运行会自动安装根目录依赖（`concurrently`）。各子目录（`app/`、`server/`）的依赖仍需先各自 `npm install` 一次，也可用根目录的 `npm run install:all` 一键安装。

### 手动启动

```bash
# 克隆仓库
git clone https://github.com/EMMMMMMMMMMMMM/Stock-Market-Analysis.git
cd Stock-Market-Analysis

# 安装依赖并启动（Node 18+）
cd app
npm install
npm run dev        # 开发模式，默认 http://localhost:5173

# 可选：本地数据服务（默认 http://localhost:3210）
cd ../server
npm install
npm start
```

### 本地数据服务（server/，端口 3210）说明

| 用途 | 不启动的影响 |
|------|-------------|
| 账户/交易数据持久化（`data/account.json` 落盘） | 交易记录刷新后丢失，账户页会给出服务未启动提示 |
| LLM 代理（AI 研判 / 产业链生成 / 新闻情感分类，需在 `server/.env` 配置 `DEEPSEEK_API_KEY`） | AI 功能静默降级：研判段落隐藏、产业链走本地字典、情感用关键词规则 |
| 部分东财接口的降级代理（`/api/news`、`/api/fastnews`、`/api/jin10`、`/api/rzrq`） | 无影响——这些接口已支持浏览器直连或 vite dev 代理，仅在直连被网络环境拦截时才需要 |

> 今日看板与个股页的行情、K 线、分时、新闻、快讯、金十、两融等数据**不依赖该服务**，只跑 `npm run dev` 即可显示真实数据。

```bash
# 检查与构建（app/ 目录下）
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
│   │   ├── core/           # 共享类型/BS信号引擎/代码字典/产业链（原 mock/ 目录迁移，模拟数据已移除）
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

### 跳转规则（今日看板及全站通用，2026-08-27 起生效）

**看板/列表中凡是"有详情可看"的条目，必须支持点击跳转，不允许只读展示。**

| 条目 | 跳转方式 |
| --- | --- |
| A 股指数（指数栏 chip/卡片） | 站内 `/stock/{sh\|sz}{code}`（市场前缀消歧，上证指数 000001 与平安银行同码） |
| 个股（板块成分股、领涨股、自选列表） | 站内 `/stock/:id`（个股纯 6 位代码） |
| 外盘指数 / 汇率 / 大宗商品 / 股指期货卡片 | 站内 `/stock/{东财secid}`（如 `/stock/100.DJIA`、`/stock/133.USDCNH`、`/stock/8.040120`）：全球品种路由代码即东财 secid，行情走东财 fltt=2 浮点、K 线/分时走东财 push2his（腾讯源不支持全球品种）；这些品种同样可加自选/设预警 |
| 财经快讯 / 金十快讯标题 | 原文/详情页外链（东财 `finance.eastmoney.com/a/{code}.html`、金十 `flash.jin10.com/detail/{id}`） |
| 财经日历事件 | 数据源（华尔街见闻）无稳定详情 URL，暂不跳转 |

新增看板区块时沿用此表；跳转方式二选一——站内路由（A 股个股/指数/全球品种，详情页有真实 K 线/分时/行情）或外链（仅限无站内详情页的品类）。

### 分时图时间轴规则（全球品种必读，2026-08-27 定稿）

**分时图时间轴必须按各市场固定交易时段规则铺满整个交易日（同花顺行为），禁止按数据序号自适应铺轴、更禁止套用 A 股 09:30~15:00 轴。** 教训：全球品种各市场时段差异大且跨午夜，A 股硬编码槽位会把美股 21:30 后的数据全部 clamp 到轴右端堆成一竖列。

规则实现于 `IntradayChart.tsx` 的 `globalSessions()`（北京时间分钟，冬夏令时由 `inUsDst`/`inEuDst` 自动切换）：

| 市场/品种 | 交易时段（北京时间） | 说明 |
| --- | --- | --- |
| A 股个股 / 指数 / 中金所期指(8.040120) | 09:30~11:30 + 13:00~15:00 | 固定 241 分钟轴（`AXIS_CN`） |
| 美股三大指数(DJIA/NDX/SPX) | 夏令 21:30~次日04:00，冬令 22:30~次日05:00 | 常规时段 09:30~16:00 ET，跨午夜展开 |
| 港股(HSI/124.HSTECH) | 09:30~12:00 + 13:00~16:00 | 午休压缩，331 分钟 |
| 日经225 | 08:00~10:30 + 11:30~14:30 | 东证 2024-11 起收盘延至 15:30 JST |
| 德国DAX | 夏令 15:00~23:30，冬令 16:00~次日00:30 | Xetra 09:00~17:30 当地 |
| 离岸人民币 / 美元指数 | 05:00~次日05:00 | 外汇口径 24h，冬令顺延 1h |
| COMEX 黄金/白银、NYMEX WTI | 06:00~次日05:00 | Globex 电子盘 23h，冬令顺延 1h |

映射行为：数据点越界钳制（盘前/收盘后贴边，间隙内贴段首）、午休/间隙压缩、跨午夜自动展开；刻度取 0/25/50/75/100% 槽位反查实际时刻并取整到半小时。验证方式：**每条时段规则以"规则总分钟数 + 1 = 东财 trends2 当日实际数据点数"核对**（2026-08-27 实测全部吻合，如 DAX 511↔472 点收盘中、外汇 1441↔1087 点收盘中）。新增全球品种时，先实测该品种 trends2 首末时刻与点数，确认/修正时段规则后再接入，不允许凭印象写时段。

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
