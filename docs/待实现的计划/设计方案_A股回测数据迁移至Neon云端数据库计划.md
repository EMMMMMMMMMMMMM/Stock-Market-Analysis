# A股回测与本地全量数据迁移至 Neon 云端数据库统一计划

> **目标**：把仓库内分散在 **3 个本地 SQLite 库**、**2 套分时/分钟线源** 与 **`backtest/` 多格式 A 股历史数据** 统一对齐到同一套 PostgreSQL（Neon）数据模型，严格沿用仓库已有的 `md_*` / `st_*` / `quant` 规范，实现单库统一、随时可查、零破坏本地只读基线。
>
> **目标 Neon 项目参数**：
> - Organization ID: `org-sparkling-river-87718431`
> - Project ID: `falling-credit-72731912`
> - Branch: `production`
> - Services: `postgres,realtime`

---

## 1. 全仓现有数据库与分时线盘点（已核实）

### 1.1 现有 3 个本地 SQLite 数据库（必须统一口径，不另起炉灶）

| 本地库路径 | 体积 | 现有表前缀与核心内容 | 只读红线 | 迁移到 Neon 的统一归口 |
| :--- | ---: | :--- | :--- | :--- |
| `server/data/market_pilot/market_local_pilot.db` | 40.65 MB | 17 张 `md_*` 表：`md_source`(10)、`md_instrument`(221)、`md_trading_session`(261)、`md_price_point`(63,510)、`md_minute_bar`(52,098)、`md_daily_bar`(59,800)、`md_board`、`md_membership`、`md_event`、`md_corporate_action`、`md_quote_snapshot`、`md_capture` 等 | 可只读迁移至云端 | **作为 Neon 行情底座主干 Schema（直接沿用 `md_*` 表名与字段规范）** |
| `server/data/short_term_pilot/short_term_pilot.db` | 1.88 MB | 15 张 `st_*` 表：`st_runs`、`st_accounts`、`st_snapshots`、`st_candidates`(1,664)、`st_orders`(483)、`st_fills`(483)、`st_ledger`(483)、`st_lots`、`st_equity`(1,172)、`st_outcomes`(240)、`st_reports`、`st_jobs` 等 | 可只读迁移至云端 | **直接平移为 Neon `st_*` 表**（与 `md_instrument` 通过 `security_id/instrument_id` 关联） |
| `server/data/quant/quant.db` | 0.92 MB | 4 张表：`analysis_snapshot`(712)、`evaluation_outcome`(44)、`signal_label`(43)、`signal_stats_cache`(0) | **严格只读零修改**（`protectedDataZeroMutation: true`） | **只读镜像复制到 Neon `quant_*`（或独立 schema `quant`）**，本地文件原封不动 |

### 1.2 现有 3 处分时线 / 分钟线来源（形态不同，但已有现成统一落表）

| 数据来源 | 规模 | 原始形态与粒度 | 对应 Neon 统一表 | 统一处理规则 |
| :--- | :--- | :--- | :--- | :--- |
| `data/minutes/`（**只读基线**） | 946 文件 / 3.99 MB | 东财 `eastmoney-klt5` **5 分钟分时点**（`{time, price, avg, volume}`，无 OHLC） | `md_price_point` | 仅只读同步（绝不改本地文件）；`granularity_seconds=300`，`price`/`avg` 统一转为 `_u` 定点数；与 `market_local_pilot.db` 中已有 63,510 行按主键去重合并 |
| `backtest/data_market_raw/`（`eastmoney/` & `tencent/`） | 230 文件 / 14.30 MB | **1 分钟 OHLCV K 线**（`intervalStart/End, open, high, low, close, volumeRaw, amount`） | `md_minute_bar` | `granularity_seconds=60`，价格/金额统一转为 `_u` 定点数；与 `market_local_pilot.db` 中已有 52,098 行按 `(instrument_id, trade_date, interval_end, source_id, revision)` 去重合并 |
| `backtest/data_market_raw/tencent/.../quote_snapshot_batch.json` | 少量批次 | 实时盘口五档快照（`lastPrice, prevClose, bids, asks`） | `md_quote_snapshot` | 直接按 `md_quote_snapshot` 结构入库 |

> **统一视图**：在 Neon 中提供视图 `v_intraday_unified`，将 `md_price_point`（5m 分时均价线）与 `md_minute_bar`（1m OHLCV）按 `(instrument_id, trade_date, interval_end, granularity_seconds)` 对外统一可查，同时保留两张底层表的语义边界（不强行给分时点伪造 OHLC）。

### 1.3 `backtest/` 其余 A 股历史数据归口到同一套 `md_*` 模型

| 目录 / 文件 | 规模 | 源格式与坑点 | 归口 Neon 表 |
| :--- | :--- | :--- | :--- |
| `data15/`, `data15tr/`, `etf15/` | 115 CSV / 24.45 MB | 标准 OHLC（后复权 / TR / ETF） | `md_daily_bar`（按 `adjust_flag` + `source_id` 区分） |
| `data15raw/`, `data15qfq/` | 55 JSON / 12.26 MB | **OCHL 列序**；`volume` 为**手**；无 `amount`；`qfq` 允许合法负价 | `md_daily_bar`（纠偏 OCHL→OHLC，`volume_unit='hand'` 原样登记，加设换算视图） |
| `data15bank/`, `data15retail/`, `data15tech/`, `data500pit/` | 1,173 JSON / 220.47 MB | **OCHL 列序**（TR 口径，`volume` 为股、`amount` 为元）+ `pool.json`/`membership.json` | `md_daily_bar` + `md_board` / `md_membership` |
| `data15style/` | 4 JSON / 0.32 MB | 仅 `{date, close}` | `md_daily_bar`（`open/high/low` 置 `NULL`） |
| `data_seasonality/delivery_20261124/full/` | 23 文件 / 195.94 MB | 含 UTF-8 BOM；`05/06/07` 与 `10_合并审计` 存在 ~80~120 MB 冗余 | 拆入 `md_trading_session`、`md_daily_bar`（去重合并）、`md_corporate_action`、`md_instrument`、`md_macro_timeline` |
| `data15div/`, `data_sector_pit/` | 114 JSON / 1.28 MB | 东财/新浪双源分红配股；国证指数及 PIT 调样 | `md_corporate_action`、`md_daily_bar`、`md_membership` |
| `data15fund/`, `fundflow_cache.json`, `data15enso/roni.json` | 51 JSON / 2.10 MB | 季度财务、资金流缓存、ENSO 宏观季节 | 新增 3 张扩展表：`md_financial_quarterly`、`md_fundflow_daily`、`md_macro_timeline` |
| `output*`（28 目录） | ~1,385 文件 / ~444.40 MB | 衍生回测产物（含冻结批次 `v4..v8`，严禁修改源文件） | 方案 A：仅入库 `research_run_manifest` 摘要；方案 B：全量入 `research_artifact_payload` |
| `data_backups/` | 5 文件 / 192.16 MB | Git 清理归档 `tracked_data.tar.gz` | **严禁入库** |

---

## 2. 已确认落库策略：方案 B（全盘落库 + 跨电脑去重合并）

- **已选定方案 B（全盘落库，估算约 800 MB ~ 1 GB）**：
  - 3 个本地 SQLite 库全量平移（`market_local_pilot.db`、`short_term_pilot.db`、只读镜像 `quant.db`）
  - `data/minutes/`（946 文件，只读镜像）+ `backtest/data_market_raw/`（1 分钟 K + 盘口快照）
  - `backtest/` 全部 A 股基础行情、日历、分红、财务、PIT 成分、资金流、宏观时间线
  - `backtest/output*` 全部 28 个目录的回测清单与明细产物（`data_backups/` 归档除外）
- **跨电脑同步防重与智能合并机制**：
  1. **全表自然业务主键（杜绝自增 ID 重复）**：所有事实表均采用业务唯一键（如 `(instrument_id, trade_date, source_id, adjust_flag, revision)`、`snapshot_id`、`order_id` 等）；`research_artifact_payload` 采用 `(rel_path, content_sha256)` 复合主键——两台电脑相同文件自动去重，同路径不同版本内容双版本保留不互相覆盖。
  2. **文件级 SHA256 秒级跳过（`meta_ingest_batch`）**：每次上传先计算源文件 `content_sha256`，云端已存在相同 `(rel_path, content_sha256)` 且 `status='done'` 时直接跳过。
  3. **字段级无损合并（Staging + `ON CONFLICT DO UPDATE`）**：先批量 `COPY` 到临时表，再原子合并写入主表；标量列使用 `COALESCE(EXCLUDED.col, target.col)` 互补缺失字段，`JSONB` 列使用 `target.jsonb || EXCLUDED.jsonb` 合并不同字段，绝不用空值覆盖已有有效数据。
- **本地凭证备份文档**：`neon deploy` 完成后，将连接串、数据库密码、Project/Org 信息单独写入本地备份文件 `docs/待实现的计划/.neon_credentials.local.md`（同步加入 `.gitignore`，避免提交到远程 Git 仓库泄露，同时方便换电脑时直接拷贝保存）。

---

## 3. 统一清洗与核心约束（ETL 规范）

1. **ID 规范统一**：全部证券/指数统一为 `md_instrument.instrument_id`（`SH.600519` / `SZ.000001` / `IDX.000300` / `THS.881145`），并保留 6 位 `code` 索引，兼容现有所有查询参数。
2. **价格/金额精度统一**：严格沿用 `market_local_pilot.db` / `short_term_pilot.db` 的 `_u` 定点数口径，同时提供便捷只读视图（如 `v_daily_bar_readable`、`v_intraday_unified`）直接输出浮点元/股，研究脚本和前端都能零转换查询。
3. **列序与单位强校验**：所有 OCHL 格式 JSON 自动重排为 OHLC，对非负价记录强校验 `low_u <= LEAST(open_u, close_u)` 且 `high_u >= GREATEST(open_u, close_u)`；`volume_unit` 明确标注 `share` / `hand`，绝不混算。
4. **幂等与断点续传**：增加 `meta_ingest_batch` 记录 `file_sha256` 与行数，支持按目录分批 `COPY FROM STDIN` 导入，重跑自动跳过未变更文件。
5. **只读红线零破坏**：`data/minutes/`、`server/data/quant/quant.db` 与冻结回测产物仅做只读扫描，本地文件零修改；迁移后运行 `node scripts/verify_data_foundation_p0.mjs --verify` 与 `npm run test:rotation:suite` 双重校验。

---

## 4. Neon 接入与验证步骤（对应 Step 1 ~ 6）

1. **Step 1~3（初始化与部署）**：
   - 安装 `neon@latest`（或 `npx neon@latest`）并完成浏览器登录（若超时则运行 `neon login`）。
   - 项目根目录执行：
     ```bash
     neon init -y --org-id org-sparkling-river-87718431 --project-id falling-credit-72731912 --branch production --services postgres,realtime
     neon deploy
     ```
   - 环境变量自动写入 `.env.local`（确保 `.gitignore` 已忽略 `.env*`）。
2. **Step 4（代码接入）**：
   - `server/`（Node >=23.6 Express 常驻服务）：安装 `pg`，新增 `server/db/neonPool.mjs`（Pooled 连接池用于日常 API 查询，Direct 连接用于大批量 `COPY` 迁移）与 `server/db/neonRealtime.mjs`（Realtime 服务接入），并支持 `DATA_BACKEND=neon|sqlite` 无缝切换。
   - `app/`（Vite + React 18 SPA）：全部通过 `server/` API 查询，绝不暴露数据库凭证到前端。
3. **Step 5（构建与端到端证明）**：
   - 根目录 `package.json` 补齐 `"build": "npm --prefix app run build"`，确保 `npm run build` 通过。
   - 启动应用并端到端测试：Postgres 健康检查 + 日线/分时线真实查询对账 + Realtime 通道收发测试 + 原有 56/56 回归套件与 P0 只读基线校验。
4. **Step 6（验收报告）**：输出变更文件列表、Step 5 真实命令输出、各库/各目录行数与抽样数值对账表。

---

## 5. 最终落地验收与三库数据源对接规范（2026-11-24 已完成）

> **实际架构裁定**：为在 Neon Free 套餐（单项目 1 GB、全账号 20 GB / 100 项目免费）内零费用承接全盘数据并绕开对象存储网关 WAF 403，最终落地为**同组织三项目分库架构**（`org-sparkling-river-87718431`，区域 `aws-us-east-2`，PostgreSQL 18.7），所有库共用同一份 `scripts/migration/neon/001_init_schema.sql`。

### 5.1 三库实测总账与环境变量路由

| 项目角色 | Project ID | `.env.local` 环境变量 | 承载数据集 | 最终实测规模 | 占用 / 上限 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Project 1 主库** | `falling-credit-72731912` | `DATABASE_URL` / `DATABASE_URL_UNPOOLED` / `NEON_REALTIME_*` | 3 个 SQLite 镜像 + 3 套分时/分钟线 + `data15*`/`etf15`/三池/`data_seasonality`/分红/财务/资金流/日历/宏观 + `data500pit` 前 228 只 | 日 K 2,511,203 行、分时点 132,586 行、分钟 K 104,196 行、日历 4,147 天、分红 2,308 条、财务 3,450 条 | **877 MB** / 1,024 MB |
| **Project 2 中证 500 专库** | `damp-mouse-89948426` | `DATABASE_URL_CSI500` | `backtest/data500pit` 剩余 772 只中证 500 日 K（与主库无缝去重衔接） | 日 K 2,216,957 行（两库合计 **4,728,160** 行日 K） | **673 MB** / 1,024 MB |
| **Project 3 回测产物专库** | `dark-silence-80643888` | `DATABASE_URL_OUTPUTS` | `backtest/output*` 全部 28 个目录（PostgreSQL TOAST 自动压缩） | **1,370 / 1,370** 文件（0 失败） | **137 MB** / 1,024 MB |

### 5.2 代码对接与防重同步硬规则
1. **统一表与视图**：`md_daily_bar` 采用原生 `DATE` + 5 列自然主键 + 20 个年份 `RANGE` 分区 + 紧凑 `BRIN(trade_date)` 索引；代码查询优先走 `v_daily_bar_readable`、`v_daily_stock/etf/index/sector` 与 `v_intraday_unified`；后端统一通过 `server/db/neonRouter.js` 暴露 API，前端不直连数据库。
2. **禁止重复建库或裸插**：增量同步或换电脑同步必须运行 `node scripts/migration/neon/runMigration.mjs --stage=all`（主库）与 `node scripts/migration/neon/syncSecondaryProjects.mjs`（分库）；脚本通过 `meta_ingest_batch(rel_path, content_sha256)` 秒跳已上传文件，冲突行按 `COALESCE` / `JSONB ||` 无损合并，产物按 `(rel_path, content_sha256)` 双版本保留。
3. **凭证安全与只读红线**：真实连接串与密码仅保留在受 `.gitignore` 屏蔽的 `.env.local` 与 `docs/待实现的计划/.neon_credentials.local.md`，严禁提交至 Git；所有同步脚本对 `data/minutes/`、`server/data/quant/quant.db` 与冻结 `v4..v8` 严格只读零修改，并跳过目录软链接与 `backtest/data_backups/`。
