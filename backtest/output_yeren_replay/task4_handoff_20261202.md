# 任务 4 · 独立复核与最终裁定交接文档（`task4_handoff_20261202.md`）

> 生成日期：2026-12-02 ｜ 适用对象：独立复核 Agent（严禁由任务 1/3 实施方自审）
> 本交接文档汇总了任务 1–3 全部已落盘产物、可复现命令、SHA-256 指纹及实施方主动披露的 5 项已知局限与未决风险。

---

## 一、可直接复制给独立复核 Agent 的完整指令

```markdown
请在 Stock-Market-Analysis 项目根目录领取【任务 4 · 独立验收与最终裁定】。先完整核读以下权威文件：
1. 总方案：docs/待实现的计划/设计方案_野人交易方法还原与季节轮动验证.md（重点核读第五节）
2. 原稿：/Users/guowei/Downloads/全能的野人_视频文字汇总.md（预期 SHA-256: 5d4797477e6e044b949c312dc4685eca9aa8fd574a3c579df710e323f7c8118b）
3. 项目规范：AGENTS.md、PROJECT_MEMORY.md、docs/规范/规范_算法研究与回测验收.md、docs/记忆/记忆_实现硬约束.md
4. 本交接文档：backtest/output_yeren_replay/task4_handoff_20261202.md

请严格按以下顺序独立执行复核与重算，只依据冻结版本出具结论：
1. 【先从原稿独立写分支】先不看实施代码，直接从原稿独立写出 M01(#41)、M04(#23图文)、M07(#39)、M11b(#25/#26) 的必要分支与失效条件，再逐项对照 task1_20261202 与实施脚本检查原意偏差。
2. 【哈希与双跑复现】校验本交接文档第二节全部 16 份文件的 SHA-256；在全新独立输出目录重跑两份脚本验证双跑逐字节一致，并做未来数据截断/扰动反证（截点 2023-06-30 及自选另一截点）。
3. 【结算与手工对账】重点核查：① M01 8 月末跨窗持仓在 9 月日线退出是否准确、无跨年跳跃；② adjustment_factors `factor` 复权校正是否正确；③ 抽取至少 1 笔盈利、1 笔亏损、1 笔 ABORT_NO_RESPONSE、1 笔 ORDER_UNKNOWN 手工逐行对账；④ 把“表面成功但按原稿本应放弃”的样例列在首页。
4. 【补齐未完成统计与 M11b 重点防过拟合审计】对 7 个分支（M01_A/M01_B/M01_AB/M04/M07a/M07b/M11b）补算年份簇 95% 置信区间、BH-FDR 多重检验校正、留一年与去 Top3 股稳健性；重点审计 M11b 季节窗（+1.535%，487 笔），补跑同窗同日 100 种子随机选股对照、单账户现金队列约束，核查是否由 2020–2021 单边行情驱动。
5. 【规范输出】按方案第五节要求，为每个模式出具【还原程度、数据能力、历史证据、前向证据】四栏裁定，并分别回答：①季节出现频率、②当时识别能力、③扣费净表现、④季节附加价值、⑤无法评价的模式/年份与具体缺失字段及可推翻条件。
```

---

## 二、待复核产物清单与 SHA-256 指纹（16 份）

| 阶段 | 相对路径 | 字节数 | SHA-256 |
|---|---|---:|---|
| 任务 1 | `backtest/yeren_replay/task1_20261202/claims.json` | 155390 | `dc8a7a1c99d0d6a2c07c099e2e24b35de00b58dbb75ebb4418f2cfe8d5b51b2a` |
| 任务 1 | `backtest/yeren_replay/task1_20261202/mode_rules.json` | 24490 | `5a269fdf85cf9134087ce2cb66f65dd74532bd0d62c4fa351d366be029c1cb8a` |
| 任务 1 | `backtest/yeren_replay/task1_20261202/inventory.json` | 127521 | `f78ca715436309f3a8db55fe785a15881cc3027c335197fd406145bf88daf41e` |
| 任务 1 | `backtest/yeren_replay/task1_20261202/missing_request.json` | 9869 | `b8257558b0b55a347f2038e3d64ab735f14c994a812d0da7ccad52208d08dce2` |
| 任务 1 | `backtest/yeren_replay/task1_20261202/protocol_draft.md` | 20529 | `813ebed04e401a20ea7094742dba54fcd8fab136217e115bb78eafcb80c4efce` |
| 任务 2 探查 | `backtest/data_yeren_replay/pilot_probe_20261202/intake_acceptance.json` | 5215 | `de0081bc2bec671384505a15c0566810a3b34993e52fc8bf393c4195bac8b80e` |
| 盲标规程 | `backtest/yeren_replay/m01_blind_protocol_20261202/blind_protocol.json` | 4770 | `e78cd69ddc46c8aac41d2b103b358b5c0c8e9f89480f5d04f107c2a483aed8b8` |
| 盲标规程 | `backtest/yeren_replay/m01_blind_protocol_20261202/sample_manifest.json` | 2093 | `6d3032587eba74d4ba01a9434b4a3ee83f4d6a456979f75bf9f7f171c5148ab3` |
| 盲标规程 | `backtest/yeren_replay/m01_blind_protocol_20261202/blind_comparison.json` | 1035 | `3303c0d8823381f763ebd1beb5d655b1d939303636f31c07032b9acacd8e354b` |
| 任务 3 (M01) | `backtest/yeren_replay/run_m01_power_5m_replay.py` | 36148 | `5b87420607df02a0ae347ab2fc9be88930f5c5f7807e9c038d9793e91b5e54b9` |
| 任务 3 (M01) | `backtest/output_yeren_replay/m01_power_5m_20261202/protocol.json` | 941 | `d86c465eb792e5b195626a44b1e108ef42cacfcc9c875f14d9a29bb9b259b865` |
| 任务 3 (M01) | `backtest/output_yeren_replay/m01_power_5m_20261202/verdict.json` | 11744 | `fa0af8334aa96f3faedaa4641eb0eaa4a19c737f783e1be37f95fcabbafe9a09` |
| 任务 3 (M01) | `backtest/output_yeren_replay/m01_power_5m_20261202/comparisons.json` | 6591 | `7d5d5e6ad2e1ba8dc0274db0e2f7d0f212c8308c90fd0a467940d80626cacffc` |
| 任务 3 (M01) | `backtest/output_yeren_replay/m01_power_5m_20261202/报告_M01本地发电5m降级盲放与三问验证.md` | 7701 | `2fd09f07f15a6714bbf4c2ca1f5a1663c777a5eda85ab3865dfb0c005451c6e8` |
| 任务 3 (M04/M07/M11b) | `backtest/yeren_replay/run_m04_m07_m11b_local_replay.py` | 22629 | `6ea0111fa64ccbf8247cd71e0dcefe0268df0c38e1f04af8954e6dbe9ff226f3` |
| 任务 3 (M04/M07/M11b) | `backtest/output_yeren_replay/m04_m07_m11b_local_20261202/summary_m04_m07_m11b.json` | 4946 | `be88a10925ba685a2b4b96e651038384e3c4b22a6c2279d96c69ec549b35be0a` |

---

## 三、复现入口与运行约束

两份脚本均为纯离线单进程 Python 脚本（不联网、只读访问 `ds_20261128_v2` 与 `s12_minutes_v1`、不触碰受保护的 `data/minutes/` 与 `quant.db`）：

```sh
# 复核前请勿覆盖原输出目录，建议复制脚本或在独立分支将 OUT_DIR 指向新目录后双跑比对
python3 backtest/yeren_replay/run_m01_power_5m_replay.py
python3 backtest/yeren_replay/run_m04_m07_m11b_local_replay.py
```

---

## 四、实施方主动披露的 5 项已知局限与重点审查清单

1. **数据降级导致代表性边界（核心局限）**：`pilot_probe_20261202/intake_acceptance.json` 已证实公网免费源无法取得 2020–2025 的 P0 四表（`market_daily`/`limit_events`/`theme_members`/`theme_market`）、`intraday_1m` 与 `auction`，用户已确认暂不采购商业历史库。本轮 `M01`/`M07` 仅限本地申万发电运营 4–8 月 5m 线，`M04` 仅限申万 31 一级行业代理，`M11b` 仅限本地 535 股池日线；**无法测算盘中 M01/M07 的“季节窗内 vs 窗外”增量**（如实标为 `DATA_INSUFFICIENT_OFF_SEASON_5M`）。
2. **账户口径不统一与已修复缺陷复核**：`M01` 已按 10 万元单账户现金约束逐日仿真，但 `M04`（行业指数级，无个股涨跌停与停牌约束）、`M07` 与 `M11b`（事件级同股冷却统计）尚未接入统一单账户现金队列。另 `run_m01_power_5m_replay.py` 初版曾存在 8 月末持仓跨月至次年 4 月才平仓的 bug（已修为沿完整日历 9 月日线结算并补 `factor` 复权校正），请独立复核确认无残留跨窗或除权误差。
3. **`M11b` 季节窗 `+1.535%` 高度疑似年份驱动（严禁直接采纳）**：`M11b` 在发电 4–8 月 / 煤炭 7–12 月季节窗内（487 笔，PF 1.459，2 倍成本 +1.192%）虽显著高于全年 535 股（5,182 笔，-0.031%），但**尚未跑同窗同日随机选股对照**，且分年明显前高后低（2020 `+5.72%`、2021 `+3.26%`、2022 `+0.40%`、2023 `+1.22%`、**2024 `-0.37%`**、2025 `+1.20%`、**2026 `-1.16%`**），须独立核查能源大年集中度与随机对照。
4. **统计检验尚未完整收口**：本轮共执行 7 个分支（`M01_A`/`M01_B`/`M01_AB`/`M04`/`M07a`/`M07b`/`M11b`），但尚未计算事件/年份簇 95% 置信区间、BH-FDR 校正与去 Top3 股/留一年稳健性；任务 4 必须按《规范_算法研究与回测验收.md》硬门槛自动布尔裁定。
5. **人工盲标仅 1 人（非双人）**：`blind_comparison.json` 仅包含用户在收益揭晓前的单人盲看判断（由此按 `#41 L497` 增设 `M01_B` 09:35 快封直上分支并计入多重比较）；未用模型冒充第二位人工判读者，缺乏双人一致率。

---

## 五、任务 4 最终裁定输出格式要求（对齐总方案 §五）

1. **首页强制列示**：所有发现的关键差异（文件/行号、受影响订单与年份），以及“表面盈利但按原稿本应放弃”的样例。
2. **逐模式四栏裁定表**：`模式` ｜ `还原程度`（完整还原 / 部分还原 / 代理替代）｜ `数据能力` ｜ `历史证据`（初筛通过 / 达不到目标 / 不确定）｜ `前向证据`（当前均应为未开始）。
3. **五项分列结论**：①季节出现频率；②当时识别能力；③按原稿可执行的扣费净表现；④季节附加价值；⑤无法评价的模式/年份、具体缺失字段及各自的可推翻条件。

## 六、2026-12-02 Windows 独立接续审查补记

原交接及其历史指纹保留。最新审查与详细后续计划见[总方案第八、九节](../../docs/待实现的计划/设计方案_野人交易方法还原与季节轮动验证.md#八2026-12-02-windows-接续独立审查)。当前任务4未通过最终验收，不能沿旧收益直接补统计后判定有效/无效。

- [x] 准备：拉取到 `8594678`；原稿哈希一致，16项交接文件12项匹配/4项原件缺失，25张冻结库存表匹配；新版101股分钟包哈希与行数核验通过。
- [x] 实施：先独立还原原稿必要分支，再审代码；M01独立双跑8项JSON一致，真实合并支116笔中定位29次资金时间倒流（其中7笔新单盈利）、2笔跨窗退出缺当日NAV；另用隔离构造数据验证M11b盘中止损遗漏和截止结算越界。
- [x] 接续入口：`python scripts/verify_yeren_handoff_audit.py`。原代码离线复跑用 `--replay m01 --run-id <全新编号>` 或 `--replay others --run-id <全新编号>`，输出仅在新的 `task4_audit_20261202/` 下；Windows其他模式使用股票文件输入视图以避免 `S*.json` 误读 `self_check_report.json`，冻结源码不改。
- [ ] 验证：按总方案F01—F08修复、R0—R6验收后，再完成七分支簇统计、同机会对照与四栏最终裁定。未修复的旧结果只能用于重现问题。
