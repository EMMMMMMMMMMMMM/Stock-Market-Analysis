"""计划03 阶段归因模块：三类日线金叉 × 三类可观测均线位置的四类结果拆解、特征解释与跨股核验。"""

from __future__ import annotations

import statistics
from collections import Counter, defaultdict
from typing import Any

from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS
from seasonal_research.s7_power_attribution_and_stats import _is_filled
from seasonal_research.s7_power_quota_engine import summarize_power_cell
from seasonal_research.s8_joint_features import TRIGGERS

STAGES = ("BELOW_MA20", "ABOVE_NOT_EXTENDED", "EXTENDED_10PCT")
STAGE_LABELS = {
    "BELOW_MA20": "位置A：收盘价≤MA20",
    "ABOVE_NOT_EXTENDED": "位置B：MA20<收盘价<MA20×1.10",
    "EXTENDED_10PCT": "位置C：收盘价≥MA20×1.10",
}


def compute_trade_mfe_mae(
    st_hfq: dict[str, Any] | None,
    entry_d: str | None,
    exit_d: str | None,
    exit_phase: str = "CLOSE",
) -> tuple[float | None, float | None]:
    """计算后复权持仓区间相对入场开盘的毛变动（仅事后描述，非可实现利润）。

    CLOSE 退出计入入场日至退出日全天最高/最低价；
    OPEN 退出仅计入入场日至退出前一日的最高/最低价并纳入退出日开盘价，不纳入卖出后的日内极值。
    """
    if exit_phase not in ("CLOSE", "OPEN"):
        raise ValueError(f"不支持的退出阶段 exit_phase={exit_phase!r}")
    if not st_hfq or not entry_d or not exit_d:
        return None, None
    idx_map = st_hfq["date_to_idx"]
    i0, i1 = idx_map.get(entry_d), idx_map.get(exit_d)
    if i0 is None or i1 is None or i1 < i0:
        return None, None
    start = float(st_hfq["open"][i0])
    if start <= 0:
        return None, None
    if exit_phase == "OPEN":
        exit_open = float(st_hfq["open"][i1])
        highs = list(st_hfq["high"][i0:i1]) + [exit_open]
        lows = list(st_hfq["low"][i0:i1]) + [exit_open]
    else:
        highs = st_hfq["high"][i0 : i1 + 1]
        lows = st_hfq["low"][i0 : i1 + 1]
    mfe = 100.0 * (max(highs) / start - 1.0)
    mae = 100.0 * (min(lows) / start - 1.0)
    return round(mfe, 4), round(mae, 4)


def _mean(vals: list[float]) -> float | None:
    return round(statistics.mean(vals), 4) if vals else None


def _median(vals: list[float]) -> float | None:
    return round(statistics.median(vals), 4) if vals else None


def _pct(num: int, den: int) -> float | None:
    return round(100.0 * num / den, 2) if den > 0 else None


def summarize_context_features(events: list[dict[str, Any]]) -> dict[str, Any]:
    """汇总事件子集的周线状态、板块宽度变化、相对收益、成交量比与均线偏离特征。"""
    n = len(events)
    if n == 0:
        return {"n": 0}
    wk_true = sum(1 for e in events if e["features"].get("week_up") is True)
    wk_false = sum(1 for e in events if e["features"].get("week_up") is False)
    wk_none = sum(1 for e in events if e["features"].get("week_up") is None)

    bchg = [e["features"]["breadth_chg5"] * 100.0 for e in events if e["features"].get("breadth_chg5") is not None]
    br_vals = [e["features"]["breadth"] * 100.0 for e in events if e["features"].get("breadth") is not None]
    rs5_vals = [e["features"]["rs5"] * 100.0 for e in events if e["features"].get("rs5") is not None]
    vr_vals = [e["features"]["volume_ratio"] for e in events if e["features"].get("volume_ratio") is not None]
    dist_vals = [e["features"]["dist_ma20"] * 100.0 for e in events if e["features"].get("dist_ma20") is not None]

    filled = [e for e in events if _is_filled(e)]
    mfes = [e["mfe_gross_pct"] for e in filled if e.get("mfe_gross_pct") is not None]
    maes = [e["mae_gross_pct"] for e in filled if e.get("mae_gross_pct") is not None]
    rets = [e["net_return_pct"] for e in filled]
    exs = [e["excess_000985_pp"] for e in filled]

    return {
        "n": n,
        "filled_n": len(filled),
        "win_pct": _pct(sum(1 for r in rets if r > 0), len(rets)),
        "mean_net_ret_pct": _mean(rets),
        "mean_ex_pp": _mean(exs),
        "median_mfe_gross_pct": _median(mfes),
        "median_mae_gross_pct": _median(maes),
        "week_up_true_pct": _pct(wk_true, n),
        "week_up_false_pct": _pct(wk_false, n),
        "week_up_none_count": wk_none,
        "breadth_mean_pct": _mean(br_vals),
        "breadth_chg5_mean_pp": _mean(bchg),
        "breadth_chg5_median_pp": _median(bchg),
        "breadth_expanding_pct": _pct(sum(1 for v in bchg if v > 0), len(bchg)),
        "rs5_mean_pp": _mean(rs5_vals),
        "rs5_median_pp": _median(rs5_vals),
        "rs5_pos_pct": _pct(sum(1 for v in rs5_vals if v > 0), len(rs5_vals)),
        "rs5_missing_count": n - len(rs5_vals),
        "volume_ratio_mean": _mean(vr_vals),
        "volume_ratio_median": _median(vr_vals),
        "vol_ge1_pct": _pct(sum(1 for v in vr_vals if v >= 1.0), len(vr_vals)),
        "dist_ma20_mean_pct": _mean(dist_vals),
        "dist_ma20_median_pct": _median(dist_vals),
    }


def _outcome_buckets_summary(events: list[dict[str, Any]], acct_status_map: dict[str, str]) -> dict[str, Any]:
    """将一组事件拆解为成交四类结果（获利/明显下跌亏损/曾涨5%亏损/轻度亏损）及未成交/被账户拒绝。"""
    rej_exec = [e for e in events if not _is_filled(e)]
    filled = [e for e in events if _is_filled(e)]
    rej_acct = [e for e in filled if acct_status_map.get(e["trade_uid"], "").startswith("REJECT_") or acct_status_map.get(e["trade_uid"], "") == "OVERLAPPING_POSITION_SAME_STOCK"]
    acct_acc = [e for e in filled if acct_status_map.get(e["trade_uid"]) == "ACCEPTED"]
    not_traded = rej_exec + rej_acct

    win = [e for e in filled if e["net_return_pct"] > 0]
    mae_loss = [e for e in filled if e["net_return_pct"] <= 0 and (e.get("mae_gross_pct") is not None and e["mae_gross_pct"] <= -5.0)]
    mfe_loss = [e for e in filled if e["net_return_pct"] <= 0 and (e.get("mfe_gross_pct") is not None and e["mfe_gross_pct"] >= 5.0)]
    both_loss = [
        e for e in filled
        if e["net_return_pct"] <= 0
        and (e.get("mae_gross_pct") is not None and e["mae_gross_pct"] <= -5.0)
        and (e.get("mfe_gross_pct") is not None and e["mfe_gross_pct"] >= 5.0)
    ]
    mild_loss = [
        e for e in filled
        if e["net_return_pct"] <= 0
        and not (e.get("mae_gross_pct") is not None and e["mae_gross_pct"] <= -5.0)
        and not (e.get("mfe_gross_pct") is not None and e["mfe_gross_pct"] >= 5.0)
    ]

    # 账户实际接受交易中的同类结果统计
    acc_win = sum(1 for e in acct_acc if e["net_return_pct"] > 0)
    acc_mae_loss = sum(1 for e in acct_acc if e["net_return_pct"] <= 0 and (e.get("mae_gross_pct") is not None and e["mae_gross_pct"] <= -5.0))
    acc_mfe_loss = sum(1 for e in acct_acc if e["net_return_pct"] <= 0 and (e.get("mfe_gross_pct") is not None and e["mfe_gross_pct"] >= 5.0))

    rej_exec_bd = dict(Counter(e["status"] for e in rej_exec))
    rej_acct_bd = dict(Counter(acct_status_map.get(e["trade_uid"], "UNKNOWN") for e in rej_acct))

    return {
        "total_triggers": len(events),
        "filled_count": len(filled),
        "stockN_filled": len({e["code"] for e in filled}),
        "yearN_filled": len({e["year"] for e in filled}),
        "rejected_exec_count": len(rej_exec),
        "rejected_exec_breakdown": rej_exec_bd,
        "rejected_acct_count": len(rej_acct),
        "rejected_acct_breakdown": rej_acct_bd,
        "not_traded_total_count": len(not_traded),
        "account_accepted_count": len(acct_acc),
        "account_outcomes": {
            "win_count": acc_win,
            "win_pct": _pct(acc_win, len(acct_acc)),
            "mae_ge5_loss_count": acc_mae_loss,
            "mfe_ge5_loss_count": acc_mfe_loss,
            "mean_net_ret_pct": _mean([e["net_return_pct"] for e in acct_acc]),
            "mean_ex_pp": _mean([e["excess_000985_pp"] for e in acct_acc]),
        },
        "filled_all": summarize_context_features(filled),
        "outcome_win": summarize_context_features(win),
        "outcome_mae_ge5_loss": summarize_context_features(mae_loss),
        "outcome_mfe_ge5_loss": summarize_context_features(mfe_loss),
        "outcome_overlap_both_loss_count": len(both_loss),
        "outcome_mild_loss_count": len(mild_loss),
        "outcome_not_traded": summarize_context_features(not_traded),
    }


def _factor_slices(filled: list[dict[str, Any]]) -> dict[str, Any]:
    """按周线状态、板块宽度变化、5日相对收益、成交量比做单因素分层以解释阶段内差异。"""
    def _row(sub: list[dict[str, Any]]) -> dict[str, Any]:
        if not sub:
            return {"n": 0}
        n = len(sub)
        rets = [e["net_return_pct"] for e in sub]
        exs = [e["excess_000985_pp"] for e in sub]
        mae_l = sum(1 for e in sub if e["net_return_pct"] <= 0 and (e.get("mae_gross_pct") or 0) <= -5.0)
        mfe_l = sum(1 for e in sub if e["net_return_pct"] <= 0 and (e.get("mfe_gross_pct") or 0) >= 5.0)
        return {
            "n": n,
            "win_pct": _pct(sum(1 for r in rets if r > 0), n),
            "mean_net_ret_pct": _mean(rets),
            "mean_ex_pp": _mean(exs),
            "mae_ge5_loss_pct": _pct(mae_l, n),
            "mfe_ge5_loss_pct": _pct(mfe_l, n),
        }

    return {
        "week_up": {
            "True": _row([e for e in filled if e["features"].get("week_up") is True]),
            "False": _row([e for e in filled if e["features"].get("week_up") is False]),
            "None": _row([e for e in filled if e["features"].get("week_up") is None]),
        },
        "breadth_chg5_gt_0": {
            "True": _row([e for e in filled if e["features"].get("breadth_chg5") is not None and e["features"]["breadth_chg5"] > 0]),
            "False": _row([e for e in filled if e["features"].get("breadth_chg5") is not None and e["features"]["breadth_chg5"] <= 0]),
        },
        "rs5_gt_0": {
            "True": _row([e for e in filled if e["features"].get("rs5") is not None and e["features"]["rs5"] > 0]),
            "False": _row([e for e in filled if e["features"].get("rs5") is not None and e["features"]["rs5"] <= 0]),
            "None": _row([e for e in filled if e["features"].get("rs5") is None]),
        },
        "volume_ratio_ge_1": {
            "True": _row([e for e in filled if e["features"].get("volume_ratio") is not None and e["features"]["volume_ratio"] >= 1.0]),
            "False": _row([e for e in filled if e["features"].get("volume_ratio") is not None and e["features"]["volume_ratio"] < 1.0]),
        },
    }


def _brief_case(e: dict[str, Any], acct_status_map: dict[str, str], e1_map: dict[str, dict[str, Any]] | None = None) -> dict[str, Any]:
    f = e["features"]
    rec = {
        "code": e["code"],
        "trigger": e["trigger"],
        "signal_date": e["signal_date"],
        "entry_date": e.get("entry_date"),
        "exit_date_e0": e.get("actual_exit_date"),
        "status": e["status"],
        "account_status_e0": acct_status_map.get(e["trade_uid"]),
        "stage": f["stage"],
        "stage_label": STAGE_LABELS[f["stage"]],
        "week_up": f.get("week_up"),
        "dist_ma20_pct": round(f["dist_ma20"] * 100.0, 2) if f.get("dist_ma20") is not None else None,
        "volume_ratio": round(f["volume_ratio"], 2) if f.get("volume_ratio") is not None else None,
        "rs5_pp": round(f["rs5"] * 100.0, 2) if f.get("rs5") is not None else None,
        "breadth_pct": round(f["breadth"] * 100.0, 2) if f.get("breadth") is not None else None,
        "breadth_chg5_pp": round(f["breadth_chg5"] * 100.0, 2) if f.get("breadth_chg5") is not None else None,
        "net_return_pct_e0": e.get("net_return_pct"),
        "excess_000985_pp_e0": e.get("excess_000985_pp"),
        "mfe_gross_pct": e.get("mfe_gross_pct"),
        "mae_gross_pct": e.get("mae_gross_pct"),
    }
    if e1_map and e["trade_uid"] in e1_map:
        t1 = e1_map[e["trade_uid"]]
        rec["e1_exit_date"] = t1.get("actual_exit_date")
        rec["e1_exit_reason"] = t1.get("exit_trigger_reason")
        rec["e1_held_days"] = t1.get("actual_held_trading_days")
        rec["e1_net_return_pct"] = t1.get("net_return_pct")
        rec["e1_excess_000985_pp"] = t1.get("excess_000985_pp")
    return rec


def run_stage_attribution(
    all_season_events: list[dict[str, Any]],
    universe: dict[str, Any],
    macd_e1_by_uid: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """执行三类金叉 × 三类可观测位置的阶段归因、分期拆解、特征解释与华银/跨股案例核验。"""
    stocks_hfq = universe["stocks_hfq"]
    # 补充 MFE/MAE（仅作事后波段波动描述）
    for e in all_season_events:
        if _is_filled(e) and "mfe_gross_pct" not in e:
            mfe, mae = compute_trade_mfe_mae(
                stocks_hfq.get(e["code"]), e.get("entry_date"), e.get("actual_exit_date"),
                exit_phase=e.get("exit_phase", "CLOSE"),
            )
            e["mfe_gross_pct"] = mfe
            e["mae_gross_pct"] = mae

    # 按三类金叉各跑一遍季节基线账户，获取每笔事件的账户接受/拒单状态
    acct_status_by_trigger: dict[str, dict[str, str]] = {}
    for trig in TRIGGERS:
        trig_evs = [e for e in all_season_events if e["trigger"] == trig]
        sm = summarize_power_cell(trig_evs, universe, "A0")
        rep = sm["_replay_full"]
        st_map: dict[str, str] = {}
        for t in rep["accepted_trades"]:
            st_map[t["trade_uid"]] = "ACCEPTED"
        for t in rep["rejected_account_list"]:
            st_map[t["trade_uid"]] = t.get("account_reject_reason", "REJECT_ACCOUNT")
        acct_status_by_trigger[trig] = st_map

    # 1. 全量 9 单元（3 金叉 × 3 位置）及 4 分期全披露
    cells: dict[str, Any] = {}
    for trig in TRIGGERS:
        st_map = acct_status_by_trigger[trig]
        for stage in STAGES:
            key = f"{trig}|{stage}"
            sub = [e for e in all_season_events if e["trigger"] == trig and e["features"]["stage"] == stage]
            filled_sub = [e for e in sub if _is_filled(e)]
            periods = {}
            for p_name, (y0, y1) in PERIOD_BUCKETS.items():
                p_evs = [e for e in sub if y0 <= e["year"] <= y1]
                periods[p_name] = _outcome_buckets_summary(p_evs, st_map)
            cells[key] = {
                "trigger": trig,
                "stage": stage,
                "stage_label": STAGE_LABELS[stage],
                "full_2010_2026": _outcome_buckets_summary(sub, st_map),
                "subperiods": periods,
                "factor_explanations": _factor_slices(filled_sub),
            }

    # 2. 华银电力 2026 年 5–7 月全部信号（保留全部成功、失败与状态）
    hy_cases = [
        _brief_case(e, acct_status_by_trigger[e["trigger"]], macd_e1_by_uid if e["trigger"] == "MACD" else None)
        for e in sorted(all_season_events, key=lambda x: (x["signal_date"], x["trigger"]))
        if e["code"] == "SSE_600744" and "2026-05-01" <= e["signal_date"] <= "2026-07-31"
    ]

    # 3. 跨股检验（严格排除 SSE_600744）：检查同类现象是否在全电力池普遍存在
    macd_st_map = acct_status_by_trigger["MACD"]
    other_macd_filled = [
        e for e in all_season_events
        if e["trigger"] == "MACD" and e["code"] != "SSE_600744" and _is_filled(e)
    ]

    def _cross_slice(sub: list[dict[str, Any]]) -> dict[str, Any]:
        summary = _outcome_buckets_summary(sub, macd_st_map)
        w26 = [e for e in sub if e["year"] == 2026]
        hist = [e for e in sub if e["year"] <= 2025]
        # 挑出代表性成功与失败案例（按净收益高低各取前 3 笔，优先覆盖不同股票）
        wins = sorted([e for e in sub if e["net_return_pct"] > 0], key=lambda x: x["net_return_pct"], reverse=True)
        losses_mae = sorted([e for e in sub if e["net_return_pct"] <= 0 and (e.get("mae_gross_pct") or 0) <= -5.0], key=lambda x: x["net_return_pct"])
        losses_mfe = sorted([e for e in sub if e["net_return_pct"] <= 0 and (e.get("mfe_gross_pct") or 0) >= 5.0], key=lambda x: x["mfe_gross_pct"], reverse=True)

        def _distinct_examples(lst: list[dict[str, Any]], limit: int = 3) -> list[dict[str, Any]]:
            picked, seen = [], set()
            for item in lst:
                if item["code"] not in seen:
                    seen.add(item["code"])
                    picked.append(_brief_case(item, macd_st_map, macd_e1_by_uid))
                if len(picked) >= limit:
                    break
            return picked

        return {
            "all_other_stocks": summary,
            "hist_2010_2025": _outcome_buckets_summary(hist, macd_st_map),
            "diag_2026": _outcome_buckets_summary(w26, macd_st_map),
            "examples_win": _distinct_examples(wins),
            "examples_mae_ge5_loss": _distinct_examples(losses_mae),
            "examples_mfe_ge5_loss": _distinct_examples(losses_mfe),
        }

    p_b_wk = [e for e in other_macd_filled if e["features"]["stage"] == "ABOVE_NOT_EXTENDED" and e["features"].get("week_up") is True]
    p_b_wk_strong = [
        e for e in p_b_wk
        if (e["features"].get("breadth_chg5") or 0) > 0
        and (e["features"].get("rs5") or 0) > 0
        and (e["features"].get("volume_ratio") or 0) >= 1.0
    ]
    p_a_wk_false = [e for e in other_macd_filled if e["features"]["stage"] == "BELOW_MA20" and e["features"].get("week_up") is False]
    p_c_all = [e for e in other_macd_filled if e["features"]["stage"] == "EXTENDED_10PCT"]

    return {
        "scope": "PIT电力成分股，4-8月季节窗口（04-01~08-31），2010-2026已接触历史；A/B/C为可观测均线位置，非顶部/底部标签。",
        "cells": cells,
        "case_600744_2026_05_07": hy_cases,
        "cross_stock_checks_excluding_600744": {
            "stage_B_week_up_true": _cross_slice(p_b_wk),
            "stage_B_week_up_true_with_breadth_rs_vol": _cross_slice(p_b_wk_strong),
            "stage_A_week_up_false": _cross_slice(p_a_wk_false),
            "stage_C_extended_10pct": _cross_slice(p_c_all),
        },
    }
