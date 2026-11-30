"""计划03 S3（v2）：接入 ds_20261128_v2 的 B01～B06 真实制度约束、PIT 动态成分与 B01 现金/红股复权执行引擎。"""

from __future__ import annotations

import bisect
import statistics
from typing import Any

from seasonal_research.s1_yearly_paths import get_window_dates_for_year
from seasonal_research.s2_precondition_audit import (
    FROZEN_TEMPLATES,
    evaluate_templates_at_idx,
)
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

WIN_GROUP_MAP = {
    "E_power": "E",
    "C_coal": "C",
    "R_spring": "R",
    "R_labor": "R",
    "R_national": "R",
    "T_spring": "T",
    "T_labor": "T",
    "T_national": "T",
}


def _pit_group_at(intervals: list[tuple[str, str, str | None]], d: str) -> str | None:
    """二分查询个股在日期 d 当时所属的 PIT 申万研究分组（禁止前瞻）。"""
    for ef, et, grp in intervals:
        if ef <= d <= et:
            return grp
    return None


def select_v2_triggers_and_controls(
    win_id: str,
    win_spec: dict[str, Any],
    universe: dict[str, Any],
    feat_map: dict[str, dict[str, Any]],
    bench_regime: dict[str, str | None],
    mode: str = "pit",
    start_date: str = "2010-01-01",
    end_date: str = "2026-11-26",
) -> dict[str, Any]:
    """按 PIT / CurrentSnapshot / ActiveNonDelisted 三口径运行冻结 6 模板纯因果选样，并输出 G00/G10/G01/G11 四组候选。"""
    target_grp = WIN_GROUP_MAP[win_id]
    stocks = universe["stocks_hfq"]
    open_dates = universe["open_dates"]
    pit_intervals = universe["pit_intervals"]
    sec_meta = universe["sec_meta"]

    cand_stems: list[str] = []
    for stem, sec in sorted(sec_meta.items()):
        if stem not in stocks:
            continue
        if mode == "pit":
            if any(g == target_grp for _, _, g in pit_intervals.get(stem, [])) or sec.get("group_id") == target_grp:
                cand_stems.append(stem)
        elif mode == "snapshot_541":
            if sec.get("group_id") == target_grp:
                cand_stems.append(stem)
        elif mode == "snapshot_active_only":
            if sec.get("group_id") == target_grp and not sec.get("delist_date"):
                cand_stems.append(stem)

    def _is_member_on(stem: str, d: str) -> bool:
        if mode != "pit":
            return True
        ivs = pit_intervals.get(stem)
        if ivs:
            return _pit_group_at(ivs, d) == target_grp
        return sec_meta[stem].get("group_id") == target_grp

    above_cnt: dict[str, int] = {}
    tot_cnt: dict[str, int] = {}
    for stem in cand_stems:
        st, ft = stocks[stem], feat_map[stem]
        for i, d in enumerate(st["dates"]):
            m20 = ft["ma20"][i]
            if m20 is None or not _is_member_on(stem, d):
                continue
            tot_cnt[d] = tot_cnt.get(d, 0) + 1
            if st["close"][i] > m20:
                above_cnt[d] = above_cnt.get(d, 0) + 1
    breadth = {d: above_cnt.get(d, 0) / tot_cnt[d] for d in tot_cnt if tot_cnt[d] > 0}
    breadth_chg5 = {
        d: (breadth[d] - breadth[open_dates[idx - 5]])
        for idx, d in enumerate(open_dates)
        if idx >= 5 and d in breadth and open_dates[idx - 5] in breadth
    }

    season_date_to_yr: dict[str, int] = {}
    for yr in range(2010, 2027):
        for d in get_window_dates_for_year(win_spec, yr, open_dates, universe["holiday_anchors"]):
            season_date_to_yr[d] = yr

    g11_selected = {t["template_id"]: [] for t in FROZEN_TEMPLATES}
    g01_selected = {t["template_id"]: [] for t in FROZEN_TEMPLATES}
    g10_candidates: list[dict[str, Any]] = []
    g00_candidates: list[dict[str, Any]] = []

    for stem in cand_stems:
        st, ft = stocks[stem], feat_map[stem]
        used_season_yr: set[tuple[str, int]] = set()
        used_nonseason_yr: set[tuple[str, int]] = set()
        for i, d in enumerate(st["dates"]):
            if d < start_date or d > end_date:
                continue
            if not _is_member_on(stem, d):
                continue
            mkt_reg = bench_regime.get(d)
            m20 = ft["ma20"][i]
            if mkt_reg is None or m20 is None or m20 <= 0 or not ft["vol20_avg"][i] or ft["rs5"][i] is None:
                continue

            in_season = d in season_date_to_yr
            yr_key = season_date_to_yr[d] if in_season else int(d[:4])
            st_state = "above_ma20" if st["close"][i] > m20 else "below_ma20"
            base_rec = {
                "stock": stem,
                "date": d,
                "year": yr_key,
                "mkt_regime": mkt_reg,
                "stock_state": st_state,
            }
            if in_season:
                g10_candidates.append(base_rec)
            else:
                g00_candidates.append(base_rec)

            hits = evaluate_templates_at_idx(st, ft, i, d, breadth, breadth_chg5)
            for tid, fired in hits.items():
                if not fired:
                    continue
                if in_season:
                    if (tid, yr_key) not in used_season_yr:
                        used_season_yr.add((tid, yr_key))
                        g11_selected[tid].append(dict(base_rec))
                else:
                    if (tid, yr_key) not in used_nonseason_yr:
                        used_nonseason_yr.add((tid, yr_key))
                        g01_selected[tid].append(dict(base_rec))

    return {
        "g11_selected": g11_selected,
        "g01_selected": g01_selected,
        "g10_candidates": g10_candidates,
        "g00_candidates": g00_candidates,
    }


def select_v2_triggers(
    win_id: str,
    win_spec: dict[str, Any],
    universe: dict[str, Any],
    feat_map: dict[str, dict[str, Any]],
    bench_regime: dict[str, str | None],
    mode: str = "pit",
    start_date: str = "2010-01-01",
    end_date: str = "2026-11-26",
) -> dict[str, list[dict[str, Any]]]:
    """按 PIT / CurrentSnapshot / ActiveNonDelisted 三口径运行冻结 6 模板纯因果触发选样（返回 G11 清单）。"""
    return select_v2_triggers_and_controls(
        win_id, win_spec, universe, feat_map, bench_regime,
        mode=mode, start_date=start_date, end_date=end_date,
    )["g11_selected"]


def _match_b06_rule(
    rules: list[dict[str, Any]],
    rule_type: str,
    exchange: str,
    trade_date: str,
) -> dict[str, Any] | None:
    """从 B06 制度表匹配指定类型、交易所与生效日期的唯一规则。"""
    for r in rules:
        if r.get("rule_type") != rule_type:
            continue
        exchs = str(r.get("exchange") or "").split("|")
        if exchange not in exchs:
            continue
        ef = str(r.get("effective_from") or "")
        et = str(r.get("effective_to") or "9999-12-31")
        if ef <= trade_date <= et:
            return r
    return None


_DEFAULT_B06_RULES: list[dict[str, Any]] = [
    {
        "rule_id": "stamp_duty_2008", "exchange": "SSE|SZSE", "effective_from": "2008-09-19", "effective_to": "2023-08-27",
        "rule_type": "证券交易印花税", "rate": 0.001, "unit": "成交金额比例(卖方单边)",
    },
    {
        "rule_id": "stamp_duty_2023", "exchange": "SSE|SZSE|BSE", "effective_from": "2023-08-28", "effective_to": None,
        "rule_type": "证券交易印花税", "rate": 0.0005, "unit": "成交金额比例(卖方单边)",
    },
    {
        "rule_id": "transfer_fee_sse_pre2015", "exchange": "SSE", "effective_from": "1990-12-19", "effective_to": "2015-07-31",
        "rule_type": "过户费", "rate": 0.0003, "unit": "成交股数(面值比例,双向,最低1元)",
    },
    {
        "rule_id": "transfer_fee_szse_pre2015", "exchange": "SZSE", "effective_from": "1990-12-19", "effective_to": "2015-07-31",
        "rule_type": "过户费", "rate": 0.0, "unit": "成交金额比例(双向)",
    },
    {
        "rule_id": "transfer_fee_2015_2022", "exchange": "SSE|SZSE", "effective_from": "2015-08-01", "effective_to": "2022-04-28",
        "rule_type": "过户费", "rate": 0.00002, "unit": "成交金额比例(双向)",
    },
    {
        "rule_id": "transfer_fee_2022", "exchange": "SSE|SZSE|BSE", "effective_from": "2022-04-29", "effective_to": None,
        "rule_type": "过户费", "rate": 0.00001, "unit": "成交金额比例(双向)",
    },
]


def calc_fee_b06(
    notional: float,
    side: str,
    trade_date: str,
    cost_mult: float = 1.0,
    exchange: str = "SSE",
    shares: float | None = None,
    trading_rules: list[dict[str, Any]] | None = None,
) -> float | None:
    """严格按 B06 制度表计算佣金、过户费与印花税；传入制度表缺失对应规则时返回 None。"""
    rules = _DEFAULT_B06_RULES if trading_rules is None else trading_rules

    comm = max(5.0, notional * 0.00025)

    tf_rule = _match_b06_rule(rules, "过户费", exchange, trade_date)
    if tf_rule is None or tf_rule.get("rate") is None:
        return None
    tf_rate = float(tf_rule["rate"])
    tf_unit = str(tf_rule.get("unit") or "")
    if "成交股数" in tf_unit or "面值" in tf_unit:
        if shares is None:
            return None
        transfer = float(shares) * tf_rate
        if "最低1元" in tf_unit and tf_rate > 0:
            transfer = max(1.0, transfer)
    else:
        transfer = notional * tf_rate

    stamp = 0.0
    if side == "SELL":
        sd_rule = _match_b06_rule(rules, "证券交易印花税", exchange, trade_date)
        if sd_rule is None or sd_rule.get("rate") is None:
            return None
        stamp = notional * float(sd_rule["rate"])

    return (comm + transfer + stamp) * cost_mult


def _lookup_susp_reason(susp_list: list[dict[str, Any]], d: str) -> str:
    for r in susp_list:
        if r["suspend_date"] <= d <= r["suspend_end"]:
            return str(r.get("official_reason") or r.get("source_id") or "SUSPENDED")
    return "MISSING_BAR_UNKNOWN"


def _make_unverifiable_exit_v2(
    ctx: dict[str, Any],
    sched_exit_i: int,
    unv_d: str,
    horizon: int,
    delay_reasons: list[str],
    reason: str,
) -> dict[str, Any]:
    """构造退出日限价或费率不可验证持仓记录，阻断后续组合裁定。"""
    cal = ctx["cal"]
    sched_d = cal[sched_exit_i] if sched_exit_i < len(cal) else unv_d
    return {
        "status": "OPEN_UNVERIFIABLE_EXIT",
        "code": ctx["stem"],
        "signal_date": ctx["signal_date"],
        "entry_date": ctx["entry_d"],
        "scheduled_exit_date": sched_d,
        "unverifiable_exit_date": unv_d,
        "year": int(ctx["entry_d"][:4]),
        "horizon": horizon,
        "delay_reasons": delay_reasons,
        "reason": reason,
        "unknown_st_at_entry": ctx["pl_entry"].get("is_st") is None,
        "shares_entry": ctx["shares"],
        "raw_open_entry": round(ctx["raw_open"], 4),
        "buy_fill_price": round(ctx["buy_px"], 6),
        "buy_fee": round(ctx["buy_fee"], 4),
        "total_cost": round(ctx["total_cost"], 4),
    }


def _prepare_entry_v2(
    stem: str,
    signal_date: str,
    universe: dict[str, Any],
    notional_budget: float = 30000.0,
    slippage_bps: float = 10.0,
    cost_mult: float = 1.0,
    exclude_st: bool = True,
    cutoff_date: str = "2026-11-26",
) -> tuple[bool, dict[str, Any]]:
    """执行 B01～B06 入场制度校验与开盘撮合，返回 (是否通过, 入场上下文或拒单字典)。"""
    cal = universe["open_dates"]
    cal_idx = universe["open_idx"]
    eff_len = bisect.bisect_right(cal, cutoff_date)
    sig_i = cal_idx.get(signal_date)
    if sig_i is None or sig_i + 1 >= eff_len:
        return False, {"status": "RIGHT_CENSORED_ENTRY", "code": stem, "signal_date": signal_date}

    entry_i = sig_i + 1
    entry_d = cal[entry_i]
    raw_bars = universe["raw_prices"].get(stem, {})
    pl_map = universe["price_limits"].get(stem, {})
    sec = universe["sec_meta"][stem]
    delist_d = sec.get("delist_date")
    susp_list = universe["susp_lookup"].get(stem, [])

    if delist_d and entry_d >= delist_d:
        return False, {"status": "REJECT_DELISTED_ENTRY", "code": stem, "signal_date": signal_date, "entry_date": entry_d}
    if entry_d not in raw_bars:
        rsn = _lookup_susp_reason(susp_list, entry_d)
        return False, {"status": "REJECT_MISSING_BAR_ENTRY", "reason_detail": rsn, "code": stem, "signal_date": signal_date, "entry_date": entry_d}

    pl_entry = pl_map.get(entry_d, {})
    is_st_known = pl_entry.get("is_st") is not None
    lu = pl_entry.get("limit_up")
    ld_check = pl_entry.get("limit_down")
    pl_status_unknown = (lu is None or ld_check is None) and not pl_entry.get("no_limit", False)
    if exclude_st:
        if pl_entry.get("is_st") == 1:
            return False, {"status": "REJECT_ST_EXCLUDED", "code": stem, "signal_date": signal_date, "entry_date": entry_d}
        if not is_st_known or pl_status_unknown:
            return False, {
                "status": "REJECT_UNVERIFIABLE_LIMIT_STATUS",
                "code": stem, "signal_date": signal_date, "entry_date": entry_d,
                "is_st_known": is_st_known, "limit_up_known": lu is not None, "limit_down_known": ld_check is not None,
            }

    raw_open = float(raw_bars[entry_d]["open"])
    if lu is not None and not pl_entry.get("no_limit") and raw_open >= float(lu) - 1e-6:
        return False, {"status": "REJECT_LIMIT_UP_OPEN", "code": stem, "signal_date": signal_date, "entry_date": entry_d, "raw_open": raw_open, "limit_up": lu}

    eff_slip = (slippage_bps * cost_mult) / 10000.0
    buy_px = raw_open * (1.0 + eff_slip)
    shares = int(notional_budget // (buy_px * 100)) * 100
    if shares < 100:
        return False, {"status": "REJECT_INSUFFICIENT_LOT_BUDGET", "code": stem, "signal_date": signal_date, "entry_date": entry_d}

    buy_notional = shares * buy_px
    exchange = sec.get("exchange", "SSE")
    trading_rules = universe.get("trading_rules")
    buy_fee = calc_fee_b06(
        buy_notional, "BUY", entry_d, cost_mult=cost_mult,
        exchange=exchange, shares=shares, trading_rules=trading_rules,
    )
    if buy_fee is None:
        return False, {"status": "REJECT_MISSING_FEE_RULE", "code": stem, "signal_date": signal_date, "entry_date": entry_d, "exchange": exchange}

    return True, {
        "cal": cal, "eff_len": eff_len, "sig_i": sig_i, "entry_i": entry_i, "entry_d": entry_d,
        "stem": stem, "signal_date": signal_date, "raw_bars": raw_bars, "pl_map": pl_map,
        "sec": sec, "delist_d": delist_d, "susp_list": susp_list, "pl_entry": pl_entry,
        "raw_open": raw_open, "eff_slip": eff_slip, "buy_px": buy_px, "shares": shares,
        "buy_fee": buy_fee, "total_cost": buy_notional + buy_fee, "exchange": exchange,
        "trading_rules": trading_rules,
    }


def _settle_exit_v2(
    ctx: dict[str, Any],
    act_exit_i: int,
    sched_exit_i: int,
    horizon: int,
    delay_reasons: list[str],
    universe: dict[str, Any],
    cost_mult: float = 1.0,
    cutoff_date: str = "2026-11-26",
    exit_phase: str = "CLOSE",
) -> dict[str, Any]:
    """结算 B01 分红送转与退出成交/顺延/未闭环账本，支持 CLOSE 与 OPEN 两类退出价端点。"""
    cal = ctx["cal"]
    eff_len = ctx["eff_len"]
    entry_i = ctx["entry_i"]
    entry_d = ctx["entry_d"]
    stem = ctx["stem"]
    signal_date = ctx["signal_date"]
    raw_bars = ctx["raw_bars"]
    pl_map = ctx["pl_map"]
    pl_entry = ctx["pl_entry"]
    raw_open = ctx["raw_open"]
    eff_slip = ctx["eff_slip"]
    buy_px = ctx["buy_px"]
    shares = ctx["shares"]
    buy_fee = ctx["buy_fee"]
    total_cost = ctx["total_cost"]
    exchange = ctx["exchange"]
    trading_rules = ctx["trading_rules"]

    ca_by_date = universe["ca_map"].get(stem, {})
    cur_shares = float(shares)
    cash_divs = 0.0
    pending_share_lots: list[dict[str, Any]] = []
    end_ca_i = min(act_exit_i, eff_len - 1)
    act_exit_d_str = cal[act_exit_i] if act_exit_i < eff_len else None

    for k in range(entry_i + 1, end_ca_i + 1):
        d = cal[k]
        for ca in ca_by_date.get(d, []):
            ca_type = ca.get("ca_type", "")
            c10 = ca.get("cash_per_10", 0.0) or 0.0
            b10 = ca.get("bonus_per_10", 0.0) or 0.0
            s10 = ca.get("split_per_10", 0.0) or 0.0

            if ca_type == "RIGHTS" or ca.get("rights_per_10", 0.0) or ca.get("rights_ratio", 0.0):
                continue

            if c10 > 0:
                cash_divs += cur_shares * (c10 / 10.0)

            if b10 > 0 or s10 > 0:
                added_shares = cur_shares * ((b10 + s10) / 10.0)
                credit_d = ca.get("shares_credit_date") or ca.get("pay_date")
                if act_exit_d_str is None:
                    cur_shares += added_shares
                elif credit_d and credit_d <= act_exit_d_str:
                    cur_shares += added_shares
                else:
                    pending_share_lots.append({
                        "ex_date": d, "credit_date": credit_d, "shares": added_shares,
                    })

    if act_exit_i >= eff_len:
        return {
            "status": "OPEN_MTM_AT_END", "code": stem, "signal_date": signal_date,
            "entry_date": entry_d, "year": int(entry_d[:4]), "delay_reasons": delay_reasons,
            "shares_entry": shares, "shares_current": round(cur_shares, 4),
            "total_cost": round(total_cost, 4), "raw_open_entry": raw_open,
            "buy_fill_price": buy_px, "cash_dividends": round(cash_divs, 4),
        }

    act_exit_d = cal[act_exit_i]
    raw_exit_px = float(raw_bars[act_exit_d]["open" if exit_phase == "OPEN" else "close"])
    sell_px = raw_exit_px * (1.0 - eff_slip)
    sell_fee = calc_fee_b06(
        cur_shares * sell_px, "SELL", act_exit_d, cost_mult=cost_mult,
        exchange=exchange, shares=cur_shares, trading_rules=trading_rules,
    )
    if sell_fee is None:
        return _make_unverifiable_exit_v2(ctx, sched_exit_i, act_exit_d, horizon, delay_reasons, "missing_exit_fee_rule")
    net_proceeds_at_exit = cur_shares * sell_px - sell_fee

    delayed_share_sales: list[dict[str, Any]] = []
    unsettled_receivable_shares: list[dict[str, Any]] = []
    delayed_proceeds = 0.0
    delayed_fees = 0.0
    unsettled_mtm_value = 0.0

    for lot in pending_share_lots:
        credit_d = lot.get("credit_date")
        sold_lot = False
        if credit_d and credit_d <= cutoff_date:
            start_sell_i = bisect.bisect_left(cal, credit_d)
            for k2 in range(start_sell_i, eff_len):
                d2 = cal[k2]
                if d2 not in raw_bars:
                    continue
                pl_d2 = pl_map.get(d2)
                if pl_d2 is None:
                    continue
                ld2 = pl_d2.get("limit_down")
                no_lim2 = bool(pl_d2.get("no_limit", False))
                if ld2 is None and not no_lim2:
                    continue
                if ld2 is not None and not no_lim2 and float(raw_bars[d2]["close"]) <= float(ld2) + 1e-6:
                    continue
                s_px = float(raw_bars[d2]["close"]) * (1.0 - eff_slip)
                s_fee = calc_fee_b06(
                    lot["shares"] * s_px, "SELL", d2, cost_mult=cost_mult,
                    exchange=exchange, shares=lot["shares"], trading_rules=trading_rules,
                )
                if s_fee is None:
                    continue
                s_net = lot["shares"] * s_px - s_fee
                delayed_share_sales.append({
                    "ex_date": lot["ex_date"], "credit_date": credit_d, "sale_date": d2,
                    "shares": round(lot["shares"], 4), "sell_fill_price": round(s_px, 6),
                    "fee": round(s_fee, 4), "net_proceeds": round(s_net, 4),
                })
                delayed_proceeds += s_net
                delayed_fees += s_fee
                sold_lot = True
                break
        if not sold_lot:
            mtm_date = None
            mtm_px = None
            for k2 in range(eff_len - 1, entry_i - 1, -1):
                d2 = cal[k2]
                if d2 in raw_bars:
                    mtm_date = d2
                    mtm_px = float(raw_bars[d2]["close"])
                    break
            mtm_val = (lot["shares"] * mtm_px) if mtm_px is not None else None
            unsettled_receivable_shares.append({
                "ex_date": lot["ex_date"], "credit_date": credit_d,
                "shares": round(lot["shares"], 4), "mtm_date": mtm_date,
                "mtm_price": round(mtm_px, 4) if mtm_px is not None else None,
                "mtm_value": round(mtm_val, 4) if mtm_val is not None else None,
            })
            if mtm_val is not None:
                unsettled_mtm_value += mtm_val

    net_proceeds = net_proceeds_at_exit + cash_divs + delayed_proceeds + unsettled_mtm_value
    total_fee = buy_fee + sell_fee + delayed_fees
    net_ret_pct = 100.0 * (net_proceeds / total_cost - 1.0)

    b985 = universe["benchmarks"]["000985"]
    b300 = universe["benchmarks"]["000300"]
    bm_field = "open" if exit_phase == "OPEN" else "close"
    bm985 = round(100.0 * (b985[act_exit_d][bm_field] / b985[entry_d]["open"] - 1.0), 4) if (entry_d in b985 and act_exit_d in b985) else None
    bm300 = round(100.0 * (b300[act_exit_d][bm_field] / b300[entry_d]["open"] - 1.0), 4) if (entry_d in b300 and act_exit_d in b300) else None
    held_days = (act_exit_i - entry_i) if exit_phase == "OPEN" else (act_exit_i - entry_i + 1)
    sched_d = cal[sched_exit_i] if sched_exit_i < len(cal) else None

    return {
        "status": "FILLED_DELAYED_EXIT" if delay_reasons else "FILLED",
        "code": stem, "signal_date": signal_date, "entry_date": entry_d,
        "scheduled_exit_date": sched_d, "actual_exit_date": act_exit_d,
        "year": int(entry_d[:4]), "horizon": horizon,
        "actual_held_trading_days": held_days,
        "delayed_days": max(0, act_exit_i - sched_exit_i),
        "delay_reasons": delay_reasons,
        "unknown_st_at_entry": pl_entry.get("is_st") is None,
        "shares_entry": shares, "shares_exit": round(cur_shares, 4),
        "receivable_shares_total": round(sum(l["shares"] for l in pending_share_lots), 4),
        "delayed_share_sales": delayed_share_sales,
        "unsettled_receivable_shares": unsettled_receivable_shares,
        "raw_open_entry": round(raw_open, 4), "raw_close_exit": round(raw_exit_px, 4),
        "buy_fill_price": round(buy_px, 6), "sell_fill_price": round(sell_px, 6),
        "buy_fee": round(buy_fee, 4), "sell_fee": round(sell_fee, 4), "total_fee": round(total_fee, 4),
        "cash_dividends": round(cash_divs, 4), "total_cost": round(total_cost, 4),
        "net_proceeds_at_exit": round(net_proceeds_at_exit, 4),
        "net_proceeds": round(net_proceeds, 4), "net_pnl": round(net_proceeds - total_cost, 4),
        "net_return_pct": round(net_ret_pct, 4),
        "bench_000985_pct": bm985, "bench_000300_pct": bm300,
        "excess_000985_pp": round(net_ret_pct - bm985, 4) if bm985 is not None else None,
        "excess_000300_pp": round(net_ret_pct - bm300, 4) if bm300 is not None else None,
    }


def execute_signal_v2(
    stem: str,
    signal_date: str,
    horizon: int,
    universe: dict[str, Any],
    notional_budget: float = 30000.0,
    slippage_bps: float = 10.0,
    cost_mult: float = 1.0,
    exclude_st: bool = True,
    cutoff_date: str = "2026-11-26",
) -> dict[str, Any]:
    """按 B01～B06 全套真实制度约束撮合单笔信号并产出可接入账户回放的标准交易记录。"""
    ok, ctx = _prepare_entry_v2(
        stem, signal_date, universe, notional_budget=notional_budget,
        slippage_bps=slippage_bps, cost_mult=cost_mult, exclude_st=exclude_st, cutoff_date=cutoff_date,
    )
    if not ok:
        return ctx

    cal, eff_len = ctx["cal"], ctx["eff_len"]
    raw_bars, pl_map = ctx["raw_bars"], ctx["pl_map"]
    delist_d, susp_list = ctx["delist_d"], ctx["susp_list"]
    sched_exit_i = ctx["entry_i"] + horizon - 1
    act_exit_i = sched_exit_i
    delay_reasons: list[str] = []
    if sched_exit_i < eff_len:
        while act_exit_i < eff_len:
            d = cal[act_exit_i]
            if delist_d and d >= delist_d and d not in raw_bars:
                act_exit_i = eff_len
                delay_reasons.append(f"{d}:DELISTED_FROZEN")
                break
            if d not in raw_bars:
                delay_reasons.append(f"{d}:{_lookup_susp_reason(susp_list, d)}")
                act_exit_i += 1
                continue
            pl_d = pl_map.get(d)
            if pl_d is None:
                return _make_unverifiable_exit_v2(ctx, sched_exit_i, d, horizon, delay_reasons, "missing_price_limit_record")
            ld = pl_d.get("limit_down")
            no_lim = bool(pl_d.get("no_limit", False))
            if ld is None and not no_lim:
                return _make_unverifiable_exit_v2(ctx, sched_exit_i, d, horizon, delay_reasons, "unknown_limit_down")
            bar_d = raw_bars[d]
            if ld is not None and not no_lim and float(bar_d["close"]) <= float(ld) + 1e-6:
                delay_reasons.append(f"{d}:LIMIT_DOWN_CLOSE")
                act_exit_i += 1
                continue
            break

    return _settle_exit_v2(
        ctx, act_exit_i, sched_exit_i, horizon, delay_reasons,
        universe, cost_mult=cost_mult, cutoff_date=cutoff_date, exit_phase="CLOSE",
    )


def summarize_trades_and_replay(trades: list[dict[str, Any]], universe: dict[str, Any], initial_capital: float = 300000.0) -> dict[str, Any]:
    """汇总单笔执行成交统计与真实复利账户回放指标（调用 s3_portfolio_replay）。"""
    filled = [t for t in trades if t["status"] in ("FILLED", "FILLED_DELAYED_EXIT") and t.get("excess_000985_pp") is not None]
    rejected_counts: dict[str, int] = {}
    for t in trades:
        if t["status"] not in ("FILLED", "FILLED_DELAYED_EXIT"):
            rejected_counts[t["status"]] = rejected_counts.get(t["status"], 0) + 1

    rets = [t["net_return_pct"] for t in filled]
    ex_985 = [t["excess_000985_pp"] for t in filled]
    replay = simulate_portfolio_account(
        trades,
        universe["open_dates"],
        initial_capital=initial_capital,
        raw_prices=universe["raw_prices"],
        corp_actions_map=universe["ca_map"],
        cutoff_date="2026-11-26",
        include_daily_series=False,
    )
    # 剔除冗长清单减少落盘 JSON 体积，保留核心绩效与被拒分布
    replay_compact = {k: v for k, v in replay.items() if not k.endswith("_list") and k != "accepted_trades"}
    return {
        "total_triggers": len(trades),
        "filled_count": len(filled),
        "delayed_exit_count": sum(1 for t in filled if t["status"] == "FILLED_DELAYED_EXIT"),
        "unverifiable_exit_count": sum(1 for t in trades if t.get("status") == "OPEN_UNVERIFIABLE_EXIT"),
        "unknown_st_entry_count": sum(1 for t in filled if t.get("unknown_st_at_entry")),
        "rejected_breakdown": rejected_counts,
        "win_rate_pct": round(100.0 * sum(1 for r in rets if r > 0) / len(rets), 2) if rets else None,
        "excess_win_rate_pct": round(100.0 * sum(1 for x in ex_985 if x > 0) / len(ex_985), 2) if ex_985 else None,
        "mean_net_ret_pct": round(statistics.mean(rets), 4) if rets else None,
        "mean_excess_985_pp": round(statistics.mean(ex_985), 4) if ex_985 else None,
        "median_excess_985_pp": round(statistics.median(ex_985), 4) if ex_985 else None,
        "portfolio": replay_compact,
    }


def pair_g11_with_controls_v2(
    g11_pairs: list[tuple[dict[str, Any], dict[str, Any]]],
    g01_pairs: list[tuple[dict[str, Any], dict[str, Any]]],
    g10_candidates: list[dict[str, Any]],
    g00_candidates: list[dict[str, Any]],
    exec_fn: Any,
) -> dict[str, Any]:
    """按 (stock, year, mkt_regime, stock_state) 四元键执行同成本 G00/G10/G01/G11 严格配对对照。"""
    def _is_valid_filled(trd: dict[str, Any]) -> bool:
        return trd.get("status") in ("FILLED", "FILLED_DELAYED_EXIT") and trd.get("excess_000985_pp") is not None

    valid_g11 = [(tr, td) for tr, td in g11_pairs if _is_valid_filled(td)]
    needed_keys = {
        (tr["stock"], tr["year"], tr["mkt_regime"], tr["stock_state"])
        for tr, _ in valid_g11
    }

    g01_by_key: dict[tuple, list[float]] = {}
    for tr, td in g01_pairs:
        if not _is_valid_filled(td):
            continue
        k = (tr["stock"], tr["year"], tr["mkt_regime"], tr["stock_state"])
        if k in needed_keys:
            g01_by_key.setdefault(k, []).append(float(td["excess_000985_pp"]))

    g10_by_key: dict[tuple, list[tuple[str, float]]] = {}
    for c in g10_candidates:
        k = (c["stock"], c["year"], c["mkt_regime"], c["stock_state"])
        if k not in needed_keys:
            continue
        td = exec_fn(c["stock"], c["date"])
        if _is_valid_filled(td):
            g10_by_key.setdefault(k, []).append((c["date"], float(td["excess_000985_pp"])))

    g00_by_key: dict[tuple, list[float]] = {}
    for c in g00_candidates:
        k = (c["stock"], c["year"], c["mkt_regime"], c["stock_state"])
        if k not in needed_keys:
            continue
        td = exec_fn(c["stock"], c["date"])
        if _is_valid_filled(td):
            g00_by_key.setdefault(k, []).append(float(td["excess_000985_pp"]))

    diffs_g10: list[float] = []
    diffs_g01: list[float] = []
    diffs_g00: list[float] = []
    unmatched_g10, unmatched_g01, unmatched_g00 = 0, 0, 0

    for tr, td in valid_g11:
        k = (tr["stock"], tr["year"], tr["mkt_regime"], tr["stock_state"])
        g11_ex = float(td["excess_000985_pp"])

        c_g10 = [ex for d2, ex in g10_by_key.get(k, []) if d2 != tr["date"]]
        if c_g10:
            diffs_g10.append(g11_ex - statistics.mean(c_g10))
        else:
            unmatched_g10 += 1

        c_g01 = g01_by_key.get(k)
        if c_g01:
            diffs_g01.append(g11_ex - statistics.mean(c_g01))
        else:
            unmatched_g01 += 1

        c_g00 = g00_by_key.get(k)
        if c_g00:
            diffs_g00.append(g11_ex - statistics.mean(c_g00))
        else:
            unmatched_g00 += 1

    return {
        "valid_g11_count": len(valid_g11),
        "paired_g10_count": len(diffs_g10),
        "unmatched_g10_count": unmatched_g10,
        "mean_diff_vs_g10_pp": round(statistics.mean(diffs_g10), 4) if diffs_g10 else None,
        "paired_g01_count": len(diffs_g01),
        "unmatched_g01_count": unmatched_g01,
        "mean_diff_vs_g01_pp": round(statistics.mean(diffs_g01), 4) if diffs_g01 else None,
        "paired_g00_count": len(diffs_g00),
        "unmatched_g00_count": unmatched_g00,
        "mean_diff_vs_g00_pp": round(statistics.mean(diffs_g00), 4) if diffs_g00 else None,
    }
