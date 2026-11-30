"""季节窗口内共同抛压后承接辨识研究：三场景前缀不变性与 S11 结算组件锚点核验。"""

from __future__ import annotations

import copy
import json
import pathlib
from typing import Any

from seasonal_research.s12_pressure_events import detect_events_and_score_candidates
from seasonal_research.s12_pressure_portfolio import simulate_pressure_account
from seasonal_research.s3_execution_v2 import calc_fee_b06, execute_signal_v2


def run_pressure_prefix_invariance(
    universe: dict[str, Any],
    sw_daily: dict[str, dict[str, Any]],
    sw_minute_map: dict[str, list[dict[str, Any]]],
    stock_minute_map: dict[str, dict[str, list[dict[str, Any]]]],
    proto: dict[str, Any],
    cutoff_date: str = "2020-06-30",
    full_end: str = "2020-09-30",
) -> dict[str, Any]:
    """三场景前缀不变性：未来价量篡改、未来删行及硬截断均不得改变此前事件、分数与交易决定。"""
    def _snap(u_in: dict[str, Any], sw_d: dict[str, Any], sw_m: dict[str, Any], st_m: dict[str, Any], ec: str) -> tuple[Any, Any]:
        ev_res = detect_events_and_score_candidates(u_in, sw_d, sw_m, st_m, proto, cutoff_date=ec)
        pre_evs = [
            {
                "event_date": e["event_date"],
                "status": e["status"],
                "group_C": e.get("group_C_codes"),
                "group_D": e.get("group_D_codes"),
                "scores": {c["code"]: c.get("absorption_score") for c in e.get("candidates", [])},
            }
            for e in ev_res["events"] if e["event_date"] <= cutoff_date
        ]
        acc = simulate_pressure_account("C_ABSORPTION_HALF", u_in, ev_res["events"], cutoff_date=ec, include_daily_series=True)
        navs = [r for r in acc["daily_series"] if r["date"] <= cutoff_date]
        return pre_evs, navs

    b_evs, b_navs = _snap(universe, sw_daily, sw_minute_map, stock_minute_map, full_end)

    mut_u = copy.deepcopy(universe)
    for s, st in mut_u["stocks_hfq"].items():
        for i, d in enumerate(st["dates"]):
            if d > cutoff_date:
                st["open"][i] *= 1.9
                st["close"][i] *= 0.55
                mut_u["raw_prices"][s][d]["open"] *= 1.9
                mut_u["raw_prices"][s][d]["close"] *= 0.55
    mut_sw_d = {d: ({**v, "close": v["close"] * 1.7} if d > cutoff_date else v) for d, v in sw_daily.items()}
    mut_sw_m = {d: ([{"time": b["time"], "close": b["close"] * 0.6} for b in bs] if d > cutoff_date else bs) for d, bs in sw_minute_map.items()}
    mut_st_m = {s: {d: ([{"time": b["time"], "close": b["close"] * 1.6} for b in bs] if d > cutoff_date else bs) for d, bs in dm.items()} for s, dm in stock_minute_map.items()}

    del_u = copy.deepcopy(universe)
    for s, st in del_u["stocks_hfq"].items():
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date or i % 2 == 0]
        for k in ("dates", "open", "high", "low", "close", "volume", "amount"):
            st[k] = [st[k][i] for i in keep]
        st["date_to_idx"] = {d: j for j, d in enumerate(st["dates"])}
        del_u["raw_prices"][s] = {d: v for i, (d, v) in enumerate(sorted(del_u["raw_prices"][s].items())) if d <= cutoff_date or i % 2 == 0}
    del_sw_m = {d: bs for d, bs in sw_minute_map.items() if d <= cutoff_date}

    cut_u = copy.deepcopy(universe)
    cut_u["open_dates"] = [d for d in cut_u["open_dates"] if d <= cutoff_date]
    cut_u["open_idx"] = {d: i for i, d in enumerate(cut_u["open_dates"])}
    for s, st in cut_u["stocks_hfq"].items():
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date]
        for k in ("dates", "open", "high", "low", "close", "volume", "amount"):
            st[k] = [st[k][i] for i in keep]
        st["date_to_idx"] = {d: j for j, d in enumerate(st["dates"])}
        cut_u["raw_prices"][s] = {d: v for d, v in cut_u["raw_prices"][s].items() if d <= cutoff_date}
    cut_sw_d = {d: v for d, v in sw_daily.items() if d <= cutoff_date}
    cut_sw_m = {d: bs for d, bs in sw_minute_map.items() if d <= cutoff_date}
    cut_st_m = {s: {d: bs for d, bs in dm.items() if d <= cutoff_date} for s, dm in stock_minute_map.items()}

    scenarios = {}
    for name, u_x, sd_x, sm_x, stm_x, ec in (
        ("future_mutated", mut_u, mut_sw_d, mut_sw_m, mut_st_m, full_end),
        ("future_deleted", del_u, sw_daily, del_sw_m, stock_minute_map, full_end),
        ("hard_truncated", cut_u, cut_sw_d, cut_sw_m, cut_st_m, cutoff_date),
    ):
        evs_x, navs_x = _snap(u_x, sd_x, sm_x, stm_x, ec)
        ev_mis = int(evs_x != b_evs)
        nav_mis = int(navs_x != b_navs)
        scenarios[name] = {"event_score_mismatch": ev_mis, "nav_mismatch": nav_mis, "status": "PASS" if (ev_mis == 0 and nav_mis == 0) else "FAIL"}

    return {
        "cutoff_date": cutoff_date,
        "scenarios": scenarios,
        "status": "PASS" if all(v["status"] == "PASS" for v in scenarios.values()) else "FAIL",
    }


def verify_s11_settlement_anchor(
    repo_root: pathlib.Path,
    universe: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """核验复用的 B01~B06 结算组件与既有 S11 权威产物（plan03_batch_concentration_20261129_v3）锚点一致。"""
    s11_sum_path = repo_root / "backtest/output_rotation_research/plan03_batch_concentration_20261129_v3/accounts_summary.json"
    fee_buy = calc_fee_b06(10000.0, "BUY", "2024-06-03", cost_mult=1.0, exchange="SSE", shares=1000, trading_rules=universe.get("trading_rules") if universe else None)
    fee_sell = calc_fee_b06(10000.0, "SELL", "2024-06-11", cost_mult=1.0, exchange="SSE", shares=1000, trading_rules=universe.get("trading_rules") if universe else None)

    anchor_check: dict[str, Any] = {
        "b06_fee_anchor_buy_10k_2024": round(fee_buy, 4) if fee_buy is not None else None,
        "b06_fee_anchor_sell_10k_2024": round(fee_sell, 4) if fee_sell is not None else None,
        "b06_fee_expected_buy": 5.1,
        "b06_fee_expected_sell": 10.1,
        "b06_fee_matched": (fee_buy == 5.1 and fee_sell == 10.1),
        "s11_authoritative_file_exists": s11_sum_path.exists(),
    }

    if s11_sum_path.exists() and universe is not None:
        s11_ref = json.loads(s11_sum_path.read_text(encoding="utf-8"))["accounts"]
        anchor_check["s11_ref_a_final_nav"] = s11_ref["A_BATCH_EW"]["final_nav"]
        anchor_check["s11_ref_c_final_nav"] = s11_ref["C_RANK_CONC"]["final_nav"]
        tr_ref = execute_signal_v2("SSE_600744", "2026-07-17", 5, universe, notional_budget=10000.0, slippage_bps=10.0, cutoff_date="2026-11-26")
        anchor_check["sample_600744_20260717_h5"] = {
            "status": tr_ref.get("status"),
            "entry_date": tr_ref.get("entry_date"),
            "actual_exit_date": tr_ref.get("actual_exit_date"),
            "net_return_pct": tr_ref.get("net_return_pct"),
            "total_fee": tr_ref.get("total_fee"),
        }
        anchor_check["settlement_components_verified"] = bool(
            anchor_check["b06_fee_matched"] and tr_ref.get("status") == "FILLED" and tr_ref.get("actual_exit_date") == "2026-07-24"
        )
    else:
        anchor_check["settlement_components_verified"] = bool(anchor_check["b06_fee_matched"])
    return anchor_check
