# StockRadar · 个人炒股终端（Stock-Market-Analysis）

本地运行的个人炒股看盘终端：预警监控、K 线买卖点信号、隔夜数据汇总、多账户资金与交易管理。

> 当前为 **P0 阶段**：全部使用本地模拟数据，未接同花顺/金十等真实接口（P1 计划接入）。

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

## 路线图

- **P1**：Node 本地服务 + 新浪/腾讯/东财免费行情接口、金十数据爬虫、板块产业链数据、交易工作台（盘前清单/交易日记/个股笔记）
- **P2**：信号胜率回测、盈亏报表、导入导出、多账户合并报表、微信/邮件预警推送

详见 `docs/功能全景调研.md` 与 `docs/验收检查清单.md`。
