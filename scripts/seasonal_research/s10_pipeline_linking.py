"""计划03 贯通诊断（表A）：连接 S6 冻结波段、S8 三类季节金叉信号与 S9 六组账户账本。"""

from __future__ import annotations

from collections import Counter, defaultdict
from typing import Any

PHASE_OPEN = 0
PHASE_CLOSE = 1

# 真实交易限制与数据不足判定集合（按 ds_20261128_v2 B02/B03/B04 核验口径严格区分）
UNOFFICIAL_MISSING_BAR_DETAILS = {"S_MISSING_BAR_ONLY", "S_BAOSTOCK", "MISSING_BAR_UNKNOWN", "", None}
REAL_RESTRICT_STATUSES = {
    "REJECT_LIMIT_UP_OPEN",
    "REJECT_ST_EXCLUDED",
    "REJECT_DELISTED_ENTRY",
    "REJECT_INSUFFICIENT_LOT_BUDGET",
}
DATA_UNKNOWN_STATUSES = {
    "REJECT_UNVERIFIABLE_LIMIT_STATUS",
    "OPEN_UNVERIFIABLE_EXIT",
    "REJECT_MISSING_FEE_RULE",
    "OPEN_MTM_AT_END",
}

# 唯一未参与主因因果优先级（数值越小越先归类；同时保留全量布尔原因标记）
REASON_PRIORITY = [
    "NO_BASE_SIGNAL",
    "FILTERED_OUT_BY_RULE",
    "TRIGGER_TOO_LATE_AFTER_BAND",
    "PRE_ONSET_OPEN_EXIT_ON_BAND_START",
    "DATA_INSUFFICIENT_UNKNOWN",
    "REAL_TRADING_RESTRICTION",
    "OVERLAPPING_POSITION_SAME_STOCK",
    "REJECT_INSUFFICIENT_CASH",
]


def is_filled_trade(rec: dict[str, Any] | None) -> bool:
    """判断单条执行记录是否真实成交并闭环。"""
    return bool(rec and rec.get("status") in ("FILLED", "FILLED_DELAYED_EXIT") and rec.get("actual_exit_date"))


def is_data_unknown_exec(rec: dict[str, Any] | None) -> bool:
    """判断执行状态是否属于 ST/涨跌停或无官方停牌说明的缺报价未知。"""
    if not rec:
        return False
    st = str(rec.get("status") or "")
    if st in DATA_UNKNOWN_STATUSES:
        return True
    if st == "REJECT_MISSING_BAR_ENTRY":
        return rec.get("reason_detail") in UNOFFICIAL_MISSING_BAR_DETAILS
    return False


def is_real_trading_restriction(rec: dict[str, Any] | None) -> bool:
    """判断执行状态是否属于可核验的真实交易制度限制（涨停开盘/ST/退市/整手/官方停牌）。"""
    if not rec:
        return False
    st = str(rec.get("status") or "")
    if st in REAL_RESTRICT_STATUSES:
        return True
    if st == "REJECT_MISSING_BAR_ENTRY":
        return rec.get("reason_detail") not in UNOFFICIAL_MISSING_BAR_DETAILS
    return False


def _exit_ord(rec: dict[str, Any]) -> int:
    return PHASE_OPEN if rec.get("exit_phase") == "OPEN" else PHASE_CLOSE


def evaluate_signal_episode_geometry(
    ep: dict[str, Any],
    sig_rec: dict[str, Any],
    rule_rec: dict[str, Any] | None,
    open_dates: list[str],
    open_idx: dict[str, int],
    hypo_horizon: int = 10,
) -> dict[str, Any]:
    """计算单个信号/交易记录相对冻结波段起止与峰值的精确端点几何关系。"""
    sd = sig_rec["signal_date"]
    si = open_idx.get(sd)
    base_rec = rule_rec if rule_rec is not None else sig_rec
    ed = base_rec.get("entry_date") or (open_dates[si + 1] if si is not None and si + 1 < len(open_dates) else None)
    filled = is_filled_trade(rule_rec)

    b_start = ep["band_start_date"]
    b_peak = ep["band_peak_date"]
    b_end = ep["band_end_date"]
    onset = ep["onset_date"]

    sig_in_band = (onset <= sd <= b_end)
    sig_delay_vs_onset_td = (si - open_idx[onset]) if (si is not None and onset in open_idx) else None
    entry_delay_vs_bs_td = (open_idx[ed] - open_idx[b_start]) if (ed and ed in open_idx and b_start in open_idx) else None

    if filled and rule_rec is not None:
        xd = rule_rec["actual_exit_date"]
        xp = rule_rec.get("exit_phase", "CLOSE")
        xord = _exit_ord(rule_rec)
        # 严格端点比较：入场(ed, 0) <= 波段末(b_end, 1) 且 退出(xd, xord) > 波段首(b_start, 0)
        open_exit_on_band_start = bool(xp == "OPEN" and xd == b_start)
        hold_overlaps_band = bool(ed and xd and ed <= b_end and ((xd, xord) > (b_start, PHASE_OPEN)))
        touches_band = bool(ed and xd and ed <= b_end and xd >= b_start)
        hold_overlaps_to_peak = bool(hold_overlaps_band and ed <= b_peak)
        exited_before_peak = bool(hold_overlaps_to_peak and ((xd, xord) < (b_peak, PHASE_CLOSE)))
        covered_peak = bool(hold_overlaps_to_peak and ((xd, xord) >= (b_peak, PHASE_CLOSE)))
        entry_after_peak = bool(ed and b_peak < ed <= b_end)
        entry_after_band_end = bool(ed and ed > b_end)
        hypo_overlaps = hold_overlaps_band
        hypo_h15_overlaps = hold_overlaps_band
    else:
        xd = None
        xp = None
        open_exit_on_band_start = False
        hold_overlaps_band = False
        touches_band = False
        hold_overlaps_to_peak = False
        exited_before_peak = False
        covered_peak = False
        entry_after_peak = bool(ed and b_peak < ed <= b_end)
        entry_after_band_end = bool(ed and ed > b_end)
        hypo_xd10 = open_dates[min(len(open_dates) - 1, si + hypo_horizon)] if si is not None else None
        hypo_xd15 = open_dates[min(len(open_dates) - 1, si + 15)] if si is not None else None
        hypo_overlaps = bool(ed and hypo_xd10 and ed <= b_end and hypo_xd10 >= b_start)
        hypo_h15_overlaps = bool(ed and hypo_xd15 and ed <= b_end and hypo_xd15 >= b_start)

    should_link = bool(sig_in_band or touches_band or hypo_overlaps)

    if not should_link:
        link_type = "NO_LINK"
    elif open_exit_on_band_start:
        link_type = "PRE_ONSET_OPEN_EXIT_AT_BAND_START"
    elif entry_after_band_end:
        link_type = "SIGNAL_IN_BAND_ENTRY_AFTER_END"
    elif entry_after_peak:
        link_type = "ENTRY_IN_BAND_AFTER_PEAK"
    elif sig_in_band:
        link_type = "IN_BAND_BEFORE_OR_AT_PEAK"
    else:
        link_type = "PRE_ONSET_OVERLAP_BAND"

    return {
        "should_link": should_link,
        "link_type": link_type,
        "signal_date": sd,
        "entry_date": ed,
        "actual_exit_date": xd,
        "exit_phase": xp,
        "filled": filled,
        "sig_in_band": sig_in_band,
        "hold_overlaps_band": hold_overlaps_band,
        "hold_overlaps_to_peak": hold_overlaps_to_peak,
        "exited_before_peak": exited_before_peak,
        "covered_peak": covered_peak,
        "open_exit_on_band_start": open_exit_on_band_start,
        "entry_after_peak": entry_after_peak,
        "entry_after_band_end": entry_after_band_end,
        "hypo_h15_overlaps": hypo_h15_overlaps,
        "sig_delay_vs_onset_td": sig_delay_vs_onset_td,
        "entry_delay_vs_band_start_td": entry_delay_vs_bs_td,
    }


def build_rule_specs(
    s8_season_events: list[dict[str, Any]],
    s8_ledgers: dict[str, dict[str, Any]],
    s9_ledgers: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    """构造 S9 六组与 S8 九组季节内规则的统一索引结构（保留筛选状态与账本状态）。"""
    by_trig: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
    for ev in s8_season_events:
        by_trig[ev["trigger"]][ev["trade_uid"]] = ev

    def _index_ledger(led: dict[str, Any]) -> dict[str, dict[str, Any]]:
        m: dict[str, dict[str, Any]] = {}
        for t in led["accepted_trades"]:
            m[t["trade_uid"]] = {**t, "_account_status": "ACCEPTED", "_account_reject_reason": None}
        for t in led["rejected_execution_list"]:
            m[t["trade_uid"]] = {**t, "_account_status": "REJECTED_EXEC", "_account_reject_reason": None}
        for t in led["rejected_account_list"]:
            m[t["trade_uid"]] = {
                **t,
                "_account_status": "REJECTED_ACCOUNT",
                "_account_reject_reason": t.get("account_reject_reason", "REJECT_ACCOUNT"),
            }
        return m

    specs: list[dict[str, Any]] = []
    # 1. S9 六组核心规则（均基于 MACD 季节内全池 4,921 次触发）
    for rk in ("B_MACD_SEASON|E0", "B_MACD_SEASON|E1", "R_REPAIR|E0", "R_REPAIR|E1", "T_CONTINUATION|E0", "T_CONTINUATION|E1"):
        led = s9_ledgers[rk]
        specs.append({
            "rule_id": rk,
            "source": "S9",
            "base_trigger": "MACD",
            "exit_mode": "E1" if rk.endswith("|E1") else "E0",
            "base_pool": by_trig["MACD"],
            "rule_map": _index_ledger(led),
            "ledger": led,
        })

    # 2. S8 九组季节内规则
    for trig in ("MACD", "MA5_20", "KDJ"):
        for ctx in ("SEASON", "SEASON_WEEK", "SEASON_WEEK_LEADER"):
            rk = f"S8:{trig}|{ctx}"
            led = s8_ledgers[f"{trig}|{ctx}"]
            specs.append({
                "rule_id": rk,
                "source": "S8",
                "base_trigger": trig,
                "exit_mode": "E0",
                "base_pool": by_trig[trig],
                "rule_map": _index_ledger(led),
                "ledger": led,
            })
    return specs


def _filter_label(rule_id: str, passed: bool, sig_ev: dict[str, Any]) -> str:
    if passed:
        return "PASSED"
    f = sig_ev.get("features") or {}
    stg = f.get("stage")
    wu = f.get("week_up")
    if rule_id.startswith("R_REPAIR"):
        return f"EXCLUDED_STAGE_{stg}"
    if rule_id.startswith("T_CONTINUATION"):
        return f"EXCLUDED_STAGE_{stg}_WEEK_{wu}"
    if rule_id.endswith("SEASON_WEEK"):
        return f"EXCLUDED_WEEK_{wu}"
    if rule_id.endswith("SEASON_WEEK_LEADER"):
        return f"EXCLUDED_LEADER(week={wu},stage={stg})"
    return "EXCLUDED"


def link_episodes_signals_accounts(
    episodes_all: list[dict[str, Any]],
    s8_season_events: list[dict[str, Any]],
    s8_ledgers: dict[str, dict[str, Any]],
    s9_ledgers: dict[str, dict[str, Any]],
    open_dates: list[str],
    open_idx: dict[str, int],
) -> dict[str, Any]:
    """完成 S6 冻结波段 × S8/S9 信号与账户全链路连接、四分流统计与零重复计数对账。"""
    pit_eps = sorted([e for e in episodes_all if e.get("member_on_onset")], key=lambda x: (x["stock"], x["onset_date"]))
    non_pit_eps = sorted([e for e in episodes_all if not e.get("member_on_onset")], key=lambda x: (x["stock"], x["onset_date"]))

    pit_by_stock: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for ep in pit_eps:
        pit_by_stock[ep["stock"]].append(ep)
    non_pit_by_stock: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for ep in non_pit_eps:
        non_pit_by_stock[ep["stock"]].append(ep)

    specs = build_rule_specs(s8_season_events, s8_ledgers, s9_ledgers)

    # 先按基础信号池（MACD/MA5_20/KDJ）检查任意信号与 PIT 波段的连接（供无信号波段判定）
    base_links_by_ep: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for ev in s8_season_events:
        for ep in pit_by_stock.get(ev["code"], []):
            geom = evaluate_signal_episode_geometry(ep, ev, ev, open_dates, open_idx, hypo_horizon=10)
            if geom["should_link"]:
                base_links_by_ep[ep["episode_id"]].append({"ev": ev, "geom": geom})

    no_any_s8_ep_ids = [ep["episode_id"] for ep in pit_eps if not base_links_by_ep.get(ep["episode_id"])]
    no_macd_ep_ids = [
        ep["episode_id"] for ep in pit_eps
        if not any(x["ev"]["trigger"] == "MACD" for x in base_links_by_ep.get(ep["episode_id"], []))
    ]

    all_link_rows: list[dict[str, Any]] = []
    ep_rule_matrix_rows: list[dict[str, Any]] = []
    rule_summaries: dict[str, Any] = {}

    for sp in specs:
        rid = sp["rule_id"]
        base_pool = sp["base_pool"]
        rule_map = sp["rule_map"]
        led = sp["ledger"]

        # 统计每笔成交跨多少个 PIT 波段，确保账户盈亏去重只记一次
        trade_ep_links: dict[str, list[str]] = defaultdict(list)
        trade_non_pit_links: dict[str, list[str]] = defaultdict(list)
        raw_links_for_rule: list[tuple[dict[str, Any], dict[str, Any], dict[str, Any] | None, dict[str, Any]]] = []

        for uid, sig_ev in base_pool.items():
            rule_rec = rule_map.get(uid)
            for ep in pit_by_stock.get(sig_ev["code"], []):
                geom = evaluate_signal_episode_geometry(ep, sig_ev, rule_rec, open_dates, open_idx, hypo_horizon=10)
                if not geom["should_link"]:
                    continue
                raw_links_for_rule.append((ep, sig_ev, rule_rec, geom))
                if rule_rec is not None and rule_rec["_account_status"] == "ACCEPTED" and geom["hold_overlaps_band"]:
                    trade_ep_links[uid].append(ep["episode_id"])

            if rule_rec is not None and rule_rec["_account_status"] == "ACCEPTED":
                for ep_np in non_pit_by_stock.get(sig_ev["code"], []):
                    gnp = evaluate_signal_episode_geometry(ep_np, sig_ev, rule_rec, open_dates, open_idx, hypo_horizon=10)
                    if gnp["hold_overlaps_band"]:
                        trade_non_pit_links[uid].append(ep_np["episode_id"])

        by_ep_links: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for ep, sig_ev, rule_rec, geom in raw_links_for_rule:
            uid = sig_ev["trade_uid"]
            ep_id = ep["episode_id"]
            passed = rule_rec is not None
            span_eps = sorted(trade_ep_links.get(uid, []))
            is_multi = len(span_eps) >= 2
            is_primary = bool(span_eps and ep_id == span_eps[0])
            acct_st = rule_rec["_account_status"] if passed else "NOT_APPLICABLE_FILTERED"
            acct_rej = rule_rec["_account_reject_reason"] if passed else None
            exec_st = rule_rec["status"] if passed else "FILTERED_OUT"
            net_pnl = rule_rec.get("net_pnl") if (passed and acct_st == "ACCEPTED") else None
            net_ret = rule_rec.get("net_return_pct") if (passed and is_filled_trade(rule_rec)) else None
            ex_985 = rule_rec.get("excess_000985_pp") if (passed and is_filled_trade(rule_rec)) else None

            row = {
                "rule_id": rid,
                "source": sp["source"],
                "base_trigger": sp["base_trigger"],
                "exit_mode": sp["exit_mode"],
                "episode_id": ep_id,
                "stock": ep["stock"],
                "year": ep["year"],
                "onset_date": ep["onset_date"],
                "band_start_date": ep["band_start_date"],
                "band_peak_date": ep["band_peak_date"],
                "band_end_date": ep["band_end_date"],
                "band_ret_to_peak": ep["band_ret_to_peak"],
                "trade_uid": uid,
                "signal_date": geom["signal_date"],
                "entry_date": geom["entry_date"],
                "actual_exit_date": geom["actual_exit_date"],
                "exit_phase": geom["exit_phase"],
                "exit_trigger_reason": rule_rec.get("exit_trigger_reason") if passed else None,
                "filter_passed": passed,
                "filter_status": _filter_label(rid, passed, sig_ev),
                "exec_status": exec_st,
                "exec_reason_detail": rule_rec.get("reason_detail") if passed else None,
                "account_status": acct_st,
                "account_reject_reason": acct_rej,
                "link_type": geom["link_type"],
                "participated_in_band": bool(acct_st == "ACCEPTED" and geom["hold_overlaps_band"]),
                "exited_before_peak": bool(acct_st == "ACCEPTED" and geom["exited_before_peak"]),
                "covered_peak": bool(acct_st == "ACCEPTED" and geom["covered_peak"]),
                "open_exit_on_band_start": geom["open_exit_on_band_start"],
                "sig_delay_vs_onset_td": geom["sig_delay_vs_onset_td"],
                "entry_delay_vs_band_start_td": geom["entry_delay_vs_band_start_td"],
                "is_multi_episode_trade": is_multi,
                "trade_episode_span_count": len(span_eps),
                "is_primary_episode_for_trade": is_primary,
                "net_return_pct": net_ret,
                "excess_000985_pp": ex_985,
                "actual_net_pnl": net_pnl,
            }
            by_ep_links[ep_id].append(row)
            all_link_rows.append(row)

        # 对 2,970 个 PIT 波段逐段四分流归因
        outcome_cnt: Counter[str] = Counter()
        primary_reason_cnt: Counter[str] = Counter()
        early_exit_cnt = 0
        early_exit_win = 0
        early_exit_loss = 0
        exec_participated_eps = 0
        sig_delays: list[int] = []
        ent_delays: list[int] = []
        multi_sig_ep_cnt = 0

        for ep in pit_eps:
            ep_id = ep["episode_id"]
            links = by_ep_links.get(ep_id, [])
            if len(links) >= 2:
                multi_sig_ep_cnt += 1
            passed_links = [r for r in links if r["filter_passed"]]
            part_acct = [r for r in passed_links if r["participated_in_band"]]
            part_exec = [r for r in passed_links if is_filled_trade(rule_map.get(r["trade_uid"])) and r["actual_exit_date"] and not r["open_exit_on_band_start"] and r["entry_date"] <= ep["band_end_date"] and ((r["actual_exit_date"], PHASE_OPEN if r["exit_phase"] == "OPEN" else PHASE_CLOSE) > (ep["band_start_date"], PHASE_OPEN))]
            if part_exec:
                exec_participated_eps += 1

            for r in passed_links:
                if r["sig_delay_vs_onset_td"] is not None:
                    sig_delays.append(r["sig_delay_vs_onset_td"])
                if r["participated_in_band"] and r["entry_delay_vs_band_start_td"] is not None:
                    ent_delays.append(r["entry_delay_vs_band_start_td"])

            # 全部布尔标记（不丢弃多原因共存信息）
            in_window_passed = [r for r in passed_links if not r["entry_date"] or r["entry_date"] <= ep["band_end_date"]]
            flags = {
                "has_base_trigger": len(links) > 0,
                "filtered_out_by_rule": len(links) > 0 and len(passed_links) == 0,
                "trigger_too_late_after_band": len(passed_links) > 0 and all(r["link_type"] == "SIGNAL_IN_BAND_ENTRY_AFTER_END" for r in passed_links),
                "pre_onset_open_exit_on_band_start": any(r["open_exit_on_band_start"] for r in passed_links),
                "data_insufficient_unknown": any(is_data_unknown_exec(rule_map.get(r["trade_uid"])) for r in in_window_passed),
                "real_trading_restriction": any(is_real_trading_restriction(rule_map.get(r["trade_uid"])) for r in in_window_passed),
                "overlapping_position_same_stock": any(r["account_reject_reason"] == "OVERLAPPING_POSITION_SAME_STOCK" for r in in_window_passed),
                "insufficient_cash": any(r["account_reject_reason"] == "REJECT_INSUFFICIENT_CASH" for r in in_window_passed),
                "entry_after_peak_only": bool(part_acct) and all(r["entry_date"] > ep["band_peak_date"] for r in part_acct),
            }

            if part_acct:
                # 参与波段：若多笔同段，按该段关联成交去重净盈亏合计判定盈利或亏损
                ep_pnl = sum((r["actual_net_pnl"] or 0.0) for r in part_acct)
                ep_outcome = "PARTICIPATED_PROFIT" if ep_pnl > 0 else "PARTICIPATED_LOSS"
                early_flag = any(r["exited_before_peak"] for r in part_acct)
                if early_flag:
                    early_exit_cnt += 1
                    if ep_pnl > 0:
                        early_exit_win += 1
                    else:
                        early_exit_loss += 1
                primary_reason = "PARTICIPATED"
            else:
                ep_pnl = 0.0
                early_flag = False
                if not flags["has_base_trigger"]:
                    primary_reason = "NO_BASE_SIGNAL"
                elif flags["filtered_out_by_rule"]:
                    primary_reason = "FILTERED_OUT_BY_RULE"
                elif flags["trigger_too_late_after_band"]:
                    primary_reason = "TRIGGER_TOO_LATE_AFTER_BAND"
                elif not any(not r["open_exit_on_band_start"] and (not r["entry_date"] or r["entry_date"] <= ep["band_end_date"]) for r in passed_links):
                    primary_reason = "PRE_ONSET_OPEN_EXIT_ON_BAND_START"
                elif flags["data_insufficient_unknown"]:
                    primary_reason = "DATA_INSUFFICIENT_UNKNOWN"
                elif flags["real_trading_restriction"]:
                    primary_reason = "REAL_TRADING_RESTRICTION"
                elif flags["overlapping_position_same_stock"]:
                    primary_reason = "OVERLAPPING_POSITION_SAME_STOCK"
                elif flags["insufficient_cash"]:
                    primary_reason = "REJECT_INSUFFICIENT_CASH"
                else:
                    primary_reason = "OTHER_NOT_PARTICIPATED"
                ep_outcome = "DATA_INSUFFICIENT_UNKNOWN" if primary_reason == "DATA_INSUFFICIENT_UNKNOWN" else "NOT_PARTICIPATED"

            outcome_cnt[ep_outcome] += 1
            primary_reason_cnt[primary_reason] += 1
            ep_rule_matrix_rows.append({
                "rule_id": rid,
                "source": sp["source"],
                "episode_id": ep_id,
                "stock": ep["stock"],
                "year": ep["year"],
                "onset_date": ep["onset_date"],
                "band_start_date": ep["band_start_date"],
                "band_peak_date": ep["band_peak_date"],
                "band_end_date": ep["band_end_date"],
                "band_ret_to_peak": ep["band_ret_to_peak"],
                "linked_base_signals": len(links),
                "passed_rule_signals": len(passed_links),
                "participating_trades": len(part_acct),
                "episode_outcome": ep_outcome,
                "primary_reason": primary_reason,
                "exited_before_peak": early_flag,
                "episode_linked_net_pnl": round(ep_pnl, 2) if part_acct else None,
                "flag_has_base_trigger": flags["has_base_trigger"],
                "flag_filtered_out": flags["filtered_out_by_rule"],
                "flag_data_unknown": flags["data_insufficient_unknown"],
                "flag_real_restrict": flags["real_trading_restriction"],
                "flag_acct_overlap": flags["overlapping_position_same_stock"],
                "flag_acct_cash": flags["insufficient_cash"],
                "flag_open_exit_at_band_start": flags["pre_onset_open_exit_on_band_start"],
            })

        # 账户级去重闭环对账（每笔 trade_uid 盈亏仅记一次）
        acc_in_pit = [t for t in led["accepted_trades"] if trade_ep_links.get(t["trade_uid"])]
        acc_non_pit_only = [
            t for t in led["accepted_trades"]
            if not trade_ep_links.get(t["trade_uid"]) and trade_non_pit_links.get(t["trade_uid"])
        ]
        acc_no_ep = [
            t for t in led["accepted_trades"]
            if not trade_ep_links.get(t["trade_uid"]) and not trade_non_pit_links.get(t["trade_uid"])
        ]
        pnl_pit = round(sum(t["net_pnl"] for t in acc_in_pit), 2)
        pnl_np = round(sum(t["net_pnl"] for t in acc_non_pit_only), 2)
        pnl_out = round(sum(t["net_pnl"] for t in acc_no_ep), 2)
        pnl_total = round(sum(t["net_pnl"] for t in led["accepted_trades"]), 2)
        assert abs((pnl_pit + pnl_np + pnl_out) - pnl_total) < 0.05, (rid, pnl_pit, pnl_np, pnl_out, pnl_total)
        assert abs(pnl_total - led["total_net_pnl"]) < 0.05, (rid, pnl_total, led["total_net_pnl"])

        rule_summaries[rid] = {
            "rule_id": rid,
            "source": sp["source"],
            "base_trigger": sp["base_trigger"],
            "exit_mode": sp["exit_mode"],
            "pit_episodes_total": len(pit_eps),
            "outcome_counts": dict(outcome_cnt),
            "primary_reason_counts": dict(primary_reason_cnt),
            "exec_participated_episodes": exec_participated_eps,
            "exited_before_peak_episodes": early_exit_cnt,
            "exited_before_peak_profit_episodes": early_exit_win,
            "exited_before_peak_loss_episodes": early_exit_loss,
            "multi_signal_episodes": multi_sig_ep_cnt,
            "multi_episode_accepted_trades": sum(1 for v in trade_ep_links.values() if len(v) >= 2),
            "sig_delay_vs_onset_td": sorted(sig_delays),
            "entry_delay_vs_band_start_td": sorted(ent_delays),
            "account_dedup_reconciliation": {
                "accepted_total": len(led["accepted_trades"]),
                "in_pit_episodes_trades": len(acc_in_pit),
                "non_pit_only_trades": len(acc_non_pit_only),
                "outside_all_episodes_trades": len(acc_no_ep),
                "pnl_in_pit_episodes": pnl_pit,
                "pnl_non_pit_only": pnl_np,
                "pnl_outside_all_episodes": pnl_out,
                "ledger_total_net_pnl": led["total_net_pnl"],
                "reconcile_diff": round((pnl_pit + pnl_np + pnl_out) - led["total_net_pnl"], 4),
            },
        }

    return {
        "pit_episodes_count": len(pit_eps),
        "non_pit_episodes_count": len(non_pit_eps),
        "total_episodes_count": len(episodes_all),
        "no_any_s8_signal_episode_ids": no_any_s8_ep_ids,
        "no_macd_signal_episode_ids": no_macd_ep_ids,
        "rule_summaries": rule_summaries,
        "link_rows": all_link_rows,
        "episode_rule_matrix": ep_rule_matrix_rows,
    }
