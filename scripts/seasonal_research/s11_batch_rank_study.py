"""计划03 批次强弱排序研究（第一步）：批次收集与第 3 日因果特征提取（仅用 D3 收盘已知信息）。"""

from __future__ import annotations

import bisect
import statistics
from collections import Counter, defaultdict
from typing import Any

from seasonal_research.s11_batch_rank_stats import (  # noqa: F401
    analyze_step1_rank_predictability,
    cluster_boot_stats,
    two_sample_cluster_diff,
)
from seasonal_research.s3_execution_v2 import _pit_group_at, _prepare_entry_v2, execute_signal_v2

DEFAULT_CUTOFF = "2026-11-26"


def _build_pit_power_members_index(universe: dict[str, Any]) -> list[tuple[str, list[tuple[str, str, str | None]]]]:
    """预先筛选曾经或当前属于电力 PIT 分组的股票及区间，供等权行业基准因果计算。"""
    out = []
    for stem in sorted(universe["stocks_hfq"]):
        ivs = universe["pit_intervals"].get(stem, [])
        if any(g == "E" for _, _, g in ivs):
            out.append((stem, ivs))
    return out


def _compute_pit_ew_3d_ret(
    power_members: list[tuple[str, list[tuple[str, str, str | None]]]],
    stocks_hfq: dict[str, dict[str, Any]],
    signal_date: str,
    d1: str,
    d3: str,
) -> float | None:
    """严格因果计算 signal_date 当日有效 PIT 电力股从 D1 开盘到 D3 收盘的等权平均收益。"""
    rets: list[float] = []
    for stem, ivs in power_members:
        if _pit_group_at(ivs, signal_date) != "E":
            continue
        st = stocks_hfq[stem]
        i1 = st["date_to_idx"].get(d1)
        i3 = st["date_to_idx"].get(d3)
        if i1 is None or i3 is None or st["open"][i1] <= 0:
            continue
        rets.append(st["close"][i3] / st["open"][i1] - 1.0)
    return statistics.mean(rets) if rets else None


def _d4_tradability_status(
    stem: str,
    d4: str,
    universe: dict[str, Any],
) -> str:
    """判定保留/淘汰股在 D4 开盘的真实制度可交易状态（不改变 D3 排序）。"""
    sec = universe["sec_meta"][stem]
    delist_d = sec.get("delist_date")
    if delist_d and d4 >= delist_d:
        return "DELISTED_D4"
    rb = universe["raw_prices"].get(stem, {}).get(d4)
    if not rb:
        return "MISSING_BAR_D4"
    pl = universe["price_limits"].get(stem, {}).get(d4, {})
    if pl.get("is_st") == 1:
        return "ST_D4"
    if pl.get("is_st") is None or ((pl.get("limit_up") is None or pl.get("limit_down") is None) and not pl.get("no_limit", False)):
        return "UNKNOWN_LIMIT_D4"
    op4 = float(rb["open"])
    lu, ld = pl.get("limit_up"), pl.get("limit_down")
    if lu is not None and not pl.get("no_limit", False) and op4 >= float(lu) - 1e-6:
        return "LIMIT_UP_OPEN_D4"
    if ld is not None and not pl.get("no_limit", False) and op4 <= float(ld) + 1e-6:
        return "LIMIT_DOWN_OPEN_D4"
    return "TRADABLE_D4"


def collect_macd_batches(
    universe: dict[str, Any],
    features: dict[str, list[dict[str, Any]]],
    sw801160: dict[str, dict[str, Any]],
    start_date: str = "2010-01-01",
    cutoff_date: str = DEFAULT_CUTOFF,
    pilot_budget: float = 10000.0,
) -> dict[str, Any]:
    """收集季节内全部 MACD 金叉并按信号日组批，计算 D3 因果特征与 D4 之后双口径收益。"""
    od = universe["open_dates"]
    oi = universe["open_idx"]
    eff_len = bisect.bisect_right(od, cutoff_date)
    stocks_hfq = universe["stocks_hfq"]
    raw_prices = universe["raw_prices"]
    bm985 = universe["benchmarks"]["000985"]
    power_members = _build_pit_power_members_index(universe)

    all_triggers: list[dict[str, Any]] = []
    by_sig_date: dict[str, list[dict[str, Any]]] = defaultdict(list)
    entry_status_cnt: Counter[str] = Counter()

    for stem in sorted(features):
        for f in features[stem]:
            d = f["date"]
            if not (f.get("member") and f.get("season") and f.get("MACD") and start_date <= d <= cutoff_date):
                continue
            ok, ctx = _prepare_entry_v2(
                stem, d, universe, notional_budget=pilot_budget,
                slippage_bps=10.0, cost_mult=1.0, exclude_st=True, cutoff_date=cutoff_date,
            )
            st_key = "ENTRY_OK" if ok else str(ctx.get("status", "UNKNOWN"))
            entry_status_cnt[st_key] += 1
            rec = {
                "code": stem,
                "signal_date": d,
                "year": int(d[:4]),
                "entry_ok": ok,
                "entry_status": st_key,
                "entry_date": ctx.get("entry_d") if ok else ctx.get("entry_date"),
                "raw_open_entry": ctx.get("raw_open") if ok else None,
            }
            all_triggers.append(rec)
            by_sig_date[d].append(rec)

    batches: list[dict[str, Any]] = []
    batch_size_all_dist: Counter[int] = Counter()
    batch_size_ok_dist: Counter[int] = Counter()
    d3_unobservable_cnt = 0
    d4_status_cnt: Counter[str] = Counter()

    for sd in sorted(by_sig_date):
        trig_list = sorted(by_sig_date[sd], key=lambda x: x["code"])
        batch_size_all_dist[len(trig_list)] += 1
        ok_list = [r for r in trig_list if r["entry_ok"]]
        batch_size_ok_dist[len(ok_list)] += 1

        si = oi.get(sd)
        if not ok_list or si is None or si + 4 >= eff_len:
            batches.append({
                "signal_date": sd,
                "year": int(sd[:4]),
                "raw_count": len(trig_list),
                "entry_ok_count": len(ok_list),
                "obs_d3_count": 0,
                "status": "NO_ENTRY_OR_RIGHT_CENSORED_D4",
                "items": [],
            })
            continue

        d1, d3, d4 = od[si + 1], od[si + 3], od[si + 4]
        sw1, sw3 = sw801160.get(d1), sw801160.get(d3)
        sw_r3 = (sw3["close"] / sw1["open"] - 1.0) if (sw1 and sw3 and sw1["open"] > 0) else None
        ew_r3 = _compute_pit_ew_3d_ret(power_members, stocks_hfq, sd, d1, d3)

        obs_items: list[dict[str, Any]] = []
        unobs_codes: list[str] = []
        for r in ok_list:
            stem = r["code"]
            if d3 not in raw_prices.get(stem, {}):
                d3_unobservable_cnt += 1
                unobs_codes.append(stem)
                continue
            st = stocks_hfq[stem]
            i1 = st["date_to_idx"].get(d1)
            i3 = st["date_to_idx"].get(d3)
            if i1 is None or i3 is None or st["open"][i1] <= 0:
                d3_unobservable_cnt += 1
                unobs_codes.append(stem)
                continue

            r3_pct = 100.0 * (st["close"][i3] / st["open"][i1] - 1.0)
            sw_r3_pct = 100.0 * sw_r3 if sw_r3 is not None else None
            ew_r3_pct = 100.0 * ew_r3 if ew_r3 is not None else None
            rel_sw = (r3_pct - sw_r3_pct) if sw_r3_pct is not None else None
            rel_ew = (r3_pct - ew_r3_pct) if ew_r3_pct is not None else None

            d4_st = _d4_tradability_status(stem, d4, universe)
            if len(ok_list) >= 2:
                d4_status_cnt[d4_st] += 1

            # 1. 原仓位延续收益（D4开盘->H10实际退出日收盘，纳入D4涨停开盘持仓）
            tr10 = execute_signal_v2(stem, sd, 10, universe, notional_budget=pilot_budget, cutoff_date=cutoff_date)
            hold_gross_pct = None
            hold_ex985_pp = None
            hold_exsw_pp = None
            ax_d = tr10.get("actual_exit_date")
            if tr10.get("status") in ("FILLED", "FILLED_DELAYED_EXIT") and ax_d:
                i4 = st["date_to_idx"].get(d4)
                ix = st["date_to_idx"].get(ax_d)
                if i4 is not None and ix is not None and st["open"][i4] > 0:
                    hold_gross_pct = round(100.0 * (st["close"][ix] / st["open"][i4] - 1.0), 4)
                    if d4 in bm985 and ax_d in bm985 and bm985[d4]["open"] > 0:
                        bm_r = 100.0 * (bm985[ax_d]["close"] / bm985[d4]["open"] - 1.0)
                        hold_ex985_pp = round(hold_gross_pct - bm_r, 4)
                    if d4 in sw801160 and ax_d in sw801160 and sw801160[d4]["open"] > 0:
                        sw_r = 100.0 * (sw801160[ax_d]["close"] / sw801160[d4]["open"] - 1.0)
                        hold_exsw_pp = round(hold_gross_pct - sw_r, 4)

            # 2. 第4日开盘可追加新仓扣费净收益（horizon=7）
            tr_add = execute_signal_v2(stem, d3, 7, universe, notional_budget=pilot_budget, cutoff_date=cutoff_date)
            add_filled = tr_add.get("status") in ("FILLED", "FILLED_DELAYED_EXIT") and tr_add.get("excess_000985_pp") is not None

            obs_items.append({
                "code": stem,
                "signal_date": sd,
                "entry_date": d1,
                "obs_date": d3,
                "rebal_date": d4,
                "year": int(sd[:4]),
                "ret_3d_pct": round(r3_pct, 4),
                "sw_ret_3d_pct": round(sw_r3_pct, 4) if sw_r3_pct is not None else None,
                "ew_ret_3d_pct": round(ew_r3_pct, 4) if ew_r3_pct is not None else None,
                "rel_sw_3d_pp": round(rel_sw, 4) if rel_sw is not None else None,
                "rel_ew_3d_pp": round(rel_ew, 4) if rel_ew is not None else None,
                "d4_tradability": d4_st,
                "h10_status": tr10.get("status"),
                "actual_exit_date": ax_d,
                "hold_d4_d10_gross_pct": hold_gross_pct,
                "hold_d4_d10_ex985_pp": hold_ex985_pp,
                "hold_d4_d10_exsw_pp": hold_exsw_pp,
                "add_d4_d10_status": tr_add.get("status"),
                "add_d4_d10_net_pct": tr_add.get("net_return_pct") if add_filled else None,
                "add_d4_d10_ex985_pp": tr_add.get("excess_000985_pp") if add_filled else None,
            })

        common_weak = False
        if len(obs_items) >= 2:
            all_neg = all(it["ret_3d_pct"] <= 0.0 for it in obs_items)
            all_lag = all((it["rel_sw_3d_pp"] or -999.0) <= 0.0 for it in obs_items)
            common_weak = all_neg or all_lag

        batches.append({
            "signal_date": sd,
            "entry_date": d1,
            "obs_date": d3,
            "rebal_date": d4,
            "year": int(sd[:4]),
            "raw_count": len(trig_list),
            "entry_ok_count": len(ok_list),
            "obs_d3_count": len(obs_items),
            "unobs_d3_codes": unobs_codes,
            "sw_ret_3d_pct": round(100.0 * sw_r3, 4) if sw_r3 is not None else None,
            "ew_ret_3d_pct": round(100.0 * ew_r3, 4) if ew_r3 is not None else None,
            "common_weak": common_weak,
            "status": "COMPARABLE" if len(obs_items) >= 2 else "SINGLETON_NO_PEER",
            "items": obs_items,
        })

    return {
        "total_triggers": len(all_triggers),
        "entry_status_breakdown": dict(entry_status_cnt),
        "batch_size_all_dist": {str(k): v for k, v in sorted(batch_size_all_dist.items())},
        "batch_size_ok_dist": {str(k): v for k, v in sorted(batch_size_ok_dist.items())},
        "d3_unobservable_count": d3_unobservable_cnt,
        "d4_tradability_in_ge2_batches": dict(d4_status_cnt),
        "batches": batches,
    }
