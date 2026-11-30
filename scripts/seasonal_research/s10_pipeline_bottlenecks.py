"""计划03 贯通诊断（表C）：S9/S8 瓶颈排序、与 S6 对照、案例抽取及过程特征前缀不变性核验。"""

from __future__ import annotations

import statistics
from typing import Any

from seasonal_research.s8_joint_features import TRIGGERS
from seasonal_research.s10_pipeline_linking import (
    is_data_unknown_exec,
    is_filled_trade,
    is_real_trading_restriction,
)
from seasonal_research.s10_pipeline_process import PROC_FIELDS, build_causal_process_feature_store


def _r(v: float | None, digits: int = 4) -> float | None:
    return round(float(v), digits) if v is not None else None


def _pct(num: int, den: int, digits: int = 2) -> float | None:
    return round(100.0 * num / den, digits) if den > 0 else None


def _per100(num: int, total: int) -> float | None:
    return round(100.0 * num / total, 2) if total > 0 else None


def build_table_c_metrics(
    linking: dict[str, Any],
    process: dict[str, Any],
    s8_season_events: list[dict[str, Any]],
    s8_results: dict[str, Any],
    s8_ledgers: dict[str, dict[str, Any]],
    s9_results: dict[str, Any],
    s9_ledgers: dict[str, dict[str, Any]],
    universe: dict[str, Any],
) -> dict[str, Any]:
    """构建表C：S9 六组（附 S8 九组）统一口径指标、分母声明及与 S6 旧瓶颈对比。"""
    from seasonal_research.s1_yearly_paths import compute_forward_label

    od, oi = universe["open_dates"], universe["open_idx"]
    bm985 = universe["benchmarks"]["000985"]

    # 预计算 S8 每条触发的 H10 价格标签状态（+5% 且超额 +2pp）
    label_by_uid: dict[str, str] = {}
    for ev in s8_season_events:
        st = universe["stocks_hfq"][ev["code"]]
        lbl = compute_forward_label(st, ev["signal_date"], 10, od, oi, bm985, 0.05, 0.02)
        if lbl["missing_quote_unknown"] or lbl["right_censored"]:
            label_by_uid[ev["trade_uid"]] = "UNKNOWN"
        elif lbl["qualifies"]:
            label_by_uid[ev["trade_uid"]] = "QUAL"
        else:
            label_by_uid[ev["trade_uid"]] = "NONQUAL"

    rule_order = [
        "B_MACD_SEASON|E0", "B_MACD_SEASON|E1",
        "R_REPAIR|E0", "R_REPAIR|E1",
        "T_CONTINUATION|E0", "T_CONTINUATION|E1",
        "S8:MACD|SEASON", "S8:MACD|SEASON_WEEK", "S8:MACD|SEASON_WEEK_LEADER",
        "S8:MA5_20|SEASON", "S8:MA5_20|SEASON_WEEK", "S8:MA5_20|SEASON_WEEK_LEADER",
        "S8:KDJ|SEASON", "S8:KDJ|SEASON_WEEK", "S8:KDJ|SEASON_WEEK_LEADER",
    ]

    rows: list[dict[str, Any]] = []
    by_rule: dict[str, dict[str, Any]] = {}

    for rid in rule_order:
        rs = linking["rule_summaries"][rid]
        if rid.startswith("S8:"):
            s8_key = rid[3:]
            res_obj = s8_results[s8_key]
            led = s8_ledgers[s8_key]
        else:
            res_obj = s9_results[rid]
            led = s9_ledgers[rid]

        sm = res_obj["summary"]
        port = sm["portfolio"]
        stress_port = res_obj["stress"]["portfolio"]
        total_trig = sm["total_triggers"]

        # 核对账本与结果摘要闭环一致
        assert len(led["accepted_trades"]) == sm["account_closed_count"], (rid, len(led["accepted_trades"]), sm["account_closed_count"])
        assert abs(led["total_net_pnl"] - port["total_net_pnl"]) < 0.02, (rid, led["total_net_pnl"], port["total_net_pnl"])

        all_rule_recs = led["accepted_trades"] + led["rejected_execution_list"] + led["rejected_account_list"]
        assert len(all_rule_recs) == total_trig, (rid, len(all_rule_recs), total_trig)

        # 独立执行层拆分（盈利/亏损/未知/受限，严格互斥求和 == total_trig）
        exec_win = sum(1 for t in all_rule_recs if is_filled_trade(t) and t["net_return_pct"] > 0)
        exec_loss = sum(1 for t in all_rule_recs if is_filled_trade(t) and t["net_return_pct"] <= 0)
        exec_unk = sum(1 for t in all_rule_recs if not is_filled_trade(t) and is_data_unknown_exec(t))
        exec_res = sum(1 for t in all_rule_recs if not is_filled_trade(t) and is_real_trading_restriction(t))
        assert exec_win + exec_loss + exec_unk + exec_res == total_trig, (rid, exec_win, exec_loss, exec_unk, exec_res, total_trig)

        # 实际账户层拆分（账户盈利/账户亏损/同股重叠/资金不足/执行未知/执行受限 == total_trig）
        acct_win = sum(1 for t in led["accepted_trades"] if t["net_return_pct"] > 0)
        acct_loss = sum(1 for t in led["accepted_trades"] if t["net_return_pct"] <= 0)
        acct_ov = sum(1 for t in led["rejected_account_list"] if t.get("account_reject_reason") == "OVERLAPPING_POSITION_SAME_STOCK")
        acct_cash = sum(1 for t in led["rejected_account_list"] if t.get("account_reject_reason") == "REJECT_INSUFFICIENT_CASH")
        acct_other = len(led["rejected_account_list"]) - acct_ov - acct_cash
        assert acct_win + acct_loss + acct_ov + acct_cash + acct_other + exec_unk + exec_res == total_trig

        # H10 标签达标统计
        lbl_qual = sum(1 for t in all_rule_recs if label_by_uid[t["trade_uid"]] == "QUAL")
        lbl_nonq = sum(1 for t in all_rule_recs if label_by_uid[t["trade_uid"]] == "NONQUAL")
        lbl_unk = sum(1 for t in all_rule_recs if label_by_uid[t["trade_uid"]] == "UNKNOWN")
        lbl_valid = lbl_qual + lbl_nonq

        oc = rs["outcome_counts"]
        n_pit = rs["pit_episodes_total"]
        n_unk_ep = oc.get("DATA_INSUFFICIENT_UNKNOWN", 0)
        n_cls_ep = n_pit - n_unk_ep
        n_prof_ep = oc.get("PARTICIPATED_PROFIT", 0)
        n_loss_ep = oc.get("PARTICIPATED_LOSS", 0)
        n_part_ep = n_prof_ep + n_loss_ep
        n_not_ep = oc.get("NOT_PARTICIPATED", 0)
        assert n_part_ep + n_not_ep + n_unk_ep == n_pit

        sd_list = rs["sig_delay_vs_onset_td"]
        ed_list = rs["entry_delay_vs_band_start_td"]
        rec_dedup = rs["account_dedup_reconciliation"]

        row = {
            "rule_id": rid,
            "source": rs["source"],
            "pit_episodes_total": n_pit,
            "ep_classifiable": n_cls_ep,
            "ep_participated": n_part_ep,
            "ep_participated_profit": n_prof_ep,
            "ep_participated_loss": n_loss_ep,
            "ep_not_participated": n_not_ep,
            "ep_data_unknown": n_unk_ep,
            "ep_exited_before_peak": rs["exited_before_peak_episodes"],
            "ep_exited_before_peak_profit": rs["exited_before_peak_profit_episodes"],
            "ep_exited_before_peak_loss": rs["exited_before_peak_loss_episodes"],
            "participation_rate_all_pct": _pct(n_part_ep, n_pit),
            "participation_rate_classifiable_pct": _pct(n_part_ep, n_cls_ep),
            "profit_participation_rate_all_pct": _pct(n_prof_ep, n_pit),
            "profit_participation_rate_classifiable_pct": _pct(n_prof_ep, n_cls_ep),
            "profit_given_participated_pct": _pct(n_prof_ep, n_part_ep),
            "exec_participated_episodes": rs["exec_participated_episodes"],
            "sig_delay_vs_onset_n": len(sd_list),
            "sig_delay_vs_onset_mean_td": _r(statistics.mean(sd_list), 2) if sd_list else None,
            "sig_delay_vs_onset_median_td": _r(statistics.median(sd_list), 2) if sd_list else None,
            "sig_pre_onset_share_pct": _pct(sum(1 for x in sd_list if x < 0), len(sd_list)),
            "entry_delay_vs_band_start_n": len(ed_list),
            "entry_delay_vs_band_start_mean_td": _r(statistics.mean(ed_list), 2) if ed_list else None,
            "entry_delay_vs_band_start_median_td": _r(statistics.median(ed_list), 2) if ed_list else None,
            "total_triggers": total_trig,
            "exec_win_n": exec_win,
            "exec_loss_n": exec_loss,
            "exec_unknown_n": exec_unk,
            "exec_restricted_n": exec_res,
            "exec_win_per_100": _per100(exec_win, total_trig),
            "exec_loss_per_100": _per100(exec_loss, total_trig),
            "exec_unknown_per_100": _per100(exec_unk, total_trig),
            "exec_restricted_per_100": _per100(exec_res, total_trig),
            "acct_closed_n": len(led["accepted_trades"]),
            "acct_win_n": acct_win,
            "acct_loss_n": acct_loss,
            "acct_rej_overlap_n": acct_ov,
            "acct_rej_cash_n": acct_cash,
            "acct_win_per_100": _per100(acct_win, total_trig),
            "acct_loss_per_100": _per100(acct_loss, total_trig),
            "acct_rej_overlap_per_100": _per100(acct_ov, total_trig),
            "acct_rej_cash_per_100": _per100(acct_cash, total_trig),
            "label_qual_n": lbl_qual,
            "label_nonqual_n": lbl_nonq,
            "label_unknown_n": lbl_unk,
            "label_qual_rate_all_pct": _pct(lbl_qual, total_trig),
            "label_qual_rate_valid_pct": _pct(lbl_qual, lbl_valid),
            "account_total_net_pnl": port["total_net_pnl"],
            "account_cagr_pct": port["cagr_pct"],
            "account_max_drawdown_pct": port["max_drawdown_pct"],
            "account_profit_factor": port["profit_factor"],
            "stress_2x_cagr_pct": stress_port["cagr_pct"],
            "pnl_in_pit_episodes": rec_dedup["pnl_in_pit_episodes"],
            "pnl_non_pit_only": rec_dedup["pnl_non_pit_only"],
            "pnl_outside_all_episodes": rec_dedup["pnl_outside_all_episodes"],
            "in_pit_trades_n": rec_dedup["in_pit_episodes_trades"],
            "non_pit_only_trades_n": rec_dedup["non_pit_only_trades"],
            "outside_all_episodes_trades_n": rec_dedup["outside_all_episodes_trades"],
            "primary_reason_counts": rs["primary_reason_counts"],
        }
        rows.append(row)
        by_rule[rid] = row

    # 计算主要瓶颈排序（基于 B_MACD_SEASON|E0 全池基线与 S9 六组对照）
    b0 = by_rule["B_MACD_SEASON|E0"]
    b1 = by_rule["B_MACD_SEASON|E1"]
    r0 = by_rule["R_REPAIR|E0"]
    r1 = by_rule["R_REPAIR|E1"]
    t0 = by_rule["T_CONTINUATION|E0"]
    t1 = by_rule["T_CONTINUATION|E1"]

    # 拆解 B_MACD_SEASON|E0 逐年账户亏损来源（波段内 vs 非波段）
    b0_pit_neg_years = sum(
        1 for yr in range(2010, 2027)
        if sum(t["net_pnl"] for t in s9_ledgers["B_MACD_SEASON|E0"]["accepted_trades"] if t["year"] == yr) <= 0
    )

    bottleneck_ranking = [
        {
            "rank": 1,
            "stage": "信号识别与入场后质量不足（高假信号比例与非波段亏损）",
            "evidence_metrics": {
                "b0_total_triggers": b0["total_triggers"],
                "b0_exec_loss_per_100": b0["exec_loss_per_100"],
                "b0_acct_loss_per_100": b0["acct_loss_per_100"],
                "b0_label_qual_rate_valid_pct": b0["label_qual_rate_valid_pct"],
                "b0_outside_all_episodes_trades": b0["outside_all_episodes_trades_n"],
                "b0_pnl_outside_all_episodes": b0["pnl_outside_all_episodes"],
                "b0_pnl_in_pit_episodes": b0["pnl_in_pit_episodes"],
                "b0_losing_years_out_of_17": b0_pit_neg_years,
                "kdj_season_exec_loss_n": by_rule["S8:KDJ|SEASON"]["exec_loss_n"],
                "no_macd_signal_pit_episodes": len(linking["no_macd_signal_episode_ids"]),
                "no_any_s8_signal_pit_episodes": len(linking["no_any_s8_signal_episode_ids"]),
            },
        },
        {
            "rank": 2,
            "stage": "账户现金与同股持仓竞争（放开年度名额后替代 R3a/R3b 成为第一大执行拦截）",
            "evidence_metrics": {
                "b0_acct_rej_cash_n": b0["acct_rej_cash_n"],
                "b0_acct_rej_overlap_n": b0["acct_rej_overlap_n"],
                "b0_ep_not_part_cash": b0["primary_reason_counts"].get("REJECT_INSUFFICIENT_CASH", 0),
                "b0_ep_not_part_overlap": b0["primary_reason_counts"].get("OVERLAPPING_POSITION_SAME_STOCK", 0),
                "b0_exec_vs_acct_ep_gap": b0["exec_participated_episodes"] - b0["ep_participated"],
                "r0_ep_not_part_cash": r0["primary_reason_counts"].get("REJECT_INSUFFICIENT_CASH", 0),
                "t0_ep_not_part_cash": t0["primary_reason_counts"].get("REJECT_INSUFFICIENT_CASH", 0),
            },
        },
        {
            "rank": 3,
            "stage": "数据缺口（ST/涨跌停缺失约32%~35%阻断成交验证）",
            "evidence_metrics": {
                "b0_exec_unknown_n": b0["exec_unknown_n"],
                "b0_exec_unknown_per_100": b0["exec_unknown_per_100"],
                "b0_ep_data_unknown": b0["ep_data_unknown"],
                "r1_ep_data_unknown": r1["ep_data_unknown"],
                "t0_ep_data_unknown": t0["ep_data_unknown"],
            },
        },
        {
            "rank": 4,
            "stage": "筛选与退出摩擦（过滤排除波段与固定/死叉退出的权衡损失）",
            "evidence_metrics": {
                "r0_ep_filtered_out": r0["primary_reason_counts"].get("FILTERED_OUT_BY_RULE", 0),
                "t0_ep_filtered_out": t0["primary_reason_counts"].get("FILTERED_OUT_BY_RULE", 0),
                "b0_ep_exited_before_peak": b0["ep_exited_before_peak"],
                "b1_ep_exited_before_peak": b1["ep_exited_before_peak"],
                "t1_minus_t0_account_pnl": round(t1["account_total_net_pnl"] - t0["account_total_net_pnl"], 2),
                "r1_minus_r0_account_pnl": round(r1["account_total_net_pnl"] - r0["account_total_net_pnl"], 2),
            },
        },
    ]

    return {
        "denominators": {
            "ep_total": "2,970 个 PIT 电力成分内波段（member_on_onset=True）",
            "ep_classifiable": "2,970 减去该规则 DATA_INSUFFICIENT_UNKNOWN 波段数",
            "triggers_total": "该规则全部季节内有效触发总数（S9 各组：B=4,921, R=1,773, T=1,914）",
            "label_valid": "H10 价格层标签（+5% 且超额 +2pp）非 UNKNOWN 的触发总数",
            "sig_delay": "通过该规则筛选且时间关联到 PIT 波段的全部信号（允许一段多信号）",
            "entry_delay": "账户实际接受且在波段内实质参与的全部成交单",
        },
        "table_c_rows": rows,
        "by_rule": by_rule,
        "bottleneck_ranking": bottleneck_ranking,
    }


def select_cases_600744_and_deterministic_others(
    episodes_all: list[dict[str, Any]],
    s8_season_events: list[dict[str, Any]],
    s9_ledgers: dict[str, dict[str, Any]],
    s8_ledgers: dict[str, dict[str, Any]],
    linking: dict[str, Any],
    causal_store: dict[str, dict[str, dict[str, Any]]],
) -> dict[str, Any]:
    """构建华银电力（SSE_600744）全量案例与按预先固定规则选出的其他电力股成功/失败/反例案例。"""
    # 1. 华银电力 SSE_600744（2026 年全部 PIT 波段与 4-8 月全部 S8/S9 信号）
    hy_eps = sorted(
        [e for e in episodes_all if e["stock"] == "SSE_600744" and e["year"] == 2026],
        key=lambda x: x["onset_date"],
    )
    def _build_status_map(led: dict[str, Any]) -> dict[str, str]:
        m = {t["trade_uid"]: "ACCEPTED" for t in led["accepted_trades"]}
        for t in led["rejected_execution_list"]:
            m[t["trade_uid"]] = str(t.get("status") or "REJECTED_EXEC")
        for t in led["rejected_account_list"]:
            m[t["trade_uid"]] = str(t.get("account_reject_reason") or "REJECT_ACCOUNT")
        return m

    b0_map = {t["trade_uid"]: t for t in s9_ledgers["B_MACD_SEASON|E0"]["accepted_trades"]}
    r1_map = {t["trade_uid"]: t for t in s9_ledgers["R_REPAIR|E1"]["accepted_trades"]}
    b0_stat = _build_status_map(s9_ledgers["B_MACD_SEASON|E0"])
    b1_stat = _build_status_map(s9_ledgers["B_MACD_SEASON|E1"])
    r1_stat = _build_status_map(s9_ledgers["R_REPAIR|E1"])
    t0_stat = _build_status_map(s9_ledgers["T_CONTINUATION|E0"])
    s8_kdj_stat = _build_status_map(s8_ledgers["KDJ|SEASON"])
    s8_ma_stat = _build_status_map(s8_ledgers["MA5_20|SEASON"])

    hy_sigs = []
    for ev in sorted([e for e in s8_season_events if e["code"] == "SSE_600744" and e["year"] == 2026], key=lambda x: (x["signal_date"], x["trigger"])):
        uid = ev["trade_uid"]
        trig = ev["trigger"]
        is_macd = trig == "MACD"
        f_full = causal_store.get("SSE_600744", {}).get(ev["signal_date"], {})
        if trig == "KDJ":
            s8_season_stat = s8_kdj_stat.get(uid, "FILTERED_OUT_BY_RULE")
        elif trig == "MA5_20":
            s8_season_stat = s8_ma_stat.get(uid, "FILTERED_OUT_BY_RULE")
        else:
            s8_season_stat = b0_stat.get(uid, "FILTERED_OUT_BY_RULE")
        hy_sigs.append({
            "trade_uid": uid,
            "trigger": trig,
            "signal_date": ev["signal_date"],
            "entry_date": ev.get("entry_date"),
            "exit_date_e0": ev.get("actual_exit_date"),
            "exec_status_e0": ev["status"],
            "net_return_pct_e0": ev.get("net_return_pct"),
            "stage": ev["features"]["stage"],
            "week_up": ev["features"].get("week_up"),
            "dist_ma20_pct": f_full.get("dist_ma20_pct"),
            "dif_pct": f_full.get("dif_pct"),
            "volume_ratio": f_full.get("volume_ratio"),
            "rs5_pp": f_full.get("rs5_pp"),
            "breadth_chg5_pp": f_full.get("breadth_chg5_pp"),
            "s9_B_E0": b0_stat.get(uid, "FILTERED_OUT_BY_RULE") if is_macd else "NOT_MACD_S9",
            "s9_B_E1": b1_stat.get(uid, "FILTERED_OUT_BY_RULE") if is_macd else "NOT_MACD_S9",
            "s9_R_E1": r1_stat.get(uid, "FILTERED_OUT_BY_RULE") if is_macd else "NOT_MACD_S9",
            "s9_T_E0": t0_stat.get(uid, "FILTERED_OUT_BY_RULE") if is_macd else "NOT_MACD_S9",
            "s8_season_status": s8_season_stat,
            "s8_kdj_or_ma_season_acc": s8_kdj_stat.get(uid) == "ACCEPTED" or s8_ma_stat.get(uid) == "ACCEPTED",
        })

    # 2. 严格排除 600744 后按预先固定规则确定性抽取其他股票成功、失败与反例
    def _brief_acc(t: dict[str, Any], rule_label: str) -> dict[str, Any]:
        return {
            "rule": rule_label,
            "code": t["code"],
            "trade_uid": t["trade_uid"],
            "signal_date": t["signal_date"],
            "entry_date": t["entry_date"],
            "actual_exit_date": t["actual_exit_date"],
            "exit_phase": t.get("exit_phase", "CLOSE"),
            "net_return_pct": t["net_return_pct"],
            "excess_000985_pp": t.get("excess_000985_pp"),
            "net_pnl": t["net_pnl"],
            "stage": (t.get("features") or {}).get("stage"),
            "week_up": (t.get("features") or {}).get("week_up"),
        }

    b0_others = [t for t in s9_ledgers["B_MACD_SEASON|E0"]["accepted_trades"] if t["code"] != "SSE_600744"]
    r1_others = [t for t in s9_ledgers["R_REPAIR|E1"]["accepted_trades"] if t["code"] != "SSE_600744"]
    leader_filled_others = [
        t for t in (s8_ledgers["MACD|SEASON_WEEK_LEADER"]["accepted_trades"] + s8_ledgers["MACD|SEASON_WEEK_LEADER"]["rejected_account_list"])
        if t["code"] != "SSE_600744" and is_filled_trade(t)
    ]
    repair_weak_filled = [
        t for t in s8_season_events
        if t["trigger"] == "MACD" and t["code"] != "SSE_600744" and is_filled_trade(t)
        and t["features"]["stage"] == "BELOW_MA20" and t["features"].get("week_up") is False
    ]

    # 资金不足错失的 >=20% 高涨幅 PIT 波段（B_MACD_SEASON|E0）
    b0_cash_missed_eps = sorted(
        [
            r for r in linking["episode_rule_matrix"]
            if r["rule_id"] == "B_MACD_SEASON|E0"
            and r["stock"] != "SSE_600744"
            and r["primary_reason"] == "REJECT_INSUFFICIENT_CASH"
            and (r["band_ret_to_peak"] or 0.0) >= 0.20
        ],
        key=lambda x: (-x["band_ret_to_peak"], x["episode_id"]),
    )[:3]

    # 跨多波段成交（B_MACD_SEASON|E1）与段首开盘已退边界（B_MACD_SEASON|E1）
    multi_ep_rows = sorted(
        [
            r for r in linking["link_rows"]
            if r["rule_id"] == "B_MACD_SEASON|E1" and r["stock"] != "SSE_600744"
            and r["participated_in_band"] and r["is_multi_episode_trade"] and r["is_primary_episode_for_trade"]
        ],
        key=lambda x: (-x["trade_episode_span_count"], -abs(x["actual_net_pnl"] or 0.0), x["trade_uid"]),
    )[:3]
    open_bs_rows = sorted(
        [
            r for r in linking["link_rows"]
            if r["rule_id"] == "B_MACD_SEASON|E1" and r["stock"] != "SSE_600744"
            and r["open_exit_on_band_start"] and r["account_status"] == "ACCEPTED"
        ],
        key=lambda x: (x["signal_date"], x["trade_uid"]),
    )[:3]

    return {
        "selection_protocol": "严格排除 SSE_600744 后按预定确定性排序抽取极值与边界反例，禁止人工挑好删坏。",
        "sse_600744_2026": {
            "episodes": [
                {k: e[k] for k in ("episode_id", "onset_date", "band_start_date", "band_peak_date", "band_end_date", "band_duration_td", "band_to_peak_td", "band_ret_to_peak", "member_on_onset")}
                for e in hy_eps
            ],
            "signals_2026_season": hy_sigs,
        },
        "other_stocks_deterministic_cases": {
            "success_top2_account_pnl_B_E0": [_brief_acc(t, "B_MACD_SEASON|E0") for t in sorted(b0_others, key=lambda x: (-x["net_pnl"], x["trade_uid"]))[:2]],
            "success_top2_account_pnl_R_E1": [_brief_acc(t, "R_REPAIR|E1") for t in sorted(r1_others, key=lambda x: (-x["net_pnl"], x["trade_uid"]))[:2]],
            "failure_worst2_account_pnl_B_E0": [_brief_acc(t, "B_MACD_SEASON|E0") for t in sorted(b0_others, key=lambda x: (x["net_pnl"], x["trade_uid"]))[:2]],
            "counter_strong_leader_worst2": [_brief_acc(t, "MACD|SEASON_WEEK_LEADER(独立撮合)") for t in sorted(leader_filled_others, key=lambda x: (x["net_return_pct"], x["trade_uid"]))[:2]],
            "counter_weak_repair_top2": [_brief_acc(t, "R_REPAIR&week_up=False(独立撮合)") for t in sorted(repair_weak_filled, key=lambda x: (-x["net_return_pct"], x["trade_uid"]))[:2]],
            "cash_rejected_high_episodes_B_E0": b0_cash_missed_eps,
            "multi_episode_spanning_trades_B_E1": multi_ep_rows,
            "open_exit_on_band_start_boundary_B_E1": open_bs_rows,
        },
    }


def run_process_prefix_invariance(
    universe: dict[str, Any],
    std_root: Any,
    sample_stems: list[str],
    cutoff_date: str = "2020-06-30",
) -> dict[str, Any]:
    """验证在未来改价、未来删行与截止日硬截断下，cutoff 日及以前全部过程特征零漂移。"""
    mini_base = {
        "open_dates": universe["open_dates"],
        "open_idx": universe["open_idx"],
        "holiday_anchors": universe.get("holiday_anchors", {}),
        "sec_meta": {s: universe["sec_meta"][s] for s in sample_stems},
        "pit_intervals": {s: universe["pit_intervals"].get(s, []) for s in sample_stems},
        "ca_map": {s: universe["ca_map"].get(s, {}) for s in sample_stems},
        "price_limits": {s: universe["price_limits"].get(s, {}) for s in sample_stems},
        "susp_lookup": {s: universe["susp_lookup"].get(s, []) for s in sample_stems},
        "trading_rules": universe.get("trading_rules"),
    }

    def _snap(stocks_hfq: dict[str, Any], benchmarks: dict[str, Any]) -> dict[tuple[str, str], tuple[Any, ...]]:
        u_sub = dict(mini_base, stocks_hfq=stocks_hfq, raw_prices={s: universe["raw_prices"][s] for s in sample_stems}, benchmarks=benchmarks)
        st = build_causal_process_feature_store(u_sub, std_root, pit_stems=sample_stems)["by_stock_date"]
        out: dict[tuple[str, str], tuple[Any, ...]] = {}
        for s in sample_stems:
            for d, rec in st.get(s, {}).items():
                if d <= cutoff_date:
                    out[(s, d)] = tuple(rec.get(k) for k in PROC_FIELDS) + (rec.get("week_up"), rec.get("dif_positive"), rec.get("mkt_bull"))
        return out

    base_hfq = {s: universe["stocks_hfq"][s] for s in sample_stems}
    base_snap = _snap(base_hfq, universe["benchmarks"])

    mut_hfq = {
        s: {
            "meta": st["meta"], "dates": list(st["dates"]), "date_to_idx": dict(st["date_to_idx"]),
            "open": [v * (2.2 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["open"])],
            "high": [v * (2.2 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["high"])],
            "low": [v * (2.2 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["low"])],
            "close": [v * (0.6 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["close"])],
            "volume": [v * (5.0 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["volume"])],
            "amount": list(st["amount"]),
        }
        for s, st in base_hfq.items()
    }
    mut_bm = {
        k: {d: ({**b, "open": b["open"] * 1.8, "close": b["close"] * 1.8} if d > cutoff_date else b) for d, b in bm.items()}
        for k, bm in universe["benchmarks"].items()
    }
    del_hfq = {}
    cut_hfq = {}
    for s, st in base_hfq.items():
        k_del = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date or i % 2 == 0]
        k_cut = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date]
        for target, keep in ((del_hfq, k_del), (cut_hfq, k_cut)):
            target[s] = {
                "meta": st["meta"], "dates": [st["dates"][i] for i in keep],
                "date_to_idx": {st["dates"][i]: j for j, i in enumerate(keep)},
                "open": [st["open"][i] for i in keep], "high": [st["high"][i] for i in keep],
                "low": [st["low"][i] for i in keep], "close": [st["close"][i] for i in keep],
                "volume": [st["volume"][i] for i in keep], "amount": [st["amount"][i] for i in keep],
            }
    cut_bm = {k: {d: b for d, b in bm.items() if d <= cutoff_date} for k, bm in universe["benchmarks"].items()}

    scenarios = {}
    for sname, sh, bm in (
        ("future_price_vol_mutated", mut_hfq, mut_bm),
        ("future_bars_deleted", del_hfq, universe["benchmarks"]),
        ("hard_truncated_at_cutoff", cut_hfq, cut_bm),
    ):
        snap = _snap(sh, bm)
        mismatches = sum(1 for k, v in base_snap.items() if snap.get(k) != v)
        scenarios[sname] = {"feature_mismatches": mismatches, "status": "PASS" if mismatches == 0 else "FAIL"}

    return {
        "cutoff_date": cutoff_date,
        "sample_stocks": sample_stems,
        "checked_stock_days": len(base_snap),
        "scenarios": scenarios,
        "status": "PASS" if all(v["status"] == "PASS" for v in scenarios.values()) else "FAIL",
    }
