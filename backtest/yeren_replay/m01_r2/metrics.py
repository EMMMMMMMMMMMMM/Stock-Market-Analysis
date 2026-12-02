# -*- coding: utf-8 -*-
"""M01 R2 账户不变量校验与绩效/暴露统计汇总模块。"""

from collections import defaultdict
from typing import Any


def verify_accounting_invariants(
    initial_capital: float,
    orders: list[dict[str, Any]],
    exact_closed_pnl: float,
    final_cash: float,
    pos: dict[str, Any] | None,
    nav_series: list[dict[str, Any]],
) -> dict[str, Any]:
    """核验资金流、T+1、无资金倒流与全日历估值勾稽。"""
    max_daily_recon_err = 0.0
    min_cash_seen = initial_capital
    for row in nav_series:
        recon_err = abs(row["cash"] + row["position_value"] - row["equity"])
        max_daily_recon_err = max(max_daily_recon_err, recon_err)
        min_cash_seen = min(min_cash_seen, row["cash"])
        assert recon_err < 1e-4, f"日净值勾稽失败: {row}"
        assert row["cash"] >= -1e-6, f"出现负现金: {row}"

    reversals_found = 0
    t1_violations = 0
    for i, o in enumerate(orders):
        if o["exit_date"] <= o["entry_date"]:
            t1_violations += 1
        if i > 0:
            prev_o = orders[i - 1]
            if prev_o["exit_date"] == o["entry_date"] and prev_o["exit_exec_min"] >= o["entry_exec_min"]:
                reversals_found += 1

    assert reversals_found == 0, f"仍存在资金倒流: {reversals_found}"
    assert t1_violations == 0, f"存在 T+1 违规: {t1_violations}"

    open_cost = pos["entry_cost"] if pos is not None else 0.0
    cash_balance_err = abs((initial_capital + exact_closed_pnl - open_cost) - final_cash)
    assert cash_balance_err < 1e-4, f"现金总账不平: err={cash_balance_err}"

    last_nav_row = nav_series[-1] if nav_series else None
    final_equity_err = (
        abs((final_cash + last_nav_row["position_value"]) - last_nav_row["equity"])
        if last_nav_row is not None else 0.0
    )
    return {
        "passed": True,
        "reversals_found": reversals_found,
        "t1_violations": t1_violations,
        "min_cash_seen": round(min_cash_seen, 2),
        "max_daily_recon_err": round(max_daily_recon_err, 8),
        "cash_balance_err": round(cash_balance_err, 8),
        "final_equity_err": round(final_equity_err, 8),
    }


def summarize_simulation_metrics(
    initial_capital: float,
    cash: float,
    pos: dict[str, Any] | None,
    exact_closed_pnl: float,
    unfillable_count: int,
    orders: list[dict[str, Any]],
    rejections: list[dict[str, Any]],
    cash_ledger: list[dict[str, Any]],
    nav_series: list[dict[str, Any]],
    include_details: bool,
) -> dict[str, Any]:
    """汇总账户勾稽不变量、全市场日历暴露、分年明细与交易统计。"""
    invariants = verify_accounting_invariants(
        initial_capital, orders, exact_closed_pnl, cash, pos, nav_series
    )

    rets = [o["net_ret_pct"] for o in orders]
    wins = [r for r in rets if r > 0]
    losses = [r for r in rets if r <= 0]
    win_rate = round(len(wins) / len(rets) * 100.0, 2) if rets else 0.0
    avg_ret = round(sum(rets) / len(rets), 3) if rets else 0.0
    pf = round(sum(wins) / abs(sum(losses)), 3) if losses and sum(losses) != 0 else (None if wins else 0.0)

    win_pnl = sum(o["net_pnl"] for o in orders if o["net_pnl"] > 0)
    loss_pnl = sum(o["net_pnl"] for o in orders if o["net_pnl"] <= 0)
    cash_pf = round(win_pnl / abs(loss_pnl), 3) if loss_pnl < 0 else (None if win_pnl > 0 else 0.0)

    peak, max_dd = 1.0, 0.0
    for n in nav_series:
        if n["nav"] > peak:
            peak = n["nav"]
        dd = (peak - n["nav"]) / peak * 100.0
        if dd > max_dd:
            max_dd = dd

    total_days = len(nav_series)
    in_season_days = [n for n in nav_series if n["in_season"]]
    time_exposure = round(sum(1 for n in nav_series if n["in_pos"]) / total_days * 100.0, 2) if total_days else 0.0
    cap_exposure = round(
        sum((n["position_value"] / n["equity"]) if n["equity"] > 0 else 0.0 for n in nav_series) / total_days * 100.0,
        2,
    ) if total_days else 0.0
    in_season_exposure = round(
        sum(1 for n in in_season_days if n["in_pos"]) / len(in_season_days) * 100.0,
        2,
    ) if in_season_days else 0.0
    final_ret = round((nav_series[-1]["nav"] - 1.0) * 100.0, 2) if nav_series else 0.0

    by_year = defaultdict(list)
    for o in orders:
        by_year[o["entry_date"][:4]].append(o["net_ret_pct"])
    year_summary = {
        y: {
            "n": len(v),
            "win_rate_pct": round(sum(1 for x in v if x > 0) / len(v) * 100.0, 1),
            "avg_ret_pct": round(sum(v) / len(v), 3),
            "sum_ret_pct": round(sum(v), 2),
        }
        for y, v in sorted(by_year.items())
    }
    ex_best_yr_avg = None
    if len(by_year) >= 2:
        best_y = max(by_year.keys(), key=lambda y: sum(by_year[y]))
        rem = [x for y, v in by_year.items() if y != best_y for x in v]
        ex_best_yr_avg = round(sum(rem) / len(rem), 3) if rem else None

    rej_counts = defaultdict(int)
    for rj in rejections:
        rej_counts[rj["reason"]] += 1

    open_position = None
    if pos is not None and nav_series:
        last_n = nav_series[-1]
        unrealized = last_n["position_value"] - pos["entry_cost"]
        open_position = {
            "sid": pos["sid"],
            "sub_branch": pos["sub_branch"],
            "entry_date": pos["entry_date"],
            "entry_time": pos["entry_time"],
            "shares": pos["shares"],
            "entry_cost": round(pos["entry_cost"], 2),
            "mark_value": round(last_n["position_value"], 2),
            "unrealized_pnl": round(unrealized, 2),
            "hold_days": pos["hold_days"],
            "mtm_source": last_n["mtm_source"],
        }

    return {
        "closed_trades": len(orders),
        "open_at_end": pos is not None,
        "open_position": open_position,
        "unfillable_skips": unfillable_count,
        "rejected_signals": len(rejections),
        "rejection_counts": dict(rej_counts),
        "unique_stocks": len({o["sid"] for o in orders}),
        "active_years": len(by_year),
        "calendar_days": total_days,
        "in_season_days": len(in_season_days),
        "final_cash": round(cash, 2),
        "final_position_value": round(nav_series[-1]["position_value"], 2) if nav_series else 0.0,
        "final_equity": round(nav_series[-1]["equity"], 2) if nav_series else round(initial_capital, 2),
        "final_cum_ret_pct": final_ret,
        "win_rate_pct": win_rate,
        "avg_net_ret_pct": avg_ret,
        "profit_factor_pct_sum": pf,
        "profit_factor_cash_pnl": cash_pf,
        "max_drawdown_pct": round(max_dd, 2),
        "time_exposure_pct": time_exposure,
        "capital_weighted_exposure_pct": cap_exposure,
        "in_season_time_exposure_pct": in_season_exposure,
        "ex_best_year_avg_ret_pct": ex_best_yr_avg,
        "by_year": year_summary,
        "invariants": invariants,
        "orders": orders if include_details else [],
        "rejections": rejections if include_details else [],
        "cash_ledger": cash_ledger if include_details else [],
        "nav": nav_series if include_details else [],
    }
