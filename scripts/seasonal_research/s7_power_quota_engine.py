"""计划03 电力季节行情（S7）：入场名额（A0/A1）与持有期（H=5/10/15）纯因果选样与账户耦合回放引擎。"""

from __future__ import annotations

import bisect
import statistics
from typing import Any

from seasonal_research.s1_yearly_paths import get_window_dates_for_year
from seasonal_research.s2_precondition_audit import FROZEN_TEMPLATES, evaluate_templates_at_idx
from seasonal_research.s3_execution_v2 import _pit_group_at, execute_signal_v2
from seasonal_research.s3_loader_v2 import _tbl_dicts
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account


def load_pit_subindustries(std_root: Any) -> dict[str, list[tuple[str, str, str | None, str | None]]]:
    """从 pack_B/industry_membership.json 读取 PIT 申万三级子行业区间（禁止用当前快照回填历史）。"""
    path = std_root / "pack_B" / "industry_membership.json"
    out: dict[str, list[tuple[str, str, str | None, str | None]]] = {}
    if not path.exists():
        return out
    for r in _tbl_dicts(path):
        stem = f"{r['exchange']}_{r['code']}"
        out.setdefault(stem, []).append((
            r["effective_from"],
            r.get("effective_to") or "9999-12-31",
            r.get("group_id"),
            r.get("industry_name"),
        ))
    for lst in out.values():
        lst.sort(key=lambda x: x[0])
    return out


def pit_subindustry_at(
    pit_sub_map: dict[str, list[tuple[str, str, str | None, str | None]]],
    stem: str,
    date: str,
) -> tuple[str | None, str]:
    """查询个股在日期 date 当时有效的 PIT 子行业名称；无记录时返回 UNKNOWN_NO_PIT_RECORD。"""
    for ef, et, grp, iname in pit_sub_map.get(stem, []):
        if ef <= date <= et:
            return grp, (iname or "UNKNOWN_EMPTY_NAME")
    return None, "UNKNOWN_NO_PIT_RECORD"


def group_power_subindustry(iname: str) -> str:
    """将精确 PIT 申万电力三级行业名归并为火电/水电/核电/新能源/热力综合展示组。"""
    if iname in ("公用事业-电力-火力发电", "公用事业-电力-燃机发电"):
        return "火电（含燃机）"
    if iname == "公用事业-电力-水力发电":
        return "水电"
    if iname == "公用事业-电力-核力发电":
        return "核电"
    if iname in (
        "公用事业-电力-光伏发电", "公用事业-电力-风力发电",
        "公用事业-电力-新能源发电", "公用事业-电力-其他能源发电",
    ):
        return "新能源发电"
    if iname in ("公用事业-电力-热力服务", "公用事业-电力-电能综合服务"):
        return "热力与电能综合"
    return "未知或非电力PIT"


def _compute_power_breadth(
    cand_stems: list[str],
    stocks: dict[str, dict[str, Any]],
    feat_map: dict[str, dict[str, Any]],
    open_dates: list[str],
    is_member_fn: Any,
) -> tuple[dict[str, float], dict[str, float]]:
    """严格按 <= t 收盘计算 PIT 电力组每日站上 MA20 宽度与 5 日宽度增量。"""
    above_cnt: dict[str, int] = {}
    tot_cnt: dict[str, int] = {}
    for stem in cand_stems:
        st, ft = stocks[stem], feat_map[stem]
        for i, d in enumerate(st["dates"]):
            m20 = ft["ma20"][i]
            if m20 is None or not is_member_fn(stem, d):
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
    return breadth, breadth_chg5


def select_and_execute_power_mode(
    win_spec: dict[str, Any],
    universe: dict[str, Any],
    feat_map: dict[str, dict[str, Any]],
    bench_regime: dict[str, str | None],
    pit_sub_map: dict[str, list[tuple[str, str, str | None, str | None]]],
    horizon: int = 10,
    entry_mode: str = "A0",
    cost_mult: float = 1.0,
    notional_budget: float = 30000.0,
    slippage_bps: float = 10.0,
    cutoff_date: str = "2026-11-26",
    start_date: str = "2010-01-01",
    end_date: str = "2026-11-26",
    exec_cache: dict[tuple[str, str, int, float], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """对电力方向执行 A0（每季最多1次）或 A1（首次成交平仓后次日起最多再1次）纯因果选样与撮合。"""
    if entry_mode not in ("A0", "A1"):
        raise ValueError(f"不支持的入场模式: {entry_mode}")

    stocks = universe["stocks_hfq"]
    open_dates = universe["open_dates"]
    pit_intervals = universe["pit_intervals"]
    sec_meta = universe["sec_meta"]
    cache = exec_cache if exec_cache is not None else {}

    def _exec(stem: str, d: str) -> dict[str, Any]:
        key = (stem, d, horizon, cost_mult)
        if key not in cache:
            cache[key] = execute_signal_v2(
                stem, d, horizon, universe,
                notional_budget=notional_budget, slippage_bps=slippage_bps,
                cost_mult=cost_mult, exclude_st=True, cutoff_date=cutoff_date,
            )
        return cache[key]

    cand_stems = [
        stem for stem, sec in sorted(sec_meta.items())
        if stem in stocks and (
            any(g == "E" for _, _, g in pit_intervals.get(stem, [])) or sec.get("group_id") == "E"
        )
    ]

    def _is_member_on(stem: str, d: str) -> bool:
        ivs = pit_intervals.get(stem)
        if ivs:
            return _pit_group_at(ivs, d) == "E"
        return sec_meta[stem].get("group_id") == "E"

    breadth, breadth_chg5 = _compute_power_breadth(cand_stems, stocks, feat_map, open_dates, _is_member_on)

    season_date_to_yr: dict[str, int] = {}
    for yr in range(2010, 2027):
        for d in get_window_dates_for_year(win_spec, yr, open_dates, universe["holiday_anchors"]):
            if d <= cutoff_date:
                season_date_to_yr[d] = yr

    tpl_ids = [t["template_id"] for t in FROZEN_TEMPLATES]
    trades_by_tpl: dict[str, list[dict[str, Any]]] = {tid: [] for tid in tpl_ids}
    g01_by_tpl: dict[str, list[tuple[dict[str, Any], dict[str, Any]]]] = {tid: [] for tid in tpl_ids}
    g10_candidates: list[dict[str, Any]] = []
    g00_candidates: list[dict[str, Any]] = []

    eff_end = min(end_date, cutoff_date)
    for stem in cand_stems:
        st, ft = stocks[stem], feat_map[stem]
        # state[(tid, yr)] = None | ("ELIGIBLE_AFTER", exit_d, r1_uid, r1_ret) | ("DONE",)
        season_state: dict[tuple[str, int], tuple[Any, ...]] = {}
        used_nonseason_yr: set[tuple[str, int]] = set()

        for i, d in enumerate(st["dates"]):
            if d < start_date or d > eff_end:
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
                "stock": stem, "date": d, "year": yr_key,
                "mkt_regime": mkt_reg, "stock_state": st_state,
            }
            if in_season:
                g10_candidates.append(base_rec)
            else:
                g00_candidates.append(base_rec)

            hits = evaluate_templates_at_idx(st, ft, i, d, breadth, breadth_chg5)
            for tid, fired in hits.items():
                if not fired:
                    continue
                if not in_season:
                    if (tid, yr_key) not in used_nonseason_yr:
                        used_nonseason_yr.add((tid, yr_key))
                        trd_ns = _exec(stem, d)
                        g01_by_tpl[tid].append((dict(base_rec), dict(trd_ns)))
                    continue

                state_key = (tid, yr_key)
                cur_state = season_state.get(state_key)
                if cur_state is None:
                    trd1 = dict(_exec(stem, d))
                    _, pit_sub = pit_subindustry_at(pit_sub_map, stem, d)
                    r1_uid = f"{stem}|{yr_key}|{tid}|R1"
                    trd1.update({
                        "trade_uid": r1_uid, "parent_trade_uid": None, "round_no": 1,
                        "season_year": yr_key, "template_id": tid,
                        "mkt_regime": mkt_reg, "stock_state": st_state,
                        "pit_subindustry": pit_sub, "subindustry_group": group_power_subindustry(pit_sub),
                    })
                    trades_by_tpl[tid].append(trd1)
                    if (
                        entry_mode == "A1"
                        and trd1.get("status") in ("FILLED", "FILLED_DELAYED_EXIT")
                        and trd1.get("actual_exit_date")
                        and trd1["actual_exit_date"] <= cutoff_date
                    ):
                        season_state[state_key] = (
                            "ELIGIBLE_AFTER", trd1["actual_exit_date"], r1_uid, trd1.get("net_return_pct"),
                        )
                    else:
                        season_state[state_key] = ("DONE",)
                elif (
                    entry_mode == "A1"
                    and cur_state[0] == "ELIGIBLE_AFTER"
                    and d > cur_state[1]
                ):
                    trd2 = dict(_exec(stem, d))
                    _, pit_sub = pit_subindustry_at(pit_sub_map, stem, d)
                    trd2.update({
                        "trade_uid": f"{stem}|{yr_key}|{tid}|R2",
                        "parent_trade_uid": cur_state[2],
                        "r1_net_return_pct": cur_state[3],
                        "round_no": 2, "season_year": yr_key, "template_id": tid,
                        "mkt_regime": mkt_reg, "stock_state": st_state,
                        "pit_subindustry": pit_sub, "subindustry_group": group_power_subindustry(pit_sub),
                    })
                    trades_by_tpl[tid].append(trd2)
                    season_state[state_key] = ("DONE",)

    return {
        "entry_mode": entry_mode,
        "horizon": horizon,
        "cost_mult": cost_mult,
        "trades_by_tpl": trades_by_tpl,
        "g01_by_tpl": g01_by_tpl,
        "g10_candidates": g10_candidates,
        "g00_candidates": g00_candidates,
        "exec_fn": _exec,
        "cand_stems": cand_stems,
    }


def summarize_power_cell(
    trades: list[dict[str, Any]],
    universe: dict[str, Any],
    entry_mode: str,
    initial_capital: float = 300000.0,
    cutoff_date: str = "2026-11-26",
    include_daily_series: bool = False,
) -> dict[str, Any]:
    """执行账户耦合逐日回放并输出单笔执行与完整账户统计。"""
    replay = simulate_portfolio_account(
        trades,
        universe["open_dates"],
        initial_capital=initial_capital,
        raw_prices=universe["raw_prices"],
        corp_actions_map=universe["ca_map"],
        cutoff_date=cutoff_date,
        include_daily_series=include_daily_series,
        require_parent_accepted=(entry_mode == "A1"),
    )
    filled = [t for t in trades if t.get("status") in ("FILLED", "FILLED_DELAYED_EXIT") and t.get("excess_000985_pp") is not None]
    rej_exec: dict[str, int] = {}
    for t in trades:
        st = t.get("status")
        if st not in ("FILLED", "FILLED_DELAYED_EXIT"):
            rej_exec[st] = rej_exec.get(st, 0) + 1

    rej_acct: dict[str, int] = {}
    for t in replay.get("rejected_account_list", []):
        rsn = t.get("account_reject_reason", "UNKNOWN")
        rej_acct[rsn] = rej_acct.get(rsn, 0) + 1

    accepted = replay.get("accepted_trades", [])
    acc_rets = [t["net_return_pct"] for t in accepted]
    acc_ex = [t["excess_000985_pp"] for t in accepted if t.get("excess_000985_pp") is not None]
    acc_held = [t["actual_held_trading_days"] for t in accepted if t.get("actual_held_trading_days") is not None]

    rets = [t["net_return_pct"] for t in filled]
    ex_985 = [t["excess_000985_pp"] for t in filled]
    held_days = [t["actual_held_trading_days"] for t in filled if t.get("actual_held_trading_days") is not None]

    replay_compact = {k: v for k, v in replay.items() if not k.endswith("_list") and k != "accepted_trades"}
    return {
        "total_triggers": len(trades),
        "r1_triggers": sum(1 for t in trades if t.get("round_no", 1) == 1),
        "r2_triggers": sum(1 for t in trades if t.get("round_no") == 2),
        "filled_count": len(filled),
        "r1_filled_count": sum(1 for t in filled if t.get("round_no", 1) == 1),
        "r2_filled_count": sum(1 for t in filled if t.get("round_no") == 2),
        "delayed_exit_count": sum(1 for t in filled if t.get("status") == "FILLED_DELAYED_EXIT"),
        "unverifiable_exit_count": sum(1 for t in trades if t.get("status") == "OPEN_UNVERIFIABLE_EXIT"),
        "unknown_st_entry_count": sum(1 for t in filled if t.get("unknown_st_at_entry")),
        "rejected_execution_breakdown": rej_exec,
        "rejected_account_breakdown": rej_acct,
        "win_rate_pct": round(100.0 * sum(1 for r in rets if r > 0) / len(rets), 2) if rets else None,
        "excess_win_rate_pct": round(100.0 * sum(1 for x in ex_985 if x > 0) / len(ex_985), 2) if ex_985 else None,
        "mean_net_ret_pct": round(statistics.mean(rets), 4) if rets else None,
        "mean_excess_985_pp": round(statistics.mean(ex_985), 4) if ex_985 else None,
        "median_excess_985_pp": round(statistics.median(ex_985), 4) if ex_985 else None,
        "mean_actual_held_days": round(statistics.mean(held_days), 2) if held_days else None,
        "account_closed_count": len(accepted),
        "account_r1_closed_count": sum(1 for t in accepted if t.get("round_no", 1) == 1),
        "account_r2_closed_count": sum(1 for t in accepted if t.get("round_no") == 2),
        "account_win_rate_pct": round(100.0 * sum(1 for r in acc_rets if r > 0) / len(acc_rets), 2) if acc_rets else None,
        "account_excess_win_rate_pct": round(100.0 * sum(1 for x in acc_ex if x > 0) / len(acc_ex), 2) if acc_ex else None,
        "account_mean_net_ret_pct": round(statistics.mean(acc_rets), 4) if acc_rets else None,
        "account_mean_excess_985_pp": round(statistics.mean(acc_ex), 4) if acc_ex else None,
        "account_mean_actual_held_days": round(statistics.mean(acc_held), 2) if acc_held else None,
        "portfolio": replay_compact,
        "_replay_full": replay,
    }


def run_power_prefix_invariance(
    win_spec: dict[str, Any],
    universe: dict[str, Any],
    cal: dict[str, Any],
    sample_stems: list[str],
    pit_sub_map: dict[str, list[tuple[str, str, str | None, str | None]]],
    compute_features_fn: Any,
    compute_regime_fn: Any,
    horizon: int = 10,
    cutoff_date: str = "2020-06-30",
) -> dict[str, Any]:
    """验证 A0 与 A1 在未来改价、未来删行与硬截断三场景下，cutoff 前信号、再入场资格、订单与账户逐日净值完全不变。"""
    mini_base = {
        "open_dates": universe["open_dates"],
        "open_idx": universe["open_idx"],
        "holiday_anchors": cal["holiday_anchors"],
        "sec_meta": {s: universe["sec_meta"][s] for s in sample_stems},
        "pit_intervals": {s: universe["pit_intervals"].get(s, []) for s in sample_stems},
        "ca_map": {s: universe["ca_map"].get(s, {}) for s in sample_stems},
        "price_limits": {s: universe["price_limits"].get(s, {}) for s in sample_stems},
        "susp_lookup": {s: universe["susp_lookup"].get(s, []) for s in sample_stems},
        "trading_rules": universe.get("trading_rules"),
    }
    bench_base = universe["benchmarks"]["000985"]

    def _run_snapshot(stocks_hfq, raw_prices, benchmarks, end_cut):
        feats = {s: compute_features_fn(stocks_hfq[s], benchmarks["000985"]) for s in sample_stems}
        reg = compute_regime_fn(benchmarks["000985"], universe["open_dates"])
        u2 = dict(mini_base, stocks_hfq=stocks_hfq, raw_prices=raw_prices, benchmarks=benchmarks)
        snap = {}
        for mode in ("A0", "A1"):
            res = select_and_execute_power_mode(
                win_spec, u2, feats, reg, pit_sub_map,
                horizon=horizon, entry_mode=mode, cutoff_date=end_cut, end_date=end_cut,
            )
            mode_trigs = {}
            mode_navs = {}
            for tid, trades in res["trades_by_tpl"].items():
                mode_trigs[tid] = sorted(
                    (t.get("round_no", 1), t["code"], t["signal_date"], t["entry_date"] if t.get("entry_date") else "")
                    for t in trades if t["signal_date"] <= cutoff_date
                )
                rep = simulate_portfolio_account(
                    trades, universe["open_dates"], initial_capital=300000.0,
                    raw_prices=raw_prices, corp_actions_map=mini_base["ca_map"],
                    cutoff_date=end_cut, include_daily_series=True,
                    require_parent_accepted=(mode == "A1"),
                )
                mode_navs[tid] = [
                    (row["date"], row["cash"], row["holdings_count"], row["nav"])
                    for row in rep["daily_nav_series"] if row["date"] <= cutoff_date
                ]
            snap[mode] = {"trigs": mode_trigs, "navs": mode_navs}
        return snap

    base_hfq = {s: universe["stocks_hfq"][s] for s in sample_stems}
    base_raw = {s: universe["raw_prices"][s] for s in sample_stems}
    base_snap = _run_snapshot(base_hfq, base_raw, universe["benchmarks"], "2026-11-26")

    # 场景1：未来行情价格与成交量大幅篡改
    mut_hfq, mut_raw = {}, {}
    for s in sample_stems:
        st = base_hfq[s]
        mut_hfq[s] = {
            "meta": st["meta"], "dates": list(st["dates"]), "date_to_idx": dict(st["date_to_idx"]),
            "open": [v * (2.5 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["open"])],
            "high": [v * (2.5 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["high"])],
            "low": [v * (2.5 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["low"])],
            "close": [v * (3.1 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["close"])],
            "volume": [v * (8.0 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["volume"])],
            "amount": list(st["amount"]),
        }
        mut_raw[s] = {
            d: (
                {**b, "open": b["open"] * 2.5, "close": b["close"] * 3.1, "volume": b["volume"] * 8.0}
                if d > cutoff_date else b
            )
            for d, b in base_raw[s].items()
        }
    mut_bm = {
        k: {d: ({"open": b["open"] * 2.2, "close": b["close"] * 2.2} if d > cutoff_date else b) for d, b in bm.items()}
        for k, bm in universe["benchmarks"].items()
    }

    # 场景2：未来行删半
    del_hfq, del_raw = {}, {}
    for s in sample_stems:
        st = base_hfq[s]
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date or i % 2 == 0]
        del_hfq[s] = {
            "meta": st["meta"], "dates": [st["dates"][i] for i in keep],
            "date_to_idx": {st["dates"][i]: j for j, i in enumerate(keep)},
            "open": [st["open"][i] for i in keep], "high": [st["high"][i] for i in keep],
            "low": [st["low"][i] for i in keep], "close": [st["close"][i] for i in keep],
            "volume": [st["volume"][i] for i in keep], "amount": [st["amount"][i] for i in keep],
        }
        del_raw[s] = {d: b for i, (d, b) in enumerate(sorted(base_raw[s].items())) if d <= cutoff_date or i % 2 == 0}

    # 场景3：硬截断至 cutoff_date
    cut_hfq = {}
    for s in sample_stems:
        st = base_hfq[s]
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date]
        cut_hfq[s] = {
            "meta": st["meta"], "dates": [st["dates"][i] for i in keep],
            "date_to_idx": {st["dates"][i]: j for j, i in enumerate(keep)},
            "open": [st["open"][i] for i in keep], "high": [st["high"][i] for i in keep],
            "low": [st["low"][i] for i in keep], "close": [st["close"][i] for i in keep],
            "volume": [st["volume"][i] for i in keep], "amount": [st["amount"][i] for i in keep],
        }
    cut_raw = {s: {d: b for d, b in base_raw[s].items() if d <= cutoff_date} for s in sample_stems}
    cut_bm = {k: {d: b for d, b in bm.items() if d <= cutoff_date} for k, bm in universe["benchmarks"].items()}

    scenarios_out = {}
    for name, sh, sr, bm, ec in (
        ("future_price_vol_mutated", mut_hfq, mut_raw, mut_bm, "2026-11-26"),
        ("future_bars_deleted", del_hfq, del_raw, universe["benchmarks"], "2026-11-26"),
        ("hard_truncated_at_cutoff", cut_hfq, cut_raw, cut_bm, cutoff_date),
    ):
        cur_snap = _run_snapshot(sh, sr, bm, ec)
        trig_diff = 0
        nav_diff = 0
        for mode in ("A0", "A1"):
            for tid in base_snap[mode]["trigs"]:
                if cur_snap[mode]["trigs"][tid] != base_snap[mode]["trigs"][tid]:
                    trig_diff += 1
                if cur_snap[mode]["navs"][tid] != base_snap[mode]["navs"][tid]:
                    nav_diff += 1
        scenarios_out[name] = {
            "trigger_template_mismatch": trig_diff,
            "nav_template_mismatch": nav_diff,
            "status": "PASS" if trig_diff == 0 and nav_diff == 0 else "FAIL",
        }
    return {
        "cutoff_date": cutoff_date,
        "horizon": horizon,
        "sample_stocks": sample_stems,
        "scenarios": scenarios_out,
        "status": "PASS" if all(v["status"] == "PASS" for v in scenarios_out.values()) else "FAIL",
    }
