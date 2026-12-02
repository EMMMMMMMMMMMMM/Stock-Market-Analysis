"""视频方法提取与季节启动联合复验：冻结协议、文字稿来源声明与输入清单构建模块。"""

from __future__ import annotations

import hashlib
import json
import pathlib
import subprocess
from typing import Any


DIRECTIONS_SPEC: list[dict[str, Any]] = [
    {
        "direction_id": "E_power",
        "name": "发电运营（4–8月主窗）",
        "group_id": "E",
        "role": "primary",
        "window_type": "calendar_months",
        "start_mmdd": "04-01",
        "end_mmdd": "08-31",
        "sw_proxy": "801160",
    },
    {
        "direction_id": "E_power_out",
        "name": "发电运营（窗外对照：1–3月及9–12月）",
        "group_id": "E",
        "role": "out_of_window_control",
        "window_type": "out_of_calendar_months",
        "exclude_start_mmdd": "04-01",
        "exclude_end_mmdd": "08-31",
        "sw_proxy": "801160",
    },
    {
        "direction_id": "C_coal",
        "name": "煤炭（7–12月）",
        "group_id": "C",
        "role": "transfer",
        "window_type": "calendar_months",
        "start_mmdd": "07-01",
        "end_mmdd": "12-31",
        "sw_proxy": "801950",
    },
    {
        "direction_id": "R_spring",
        "name": "商贸零售·春节前40日",
        "group_id": "R",
        "role": "transfer",
        "window_type": "pre_holiday",
        "holiday": "春节",
        "lookback_td": 40,
        "sw_proxy": "801200",
    },
    {
        "direction_id": "R_labor",
        "name": "商贸零售·五一前40日",
        "group_id": "R",
        "role": "transfer",
        "window_type": "pre_holiday",
        "holiday": "劳动节",
        "lookback_td": 40,
        "sw_proxy": "801200",
    },
    {
        "direction_id": "R_national",
        "name": "商贸零售·国庆前40日",
        "group_id": "R",
        "role": "transfer",
        "window_type": "pre_holiday",
        "holiday": "国庆节",
        "lookback_td": 40,
        "sw_proxy": "801200",
    },
    {
        "direction_id": "T_spring",
        "name": "出行服务·春节前40日",
        "group_id": "T",
        "role": "transfer",
        "window_type": "pre_holiday",
        "holiday": "春节",
        "lookback_td": 40,
        "sw_proxy": "801210",
    },
    {
        "direction_id": "T_labor",
        "name": "出行服务·五一前40日",
        "group_id": "T",
        "role": "transfer",
        "window_type": "pre_holiday",
        "holiday": "劳动节",
        "lookback_td": 40,
        "sw_proxy": "801210",
    },
    {
        "direction_id": "T_national",
        "name": "出行服务·国庆前40日",
        "group_id": "T",
        "role": "transfer",
        "window_type": "pre_holiday",
        "holiday": "国庆节",
        "lookback_td": 40,
        "sw_proxy": "801210",
    },
]


def sha256_bytes(data: bytes) -> str:
    """计算字节流 SHA-256 十六进制摘要。"""
    return hashlib.sha256(data).hexdigest()


def sha256_path(path: pathlib.Path) -> str | None:
    """计算单个文件的 SHA-256，不存在则返回 None。"""
    if not path.exists() or not path.is_file():
        return None
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def build_source_claims(repo_root: pathlib.Path) -> dict[str, Any]:
    """根据文字稿逐条索引构建可追溯的 source_claims.json（显式区分文字稿明示/研究代理/文字冲突）。"""
    index_path = repo_root / "docs/待实现的计划/研究报告_野人视频文字稿逐条研究索引.md"
    claims = [
        {
            "claim_id": "C_23_24_TURNOVER_PERSISTENCE",
            "entry_ids": [23, 24],
            "source_lines": ["L276", "L315"],
            "published_dates": ["2026-09-11", "2026-06-04"],
            "text_meaning": "识别市场主线需看板块成交额连续三天居前（#23图文卡）及市场放量与板块持续性（#24）。",
            "classification": "研究代理",
            "earliest_available_at": "15:00_close",
            "metric_definition": "A1: PIT行业A股总成交额 / 同口径市场成交额(主规格缺全市场成交额表时单列缺口，另以中证全指000985成交额作代理) > 前20个有效市场交易日中位数；A3: 连续3个市场交易日均满足A1。",
            "denominator": "000985 中证全指日成交额（元，代理分母；全市场A股总成交额独立记缺口）",
            "usage": "主检验核心条件（A3）与首次提示对照（A1）",
            "ambiguity_and_decision": "#23原文写‘板块居前’但当前数据无全行业可比成交额排行，按方案§4.2冻结为历史份额中位数代理，并明确标注为研究代理。",
        },
        {
            "claim_id": "C_23_24_SECTOR_BREADTH",
            "entry_ids": [23, 24],
            "source_lines": ["L276", "L315"],
            "published_dates": ["2026-09-11", "2026-06-04"],
            "text_meaning": "板块启动时呈现多股批量走强与赚钱效应扩散，而非单票孤立表现。",
            "classification": "研究代理",
            "earliest_available_at": "15:00_close",
            "metric_definition": "B: 当日PIT非确认停牌成员收盘到收盘（含公司行动后复权）跑赢000985当日收益的家数严格超过有效分母50%；缺数据留分母做上下界判定，跨50%记UNKNOWN，恰好50%为未满足。",
            "denominator": "当日有效PIT非确认停牌成分股总数",
            "usage": "主检验扩散条件（B）与四格对照（A3+B / 仅A3 / 仅B / 均无）",
            "ambiguity_and_decision": "#23口播另提‘盘初首板潮’与‘次日竞价溢价’，因可得时点与日线收盘不同，分别拆开登记并保留数据缺口说明。",
        },
        {
            "claim_id": "C_05_41_56_59_LEADER_VS_ORDINARY",
            "entry_ids": [5, 41, 56, 59],
            "source_lines": ["L57", "L490", "L525", "L535"],
            "published_dates": ["2026-03-02", "2025-10-12", "2026-02-27", "2025-11-17"],
            "text_meaning": "区分核心龙头/中军容量股与普通跟随股，检验是否为少数大成交股独撑；同时区分发电行业与电网设备/算力等题材口径。",
            "classification": "研究代理",
            "earliest_available_at": "15:00_close",
            "metric_definition": "B_ex_top3: 剔除截至t-1过去20交易日成交额中位数最大的3只容量股代理后，重算剩余PIT成分股跑赢000985是否严格超过50%。",
            "denominator": "剔除事前前3大成交容量股代理后的剩余PIT非停牌成分股数",
            "usage": "广度诊断（检验是否仅由少数大股拉动）",
            "ambiguity_and_decision": "容量股代理不称为真实‘龙头’；#5/#56涉及的电网与算力题材缺少历史PIT题材映射，本轮仅用申万PIT发电行业成员核实并保留题材口径说明。",
        },
        {
            "claim_id": "C_35_63_INTRADAY_VWAP_CONFLICT",
            "entry_ids": [35, 63],
            "source_lines": ["L417", "L648"],
            "published_dates": ["2025-10-12", "2026-05-05"],
            "text_meaning": "盘中强弱承接看分时价格与均价线的相对变化；但#35与#63对弱承接低点是否继续下移的表述存在直接冲突。",
            "classification": "文字冲突",
            "earliest_available_at": "14:30_intraday",
            "metric_definition": "主检验排除低点方向；另在S12电力5分钟覆盖区间以累计成交额/累计成交股数求VWAP，对齐S12冻结峰、谷、14:30三点记录价格与VWAP相对变化连续值。",
            "denominator": "当日截至观察时点累计成交股数（为0或缺额量时标UNKNOWN）",
            "usage": "独立分钟诊断（不进入主交易规则）",
            "ambiguity_and_decision": "低点方向冲突明确排除出主检验；5分钟bar无法复原bar内触底与拉回顺序，如实标注数据粒度限制。",
        },
        {
            "claim_id": "C_15_38_AUCTION_GAP",
            "entry_ids": [15, 38],
            "source_lines": ["L169", "L440"],
            "published_dates": ["2026-06-11", "2025-11-02"],
            "text_meaning": "集合竞价量价、撤单与弱转强扫单顺序决定次日溢价与买点。",
            "classification": "文字稿明示",
            "earliest_available_at": "09:25_auction",
            "metric_definition": "需要9:15–9:25集合竞价逐笔/快照与委托队列事实；现有日线及5分钟数据不含9:25竞价与撤单数据。",
            "denominator": "N/A（数据缺口）",
            "usage": "保留缺口登记，不以开盘后5分钟bar伪造竞价信号",
            "ambiguity_and_decision": "按方案§4.7保留9:25竞价缺口，不阻断其余日线与14:30分钟检验。",
        },
        {
            "claim_id": "C_25_NEWS_TIMING",
            "entry_ids": [25],
            "source_lines": ["L326"],
            "published_dates": ["2026-05-02"],
            "text_meaning": "资金先于消息，需以独立发布时间核验消息与启动的先后关系。",
            "classification": "文字稿明示",
            "earliest_available_at": "published_date_next_td",
            "metric_definition": "仅接pack_C中带真实published_date的已发布政策/产业事实；仅有日期的消息最早次一交易日使用；严格区分有已发布消息、确认无事件与覆盖缺失。",
            "denominator": "主信号事件总数",
            "usage": "消息附加诊断",
            "ambiguity_and_decision": "pack_C中C01/C04多表缺乏完整发布日或仅15条国务院政策，覆盖不全绝不将未采到等同于没有消息。",
        },
        {
            "claim_id": "C_01_11_12_26_27_DISCIPLINE",
            "entry_ids": [1, 11, 12, 26, 27],
            "source_lines": ["L11", "L126", "L138", "L337", "L345"],
            "published_dates": ["2026-08-27", "2026-04-21", "2025-12-28", "2025-10-03", "2026-09-11"],
            "text_meaning": "买入逻辑、仓位管理、卖出逻辑分开归因；分别核算胜率、盈亏比、回撤与实际资金暴露。",
            "classification": "文字稿明示",
            "earliest_available_at": "evaluation_protocol",
            "metric_definition": "固定次日开盘等目标预算入场、第5交易日收盘按既有协议退出；分开归因窗口择时与S12同日选股。",
            "denominator": "全部可比事件与闭环交易",
            "usage": "实验设计与归因框架",
            "ambiguity_and_decision": "本轮固定退出与等目标预算，避免同时改动买点、仓位与卖点导致无法归因。",
        },
    ]
    return {
        "schema_version": "seasonal_breadth_source_claims_v1",
        "index_file": "docs/待实现的计划/研究报告_野人视频文字稿逐条研究索引.md",
        "index_sha256": sha256_path(index_path),
        "raw_transcript_sha256": "5d4797477e6e044b949c312dc4685eca9aa8fd574a3c579df710e323f7c8118b",
        "total_index_entries": 63,
        "claims_count": len(claims),
        "claims": claims,
    }


def build_inputs_manifest(
    repo_root: pathlib.Path,
    std_root: pathlib.Path,
    minute_dir: pathlib.Path | None,
    start_date: str,
    cutoff_date: str,
) -> dict[str, Any]:
    """核验并锁定代码工作树状态、标准化数据清单、分钟覆盖及 S11 权威参考状态。"""
    try:
        git_head = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=repo_root, text=True
        ).strip()
        raw_dirty = subprocess.check_output(
            ["git", "status", "--short"], cwd=repo_root, text=True
        ).splitlines()
        git_dirty = [
            ln for ln in raw_dirty
            if not ln.startswith("?? backtest/output_rotation_research/")
        ]
    except Exception:
        git_head, git_dirty = "UNKNOWN", []

    key_files = [
        "pack_A/calendar.json",
        "pack_A/holidays.json",
        "pack_A/securities.json",
        "pack_A/index_daily/000985.json",
        "pack_A/index_daily/000300.json",
        "pack_A/index_daily/000905.json",
        "pack_B/industry_membership.json",
        "pack_B/suspension_records.json",
        "pack_B/corporate_actions.json",
        "pack_B/trading_rules.json",
        "pack_B/missing_bars.json",
        "pack_C/C05_events.json",
    ]
    file_hashes: dict[str, str | None] = {}
    for rel in key_files:
        file_hashes[rel] = sha256_path(std_root / rel)

    raw_daily_cnt = len(list((std_root / "pack_A/raw_daily").glob("*.json"))) if (std_root / "pack_A/raw_daily").exists() else 0
    adj_cnt = len(list((std_root / "pack_A/adjustment_factors").glob("*.json"))) if (std_root / "pack_A/adjustment_factors").exists() else 0
    pl_cnt = len(list((std_root / "pack_B/price_limits").glob("*.json"))) if (std_root / "pack_B/price_limits").exists() else 0
    sw_cnt = len(list((std_root / "pack_A/index_daily/sw_l1").glob("*.json"))) if (std_root / "pack_A/index_daily/sw_l1").exists() else 0
    min_files = len(list(minute_dir.glob("*.json"))) if (minute_dir and minute_dir.exists()) else 0

    s11_ref_path = repo_root / "backtest/output_rotation_research/plan03_batch_concentration_20261129_v3/accounts_summary.json"
    s11_report_path = repo_root / "backtest/output_rotation_research/plan03_batch_concentration_20261129_v3/报告_同批早期强弱排序与分批集中对照.md"

    return {
        "schema_version": "seasonal_breadth_inputs_manifest_v1",
        "start_date": start_date,
        "cutoff_date": cutoff_date,
        "std_root": str(std_root.relative_to(repo_root)) if std_root.is_relative_to(repo_root) else str(std_root),
        "minute_dir": (str(minute_dir.relative_to(repo_root)) if (minute_dir and minute_dir.is_relative_to(repo_root)) else (str(minute_dir) if minute_dir else None)),
        "git_head": git_head,
        "git_status_short": git_dirty,
        "dataset_counts": {
            "raw_daily_files": raw_daily_cnt,
            "adjustment_factor_files": adj_cnt,
            "price_limit_files": pl_cnt,
            "sw_l1_index_files": sw_cnt,
            "minute_files": min_files,
        },
        "market_turnover_audit": {
            "full_a_share_market_turnover_available": False,
            "full_market_gap_note": "ds_20261128_v2 未包含沪深北全市场A股逐日总成交额表，主规格全市场分母标为 DATA_INSUFFICIENT。",
            "proxy_index": "000985",
            "proxy_index_name": "中证全指",
            "proxy_unit": "CNY",
            "proxy_note": "中证全指(000985)全段2009-01-05至2026-11-26成交额100%非空且单位为元，作为独立标注的研究代理运行，不冒充沪深两市总额。",
        },
        "s11_reference_audit": {
            "authoritative_accounts_summary_path": "backtest/output_rotation_research/plan03_batch_concentration_20261129_v3/accounts_summary.json",
            "authoritative_accounts_summary_exists": s11_ref_path.exists(),
            "s11_report_exists": s11_report_path.exists(),
            "s11_report_sha256": sha256_path(s11_report_path),
        },
        "key_file_sha256": file_hashes,
    }


def build_frozen_protocol(
    run_id: str,
    inputs_manifest: dict[str, Any],
    start_date: str = "2010-01-01",
    cutoff_date: str = "2026-11-26",
) -> dict[str, Any]:
    """构建并冻结实验协议 protocol.json（必须在读取任何新增实验收益前落盘）。"""
    manifest_hash = sha256_bytes(
        json.dumps(inputs_manifest, ensure_ascii=False, sort_keys=True).encode("utf-8")
    )
    return {
        "schema_version": "seasonal_breadth_activation_protocol_v1",
        "run_id": run_id,
        "frozen_before_outcome_inspection": True,
        "inputs_manifest_sha256": manifest_hash,
        "historical_contact_disclosure": "2010-01-01至2026-11-26全部为已接触历史，且本次新增条件基于文字稿与既有复盘构造，所有历史结果均标为探索性研究；前向验证需在协议与输入冻结后另行开展。",
        "clock_and_period": {
            "warmup_start": "2009-01-01",
            "study_start": start_date,
            "cutoff_date": cutoff_date,
            "daily_evidence_cutoff": "15:00_Asia/Shanghai_close",
            "entry_timing": "next_market_trading_day_open",
            "primary_holding_td": 5,
            "descriptive_horizons_td": [1, 3, 10],
            "calendar_basis": "pack_A/calendar.json + pack_A/holidays.json",
        },
        "directions": DIRECTIONS_SPEC,
        "conditions": {
            "A1": {
                "origin": "研究代理（源自文字稿#23/#24）",
                "definition": "S_t > median(S_{t-20..t-1})，其中 S_t = PIT行业有效A股成交额之和 / 市场成交额；基期不含当日且不得跳过未知日期拼满20日。",
                "primary_market_denominator_status": "DATA_INSUFFICIENT（缺全市场A股总成交额）",
                "proxy_market_denominator": "000985 中证全指成交额（元）",
            },
            "A3": {
                "origin": "研究代理（源自文字稿#23/#24）",
                "definition": "最近连续3个市场交易日（t-2, t-1, t）均满足 A1。",
            },
            "B": {
                "origin": "研究代理（源自文字稿#23/#24）",
                "definition": "当日PIT非确认停牌成员收盘到收盘（后复权/含公司行动）跑赢000985的家数严格超过有效分母50%；缺有效比较留分母求上下界，跨50%记UNKNOWN，恰好50%为未满足。",
            },
            "B_ex_top3": {
                "origin": "研究代理（源自文字稿#5/#41/#56/#59）",
                "definition": "剔除截至t-1过去20交易日成交额中位数最大的3只容量股代理后重算B。",
            },
            "primary_signal": "A3_AND_B",
            "lead_signal": "A1_AND_B",
            "four_cells": ["A3_AND_B", "A3_ONLY", "B_ONLY", "NEITHER"],
            "event_dedup_min_spacing_td": 5,
            "max_events_per_year": None,
        },
        "matching_control": {
            "strata": ["direction_id", "year", "month", "pre_t_minus_1_bm20_ret_sign"],
            "selection": "同层内优先选日历距离最近且未来5交易日收益区间不与已配事件重叠的 NEITHER 日；无放回；按事件日较早、控制日较早破同分；不跨年回填。",
        },
        "execution_rules": {
            "executor": "s3_execution_v2.execute_signal_v2",
            "notional_budget_per_stock": 10000.0,
            "slippage_bps": 10.0,
            "cost_multipliers": [1.0, 2.0],
            "lot_size": 100,
            "reject_keeps_cash": True,
            "delayed_exit_on_suspension_or_limit_down": True,
        },
        "intraday_and_s12_integration": {
            "s12_window": "2020-01-01..2026-11-26（电力4–8月28批闭环事件）",
            "s12_random_seeds": 100,
            "causal_1430_state": "仅使用t-1已知日状态或截至14:30实时可算状态",
            "close_joint_state": "使用当日收盘确认A3+B/A1+B时统一标为decision_time=15:00_close",
            "intraday_1430_above_open_case": "原28批中仅2026-05-08(46/90)过半回到开盘价上方，单列案例不推断有效",
            "vwap_diagnostic_35_63": "排除低点方向冲突，仅以累计成交额/累计成交股数求VWAP对齐S12峰、谷、14:30三点单列诊断",
        },
        "statistical_gates": {
            "primary_comparison": "E_power 4–8月 A3_AND_B 相对同层匹配 NEITHER 的5日扣费净收益差",
            "min_paired_events": 20,
            "min_year_clusters": 4,
            "min_effective_n_trades": 100.0,
            "require_net_return_positive": True,
            "require_event_ci95_lower_gt_zero": True,
            "require_year_ci95_lower_gt_zero": True,
            "max_bh_fdr_q": 0.05,
            "require_drop_top_year_positive": True,
            "test_families": [
                "family_1_primary_matched_E_power",
                "family_2_four_cells_E_power",
                "family_3_transfer_windows",
                "family_4_s12_interaction",
            ],
        },
    }
