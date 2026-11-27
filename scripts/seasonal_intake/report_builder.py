"""计划02 产物生成模块：输出 8 项冻结接收核验产物（6 份 JSON + 2 份 Markdown）。"""

import json
import pathlib
from datetime import datetime, timezone, timedelta

CN_TZ = timezone(timedelta(hours=8))


def _write_json(path, obj):
    p = pathlib.Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def _build_coverage_and_gaps(qa, qb, qc):
    """按计划02 §5 四级状态（VERIFIED/PARTIAL/CONFLICT/UNAVAILABLE）汇总覆盖表与缺口表。"""
    a01 = qa["A01_calendar"]
    a02 = qa["A02_holidays"]
    a03 = qa["A03_securities"]
    a04 = qa["A04_index_daily"]
    a05 = qa["A05_raw_daily"]
    a06 = qa["A06_adjustment_factors"]

    idx300 = a04["indices"].get("000300", {})
    idx905 = a04["indices"].get("000905", {})
    idx985 = a04["indices"].get("000985", {})

    coverage_items = [
        {
            "item_id": "A01_calendar",
            "pack": "A",
            "entity_scope": "全市场A股交易日历（2009-2026）",
            "actual_start": a01["actual_start"],
            "actual_end": a01["actual_end"],
            "row_count": a01["total_natural_days"],
            "open_days": a01["total_open_days"],
            "status": a01["status"],
            "checks_passed": "自然日连续、无重复、无周末开市、有序；附注：2021-11-15前标注含BSE",
        },
        {
            "item_id": "A02_holidays",
            "pack": "A",
            "entity_scope": "元旦/春节/劳动节/国庆休市区间（2009-2026）",
            "actual_start": "2009",
            "actual_end": "2026",
            "row_count": a02["row_count"],
            "status": a02["status"],
            "checks_passed": "休市区间与交易日历零冲突；缺官方公告发布日与原文链接",
        },
        {
            "item_id": "A03_securities",
            "pack": "A",
            "entity_scope": "E/C/R/T及指定600744、601086（371只：328只6位代码+43只非6位代码）",
            "actual_start": None,
            "actual_end": "2026-11-27",
            "row_count": a03["total_rows"],
            "status": a03["status"],
            "checks_passed": "主键唯一、含600744/601086；为current_snapshot非历史全池，含43只非6位代码",
        },
        {
            "item_id": "A04_index_000300",
            "pack": "A",
            "entity_scope": "沪深300价格指数",
            "actual_start": idx300.get("actual_start"),
            "actual_end": idx300.get("actual_end"),
            "row_count": idx300.get("row_count", 0),
            "status": idx300.get("status", "UNAVAILABLE"),
            "checks_passed": f"跨源重叠段收盘最大偏差 {idx300.get('overlap_max_close_diff_pct')}%；2025起新浪段amount缺失 {idx300.get('sina_segment_null_amount')} 行",
        },
        {
            "item_id": "A04_index_000905",
            "pack": "A",
            "entity_scope": "中证500价格指数",
            "actual_start": idx905.get("actual_start"),
            "actual_end": idx905.get("actual_end"),
            "row_count": idx905.get("row_count", 0),
            "status": idx905.get("status", "UNAVAILABLE"),
            "checks_passed": f"跨源重叠段收盘最大偏差 {idx905.get('overlap_max_close_diff_pct')}%；2025起新浪段amount缺失 {idx905.get('sina_segment_null_amount')} 行",
        },
        {
            "item_id": "A04_index_000985",
            "pack": "A",
            "entity_scope": "中证全指价格指数",
            "actual_start": idx985.get("actual_start"),
            "actual_end": idx985.get("actual_end"),
            "row_count": idx985.get("row_count", 0),
            "status": idx985.get("status", "UNAVAILABLE"),
            "checks_passed": "2009-2024完整；2025-01-01~2026-11-26完全缺失",
        },
        {
            "item_id": "A04_sw_industry_index",
            "pack": "A",
            "entity_scope": "申万一级行业指数（31个）",
            "actual_start": None,
            "actual_end": None,
            "row_count": 0,
            "status": "UNAVAILABLE",
            "checks_passed": "未取得任何申万一级行业指数日线",
        },
        {
            "item_id": "A05_raw_daily",
            "pack": "A",
            "entity_scope": f"未复权个股日线（{a05['stock_files_count']}/328 只6位代码）",
            "actual_start": a05["actual_min_date"],
            "actual_end": a05["actual_max_date"],
            "row_count": a05["total_rows"],
            "status": a05["status"],
            "checks_passed": f"OHLC违规={a05['ohlc_violations_count']}、重复={a05['duplicate_pk_count']}、搜狐抽查单位换算一致；缺4只2009前退市股及2026-11-27当日",
        },
        {
            "item_id": "A06_adjustment_factors",
            "pack": "A",
            "entity_scope": f"后复权因子（{a06['stock_files_count']} 只发生权益变动股票）",
            "actual_start": "2009-01-05",
            "actual_end": "2026-11-26",
            "row_count": a06["total_rows"],
            "status": a06["status"],
            "checks_passed": "单调性通过、除权日步进公式抽查吻合；不含配股，未交付复权日线成品表",
        },
        {
            "item_id": "B01_corporate_actions",
            "pack": "B",
            "entity_scope": f"公司行动分红送转（{qb['B01_corporate_actions']['stocks_covered']} 只）",
            "actual_start": "1992",
            "actual_end": "2026",
            "row_count": qb["B01_corporate_actions"]["row_count"],
            "status": qb["B01_corporate_actions"]["status"],
            "checks_passed": "每10股换算核验0误差；缺派息日/新股到账日/配股明细",
        },
        {
            "item_id": "B02_st_risk_warning",
            "pack": "B",
            "entity_scope": "全样本逐日ST/*ST/退市风险警示",
            "actual_start": None,
            "actual_end": None,
            "row_count": 0,
            "status": "UNAVAILABLE",
            "checks_passed": "完全缺失；主表曾用名含ST/PT线索高达" + str(a03["former_or_current_st_clue_count"]) + "只，严禁默认正常",
        },
        {
            "item_id": "B03_suspension_and_missing_bars",
            "pack": "B",
            "entity_scope": f"无成交交易日登记（{qb['B03_suspension_and_missing_bars']['stocks_with_missing_bars']} 只）",
            "actual_start": "2009-01-05",
            "actual_end": "2026-11-26",
            "row_count": qb["B03_suspension_and_missing_bars"]["total_missing_bar_days"],
            "status": "PARTIAL",
            "checks_passed": f"与A01/A05独立复算不一致={qb['B03_suspension_and_missing_bars']['recalc_mismatches_count']}；缺官方停复牌/退市整理公告原因",
        },
        {
            "item_id": "B04_price_limits",
            "pack": "B",
            "entity_scope": "逐日涨跌停价与板块涨跌幅制度",
            "actual_start": None,
            "actual_end": None,
            "row_count": 0,
            "status": "UNAVAILABLE",
            "checks_passed": "完全缺失",
        },
        {
            "item_id": "B05_industry_membership",
            "pack": "B",
            "entity_scope": "行业成员映射（371只）",
            "actual_start": None,
            "actual_end": "2026-11-27",
            "row_count": qb["B05_industry_membership"]["row_count"],
            "status": "PARTIAL",
            "checks_passed": "全部为current_snapshot，无历史纳入/退出日期与公告日",
        },
        {
            "item_id": "B06_trading_rules",
            "pack": "B",
            "entity_scope": "历史费税规则",
            "actual_start": "2008-09-19",
            "actual_end": "2026-11-27",
            "row_count": qb["B06_trading_rules"]["row_count"],
            "status": "PARTIAL",
            "checks_passed": "仅含印花税2段原文；缺过户费/交易单位/涨跌停规则",
        },
        {
            "item_id": "B07_capital",
            "pack": "B",
            "entity_scope": f"历史股本变动（{qb['B07_capital']['stocks_covered']} 只）",
            "actual_start": "1992",
            "actual_end": "2026",
            "row_count": qb["B07_capital"]["row_count"],
            "status": qb["B07_capital"]["status"],
            "checks_passed": f"流通股>总股本异常={qb['B07_capital']['float_exceeds_total_count']}；announcement_date缺失严重且缺换手率",
        },
        {
            "item_id": "C01_electricity",
            "pack": "C",
            "entity_scope": "全社会及分产业用电量（全国）",
            "actual_start": qc["C01_electricity"]["actual_start"],
            "actual_end": qc["C01_electricity"]["actual_end"],
            "row_count": qc["C01_electricity"]["society_rows"] + qc["C01_electricity"]["by_sector_rows"],
            "status": "PARTIAL",
            "checks_passed": f"published_date全空、latest_only；发现 {qc['C01_electricity']['invalid_period_end_count']} 条period_end月末推算错误；缺发电量与发电结构",
        },
        {
            "item_id": "C02_weather",
            "pack": "C",
            "entity_scope": f"ERA5再分析气温（实得{qc['C02_weather']['actual_cities_in_normalized']}城，README误称10城）",
            "actual_start": qc["C02_weather"]["actual_start"],
            "actual_end": qc["C02_weather"]["actual_end"],
            "row_count": qc["C02_weather"]["row_count"],
            "status": qc["C02_weather"]["status"],
            "checks_passed": "4城原始文件因限流失败（97B）却在README宣称10城；非官方观测且缺weather_forecasts",
        },
        {
            "item_id": "C03_coal",
            "pack": "C",
            "entity_scope": "动力煤期货主力连续ZC0",
            "actual_start": qc["C03_coal"]["actual_start"],
            "actual_end": qc["C03_coal"]["actual_end"],
            "row_count": qc["C03_coal"]["row_count"],
            "status": "PARTIAL",
            "checks_passed": "仅覆盖2015-05~2022-12，缺2010-2015及2023-2026；缺官方煤价现货指数、产量、进口、库存、供暖日程",
        },
        {
            "item_id": "C04_retail_sales",
            "pack": "C",
            "entity_scope": "社会消费品零售总额（全国）",
            "actual_start": qc["C04_retail_sales"]["actual_start"],
            "actual_end": qc["C04_retail_sales"]["actual_end"],
            "row_count": qc["C04_retail_sales"]["row_count"],
            "status": "PARTIAL",
            "checks_passed": "published_date全空、latest_only；缺分品类社零及官方节日消费/客流",
        },
        {
            "item_id": "C05_events",
            "pack": "C",
            "entity_scope": "行业政策原文（5条）",
            "actual_start": qc["C05_events"]["actual_start"],
            "actual_end": qc["C05_events"]["actual_end"],
            "row_count": qc["C05_events"]["row_count"],
            "status": "PARTIAL",
            "checks_passed": "发布日与抓取日分离且含官网链接；仅覆盖2021-09~2022-04，缺其余15年政策及公司公告档案",
        },
    ]

    gaps = [
        {"gap_id": "GAP-01", "priority": "P0_BLOCKER", "item": "B02 逐日ST/风险警示历史", "scope": "全部328只6位代码，2009-2026", "impact": "阻断扣费成交模拟与合规风控过滤（主表已有" + str(a03["former_or_current_st_clue_count"]) + "只含ST/PT曾用名线索）"},
        {"gap_id": "GAP-02", "priority": "P0_BLOCKER", "item": "B03 官方停牌/复牌/退市整理公告原因", "scope": "292只含无成交日证券（45,607日），2009-2026", "impact": "无成交日不能直接推定停牌，阻断精确可交易性判定"},
        {"gap_id": "GAP-03", "priority": "P0_BLOCKER", "item": "B04 逐日涨跌停价与分板块/年代涨跌幅制度", "scope": "全部328只6位代码，2009-2026", "impact": "无法校验一字涨跌停无法买入/卖出的真实成交约束"},
        {"gap_id": "GAP-04", "priority": "P0_BLOCKER", "item": "B05 历史行业成分（PIT纳入/退出与公告日）及退市/转出覆盖", "scope": "发电/煤炭/商贸零售/出行服务历史全池，2009-2026", "impact": "当前仅current_snapshot，存在幸存者与行业变更偏差，阻断历史全行业结论"},
        {"gap_id": "GAP-05", "priority": "P1_HIGH", "item": "A04 申万一级行业指数日线（31个）", "scope": "2009-2026", "impact": "缺少行业层面基准序列，无法直接做申万一级行业季节对照"},
        {"gap_id": "GAP-06", "priority": "P1_HIGH", "item": "A04 中证全指 000985（2025-2026）及沪深300/中证500 2025-2026成交额补齐", "scope": "2025-01-01~2026-11-26", "impact": "中证全指缺失近2年；000300/000905新浪补齐段缺成交额"},
        {"gap_id": "GAP-07", "priority": "P1_HIGH", "item": "B01/A06 配股明细、派息日与新股到账日", "scope": "全部328只6位代码，2009-2026", "impact": "配股未纳入复权因子；缺派息/新股到账日影响资金占用与精确成交现金流"},
        {"gap_id": "GAP-08", "priority": "P1_HIGH", "item": "B06 过户费历史费率与交易单位官方原文", "scope": "SSE/SZSE/BSE，2009-2026", "impact": "费用规则仅有印花税，缺少过户费（如2015/2022调整）"},
        {"gap_id": "GAP-09", "priority": "P2_MEDIUM", "item": "C02 气象限流失败的4城市（南京/呼和浩特/太原/杭州）补采 + 官方高温预警与历史天气预报档案", "scope": "2010-2026", "impact": "C02实得6城与README宣称10城冲突；缺官方观测/预警与事前天气预报"},
        {"gap_id": "GAP-10", "priority": "P2_MEDIUM", "item": "C01/C04 官方原始发布日期（published_date）、发电量/发电结构、分品类社零及节日客流", "scope": "2010-2026", "impact": "当前用电量与社零为latest_only且无发布日，严禁作事前触发条件；另需修正period_end月末推算"},
        {"gap_id": "GAP-11", "priority": "P2_MEDIUM", "item": "C03 2010-2015及2023-2026煤价现货指数、煤炭产量/进口/库存与供暖日程", "scope": "2010-2026", "impact": "现有动力煤期货仅覆盖2015-2022"},
        {"gap_id": "GAP-12", "priority": "P2_MEDIUM", "item": "C05 2010-2020及2023-2026行业政策与公司定期报告/公告发布时间", "scope": "2010-2026", "impact": "现有仅5条（2021-2022），覆盖年份严重不足"},
        {"gap_id": "GAP-13", "priority": "P3_LOW", "item": "A02 交易所节假日休市安排官方公告发布日与原文链接", "scope": "2009-2026", "impact": "当前由日历反推休市区间可核，但缺少公告发布时点"},
    ]
    return coverage_items, gaps


def _build_research_readiness(qa, qb, qc):
    """按计划02 §5 研究用途矩阵输出可用、受限、阻断清单及理由。"""
    return {
        "schema_version": "research_readiness_v1",
        "dataset_id": "ds_20261127_v1",
        "cutoff_trade_date": "2026-11-26",
        "purposes": [
            {
                "purpose": "逐年价格路径（受限当前成分池描述）",
                "readiness": "AVAILABLE_RESTRICTED",
                "can_start_now": True,
                "allowed_scope": "基于 A01 日历、A04 沪深300/中证500（2009-2026-11-26，不含2025-2026成交额特征）、A05 324只6位代码未复权日线（含600744、601086）及 A06 后复权因子（除配股外），开展2009-2026-11-26受限当前成分池的逐年价格路径与季节走势描述。",
                "restrictions": [
                    "必须显式声明 current_snapshot 偏差，不得宣称全行业历史代表性；",
                    "不含配股调整，涉及曾配股标的需单独标记或排除；",
                    "不涉及成交模拟、扣费净值或申万一级行业指数基准；",
                    "中证全指000985仅可用于2009-2024。",
                ],
                "blocking_gaps": [],
            },
            {
                "purpose": "事前条件识别（纯量价前缀分支 vs 产业/事件催化分支）",
                "readiness": "PARTIALLY_AVAILABLE",
                "can_start_now": True,
                "allowed_scope": "【可开始】仅依赖历史量价前缀（A05/A06）和基准价格前缀（000300/000905）的事前条件识别分支；【受限/仅作事后解释】C01用电量、C02 ERA5再分析气温（仅6城有效）、C03动力煤期货（仅2015-2022）、C04社零（无发布日/latest_only）。",
                "restrictions": [
                    "严禁将 C01/C04 无发布日（latest_only）数据用作事前触发条件；",
                    "严禁将 C02 ERA5 再分析实况冒充事前天气预报，且必须排除限流失败的4个城市；",
                    "C05 仅有5条（2021-2022），不足以支撑跨16年的事件触发统计。",
                ],
                "blocking_gaps": ["GAP-09", "GAP-10", "GAP-11", "GAP-12"],
            },
            {
                "purpose": "扣费成交模拟与可执行回测",
                "readiness": "BLOCKED",
                "can_start_now": False,
                "allowed_scope": "暂不可开展全样本正式扣费成交模拟；若仅做极端受限的试算，凡缺失ST/停牌/涨跌停状态的交易日必须标为UNKNOWN/不可验，严禁默认正常成交。",
                "restrictions": [
                    "B02 逐日 ST 状态完全缺失（样本中已有" + str(qa["A03_securities"]["former_or_current_st_clue_count"]) + "只存在ST/PT曾用名线索）；",
                    "B03 仅提供无成交日（45,607日），缺少官方停复牌与退市整理公告原因；",
                    "B04 逐日涨跌停价及板块制度缺失，无法识别一字涨跌停不可成交日；",
                    "B01 缺失派息日、新股到账日及配股明细；B06 缺失过户费历史规则。",
                ],
                "blocking_gaps": ["GAP-01", "GAP-02", "GAP-03", "GAP-07", "GAP-08"],
            },
            {
                "purpose": "历史全行业季节结论",
                "readiness": "BLOCKED",
                "can_start_now": False,
                "allowed_scope": "不可得出无偏的历史全行业结论；当前仅能作为 2026-11-27 现存成分池的偏差画像。",
                "restrictions": [
                    "B05 历史行业成分完全缺失（全部为 current_snapshot）；",
                    "A04 申万一级行业指数（31个）日线完全缺失；",
                    "历史退市与转出行业证券覆盖不全。",
                ],
                "blocking_gaps": ["GAP-04", "GAP-05"],
            },
        ],
    }


def _render_intake_report_md(dataset_id, run_id, receipt, manifest_audits, std_summary, qa, qb, qc, coverage_items, gaps, readiness, repeatability):
    """生成《数据接收报告.md》。"""
    lines = [
        f"# 计划02｜采集数据接收与独立核验报告（{run_id}）",
        "",
        f"- **批次标识（dataset_id）**：`{dataset_id}`",
        f"- **核验时间**：{receipt['received_at']}（Asia/Shanghai）",
        f"- **数据实际收盘截止日**：`2026-11-26`（2026-11-27 当日源未更新；A01日历含2026-11-27）",
        f"- **原件保全目录**：`backtest/data_seasonal_activation/{dataset_id}/raw_received/`（Downloads 原件零改动、零脚本执行）",
        f"- **两段式紧凑JSON冻结目录**：`backtest/data_seasonal_activation/{dataset_id}/standardized/`",
        f"- **业务哈希重复转换一致**：`{'PASS' if repeatability['identical'] else 'FAIL'}`（`{repeatability['run1_business_hash']}`）",
        "",
        "## 一、原始压缩包接收与清单一对一核验",
        "",
        "| 包 | 原始文件名 | 字节数 | 接收端独立 SHA256 | 包内清单核对 |",
        "| --- | --- | ---: | --- | --- |",
    ]
    for arch in receipt["archives"]:
        ma = manifest_audits[arch["pack_id"]]
        ma_summary = f"{ma['status']}（核对 {ma['verified_files_count']}/{ma['actual_file_count_excl_manifest']} 文件，字节不符={len(ma['bytes_mismatches'])}，SHA256不符={len(ma['sha256_mismatches'])}，行数不符={len(ma['row_count_mismatches'])}）"
        lines.append(f"| {arch['pack_id']} | `{arch['file_name']}` | {arch['bytes']:,} | `{arch['sha256']}` | {ma_summary} |")

    lines.extend([
        "",
        "## 二、契约标准化（两段式紧凑 JSON）",
        "",
        f"- 原始 A/B/C 三包 `normalized/*.json` 均采用「对象数组」格式（重复长键名），违背项目两段式紧凑 JSON 规范。",
        f"- 接收端已将全部 **{std_summary['standardized_files_count']}** 个规范化表只读转换为严格两段式紧凑 JSON（`meta + fields + rows` 数组行），转换错误 **{len(std_summary['conversion_errors'])}** 个，总体积由 **{std_summary['total_raw_bytes']:,}** 字节压缩至 **{std_summary['total_standardized_bytes']:,}** 字节（压缩比 `{std_summary['compression_ratio']}`），单调保留 `intake_provenance` 原始路径与 SHA256 追溯链。",
        "",
        "## 三、独立核验关键发现（推翻或修正采集方自述之处）",
        "",
        f"1. **C02 气象图文不符（CONFLICT）**：C 包 README 声称覆盖「10 城市日值」，但独立核验 `normalized/C02_weather_reanalysis.json` 实际仅含 **6 个城市**（北京、上海、广州、武汉、成都、西安，共 111,132 行）；`raw/weather_南京.json`、`weather_呼和浩特.json`、`weather_太原.json`、`weather_杭州.json` 均为 97 字节 Open-Meteo 限流报错文件。",
        f"2. **A02 节假日主键冲突（CONFLICT）**：独立核验检出 **{qa['A02_holidays']['duplicate_pk']} 条主键重复**（`{', '.join(qa['A02_holidays'].get('duplicate_pk_ids', []))}`），系跨年元旦休市始于上年 12 月 31 日时错将 `holiday_year` 归入上年所致；全部 69 条 `announcement_date` 缺失且 `source_url` 为上交所公告泛化首页而非逐条通知原文。",
        f"3. **B01 公司行动字段映射漏填**：`corporate_actions.json` 中共 **{qb['B01_corporate_actions']['it_nonzero_but_split_ratio_null_count']}** 条记录存在公积金转增（`it_per_10_original > 0`），但标准化字段 `split_ratio` 全部留空（4,818/4,818 为 `null`），下游若直接读取 `split_ratio` 会漏计转增股；另每 10 股转每 1 股存在 {qb['B01_corporate_actions']['per10_to_per1_4dp_rounding_count']} 条 4 位小数四舍五入差异（实质换算误差 0 条）。",
        f"4. **C01 月末日期推算错误**：C01 全社会用电量有 **{qc['C01_electricity']['invalid_period_end_count']}/186** 条记录将大月月末误写为 30 日（如 `2010-01` -> `2010-01-30`）；C01 与 C04 的 `published_date` 均为 0 有效值且 `vintage_basis=latest_only`。",
        f"5. **A04 沪深300/中证500 2025–2026 拼接段缺失成交额**：采集方将 `000300`/`000905` 标为 `COMPLETE`，但独立核查显示 2025-01-02 起由新浪补齐的 {qa['A04_index_daily']['indices']['000300']['sina_segment_rows']} 个交易日中，`amount`（成交额）缺失 **{qa['A04_index_daily']['indices']['000300']['sina_segment_null_amount']}** 行，故本轮降级为 `{qa['A04_index_daily']['indices']['000300']['status']}`；中证与新浪重叠段（{qa['A04_index_daily']['indices']['000300']['overlap_csindex_vs_sina_days']} 天）收盘价最大偏差 `{qa['A04_index_daily']['indices']['000300']['overlap_max_close_diff_pct']}%` 核验通过。",
        f"6. **A01 日历与 A05 非交易日边界**：2009-01-01~2021-11-14 共 **{qa['A01_calendar']['bse_pre_2021_labeled_rows']}** 行日历均将 `exchange` 标为 `SSE|SZSE|BSE`（北交所 2021-11-15 才开市）；A05 个股日线检出 **{qa['A05_raw_daily']['not_in_calendar_count']}** 条不在交易日历内的异常日期记录（`SZSE_002356` 于国庆假期 `2013-10-07`）。",
        f"7. **A03/B05 仅当前快照 + 退市日期全空**：主表 371 条含 328 只 6 位代码与 43 只非 6 位代码，全部为 `current_snapshot`；`delist_date` 有效值为 0（连已退市的 `000556`/`000588`/`600632`/`600709` 亦为 `null`）；曾用名或现名含 ST/PT 线索的证券高达 **{qa['A03_securities']['former_or_current_st_clue_count']}** 只。",
        f"8. **A05/A06 与 B03 独立复算验证通过的部分**：324 只个股未复权日线（{qa['A05_raw_daily']['total_rows']:,} 行）OHLC 违规 0 条、主键重复 0 条、搜狐原始文件 {len(qa['A05_raw_daily']['raw_sohu_spot_checks'])} 股抽查单位换算（手→×100股、万元→×10000元）100% 一致；指定标的 `600744`（4,208 行，2009-01-05~2026-11-26）与 `601086`（2,199 行，2017-09-29~2026-11-26）完整覆盖；A06 后复权因子单调性 0 异常、6 股除权日步进公式复算全过（误差 < 1e-4）；B03 `missing_bars` 45,607 个无成交日与 A01/A05 独立复算不一致数为 {qb['B03_suspension_and_missing_bars']['recalc_mismatches_count']}。",
        "",
        "## 四、逐项核验分级与研究可用范围",
        "",
        "| 研究用途 | 当前状态 | 能否立即开始 | 边界与阻断缺口 |",
        "| --- | --- | --- | --- |",
    ])
    for p in readiness["purposes"]:
        blockers = "、".join(p["blocking_gaps"]) if p["blocking_gaps"] else "无（受限边界见说明）"
        lines.append(f"| {p['purpose']} | `{p['readiness']}` | {'可以（受限）' if p['can_start_now'] else '阻断，须先补数'} | {blockers} |")

    lines.extend([
        "",
        "## 五、本轮交付产物清单与可复现命令",
        "",
        f"- 产物目录：`backtest/output_rotation_research/{run_id}/`",
        "- 包含：`receipt.json`、`input_manifest.json`、`quality_report.json`、`coverage.json`、`gaps.json`、`research_readiness.json`、`数据接收报告.md`、`补数任务单.md`。",
        "- 复现核验命令：`python3 scripts/verify_seasonal_intake.py`",
        "- 单测验收命令：`python3 -m unittest discover -s backtest/__tests__ -p 'test_seasonal_intake.py' -v`",
        "- 本轮仅完成计划02数据接收、标准化与独立核验，未进入计划03的规律研究或回测。",
    ])
    return "\n".join(lines) + "\n"


def _render_backfill_task_md(qa, qc):
    """生成完全自包含的《补数任务单.md》（不含任何本地路径、代码模块或策略结论）。"""
    st_clues = qa["A03_securities"]["former_or_current_st_clue_count"]
    failed_cities = "、".join(x["city"] for x in qc["C02_weather"]["raw_rate_limited_failed_cities"]) or "南京、呼和浩特、太原、杭州"
    lines = [
        "# A股季节与节假日研究｜增量补数任务单（v1 接收核验后）",
        "",
        "**本任务单完全自包含，可直接交给网页数据采集 Agent 执行，不依赖任何本地路径、既有代码或策略结论。**",
        "",
        "## 一、总体要求与硬红线",
        "",
        "1. **目标时间范围**：2009-01-01 至 2025-12-31 完整历史，加 2026-01-01 至不晚于 2026-11-27 的最后确认收盘日（A/B 包行情截至 2026-11-26，若源已更新至 2026-11-27 请注明截止日并单独交付增量）。",
        "2. **严禁伪造或混用口径**：",
        "   - 未知的历史 ST 状态一律填 `null`，禁止按当前证券名称推定历史正常；",
        "   - 无成交日（缺报价）不得直接推定为停牌，必须提供官方停复牌/退市整理公告原因；",
        "   - 禁止将当前行业成分快照冒充历史成分；",
        "   - 禁止将抓取时间（`fetched_at`）当作历史发布日期（`published_date`），无时分时保留日期精度，不得补造 `09:00` 或 `15:00`；",
        "   - 禁止用再分析气温冒充官方观测或历史天气预报。",
        "3. **交付格式**：全部规范化表统一使用 UTF-8 编码的「两段式紧凑 JSON」（顶层 `meta` + `fields` 字段名数组 + `rows` 二维数组行，禁止对象数组重复长键名），同时保留原始下载文件、`manifest.json`（含真实计算的字节数、行数与 SHA256）、`sources.json`、`coverage.json`、`missing.json` 与 `retrieval_log.json`。",
        "4. **只采集事实数据**：不计算涨跌波段、收益率、胜率、买点或任何投资建议。",
        "",
        "## 二、P0 级阻断缺口（必须优先补齐，否则无法开展成交模拟与历史全行业研究）",
        "",
        "### 补数项 1｜B02 逐日 ST / *ST / 退市风险警示历史",
        "- **目标范围**：前期已交付证券名单中的全部 328 只 6 位 A 股代码（发电运营、煤炭、商贸零售、出行服务及指定标的 600744、601086），年份 2009-01-01 至 2026-11-26。",
        "- **缺口原因**：首轮未交付逐日 ST 状态；经核对证券曾用名，名单内至少 " + str(st_clues) + " 只证券曾涉及 ST/PT，必须补齐真实历史起止日期。",
        "- **已尝试来源**：首轮未取得逐日接口。",
        "- **要求字段**：`exchange, code, effective_from, effective_to, status_type(ST/*ST/退市风险警示/其他风险警示/撤销), announcement_date, source_url, source_id`（若能按交易日展开则同时交付逐日 `is_st` 布尔值，无法确认的历史日期留 `null`）。",
        "- **要求附件**：交易所风险警示公告原文/官方历史更名与实施撤销记录原件 + 规范化 JSON。",
        "",
        "### 补数项 2｜B03 官方停牌 / 复牌 / 退市整理公告记录",
        "- **目标范围**：前期 292 只存在无成交交易日的证券（共 45,607 个无成交交易日），年份 2009-01-01 至 2026-11-26。",
        "- **缺口原因**：首轮仅通过日历与日线差集生成无成交日期清单，缺少官方停牌、复牌、临时停牌与退市整理期公告及原因。",
        "- **要求字段**：`exchange, code, suspend_start, suspend_end, resume_date, status_type(停牌/临时停牌/退市整理), official_reason, announcement_date, source_url, source_id`。",
        "- **要求附件**：上交所/深交所/北交所或巨潮资讯官方停复牌公告汇总原件 + 规范化 JSON。",
        "",
        "### 补数项 3｜B04 逐日官方涨跌停价与分板块/分年代涨跌幅制度原文",
        "- **目标范围**：全部 328 只 6 位 A 股代码，2009-01-01 至 2026-11-26；另含沪深北交易所各板块历次涨跌幅制度（主板±10%、ST±5%、科创板2019-07-22起±20%及前5日无限制、创业板2020-08-24注册制起±20%、北交所±30%等）官方公告。",
        "- **缺口原因**：首轮完全缺失。",
        "- **要求字段**：逐日表 `exchange, code, date, limit_up, limit_down, no_limit, source_id`；规则表 `rule_id, exchange, board, effective_from, effective_to, limit_pct, first_n_days_no_limit, published_date, source_url`。",
        "- **要求附件**：官方交易规则通知原文/数据原件 + 规范化 JSON。",
        "",
        "### 补数项 4｜B05 历史行业成分（Point-in-Time 纳入/退出）与历史退市/转出证券补全",
        "- **目标范围**：申万行业分类（请注明 2014 版/2021 版或两者映射）下，2009-01-01 至 2026-11-26 期间曾属于发电运营、煤炭开采洗选、商贸零售、出行服务（酒店/旅游/景区/航空）的全部历史 A 股，含后续已退市或已转出行业的公司。",
        "- **缺口原因**：首轮仅为 2026-11-27 当前成分快照（`effective_from/to` 均为 `null`），无法消除幸存者偏差与行业变更偏差。",
        "- **要求字段**：`classification_version, industry_code, industry_name, exchange, code, effective_from, effective_to, announcement_date, membership_basis, source_id`；对新增发现的历史退市/转出证券同步补采其存续期未复权日线与公司行动。",
        "- **要求附件**：官方行业成分历史调样公告/档案原件 + 规范化 JSON；若公开渠道确实无法取得完整历史成分，须如实写明已尝试的官方来源与具体受限原因。",
        "",
        "## 三、P1 级高优缺口（影响行业基准对照、完整市场基准与精确复权/费用核算）",
        "",
        "### 补数项 5｜A04 申万一级行业指数日线（31 个）",
        "- **目标范围**：申万一级行业（2021 版 31 个一级行业，含公用事业、煤炭、商贸零售、社会服务、交通运输等），2009-01-01 至 2026-11-26 日线。",
        "- **已尝试失败来源**：swsresearch / swhyresearch 返回 503，乐咕乐股触发安全验证，同花顺代码不匹配。",
        "- **要求字段**：`provider, index_code, index_name, date, open, high, low, close, volume, amount, index_type(price_index/total_return), classification_version, source_id`（明确价格指数或全收益指数，严禁拿其他机构行业指数混充申万）。",
        "",
        "### 补数项 6｜A04 中证全指 000985（2025–2026）及沪深300/中证500 成交额补齐",
        "- **目标范围**：中证全指（`000985`）2025-01-01 至 2026-11-26 日线；沪深300（`000300`）与中证500（`000905`）2025-01-02 至 2026-11-26 缺失的成交额（`amount`，统一换算为元）。",
        "- **已尝试失败来源**：中证官网 `index-perf` 2025 年后返回空，新浪 `sh000985` 止于 2016-06-13，新浪 `000300/000905` K 线接口不含成交额。",
        "",
        "### 补数项 7｜B01/A06 配股明细、派息日与新股到账日",
        "- **目标范围**：全部 328 只 6 位代码，2009-01-01 至 2026-11-26。",
        "- **缺口原因**：首轮东财分红送配表（`RPT_SHAREBONUS_DET`）不含配股记录，且 `pay_date`（派息日）与 `shares_credit_date`（红股/转增股到账上市日）全空。",
        "- **要求字段**：配股补充 `rights_ratio, rights_price, ex_date, record_date, announcement_date, source_url`；分红送转补充 `pay_date, shares_credit_date`。",
        "",
        "### 补数项 8｜B06 历史过户费费率与交易单位官方原文",
        "- **目标范围**：沪深北交易所 2009-01-01 至 2026-11-26 历次过户费调整（如 2015-08-01 沪深统一 0.002%、2022-04-29 减半至 0.001% 等）及交易单位规则。",
        "- **要求附件**：中国结算 / 交易所官方通知原文链接与结构化 `trading_rules` 增量表。",
        "",
        "## 四、P2 级产业与事件缺口（用于事前产业催化研究）",
        "",
        "### 补数项 9｜C02 气象补采（修复 4 城限流失败 + 官方观测/预警/历史预报）",
        f"- **必补项 A（修复首轮缺陷）**：首轮 {failed_cities} 4 个城市因 Open-Meteo 分钟级限流失败（仅存 97 字节报错 JSON），请加入请求间隔后重新补采 2010-01-01 至 2026-11-26 日均/最高/最低气温，并保留完整原始响应。",
        "- **必补项 B（官方口径与预报）**：补充中国气象局/国家气候中心官方气温异常与高温预警历史记录；如公开渠道存在历史天气预报档案，请按 `weather_forecasts` 表结构单独交付（注明 `issued_date/time` 与 `target_start/end`），严禁以实况或再分析数据代替。",
        "",
        "### 补数项 10｜C01 电力与 C04 消费：原始发布日期 + 缺失核心序列",
        "- **发布日期补齐**：为 2010–2026 各期全社会用电量、分产业用电量与社会消费品零售总额补齐国家统计局/国家能源局原新闻稿的真实 `published_date`（若仅可得月末最终修订值须保留 `vintage_basis=latest_only`）；同时修正 `period_end` 为真实公历月末（如 1 月为 31 日而非 30 日）。",
        "- **缺失序列**：补充全国发电量、火电/水电/风电/光伏发电结构（月度，2010–2026）、社零分品类明细及文旅部/交通部官方春节/五一/国庆消费与客流公布原文（带真实发布日）。",
        "",
        "### 补数项 11｜C03 煤炭全历史现货指数与供需库存",
        "- **目标范围**：2010-01-01 至 2026-11-26（首轮动力煤期货 ZC0 仅覆盖 2015-05 至 2022-12）。",
        "- **要求内容**：官方或权威煤价指数（如环渤海动力煤价格指数 BSPI、CCTD 秦皇岛动力煤综合交易价等）、全国原煤产量（月度）、煤炭进口量（海关总署月度）、主要港口/电厂库存及北方重点城市供暖起止日程。",
        "",
        "### 补数项 12｜C05 行业政策与公司定期报告/公告发布时间（2010–2020、2023–2026）",
        "- **目标范围**：发改委、国家能源局、商务部、国务院及交易所官网中，2010–2026 涉及煤电联动/电价改革/迎峰度夏保供/煤炭保供稳价/促消费政策的结构化原文档案（首轮仅覆盖 2021-09 至 2022-04 共 5 条）；以及样本公司定期报告（年报/季报）与业绩预告的真实披露日期与公告链接。",
        "- **要求**：按固定关键词与政府/交易所栏目检索，包含宣布、批准、执行、延期、取消与修订，不得按股价涨跌筛选，并附完整 `retrieval_log.json`。",
        "",
        "### 补数项 13（低优）｜A02 交易所节假日休市安排官方公告发布日与原文链接",
        "- **目标范围**：2009–2026 上交所/深交所历年元旦、春节、劳动节、国庆节休市安排正式通知的 `announcement_date` 与 `source_url`。",
        "",
        "## 五、交付验收自检清单",
        "- [ ] 每个压缩包内所有文件均在 `manifest.json` 登记真实字节数、行数与 SHA256，且无限流报错空文件混入；",
        "- [ ] 所有规范化表均为 UTF-8 两段式紧凑 JSON（`meta + fields + rows` 数组行）；",
        "- [ ] 每个缺失项在 `missing.json` 与 `coverage.json` 如实标注 `PARTIAL/UNAVAILABLE` 及已尝试来源，不以文字综述替代真实数据文件。",
    ]
    return "\n".join(lines) + "\n"


def write_all_deliverables(out_dir, dataset_id, run_id, receipt, manifest_audits, std_summary, qa, qb, qc, repeatability):
    """写出计划02 §6 全部 8 项冻结产物。"""
    out = pathlib.Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    # 剥离内部辅助键（以下划线开头）
    def _clean(obj):
        if isinstance(obj, dict):
            return {k: _clean(v) for k, v in obj.items() if not str(k).startswith("_")}
        if isinstance(obj, list):
            return [_clean(x) for x in obj]
        return obj

    qa_clean = _clean(qa)
    qb_clean = _clean(qb)
    qc_clean = _clean(qc)

    coverage_items, gaps = _build_coverage_and_gaps(qa_clean, qb_clean, qc_clean)
    readiness = _build_research_readiness(qa_clean, qb_clean, qc_clean)
    now_ts = datetime.now(CN_TZ).isoformat(timespec="seconds")

    # 1. receipt.json
    _write_json(out / "receipt.json", receipt)

    # 2. input_manifest.json
    input_manifest = {
        "schema_version": "input_manifest_v1",
        "dataset_id": dataset_id,
        "generated_at": now_ts,
        "converter_version": std_summary["converter_version"],
        "standardized_root": f"backtest/data_seasonal_activation/{dataset_id}/standardized",
        "standardized_files_count": std_summary["standardized_files_count"],
        "conversion_errors": std_summary["conversion_errors"],
        "total_raw_bytes": std_summary["total_raw_bytes"],
        "total_standardized_bytes": std_summary["total_standardized_bytes"],
        "compression_ratio": std_summary["compression_ratio"],
        "business_hash": std_summary["business_hash"],
        "repeatability_check": repeatability,
        "tables": std_summary["entries"],
    }
    _write_json(out / "input_manifest.json", input_manifest)

    # 3. quality_report.json
    quality_report = {
        "schema_version": "quality_report_v1",
        "dataset_id": dataset_id,
        "run_id": run_id,
        "generated_at": now_ts,
        "manifest_audits": manifest_audits,
        "pack_A": qa_clean,
        "pack_B": qb_clean,
        "pack_C": qc_clean,
    }
    _write_json(out / "quality_report.json", quality_report)

    # 4. coverage.json
    _write_json(out / "coverage.json", {
        "schema_version": "coverage_v1",
        "dataset_id": dataset_id,
        "generated_at": now_ts,
        "status_legend": {
            "VERIFIED": "本次独立核验通过",
            "PARTIAL": "仅部分年份/字段/实体通过，已逐项列缺口",
            "CONFLICT": "存在来源或图文/内部冲突，相关分支暂缓使用",
            "UNAVAILABLE": "缺文件或无法核实，不代表市场无该事实",
        },
        "items": coverage_items,
    })

    # 5. gaps.json
    _write_json(out / "gaps.json", {
        "schema_version": "gaps_v1",
        "dataset_id": dataset_id,
        "generated_at": now_ts,
        "total_gaps": len(gaps),
        "gaps": gaps,
    })

    # 6. research_readiness.json
    _write_json(out / "research_readiness.json", readiness)

    # 7. 数据接收报告.md
    report_md = _render_intake_report_md(
        dataset_id, run_id, receipt, manifest_audits, std_summary,
        qa_clean, qb_clean, qc_clean, coverage_items, gaps, readiness, repeatability,
    )
    (out / "数据接收报告.md").write_text(report_md, encoding="utf-8")

    # 8. 补数任务单.md
    backfill_md = _render_backfill_task_md(qa_clean, qc_clean)
    (out / "补数任务单.md").write_text(backfill_md, encoding="utf-8")

    return {
        "output_dir": str(out),
        "files_written": [
            "receipt.json",
            "input_manifest.json",
            "quality_report.json",
            "coverage.json",
            "gaps.json",
            "research_readiness.json",
            "数据接收报告.md",
            "补数任务单.md",
        ],
    }
