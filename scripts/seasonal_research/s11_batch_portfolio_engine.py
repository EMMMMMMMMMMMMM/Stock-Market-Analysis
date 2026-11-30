"""计划03 批次组合回放引擎（第二步）：A(分批等权)/B(随机集中)/C(去弱留强)/D(只去弱)逐日账户模拟。"""

from __future__ import annotations

import random
import statistics
from collections import Counter
from typing import Any

from seasonal_research.s11_batch_portfolio_helpers import (
    apply_ca_on_position,
    close_pos_record,
    try_sell_position,
)
from seasonal_research.s3_execution_v2 import _prepare_entry_v2, calc_fee_b06

DEFAULT_CUTOFF = "2026-11-26"
MODES = ("A_BATCH_EW", "B_RANDOM_CONC", "C_RANK_CONC", "D_ELIM_NO_ADD")


def simulate_batch_portfolio(
    mode: str,
    universe: dict[str, Any],
    triggers_by_sig: dict[str, list[str]],
    sw801160: dict[str, dict[str, Any]],
    initial_capital: float = 300000.0,
    pilot_budget: float = 10000.0,
    single_stock_cap: float = 30000.0,
    slippage_bps: float = 10.0,
    cost_mult: float = 1.0,
    seed: int = 0,
    cutoff_date: str = DEFAULT_CUTOFF,
    allow_same_day_sell_recycle: bool = True,
    drop_stocks: set[str] | None = None,
    drop_years: set[int] | None = None,
    include_daily_series: bool = False,
) -> dict[str, Any]:
    """按 A/B/C/D 四组规则回放季节内同批分散参与、第3日排序与第4日淘汰集中全流程。"""
    if mode not in MODES:
        raise ValueError(f"不支持的对照组模式: {mode}")

    od = universe["open_dates"]
    oi = universe["open_idx"]
    eff_cal = [d for d in od if d <= cutoff_date]
    eff_end = eff_cal[-1]
    eff_slip = (slippage_bps * cost_mult) / 10000.0
    raw_prices = universe["raw_prices"]
    stocks_hfq = universe["stocks_hfq"]
    ca_map = universe["ca_map"]
    price_limits = universe["price_limits"]
    sec_meta = universe["sec_meta"]
    drop_s = drop_stocks or set()
    drop_y = drop_years or set()

    # 将触发信号日映射至次一市场交易日 D1（只保留 <= eff_end 的入场日）
    by_d1: dict[str, tuple[str, list[str]]] = {}
    for sd, codes in sorted(triggers_by_sig.items()):
        if int(sd[:4]) in drop_y:
            continue
        si = oi.get(sd)
        if si is None or si + 1 >= len(od):
            continue
        d1 = od[si + 1]
        if d1 > eff_end:
            continue
        filt_codes = [c for c in sorted(codes) if c not in drop_s]
        if filt_codes:
            by_d1[d1] = (sd, filt_codes)

    rng = random.Random(seed)
    cash = float(initial_capital)
    receivables: list[dict[str, Any]] = []
    active: list[dict[str, Any]] = []
    batches_by_d3: dict[str, dict[str, Any]] = {}
    closed_trades: list[dict[str, Any]] = []
    rejected_events: list[dict[str, Any]] = []
    rebal_events: list[dict[str, Any]] = []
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

    def _owned_shares(pos: dict[str, Any]) -> float:
        return pos["shares"] + sum(l["shares"] for l in pos.get("pending_lots", []))

    for d in eff_cal:
        # Step A: 到账应收分红
        still_rec = []
        for rec in receivables:
            if rec["pay_date"] <= d:
                cash += rec["amount"]
            else:
                still_rec.append(rec)
        receivables = still_rec

        # Step B: 除权除息与送转股到账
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

        # Step C1: 第4日开盘（及顺延）淘汰卖出
        cash_before_d4_sell = cash
        still_after_elim = []
        for pos in active:
            if not pos.get("is_receivable_lot") and not pos.get("unverifiable") and pos.get("d4_action") == "ELIMINATE" and d >= pos["d4_date"]:
                status, info = try_sell_position(pos, d, "OPEN", universe, eff_slip, cost_mult)
                if status == "SOLD":
                    total_turnover += info["notional"]
                    cash += info["net_proceeds"]
                    rec = close_pos_record(pos, d, "OPEN", info, pos.get("elim_reason", "ELIMINATED_D4_OPEN"), still_after_elim)
                    closed_trades.append(rec)
                    rebal_events.append({"date": d, "code": pos["code"], "batch": pos["signal_date"], "action": rec["exit_reason"], "net_pnl": rec["net_pnl"]})
                elif status == "UNVERIFIABLE":
                    pos["unverifiable"] = True
                    pos["valuation_unknown"] = True
                    still_after_elim.append(pos)
                else:
                    pos["exit_delay_reasons"].append(info["reason"])
                    still_after_elim.append(pos)
            else:
                still_after_elim.append(pos)
        active = still_after_elim

        # Step C2: 第4日开盘保留组追加买入（A/B/C；D 的 add_budget=0）；与同日 Step D 试仓共享可用资金限额 usable_cash
        usable_cash = cash if allow_same_day_sell_recycle else min(cash, cash_before_d4_sell)
        for pos in sorted(active, key=lambda p: p["code"]):
            if pos.get("is_receivable_lot") or pos.get("unverifiable"):
                continue
            if pos.get("d4_action") == "ADD" and d == pos.get("d4_date"):
                pos["d4_action"] = "HOLD_TO_D10"
                budget = float(pos.get("add_budget") or 0.0)
                if budget <= 0.0:
                    continue
                code = pos["code"]
                rb_d = raw_prices.get(code, {}).get(d)
                pl_d = price_limits.get(code, {}).get(d)
                if not rb_d:
                    rebal_events.append({"date": d, "code": code, "batch": pos["signal_date"], "action": "ADD_REJECT_MISSING_BAR_D4"})
                    continue
                if not pl_d or pl_d.get("is_st") is None or ((pl_d.get("limit_up") is None or pl_d.get("limit_down") is None) and not pl_d.get("no_limit", False)):
                    rebal_events.append({"date": d, "code": code, "batch": pos["signal_date"], "action": "ADD_REJECT_UNVERIFIABLE_LIMIT_D4"})
                    continue
                if pl_d.get("is_st") == 1:
                    rebal_events.append({"date": d, "code": code, "batch": pos["signal_date"], "action": "ADD_REJECT_ST_D4"})
                    continue
                raw_op = float(rb_d["open"])
                lu = pl_d.get("limit_up")
                if lu is not None and not pl_d.get("no_limit", False) and raw_op >= float(lu) - 1e-6:
                    rebal_events.append({"date": d, "code": code, "batch": pos["signal_date"], "action": "ADD_REJECT_LIMIT_UP_OPEN_D4"})
                    continue

                eff_b = min(budget, max(0.0, single_stock_cap - pos["cost_basis"]))
                buy_px = raw_op * (1.0 + eff_slip)
                add_sh = int(eff_b // (buy_px * 100.0)) * 100
                exch = sec_meta[code].get("exchange", "SSE")
                missing_fee_rule = False
                while add_sh >= 100:
                    notional = add_sh * buy_px
                    bfee = calc_fee_b06(notional, "BUY", d, cost_mult=cost_mult, exchange=exch, shares=add_sh, trading_rules=universe.get("trading_rules"))
                    if bfee is None:
                        missing_fee_rule = True
                        add_sh = 0
                        break
                    acost = notional + bfee
                    if pos["cost_basis"] + acost <= single_stock_cap + 1e-9 and usable_cash >= acost - 1e-9 and cash >= acost - 1e-9:
                        cash -= acost
                        usable_cash -= acost
                        total_turnover += notional
                        pos["shares"] += add_sh
                        pos["cost_basis"] += acost
                        pos["total_fees"] += bfee
                        pos["added"] = True
                        pos["add_cost"] += acost
                        rebal_events.append({"date": d, "code": code, "batch": pos["signal_date"], "action": "ADD_FILLED", "add_cost": round(acost, 2), "add_shares": add_sh})
                        break
                    add_sh -= 100
                if not pos["added"]:
                    if missing_fee_rule:
                        rsn = "ADD_REJECT_MISSING_FEE_RULE"
                    elif eff_b < buy_px * 100.0:
                        rsn = "ADD_REJECT_CAP_OR_LOT"
                    else:
                        rsn = "ADD_REJECT_INSUFFICIENT_CASH"
                    rebal_events.append({"date": d, "code": code, "batch": pos["signal_date"], "action": rsn})

        # Step D: 当日新批次第1批试仓（D1 开盘）
        if d in by_d1:
            sd, codes = by_d1[d]
            si = oi[sd]
            active_codes = {p["code"] for p in active}
            eligible: list[tuple[str, dict[str, Any]]] = []
            for code in codes:
                if code in active_codes:
                    rejected_events.append({"signal_date": sd, "entry_date": d, "code": code, "reason": "OVERLAPPING_POSITION_SAME_STOCK"})
                    continue
                ok, ctx = _prepare_entry_v2(
                    code, sd, universe, notional_budget=pilot_budget,
                    slippage_bps=slippage_bps, cost_mult=cost_mult, exclude_st=True, cutoff_date=cutoff_date,
                )
                if ok:
                    eligible.append((code, ctx))
                else:
                    rejected_events.append({"signal_date": sd, "entry_date": d, "code": code, "reason": ctx.get("status", "ENTRY_REJECT")})

            if len(eligible) == 1:
                rejected_events.append({"signal_date": sd, "entry_date": d, "code": eligible[0][0], "reason": "REJECT_BATCH_LT2_NO_PEER"})
            elif len(eligible) >= 2:
                affordable = []
                # 禁止当日卖出回款复用时，新批次试仓与同日 Step C2 追加共享可用资金限额 usable_cash
                rem_cash = min(cash, usable_cash)
                for code, ctx in eligible:
                    if rem_cash >= ctx["total_cost"] - 1e-9:
                        affordable.append((code, ctx))
                        rem_cash -= ctx["total_cost"]
                    else:
                        rejected_events.append({"signal_date": sd, "entry_date": d, "code": code, "reason": "REJECT_INSUFFICIENT_CASH"})
                if len(affordable) < 2:
                    for code, _ in affordable:
                        rejected_events.append({"signal_date": sd, "entry_date": d, "code": code, "reason": "REJECT_INSUFFICIENT_CASH_BATCH_LT2"})
                else:
                    d3 = od[si + 3] if si + 3 < len(od) else "9999-99-99"
                    d4 = od[si + 4] if si + 4 < len(od) else "9999-99-99"
                    d10 = od[si + 10] if si + 10 < len(od) else "9999-99-99"
                    entered_pos = []
                    for code, ctx in affordable:
                        cash -= ctx["total_cost"]
                        usable_cash -= ctx["total_cost"]
                        total_turnover += ctx["shares"] * ctx["buy_px"]
                        p_obj = {
                            "is_receivable_lot": False,
                            "trade_uid": f"{code}|{sd}|MACD",
                            "code": code, "signal_date": sd, "entry_date": d,
                            "d3_date": d3, "d4_date": d4, "d10_date": d10,
                            "batch_size_d1": len(affordable), "batch_obs_d3": None,
                            "shares": float(ctx["shares"]), "pilot_cost": float(ctx["total_cost"]),
                            "add_cost": 0.0, "cost_basis": float(ctx["total_cost"]),
                            "total_fees": float(ctx["buy_fee"]), "dividends_accrued": 0.0,
                            "pending_lots": [], "last_known_price": float(ctx["raw_open"]),
                            "last_known_date": d, "valuation_unknown": False, "unverifiable": False,
                            "added": False, "d4_action": "PENDING_D3", "add_budget": 0.0,
                            "exit_delay_reasons": [],
                        }
                        active.append(p_obj)
                        entered_pos.append(p_obj)
                    if d3 <= eff_end:
                        batches_by_d3[d3] = {"signal_date": sd, "d1": d, "d3": d3, "d4": d4, "positions": entered_pos}

        # Step E: 更新收盘估值与盘中持仓暴露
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

        # Step E2: D3 收盘批次排序与淘汰/集中决策（严格因果）
        if d in batches_by_d3:
            b_info = batches_by_d3[d]
            b_pos = b_info["positions"]
            d1_b = b_info["d1"]
            if mode == "A_BATCH_EW":
                for p in b_pos:
                    p["batch_obs_d3"] = len(b_pos)
                    p["d4_action"] = "ADD"
                    p["add_budget"] = pilot_budget
            else:
                sw1, sw3 = sw801160.get(d1_b), sw801160.get(d)
                sw_r3 = (sw3["close"] / sw1["open"] - 1.0) if (sw1 and sw3 and sw1["open"] > 0) else None
                obs: list[tuple[dict[str, Any], float, float]] = []
                for p in b_pos:
                    st = stocks_hfq.get(p["code"])
                    has_bar = d in raw_prices.get(p["code"], {})
                    i1 = st["date_to_idx"].get(d1_b) if st else None
                    i3 = st["date_to_idx"].get(d) if st else None
                    if not has_bar or i1 is None or i3 is None or st["open"][i1] <= 0 or sw_r3 is None:
                        p["d4_action"] = "ELIMINATE"
                        p["elim_reason"] = "ELIMINATED_UNOBS_D3"
                    else:
                        r3 = st["close"][i3] / st["open"][i1] - 1.0
                        obs.append((p, r3, r3 - sw_r3))
                k_obs = len(obs)
                for p in b_pos:
                    p["batch_obs_d3"] = k_obs
                if k_obs < 2:
                    for p, _, _ in obs:
                        p["d4_action"] = "ELIMINATE"
                        p["elim_reason"] = "UNCOMPARABLE_D3_LT2"
                elif all(r3 <= 0.0 for _, r3, _ in obs) or all(rel <= 0.0 for _, _, rel in obs):
                    for p, _, _ in obs:
                        p["d4_action"] = "ELIMINATE"
                        p["elim_reason"] = "ELIMINATED_COMMON_WEAKNESS"
                else:
                    keep_n = k_obs // 2
                    if mode == "B_RANDOM_CONC":
                        obs_s = sorted(obs, key=lambda x: x[0]["code"])
                        kept_codes = set(rng.sample([x[0]["code"] for x in obs_s], keep_n))
                        kept_list = [x[0] for x in obs_s if x[0]["code"] in kept_codes]
                        elim_list = [x[0] for x in obs_s if x[0]["code"] not in kept_codes]
                    else:
                        obs_s = sorted(obs, key=lambda x: (-x[2], x[0]["code"]))
                        kept_list = [x[0] for x in obs_s[:keep_n]]
                        elim_list = [x[0] for x in obs_s[keep_n:]]
                    add_b = (k_obs * pilot_budget) / keep_n if mode in ("B_RANDOM_CONC", "C_RANK_CONC") else 0.0
                    for p in elim_list:
                        p["d4_action"] = "ELIMINATE"
                        p["elim_reason"] = "ELIMINATED_D4_OPEN"
                    for p in kept_list:
                        p["d4_action"] = "ADD" if add_b > 0 else "HOLD_TO_D10"
                        p["add_budget"] = add_b

        # Step F: 收盘处理应收送转股卖出及第10日退出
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
                        total_turnover += inf_l["notional"]
                        par = pos["parent_trade_rec"]
                        par["net_proceeds"] = round(par["net_proceeds"] + inf_l["net_proceeds"], 4)
                        par["total_fee"] = round(par["total_fee"] + inf_l["fee"], 4)
                        par["net_pnl"] = round(par["net_pnl"] + inf_l["net_proceeds"], 4)
                        par["net_return_pct"] = round(100.0 * par["net_pnl"] / par["total_cost"], 4) if par["total_cost"] > 0 else 0.0
                        continue
                still_close.append(pos)
                continue

            if pos.get("d4_action") != "ELIMINATE" and d >= pos["d10_date"]:
                st_c, inf_c = try_sell_position(pos, d, "CLOSE", universe, eff_slip, cost_mult)
                if st_c == "SOLD":
                    total_turnover += inf_c["notional"]
                    cash += inf_c["net_proceeds"]
                    rec = close_pos_record(pos, d, "CLOSE", inf_c, "HOLD_D10_CLOSE", still_close)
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

        # Step G: 日终净值、回撤与暴露记录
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
            daily_series.append({"date": d, "cash": round(cash, 2), "holdings": len(active), "nav": None if nav is None else round(nav, 2)})

    # 期末汇总与严格资金勾稽校验
    val_reliable = (valuation_unknown_days == 0)
    end_unk = any(p.get("valuation_unknown") for p in active)
    end_mv = None if end_unk else sum(_owned_shares(p) * p["last_known_price"] for p in active)
    end_rec = sum(r["amount"] for r in receivables)
    final_nav = None if end_unk else (cash + end_rec + end_mv)
    open_unrealized = None if end_unk else sum(
        _owned_shares(p) * p["last_known_price"] + p["dividends_accrued"] - p["cost_basis"]
        for p in active
    )
    closed_pnl_sum = sum(t["net_pnl"] for t in closed_trades)
    recon_diff = None if final_nav is None else round((final_nav - initial_capital) - (closed_pnl_sum + open_unrealized), 6)

    n_years = max(len(eff_cal) / 243.0, 1.0 / 243.0)
    tot_ret = None if final_nav is None else round(100.0 * (final_nav / initial_capital - 1.0), 4)
    cagr = None if final_nav is None else round(100.0 * ((final_nav / initial_capital) ** (1.0 / n_years) - 1.0), 4)
    max_dd_pct = round(100.0 * max_dd, 4) if val_reliable else None
    calmar = round(cagr / max_dd_pct, 4) if (val_reliable and cagr is not None and max_dd_pct and max_dd_pct > 1e-6) else None

    pnls = [t["net_pnl"] for t in closed_trades]
    gw = sum(p for p in pnls if p > 0)
    gl = abs(sum(p for p in pnls if p < 0))
    pf = round(gw / gl, 4) if gl > 1e-9 else (999.0 if gw > 0 else 0.0)
    avg_exp = round(100.0 * total_capital_days / (initial_capital * max(len(eff_cal), 1)), 4)
    avg_exp_nav = round(total_exp_nav_pct_sum / valid_nav_days, 4) if valid_nav_days > 0 else None

    return {
        "mode": mode, "seed": seed, "cost_mult": cost_mult,
        "allow_same_day_sell_recycle": allow_same_day_sell_recycle,
        "valuation_reliability": "RELIABLE" if val_reliable else "UNKNOWN",
        "initial_capital": initial_capital,
        "final_nav": None if final_nav is None else round(final_nav, 2),
        "total_net_pnl": None if final_nav is None else round(final_nav - initial_capital, 2),
        "total_return_pct": tot_ret, "cagr_pct": cagr, "max_drawdown_pct": max_dd_pct,
        "calmar": calmar, "profit_factor": pf,
        "closed_trades_count": len(closed_trades), "open_positions_at_end": len(active),
        "win_rate_pct": round(100.0 * sum(1 for p in pnls if p > 0) / len(pnls), 2) if pnls else None,
        "mean_trade_return_pct": round(statistics.mean([t["net_return_pct"] for t in closed_trades]), 4) if closed_trades else None,
        "total_fees_paid": round(sum(t["total_fee"] for t in closed_trades) + sum(p.get("total_fees", 0.0) for p in active if not p.get("is_receivable_lot")), 2),
        "total_turnover": round(total_turnover, 2),
        "avg_capital_exposure_pct": avg_exp,
        "avg_exposure_vs_nav_pct": avg_exp_nav,
        "avg_idle_cash_pct": round(100.0 - avg_exp_nav, 4) if avg_exp_nav is not None else round(100.0 - avg_exp, 4),
        "max_exposure_pct": round(max_exposure_pct, 2),
        "time_in_market_pct": round(100.0 * active_days_count / max(len(eff_cal), 1), 2),
        "reconcile_diff": recon_diff,
        "rejected_breakdown": dict(Counter(e["reason"] for e in rejected_events)),
        "rebalance_breakdown": dict(Counter(e["action"] for e in rebal_events)),
        "exit_reason_breakdown": dict(Counter(t["exit_reason"] for t in closed_trades)),
        "closed_trades": closed_trades, "rejected_events": rejected_events,
        "rebal_events": rebal_events, "daily_series": daily_series if include_daily_series else [],
    }
