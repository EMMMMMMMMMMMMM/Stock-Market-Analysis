"""计划03 电力季节行情（S7）：A1−A0 账户配对增量检验与 H=5/10/15 双口径同日核对比较模块。"""

from __future__ import annotations

import statistics
from collections import defaultdict
from typing import Any

from seasonal_research.s7_power_attribution_and_stats import _cluster_boot_ci, _is_filled


def evaluate_a1_account_increment(
    a0_accepted: list[dict[str, Any]],
    a1_accepted: list[dict[str, Any]],
    n_boot: int = 500,
    seed: int = 20261129,
) -> dict[str, Any]:
    """按年份与股票配对检验真正的 A1−A0 账户增量净盈亏（纳入 R2 新增与 R1 被挤出机会）。"""
    by_y0: dict[int, float] = defaultdict(float)
    by_y1: dict[int, float] = defaultdict(float)
    by_s0: dict[str, float] = defaultdict(float)
    by_s1: dict[str, float] = defaultdict(float)
    for t in a0_accepted:
        pnl = float(t.get("net_pnl") or 0.0)
        by_y0[int(t["year"])] += pnl
        by_s0[t["code"]] += pnl
    for t in a1_accepted:
        pnl = float(t.get("net_pnl") or 0.0)
        by_y1[int(t["year"])] += pnl
        by_s1[t["code"]] += pnl

    years = sorted(set(by_y0) | set(by_y1))
    stocks = sorted(set(by_s0) | set(by_s1))
    yr_deltas = [(y, by_y1[y] - by_y0[y]) for y in years]
    st_deltas = [(s, by_s1[s] - by_s0[s]) for s in stocks]

    tot_delta = sum(v for _, v in yr_deltas)
    mean_y_delta = round(statistics.mean([v for _, v in yr_deltas]), 2) if yr_deltas else None
    yr_ci = _cluster_boot_ci(yr_deltas, n_boot=n_boot, seed=seed)
    st_ci = _cluster_boot_ci(st_deltas, n_boot=n_boot, seed=seed + 1)
    return {
        "paired_years": len(years),
        "paired_stocks": len(stocks),
        "total_closed_pnl_diff": round(tot_delta, 2),
        "mean_yearly_pnl_diff": mean_y_delta,
        "year_ci95_pnl_diff": [
            round(yr_ci[0], 2) if yr_ci[0] is not None else None,
            round(yr_ci[1], 2) if yr_ci[1] is not None else None,
        ],
        "year_one_sided_p": yr_ci[2],
        "stock_ci95_pnl_diff": [
            round(st_ci[0], 2) if st_ci[0] is not None else None,
            round(st_ci[1], 2) if st_ci[1] is not None else None,
        ],
        "stock_one_sided_p": st_ci[2],
    }


def _same_signal_and_entry(t5: dict[str, Any], t10: dict[str, Any], t15: dict[str, Any]) -> bool:
    """核对跨 H=5/10/15 的同一笔交易信号日与入场日是否完全一致。"""
    s5, s10, s15 = t5.get("signal_date"), t10.get("signal_date"), t15.get("signal_date")
    e5, e10, e15 = t5.get("entry_date"), t10.get("entry_date"), t15.get("entry_date")
    return bool(s10 and e10 and s5 == s10 == s15 and e5 == e10 == e15)


def compare_horizons_two_calibers(mode_h_cells: dict[tuple[str, int, str], dict[str, Any]]) -> dict[str, Any]:
    """对 H=5/10/15 同时输出严格同信号日/同入场日共同入场样本的单笔差分与各自完整账户结果。"""
    out = {}
    tids = sorted({tid for (_, _, tid) in mode_h_cells})
    for mode in ("A0", "A1"):
        for tid in tids:
            c5 = mode_h_cells[(mode, 5, tid)]
            c10 = mode_h_cells[(mode, 10, tid)]
            c15 = mode_h_cells[(mode, 15, tid)]
            m5 = {t["trade_uid"]: t for t in c5["trades"] if _is_filled(t)}
            m10 = {t["trade_uid"]: t for t in c10["trades"] if _is_filled(t)}
            m15 = {t["trade_uid"]: t for t in c15["trades"] if _is_filled(t)}
            uid_overlap = sorted(set(m5) & set(m10) & set(m15))
            same_date_uids = [u for u in uid_overlap if _same_signal_and_entry(m5[u], m10[u], m15[u])]
            same_set = set(same_date_uids)
            mismatch_uids = [u for u in uid_overlap if u not in same_set]

            common_r1 = [u for u in same_date_uids if m10[u].get("round_no", 1) == 1]
            common_r2_same_date = [u for u in same_date_uids if m10[u].get("round_no") == 2]
            mismatch_r1 = sum(1 for u in mismatch_uids if m10[u].get("round_no", 1) == 1)
            mismatch_r2 = sum(1 for u in mismatch_uids if m10[u].get("round_no") == 2)

            def _diff_stats(uids, lhs, rhs):
                d_ret = [lhs[u]["net_return_pct"] - rhs[u]["net_return_pct"] for u in uids]
                d_ex = [lhs[u]["excess_000985_pp"] - rhs[u]["excess_000985_pp"] for u in uids]
                yr_items = [(int(rhs[u]["year"]), lhs[u]["excess_000985_pp"] - rhs[u]["excess_000985_pp"]) for u in uids]
                lo, hi, _ = _cluster_boot_ci(yr_items, n_boot=400, seed=20261129)
                return {
                    "n": len(uids),
                    "mean_diff_ret_pct": round(statistics.mean(d_ret), 4) if d_ret else None,
                    "mean_diff_ex_pp": round(statistics.mean(d_ex), 4) if d_ex else None,
                    "median_diff_ex_pp": round(statistics.median(d_ex), 4) if d_ex else None,
                    "year_ci95_ex_pp": [lo, hi],
                }

            out[f"{mode}|{tid}"] = {
                "uid_overlap_count": len(uid_overlap),
                "same_signal_and_entry_count": len(same_date_uids),
                "excluded_date_mismatch_count": len(mismatch_uids),
                "excluded_r1_date_mismatch_count": mismatch_r1,
                "excluded_r2_date_mismatch_count": mismatch_r2,
                "common_entry_r1": {
                    "n": len(common_r1),
                    "h5_mean_ex_pp": round(statistics.mean([m5[u]["excess_000985_pp"] for u in common_r1]), 4) if common_r1 else None,
                    "h10_mean_ex_pp": round(statistics.mean([m10[u]["excess_000985_pp"] for u in common_r1]), 4) if common_r1 else None,
                    "h15_mean_ex_pp": round(statistics.mean([m15[u]["excess_000985_pp"] for u in common_r1]), 4) if common_r1 else None,
                    "h5_minus_h10": _diff_stats(common_r1, m5, m10),
                    "h15_minus_h10": _diff_stats(common_r1, m15, m10),
                },
                "common_entry_r2_same_date": {
                    "n": len(common_r2_same_date),
                    "excluded_mismatch_n": mismatch_r2,
                    "h5_minus_h10": _diff_stats(common_r2_same_date, m5, m10),
                    "h15_minus_h10": _diff_stats(common_r2_same_date, m15, m10),
                },
                "common_entry_all": {
                    "n": len(same_date_uids),
                    "excluded_mismatch_n": len(mismatch_uids),
                    "h5_minus_h10": _diff_stats(same_date_uids, m5, m10),
                    "h15_minus_h10": _diff_stats(same_date_uids, m15, m10),
                },
                "full_account_by_h": {
                    str(h): {
                        "filled_count": c["summary"]["filled_count"],
                        "closed_trades": c["summary"]["account_closed_count"],
                        "rejected_account": c["summary"]["portfolio"]["rejected_account_count"],
                        "cagr_pct": c["summary"]["portfolio"]["cagr_pct"],
                        "max_drawdown_pct": c["summary"]["portfolio"]["max_drawdown_pct"],
                        "calmar": c["summary"]["portfolio"]["calmar"],
                        "profit_factor": c["summary"]["portfolio"]["profit_factor"],
                        "avg_exposure_pct": c["summary"]["portfolio"]["avg_capital_exposure_pct"],
                        "mean_held_td": c["summary"]["account_mean_actual_held_days"],
                    }
                    for h, c in ((5, c5), (10, c10), (15, c15))
                },
            }
    return out
