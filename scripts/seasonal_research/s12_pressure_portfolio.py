"""季节窗口内共同抛压后承接辨识研究：第二关（完整账户回放）与第三关（千万元容量情景）。"""

from __future__ import annotations

import math
import random
import statistics
from collections import Counter, defaultdict
from typing import Any

from seasonal_research.s11_batch_portfolio_helpers import (
    apply_ca_on_position,
    close_pos_record,
    try_sell_position,
)
from seasonal_research.s3_execution_v2 import _prepare_entry_v2
from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS

PRESSURE_MODES = ("A_ALL_EW", "B_RANDOM_HALF", "C_ABSORPTION_HALF", "D_RET3D_HALF")


def _select_codes_for_mode(ev: dict[str, Any], mode: str, rng: random.Random) -> tuple[list[str], int]:
    """根据对照模式返回事件选中的股票清单及目标分母（用于保持 B/C/D 等预算且不补位）。"""
    if mode == "A_ALL_EW":
        codes = list(ev["group_A_codes"])
        return codes, len(codes)
    k_sel = int(ev["k_sel"])
    if mode == "B_RANDOM_HALF":
        picked = sorted(rng.sample(sorted(ev["group_A_codes"]), k_sel))
        return picked, k_sel
    if mode == "C_ABSORPTION_HALF":
        return list(ev["group_C_codes"]), k_sel
    if mode == "D_RET3D_HALF":
        return list(ev["group_D_codes"]), k_sel
    raise ValueError(f"不支持的对照模式: {mode}")


def _pct_summary(arr: list[float]) -> dict[str, float | int | None]:
    """汇总随机种子分布的分位数与均值。"""
    if not arr:
        return {"count": 0, "mean": None, "median": None, "p5": None, "p25": None, "p50": None, "p75": None, "p95": None}
    s = sorted(arr)
    n = len(s)
    return {
        "count": n,
        "mean": round(statistics.mean(s), 4),
        "median": round(statistics.median(s), 4),
        "p5": round(s[int(0.05 * (n - 1))], 4),
        "p25": round(s[int(0.25 * (n - 1))], 4),
        "p50": round(s[int(0.50 * (n - 1))], 4),
        "p75": round(s[int(0.75 * (n - 1))], 4),
        "p95": round(s[int(0.95 * (n - 1))], 4),
    }


def simulate_pressure_account(
    mode: str,
    universe: dict[str, Any],
    events: list[dict[str, Any]],
    initial_capital: float = 300000.0,
    batch_target_budget: float = 150000.0,
    slippage_bps: float = 10.0,
    cost_mult: float = 1.0,
    seed: int = 0,
    cutoff_date: str = "2026-11-26",
    drop_stocks: set[str] | None = None,
    drop_years: set[int] | None = None,
    include_daily_series: bool = False,
) -> dict[str, Any]:
    """执行第二关完整账户逐日回放：同预算、次日开盘入、第5日收盘出、无法成交留现金、完整 B01~B06 对账。"""
    if mode not in PRESSURE_MODES:
        raise ValueError(f"不支持的对照模式: {mode}")

    od = universe["open_dates"]
    oi = universe["open_idx"]
    eff_cal = [d for d in od if d <= cutoff_date]
    eff_end = eff_cal[-1] if eff_cal else cutoff_date
    eff_slip = (slippage_bps * cost_mult) / 10000.0
    raw_prices = universe["raw_prices"]
    drop_s = drop_stocks or set()
    drop_y = drop_years or set()
    by_d1: dict[str, dict[str, Any]] = {}
    for ev in sorted(events, key=lambda x: x["event_date"]):
        if ev.get("status") != "COMPARABLE" or int(ev["year"]) in drop_y:
            continue
        sd = ev["event_date"]
        si = oi.get(sd)
        if si is None or si + 1 >= len(od):
            continue
        d1 = od[si + 1]
        if d1 > eff_end:
            continue
        # 与第一关一致按 (seed, event_date) 独立播种，避免 drop_years 或前序事件改变后续随机抽样
        rng_ev = random.Random(seed * 1000003 + int(sd.replace("-", "")))
        selected, denom_n = _select_codes_for_mode(ev, mode, rng_ev)
        d5 = od[si + 5] if si + 5 < len(od) else "9999-99-99"
        by_d1[d1] = {
            "event_date": sd,
            "entry_date": d1,
            "d5_date": d5,
            "k_obs": ev["k_obs"],
            "selected_codes": selected,
            "denom_n": denom_n,
        }

    cash = float(initial_capital)
    receivables: list[dict[str, Any]] = []
    active: list[dict[str, Any]] = []
    closed_trades: list[dict[str, Any]] = []
    rejected_events: list[dict[str, Any]] = []
    daily_series: list[dict[str, Any]] = []

    peak_nav = float(initial_capital)
    max_dd = 0.0
    total_capital_days = 0.0
    total_exp_nav_pct_sum = 0.0
    valid_nav_days = 0
    max_exposure_pct = 0.0
    active_days_count = 0
    valuation_unknown_days = 0
    total_turnover = 0.0
    total_target_allocated = 0.0
    total_filled_cost = 0.0
    closed_pnl_exact = 0.0

    def _owned_shares(pos: dict[str, Any]) -> float:
        return pos["shares"] + sum(l["shares"] for l in pos.get("pending_lots", []))

    for d in eff_cal:
        # 1. 到账应收现金分红
        still_rec = []
        for rec in receivables:
            if rec["pay_date"] <= d:
                cash += rec["amount"]
            else:
                still_rec.append(rec)
        receivables = still_rec

        # 2. 处理持有期除权除息与送转股到账
        ca_map = universe["ca_map"]
        for pos in active:
            if pos.get("is_receivable_lot") or pos.get("unverifiable") or pos["entry_date"] >= d:
                continue
            ca_list = ca_map.get(pos["code"], {}).get(d, [])
            if ca_list:
                c_add, _ = apply_ca_on_position(pos, ca_list, d, receivables)
                cash += c_add
            rem_lots = []
            for lot in pos["pending_lots"]:
                if lot["credit_date"] <= d:
                    pos["shares"] += lot["shares"]
                else:
                    rem_lots.append(lot)
            pos["pending_lots"] = rem_lots

        # 3. 尝试新事件 D+1 开盘入场（固定目标预算按选股分母均分，不可成交留现金绝不补位）
        if d in by_d1:
            info = by_d1[d]
            sd = info["event_date"]
            denom_n = max(1, int(info["denom_n"]))
            eff_batch_budget = min(cash, float(batch_target_budget))
            per_stock_budget = eff_batch_budget / denom_n
            active_codes = {p["code"] for p in active}

            for code in info["selected_codes"]:
                if code in drop_s:
                    continue
                total_target_allocated += per_stock_budget
                if code in active_codes:
                    rejected_events.append({"event_date": sd, "entry_date": d, "code": code, "reason": "OVERLAPPING_POSITION_SAME_STOCK"})
                    continue
                if cash < per_stock_budget - 1e-9:
                    rejected_events.append({"event_date": sd, "entry_date": d, "code": code, "reason": "REJECT_INSUFFICIENT_CASH"})
                    continue
                ok, ctx = _prepare_entry_v2(
                    code, sd, universe, notional_budget=per_stock_budget,
                    slippage_bps=slippage_bps, cost_mult=cost_mult, exclude_st=True, cutoff_date=cutoff_date,
                )
                if not ok:
                    rejected_events.append({"event_date": sd, "entry_date": d, "code": code, "reason": ctx.get("status", "ENTRY_REJECT")})
                    continue
                if cash < ctx["total_cost"] - 1e-9:
                    rejected_events.append({"event_date": sd, "entry_date": d, "code": code, "reason": "REJECT_INSUFFICIENT_CASH"})
                    continue

                cash -= ctx["total_cost"]
                total_filled_cost += ctx["total_cost"]
                total_turnover += ctx["shares"] * ctx["buy_px"]
                active.append({
                    "is_receivable_lot": False,
                    "trade_uid": f"{code}|{sd}|{mode}",
                    "code": code,
                    "signal_date": sd,
                    "entry_date": d,
                    "d5_date": info["d5_date"],
                    "batch_size_d1": len(info["selected_codes"]),
                    "batch_obs_d3": info["k_obs"],
                    "shares": float(ctx["shares"]),
                    "pilot_cost": float(ctx["total_cost"]),
                    "add_cost": 0.0,
                    "cost_basis": float(ctx["total_cost"]),
                    "total_fees": float(ctx["buy_fee"]),
                    "dividends_accrued": 0.0,
                    "pending_lots": [],
                    "last_known_price": float(ctx["raw_open"]),
                    "last_known_date": d,
                    "valuation_unknown": False,
                    "unverifiable": False,
                    "added": False,
                    "d4_action": "HOLD_TO_D5",
                    "exit_delay_reasons": [],
                })
                active_codes.add(code)

        # 4. 更新收盘估值并记录盘中资金占用
        for pos in active:
            if pos.get("unverifiable"):
                continue
            bar = raw_prices.get(pos["code"], {}).get(d)
            if bar and bar.get("close", 0.0) > 0:
                pos["last_known_price"] = float(bar["close"])
                pos["last_known_date"] = d
                pos["valuation_unknown"] = False

        if any(p.get("valuation_unknown") for p in active):
            valuation_unknown_days += 1
        pre_mv = sum(_owned_shares(p) * p["last_known_price"] for p in active if not p.get("valuation_unknown"))
        if active:
            active_days_count += 1
        total_capital_days += pre_mv

        # 5. 第5个交易日收盘（及停牌/跌停顺延）退出 + 应收送转股卖出
        still_close = []
        for pos in active:
            if pos.get("unverifiable"):
                still_close.append(pos)
                continue
            if pos.get("is_receivable_lot"):
                if d >= (pos.get("credit_date") or "9999-99-99"):
                    st_l, inf_l = try_sell_position(pos, d, "CLOSE", universe, eff_slip, cost_mult)
                    if st_l == "SOLD":
                        cash += inf_l["net_proceeds"]
                        closed_pnl_exact += inf_l["net_proceeds"]
                        total_turnover += inf_l["notional"]
                        par = pos["parent_trade_rec"]
                        par["net_proceeds"] = round(par["net_proceeds"] + inf_l["net_proceeds"], 4)
                        par["total_fee"] = round(par["total_fee"] + inf_l["fee"], 4)
                        par["net_pnl"] = round(par["net_pnl"] + inf_l["net_proceeds"], 4)
                        par["net_return_pct"] = round(100.0 * par["net_pnl"] / par["total_cost"], 4) if par["total_cost"] > 0 else 0.0
                        continue
                still_close.append(pos)
                continue

            if d >= pos["d5_date"]:
                st_c, inf_c = try_sell_position(pos, d, "CLOSE", universe, eff_slip, cost_mult)
                if st_c == "SOLD":
                    total_turnover += inf_c["notional"]
                    cash += inf_c["net_proceeds"]
                    closed_pnl_exact += inf_c["net_proceeds"] + pos["dividends_accrued"] - pos["cost_basis"]
                    rec = close_pos_record(pos, d, "CLOSE", inf_c, "HOLD_D5_CLOSE", still_close)
                    closed_trades.append(rec)
                elif st_c == "UNVERIFIABLE":
                    pos["unverifiable"] = True
                    pos["valuation_unknown"] = True
                    still_close.append(pos)
                else:
                    pos["exit_delay_reasons"].append(inf_c["reason"])
                    still_close.append(pos)
            else:
                still_close.append(pos)
        active = still_close

        # 6. 日终净值、回撤与每日净值曲线（保留4位小数以支持独立从落盘净值复算回撤和现金勾稽）
        post_unk = any(p.get("valuation_unknown") for p in active)
        post_mv = sum(_owned_shares(p) * p["last_known_price"] for p in active if not p.get("valuation_unknown"))
        rec_tot = sum(r["amount"] for r in receivables)
        nav = None if post_unk else (cash + rec_tot + post_mv)
        if nav is not None:
            if nav > peak_nav:
                peak_nav = nav
            dd = (peak_nav - nav) / peak_nav if peak_nav > 0 else 0.0
            if dd > max_dd:
                max_dd = dd
            exp_day = 100.0 * pre_mv / max(nav, 1.0)
            total_exp_nav_pct_sum += exp_day
            valid_nav_days += 1
            if exp_day > max_exposure_pct:
                max_exposure_pct = exp_day
        if include_daily_series:
            daily_series.append({
                "date": d,
                "cash": round(cash, 4),
                "receivables": round(rec_tot, 4),
                "market_value": None if post_unk else round(post_mv, 4),
                "holdings": len(active),
                "nav": None if nav is None else round(nav, 4),
            })

    val_reliable = valuation_unknown_days == 0
    end_unk = any(p.get("valuation_unknown") for p in active)
    end_mv = None if end_unk else sum(_owned_shares(p) * p["last_known_price"] for p in active)
    end_rec = sum(r["amount"] for r in receivables)
    final_nav = None if end_unk else (cash + end_rec + end_mv)
    open_unrealized = None if end_unk else sum(
        _owned_shares(p) * p["last_known_price"] + p["dividends_accrued"] - p["cost_basis"]
        for p in active
    )
    closed_pnl_sum = sum(t["net_pnl"] for t in closed_trades)
    recon_diff = None if final_nav is None else round((final_nav - initial_capital) - (closed_pnl_exact + open_unrealized), 6)
    recon_ledger_round_diff = None if final_nav is None else round((final_nav - initial_capital) - (closed_pnl_sum + open_unrealized), 6)

    n_years = max(len(eff_cal) / 243.0, 1.0 / 243.0)
    tot_ret = None if final_nav is None else round(100.0 * (final_nav / initial_capital - 1.0), 4)
    cagr = None if final_nav is None else round(100.0 * ((final_nav / initial_capital) ** (1.0 / n_years) - 1.0), 4)
    max_dd_pct = round(100.0 * max_dd, 4) if val_reliable else None
    calmar = round(cagr / max_dd_pct, 4) if (val_reliable and cagr is not None and max_dd_pct is not None and max_dd_pct > 1e-6) else None

    pnls = [t["net_pnl"] for t in closed_trades]
    gw = sum(p for p in pnls if p > 0)
    gl = abs(sum(p for p in pnls if p < 0))
    pf = round(gw / gl, 4) if gl > 1e-9 else (999.0 if gw > 0 else 0.0)
    avg_exp = round(100.0 * total_capital_days / (initial_capital * max(len(eff_cal), 1)), 4)
    avg_exp_nav = round(total_exp_nav_pct_sum / valid_nav_days, 4) if valid_nav_days > 0 else None

    subperiods = {}
    for sk, (y0, y1) in PERIOD_BUCKETS.items():
        sub = [t for t in closed_trades if y0 <= t["year"] <= y1]
        spnls = [t["net_pnl"] for t in sub]
        srets = [t["net_return_pct"] for t in sub]
        subperiods[sk] = {
            "closed_trades": len(sub),
            "win_rate_pct": round(100.0 * sum(1 for p in spnls if p > 0) / len(spnls), 2) if spnls else None,
            "net_pnl": round(sum(spnls), 2),
            "mean_ret_pct": round(statistics.mean(srets), 4) if srets else None,
        }
    pnl_by_stock: dict[str, float] = defaultdict(float)
    pnl_by_year: dict[int, float] = defaultdict(float)
    for t in closed_trades:
        pnl_by_stock[t["code"]] += float(t["net_pnl"])
        pnl_by_year[int(t["year"])] += float(t["net_pnl"])
    top_stocks = sorted(pnl_by_stock.items(), key=lambda kv: (-kv[1], kv[0]))
    top_years = sorted(pnl_by_year.items(), key=lambda kv: (-kv[1], kv[0]))

    open_positions_detail = [
        {
            "code": p["code"],
            "signal_date": p.get("signal_date"),
            "entry_date": p.get("entry_date"),
            "is_receivable_lot": bool(p.get("is_receivable_lot")),
            "shares": round(float(p["shares"]), 6),
            "pending_lots": [dict(l) for l in p.get("pending_lots", [])],
            "owned_shares": round(_owned_shares(p), 6),
            "cost_basis": round(float(p["cost_basis"]), 4),
            "dividends_accrued": round(float(p["dividends_accrued"]), 4),
            "total_fees": round(float(p.get("total_fees", 0.0)), 4),
            "last_known_price": round(float(p["last_known_price"]), 6),
            "last_known_date": p.get("last_known_date"),
            "valuation_unknown": bool(p.get("valuation_unknown")),
            "unverifiable": bool(p.get("unverifiable")),
        }
        for p in active
    ]

    return {
        "mode": mode, "seed": seed, "cost_mult": cost_mult,
        "valuation_reliability": "RELIABLE" if val_reliable else "UNKNOWN",
        "initial_capital": initial_capital,
        "batch_target_budget": batch_target_budget,
        "cash_at_end": round(cash, 4),
        "receivables_total_at_end": round(end_rec, 4),
        "market_value_at_end": None if end_mv is None else round(end_mv, 4),
        "final_nav": None if final_nav is None else round(final_nav, 4),
        "total_net_pnl": None if final_nav is None else round(final_nav - initial_capital, 4),
        "total_return_pct": tot_ret, "cagr_pct": cagr, "max_drawdown_pct": max_dd_pct,
        "calmar": calmar, "profit_factor": pf,
        "closed_trades_count": len(closed_trades), "open_positions_at_end": len(active),
        "win_rate_pct": round(100.0 * sum(1 for p in pnls if p > 0) / len(pnls), 2) if pnls else None,
        "mean_trade_return_pct": round(statistics.mean([t["net_return_pct"] for t in closed_trades]), 4) if closed_trades else None,
        "total_fees_paid": round(sum(t["total_fee"] for t in closed_trades) + sum(p.get("total_fees", 0.0) for p in active if not p.get("is_receivable_lot")), 2),
        "total_turnover": round(total_turnover, 2),
        "target_allocated_total": round(total_target_allocated, 2),
        "actual_filled_cost_total": round(total_filled_cost, 2),
        "fill_capital_ratio_pct": round(100.0 * total_filled_cost / total_target_allocated, 2) if total_target_allocated > 0 else 0.0,
        "avg_capital_exposure_pct": avg_exp,
        "avg_exposure_vs_nav_pct": avg_exp_nav,
        "avg_idle_cash_pct": round(100.0 - avg_exp_nav, 4) if avg_exp_nav is not None else round(100.0 - avg_exp, 4),
        "max_exposure_pct": round(max_exposure_pct, 2),
        "time_in_market_pct": round(100.0 * active_days_count / max(len(eff_cal), 1), 2),
        "reconcile_diff": recon_diff,
        "reconcile_ledger_round_diff": recon_ledger_round_diff,
        "rejected_breakdown": dict(Counter(e["reason"] for e in rejected_events)),
        "exit_reason_breakdown": dict(Counter(t["exit_reason"] for t in closed_trades)),
        "subperiods": subperiods,
        "top_stocks": [{"code": k, "net_pnl": round(v, 2)} for k, v in top_stocks[:5]],
        "top_years": [{"year": k, "net_pnl": round(v, 2)} for k, v in top_years[:5]],
        "closed_trades": closed_trades,
        "rejected_events": rejected_events,
        "open_positions_detail": open_positions_detail,
        "receivables_at_end": [dict(r) for r in receivables],
        "daily_series": daily_series if include_daily_series else [],
    }


def run_gate2_full_accounts(
    universe: dict[str, Any],
    events: list[dict[str, Any]],
    proto: dict[str, Any],
    cutoff_date: str = "2026-11-26",
) -> dict[str, Any]:
    """运行第二关完整四组账户对比、100 种子随机分布、2 倍成本、集中度敏感性，并输出可落盘全量明细。"""
    ex_cfg = proto["execution_rules"]
    cap = float(ex_cfg["initial_capital"])
    btgt = float(ex_cfg["batch_target_budget"])
    slip = float(ex_cfg["slippage_bps_one_way"])

    def _compact(r: dict[str, Any]) -> dict[str, Any]:
        return {
            k: v for k, v in r.items()
            if k not in ("closed_trades", "rejected_events", "daily_series", "open_positions_detail", "receivables_at_end")
        }

    main_res: dict[str, Any] = {}
    cost2x_res: dict[str, Any] = {}
    for m in PRESSURE_MODES:
        r1 = simulate_pressure_account(m, universe, events, cap, btgt, slip, cost_mult=1.0, seed=0, cutoff_date=cutoff_date, include_daily_series=True)
        r2 = simulate_pressure_account(m, universe, events, cap, btgt, slip, cost_mult=2.0, seed=0, cutoff_date=cutoff_date)
        main_res[m] = r1
        cost2x_res[m] = _compact(r2)

    b_seeds_runs: list[dict[str, Any]] = []
    b_cagrs: list[float] = []
    b_pnls: list[float] = []
    for sd in proto["comparison_groups"]["B_seeds"]:
        rb = simulate_pressure_account("B_RANDOM_HALF", universe, events, cap, btgt, slip, cost_mult=1.0, seed=sd, cutoff_date=cutoff_date)
        b_seeds_runs.append(_compact(rb))
        if rb["cagr_pct"] is not None:
            b_cagrs.append(rb["cagr_pct"])
        if rb["total_net_pnl"] is not None:
            b_pnls.append(rb["total_net_pnl"])

    c_main = main_res["C_ABSORPTION_HALF"]
    top_s1 = {x["code"] for x in c_main["top_stocks"][:1]}
    top_s3 = {x["code"] for x in c_main["top_stocks"][:3]}
    top_y1 = {x["year"] for x in c_main["top_years"][:1]}
    top_y3 = {x["year"] for x in c_main["top_years"][:3]}
    drop_sens = {
        "drop_top1_stock": _compact(simulate_pressure_account("C_ABSORPTION_HALF", universe, events, cap, btgt, slip, cutoff_date=cutoff_date, drop_stocks=top_s1)),
        "drop_top3_stocks": _compact(simulate_pressure_account("C_ABSORPTION_HALF", universe, events, cap, btgt, slip, cutoff_date=cutoff_date, drop_stocks=top_s3)),
        "drop_top1_year": _compact(simulate_pressure_account("C_ABSORPTION_HALF", universe, events, cap, btgt, slip, cutoff_date=cutoff_date, drop_years=top_y1)),
        "drop_top3_years": _compact(simulate_pressure_account("C_ABSORPTION_HALF", universe, events, cap, btgt, slip, cutoff_date=cutoff_date, drop_years=top_y3)),
    }

    c_cagr = c_main.get("cagr_pct")
    c_pct_b = round(100.0 * sum(1 for x in b_cagrs if c_cagr is not None and c_cagr > x) / len(b_cagrs), 2) if b_cagrs else None
    b_cagr_sum = _pct_summary(b_cagrs)
    b_cagr_sum["c_percentile_in_b"] = c_pct_b
    b_pnl_sum = _pct_summary(b_pnls)

    ledgers = {
        "A_ALL_EW": main_res["A_ALL_EW"],
        "B_RANDOM_HALF_seed0": main_res["B_RANDOM_HALF"],
        "C_ABSORPTION_HALF": main_res["C_ABSORPTION_HALF"],
        "D_RET3D_HALF": main_res["D_RET3D_HALF"],
    }
    daily_navs = {k: v["daily_series"] for k, v in ledgers.items()}
    b_100seeds_detail = {
        "summary": {"cagr_pct": b_cagr_sum, "total_net_pnl": b_pnl_sum},
        "seeds": b_seeds_runs,
    }

    return {
        "main_accounts": {m: _compact(r) for m, r in main_res.items()},
        "cost_2x_accounts": cost2x_res,
        "b_100seeds_cagr_summary": b_cagr_sum,
        "c_concentration_sensitivity": drop_sens,
        "_ledgers": ledgers,
        "_daily_navs": daily_navs,
        "_b_100seeds_detail": b_100seeds_detail,
        "_c_trades_detail": c_main["closed_trades"],
        "_c_daily_series": c_main["daily_series"],
    }


def run_gate3_capacity_scenarios(
    c_trades: list[dict[str, Any]],
    universe: dict[str, Any],
    stock_minute_map: dict[str, dict[str, list[dict[str, Any]]]],
    proto: dict[str, Any],
) -> dict[str, Any]:
    """第三关千万元容量情景分析：严格按开盘/收盘实际成交时段估计参与率、部分成交、滑点与退出顺延天数。"""
    ex_cfg = proto["execution_rules"]
    batch_cap = float(ex_cfg["capacity_test_batch_budget"])
    raw_prices = universe["raw_prices"]

    scenarios_cfg = [
        {"id": "conservative_3pct_open", "open_share": 0.03, "close_share": 0.05, "max_part": 0.10},
        {"id": "base_5pct_open", "open_share": 0.05, "close_share": 0.08, "max_part": 0.15},
        {"id": "optimistic_8pct_open", "open_share": 0.08, "close_share": 0.12, "max_part": 0.20},
    ]

    if not c_trades:
        return {"order_book_available": False, "capacity_conclusion": "NO_TRADES_TO_EVALUATE", "scenarios": []}

    by_batch: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for t in c_trades:
        by_batch[t["signal_date"]].append(t)

    scenarios_out = []
    for sc in scenarios_cfg:
        part_rates, fill_ratios, extra_slips_bps, exit_ext_days = [], [], [], []
        partial_fill_cnt = 0
        for _, trs in sorted(by_batch.items()):
            per_target = batch_cap / max(1, len(trs))
            for t in trs:
                code, ed, xd = t["code"], t["entry_date"], t["actual_exit_date"]
                sb_e = stock_minute_map.get(code, {}).get(ed, [])
                open_win_amt = sum(
                    float(b.get("amount", b.get("amount_cny")))
                    for b in sb_e
                    if b["time"] <= "09:35" and b.get("amount", b.get("amount_cny")) is not None
                )
                if open_win_amt <= 0:
                    day_amt_e = float((raw_prices.get(code, {}).get(ed) or {}).get("amount") or 0.0)
                    open_win_amt = day_amt_e * sc["open_share"]

                cap_notional = open_win_amt * sc["max_part"]
                filled_notional = min(per_target, cap_notional)
                fill_r = (filled_notional / per_target) if per_target > 0 else 0.0
                if fill_r < 0.9999:
                    partial_fill_cnt += 1
                part_r = (filled_notional / open_win_amt) if open_win_amt > 0 else 1.0
                impact_bps = 15.0 * math.sqrt(max(0.0, part_r) / 0.10)

                sb_x = stock_minute_map.get(code, {}).get(xd, [])
                close_win_amt = sum(
                    float(b.get("amount", b.get("amount_cny")))
                    for b in sb_x
                    if b["time"] >= "14:55" and b.get("amount", b.get("amount_cny")) is not None
                )
                if close_win_amt <= 0:
                    day_amt_x = float((raw_prices.get(code, {}).get(xd) or {}).get("amount") or 0.0)
                    close_win_amt = day_amt_x * sc["close_share"]
                exit_cap = close_win_amt * sc["max_part"]
                ext_d = 0 if exit_cap <= 0 and filled_notional <= 0 else (
                    0 if filled_notional <= exit_cap else min(10, int(math.ceil(filled_notional / max(exit_cap, 1.0))) - 1)
                )

                part_rates.append(part_r)
                fill_ratios.append(fill_r)
                extra_slips_bps.append(impact_bps)
                exit_ext_days.append(ext_d)

        scenarios_out.append({
            "scenario_id": sc["id"],
            "open_window_share_of_day": sc["open_share"],
            "close_window_share_of_day": sc["close_share"],
            "max_window_participation": sc["max_part"],
            "trades_evaluated": len(c_trades),
            "partial_fill_count": partial_fill_cnt,
            "mean_fill_ratio_pct": round(100.0 * statistics.mean(fill_ratios), 2),
            "mean_open_participation_pct": round(100.0 * statistics.mean(part_rates), 2),
            "mean_estimated_impact_slippage_bps": round(statistics.mean(extra_slips_bps), 2),
            "mean_exit_extension_days": round(statistics.mean(exit_ext_days), 2),
            "max_exit_extension_days": max(exit_ext_days),
        })

    return {
        "order_book_available": False,
        "capacity_conclusion": "SCENARIO_ESTIMATE_ONLY_NO_ORDERBOOK",
        "tested_portfolio_capital": ex_cfg["capacity_test_capital"],
        "tested_batch_target_budget": batch_cap,
        "limitations": [
            "缺少历史盘口五档/逐笔成交数据，无法直接证实千万元实际可成交。",
            "未将全天成交额作为开盘成交能力，仅按预设开盘/收盘时段成交额占比及参与率上限进行情景估计。",
            "本轮不包含分批加仓；任何加仓机制须另行证明独立增量。",
        ],
        "scenarios": scenarios_out,
    }
