"""计划03 阶段与退出对照统计比较模块：E1−E0 配对检验、R/T 相对基线拆解、BH-FDR 与季节外对照。"""

from __future__ import annotations

import random
import statistics
from collections import Counter, defaultdict
from typing import Any

from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS, compute_bh_fdr
from seasonal_research.s7_power_attribution_and_stats import _is_filled
from seasonal_research.s7_power_comparisons import evaluate_a1_account_increment
from seasonal_research.s9_phase_exit_engine import CANDIDATE_KEYS, EXIT_MODES


def _mean(vals: list[float]) -> float | None:
    return round(statistics.mean(vals), 4) if vals else None


def _median(vals: list[float]) -> float | None:
    return round(statistics.median(vals), 4) if vals else None


def _pct(num: int, den: int) -> float | None:
    return round(100.0 * num / den, 2) if den > 0 else None


def _diff_opt(a: float | None, b: float | None, digits: int = 4) -> float | None:
    """安全差值计算：任一侧缺失时返回 None，严禁把缺失指标当 0 处理。"""
    if a is None or b is None:
        return None
    return round(float(a) - float(b), digits)


def _paired_cluster_ci(
    items: list[tuple[Any, float]],
    n_boot: int = 1000,
    seed: int = 20261129,
) -> dict[str, Any]:
    """按给定簇键整簇重采样，返回均值、95%CI、单侧 p(均值<=0) 与双侧 p。"""
    if not items:
        return {"mean": None, "ci95": [None, None], "p_one_sided_gt0": None, "p_two_sided": None}
    clusters: dict[Any, list[float]] = defaultdict(list)
    for k, v in items:
        clusters[k].append(v)
    keys = sorted(clusters.keys())
    mean_v = round(statistics.mean(v for _, v in items), 4)
    if len(keys) < 4:
        return {"mean": mean_v, "ci95": [None, None], "p_one_sided_gt0": None, "p_two_sided": None}
    rng = random.Random(seed)
    boots = []
    for _ in range(n_boot):
        sampled = rng.choices(keys, k=len(keys))
        vals = [v for k in sampled for v in clusters[k]]
        if vals:
            boots.append(statistics.mean(vals))
    boots.sort()
    lo = round(boots[int(0.025 * len(boots))], 4)
    hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
    p_pos = round(sum(1 for b in boots if b <= 0.0) / len(boots), 4)
    p_neg = sum(1 for b in boots if b >= 0.0) / len(boots)
    p_two = round(min(1.0, 2.0 * min(p_pos, p_neg)), 4)
    return {"mean": mean_v, "ci95": [lo, hi], "p_one_sided_gt0": p_pos, "p_two_sided": p_two}


def _two_sample_cluster_diff(
    pos_items: list[tuple[Any, float]],
    neg_items: list[tuple[Any, float]],
    n_boot: int = 1000,
    seed: int = 20261129,
) -> dict[str, Any]:
    """按年或股的并集整簇抽样比较两组（保留同簇相关性），返回差值均值、95%CI 与 p 值。"""
    if not pos_items or not neg_items:
        return {"mean_diff": None, "ci95": [None, None], "p_one_sided_gt0": None, "p_two_sided": None}
    pos_c: dict[Any, list[float]] = defaultdict(list)
    neg_c: dict[Any, list[float]] = defaultdict(list)
    for k, v in pos_items:
        pos_c[k].append(v)
    for k, v in neg_items:
        neg_c[k].append(v)
    keys = sorted(set(pos_c) | set(neg_c))
    diff_raw = round(statistics.mean(v for _, v in pos_items) - statistics.mean(v for _, v in neg_items), 4)
    if len(keys) < 4:
        return {"mean_diff": diff_raw, "ci95": [None, None], "p_one_sided_gt0": None, "p_two_sided": None}
    rng = random.Random(seed)
    boots = []
    for _ in range(n_boot):
        sampled = rng.choices(keys, k=len(keys))
        vp = [v for k in sampled for v in pos_c.get(k, [])]
        vn = [v for k in sampled for v in neg_c.get(k, [])]
        if vp and vn:
            boots.append(statistics.mean(vp) - statistics.mean(vn))
    if not boots:
        return {"mean_diff": diff_raw, "ci95": [None, None], "p_one_sided_gt0": None, "p_two_sided": None}
    boots.sort()
    lo = round(boots[int(0.025 * len(boots))], 4)
    hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
    p_pos = round(sum(1 for b in boots if b <= 0.0) / len(boots), 4)
    p_neg = sum(1 for b in boots if b >= 0.0) / len(boots)
    p_two = round(min(1.0, 2.0 * min(p_pos, p_neg)), 4)
    return {"mean_diff": diff_raw, "ci95": [lo, hi], "p_one_sided_gt0": p_pos, "p_two_sided": p_two}


def compare_e1_vs_e0_for_candidate(
    cand_key: str,
    pairs: list[dict[str, Any]],
    cell_e0: dict[str, Any],
    cell_e1: dict[str, Any],
    n_boot: int = 1000,
) -> dict[str, Any]:
    """对同一入场集分别做 E1−E0 单笔配对比较与完整账户回放比较。"""
    sub = [p for p in pairs if p["candidates"][cand_key]]
    both = [p for p in sub if _is_filled(p["e0"]) and _is_filled(p["e1"])]
    only_e0 = sum(1 for p in sub if _is_filled(p["e0"]) and not _is_filled(p["e1"]))
    only_e1 = sum(1 for p in sub if _is_filled(p["e1"]) and not _is_filled(p["e0"]))

    d_ret = [p["e1"]["net_return_pct"] - p["e0"]["net_return_pct"] for p in both]
    d_ex = [p["e1"]["excess_000985_pp"] - p["e0"]["excess_000985_pp"] for p in both]
    d_hold = [p["e1"]["actual_held_trading_days"] - p["e0"]["actual_held_trading_days"] for p in both]

    yr_ex_items = [(int(p["e0"]["year"]), p["e1"]["excess_000985_pp"] - p["e0"]["excess_000985_pp"]) for p in both]
    st_ex_items = [(p["e0"]["code"], p["e1"]["excess_000985_pp"] - p["e0"]["excess_000985_pp"]) for p in both]
    yr_ret_items = [(int(p["e0"]["year"]), p["e1"]["net_return_pct"] - p["e0"]["net_return_pct"]) for p in both]
    st_ret_items = [(p["e0"]["code"], p["e1"]["net_return_pct"] - p["e0"]["net_return_pct"]) for p in both]

    # E1 退出原因与顺延分布
    reason_cnt = Counter(p["e1"].get("exit_trigger_reason", "UNKNOWN") for p in both)
    delay_cnt = Counter(
        rsn.split(":", 1)[1] if ":" in rsn else rsn
        for p in both for rsn in p["e1"].get("delay_reasons", [])
    )

    # 回吐与上涨利润保留拆解
    e0_giveback = [p for p in both if p["e0"]["net_return_pct"] <= 0 and (p["e0"].get("mfe_gross_pct") or 0.0) >= 5.0]
    e1_giveback = [p for p in both if p["e1"]["net_return_pct"] <= 0 and (p["e1"].get("mfe_gross_pct") or 0.0) >= 5.0]
    e0_winners = [p for p in both if p["e0"]["net_return_pct"] > 0]
    e0_big_winners = [p for p in both if p["e0"]["net_return_pct"] >= 5.0]
    e0_losers = [p for p in both if p["e0"]["net_return_pct"] <= 0]

    def _subset_diff(lst: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "n": len(lst),
            "e0_mean_ret_pct": _mean([p["e0"]["net_return_pct"] for p in lst]),
            "e1_mean_ret_pct": _mean([p["e1"]["net_return_pct"] for p in lst]),
            "mean_diff_ret_pct": _mean([p["e1"]["net_return_pct"] - p["e0"]["net_return_pct"] for p in lst]),
            "e1_improved_count": sum(1 for p in lst if p["e1"]["net_return_pct"] > p["e0"]["net_return_pct"]),
            "e1_turned_positive_count": sum(1 for p in lst if p["e1"]["net_return_pct"] > 0 and p["e0"]["net_return_pct"] <= 0),
        }

    subperiod_paired = {}
    for label, (y0, y1) in PERIOD_BUCKETS.items():
        ps = [p for p in both if y0 <= int(p["e0"]["year"]) <= y1]
        subperiod_paired[label] = {
            "n": len(ps),
            "e0_mean_ex_pp": _mean([p["e0"]["excess_000985_pp"] for p in ps]),
            "e1_mean_ex_pp": _mean([p["e1"]["excess_000985_pp"] for p in ps]),
            "mean_diff_ret_pct": _mean([p["e1"]["net_return_pct"] - p["e0"]["net_return_pct"] for p in ps]),
            "mean_diff_ex_pp": _mean([p["e1"]["excess_000985_pp"] - p["e0"]["excess_000985_pp"] for p in ps]),
        }

    # 完整账户层级拆解
    acc0 = cell_e0["accepted_trades"]
    acc1 = cell_e1["accepted_trades"]
    m0 = {t["trade_uid"]: t for t in acc0}
    m1 = {t["trade_uid"]: t for t in acc1}
    both_u = sorted(set(m0) & set(m1))
    only0_u = sorted(set(m0) - set(m1))
    only1_u = sorted(set(m1) - set(m0))

    p0 = cell_e0["summary"]["portfolio"]
    p1 = cell_e1["summary"]["portfolio"]
    s0 = cell_e0["stress"]["portfolio"]
    s1 = cell_e1["stress"]["portfolio"]
    r0 = cell_e0["robustness"]
    r1 = cell_e1["robustness"]

    return {
        "candidate": cand_key,
        "paired_events": {
            "total_triggers": len(sub),
            "both_filled_count": len(both),
            "only_e0_filled_count": only_e0,
            "only_e1_filled_count": only_e1,
            "e1_exit_reason_counts": dict(reason_cnt),
            "e1_delay_reason_counts": dict(delay_cnt),
            "e0_mean_ret_pct": _mean([p["e0"]["net_return_pct"] for p in both]),
            "e1_mean_ret_pct": _mean([p["e1"]["net_return_pct"] for p in both]),
            "e0_mean_ex_pp": _mean([p["e0"]["excess_000985_pp"] for p in both]),
            "e1_mean_ex_pp": _mean([p["e1"]["excess_000985_pp"] for p in both]),
            "e0_mean_held_days": _mean([p["e0"]["actual_held_trading_days"] for p in both]),
            "e1_mean_held_days": _mean([p["e1"]["actual_held_trading_days"] for p in both]),
            "mean_diff_held_days": _mean(d_hold),
            "diff_net_ret_pct_year": _paired_cluster_ci(yr_ret_items, n_boot=n_boot, seed=20261129),
            "diff_net_ret_pct_stock": _paired_cluster_ci(st_ret_items, n_boot=n_boot, seed=20261130),
            "diff_excess_pp_year": _paired_cluster_ci(yr_ex_items, n_boot=n_boot, seed=20261131),
            "diff_excess_pp_stock": _paired_cluster_ci(st_ex_items, n_boot=n_boot, seed=20261132),
            "median_diff_ret_pct": _median(d_ret),
            "median_diff_ex_pp": _median(d_ex),
            "giveback_and_upside": {
                "e0_mfe_ge5_loss_count": len(e0_giveback),
                "e0_mfe_ge5_loss_rate_pct": _pct(len(e0_giveback), len(both)),
                "e1_mfe_ge5_loss_count": len(e1_giveback),
                "e1_mfe_ge5_loss_rate_pct": _pct(len(e1_giveback), len(both)),
                "on_e0_giveback_subset": _subset_diff(e0_giveback),
                "on_e0_winners_subset": _subset_diff(e0_winners),
                "on_e0_big_winners_ge5_subset": _subset_diff(e0_big_winners),
                "on_e0_losers_subset": _subset_diff(e0_losers),
            },
            "subperiods": subperiod_paired,
        },
        "full_account_comparison": {
            "closed_trades_e0": len(acc0),
            "closed_trades_e1": len(acc1),
            "total_net_pnl_e0": p0["total_net_pnl"],
            "total_net_pnl_e1": p1["total_net_pnl"],
            "total_net_pnl_diff": _diff_opt(p1["total_net_pnl"], p0["total_net_pnl"], 2),
            "cagr_diff_pp": _diff_opt(p1["cagr_pct"], p0["cagr_pct"], 4),
            "max_dd_diff_pp": _diff_opt(p1["max_drawdown_pct"], p0["max_drawdown_pct"], 4),
            "pf_diff": _diff_opt(p1["profit_factor"], p0["profit_factor"], 4),
            "calmar_diff": _diff_opt(p1["calmar"], p0["calmar"], 4),
            "avg_exposure_diff_pp": _diff_opt(p1["avg_capital_exposure_pct"], p0["avg_capital_exposure_pct"], 4),
            "total_fees_diff": _diff_opt(p1["total_fees_paid"], p0["total_fees_paid"], 2),
            "stress_2x_cagr_diff_pp": _diff_opt(s1["cagr_pct"], s0["cagr_pct"], 4),
            "drop_top3_stocks_cagr_e0": r0["account_drop_top3_stocks"]["cagr_pct"],
            "drop_top3_stocks_cagr_e1": r1["account_drop_top3_stocks"]["cagr_pct"],
            "account_decomposition": {
                "both_accepted_count": len(both_u),
                "both_e0_pnl": round(sum(m0[u]["net_pnl"] for u in both_u), 2),
                "both_e1_pnl": round(sum(m1[u]["net_pnl"] for u in both_u), 2),
                "both_pnl_diff": round(sum(m1[u]["net_pnl"] - m0[u]["net_pnl"] for u in both_u), 2),
                "only_e0_accepted_count": len(only0_u),
                "only_e0_pnl": round(sum(m0[u]["net_pnl"] for u in only0_u), 2),
                "only_e1_accepted_count": len(only1_u),
                "only_e1_pnl": round(sum(m1[u]["net_pnl"] for u in only1_u), 2),
            },
            "paired_yearly_stock_pnl_delta": evaluate_a1_account_increment(acc0, acc1, n_boot=n_boot),
        },
    }


def compare_stage_vs_baseline(
    cand_key: str,
    exit_mode: str,
    pairs: list[dict[str, Any]],
    cand_cell: dict[str, Any],
    base_cell: dict[str, Any],
    n_boot: int = 1000,
) -> dict[str, Any]:
    """比较阶段筛选（R 或 T）相对季节内全部 MACD 金叉基线的保留、排除与账户置换效果。"""
    key_e = "e0" if exit_mode == "E0" else "e1"
    kept = [p[key_e] for p in pairs if p["candidates"][cand_key] and _is_filled(p[key_e])]
    excl = [p[key_e] for p in pairs if not p["candidates"][cand_key] and _is_filled(p[key_e])]

    yr_diff = _two_sample_cluster_diff(
        [(int(t["year"]), t["excess_000985_pp"]) for t in kept],
        [(int(t["year"]), t["excess_000985_pp"]) for t in excl],
        n_boot=n_boot, seed=20261140,
    )
    st_diff = _two_sample_cluster_diff(
        [(t["code"], t["excess_000985_pp"]) for t in kept],
        [(t["code"], t["excess_000985_pp"]) for t in excl],
        n_boot=n_boot, seed=20261141,
    )

    acc_c = {t["trade_uid"]: t for t in cand_cell["accepted_trades"]}
    acc_b = {t["trade_uid"]: t for t in base_cell["accepted_trades"]}
    cand_uids = {p["uid"] for p in pairs if p["candidates"][cand_key]}

    both_u = sorted(set(acc_c) & set(acc_b))
    excl_in_b = sorted(u for u in acc_b if u not in cand_uids)
    displaced_kept = sorted(u for u in acc_b if u in cand_uids and u not in acc_c)
    unlocked_kept = sorted(u for u in acc_c if u not in acc_b)

    pc = cand_cell["summary"]["portfolio"]
    pb = base_cell["summary"]["portfolio"]
    sc = cand_cell["stress"]["portfolio"]
    sb = base_cell["stress"]["portfolio"]
    rc = cand_cell["robustness"]
    rb = base_cell["robustness"]

    return {
        "candidate": cand_key,
        "exit_mode": exit_mode,
        "execution_kept_vs_excluded": {
            "kept_filled_n": len(kept),
            "kept_win_pct": _pct(sum(1 for t in kept if t["net_return_pct"] > 0), len(kept)),
            "kept_mean_ret_pct": _mean([t["net_return_pct"] for t in kept]),
            "kept_mean_ex_pp": _mean([t["excess_000985_pp"] for t in kept]),
            "excluded_filled_n": len(excl),
            "excluded_win_pct": _pct(sum(1 for t in excl if t["net_return_pct"] > 0), len(excl)),
            "excluded_mean_ret_pct": _mean([t["net_return_pct"] for t in excl]),
            "excluded_mean_ex_pp": _mean([t["excess_000985_pp"] for t in excl]),
            "kept_minus_excluded_ex_year": yr_diff,
            "kept_minus_excluded_ex_stock": st_diff,
        },
        "account_comparison": {
            "base_closed_trades": pb["closed_trades"],
            "cand_closed_trades": pc["closed_trades"],
            "base_total_net_pnl": pb["total_net_pnl"],
            "cand_total_net_pnl": pc["total_net_pnl"],
            "total_net_pnl_diff": _diff_opt(pc["total_net_pnl"], pb["total_net_pnl"], 2),
            "base_cagr_pct": pb["cagr_pct"],
            "cand_cagr_pct": pc["cagr_pct"],
            "cagr_diff_pp": _diff_opt(pc["cagr_pct"], pb["cagr_pct"], 4),
            "max_dd_diff_pp": _diff_opt(pc["max_drawdown_pct"], pb["max_drawdown_pct"], 4),
            "pf_diff": _diff_opt(pc["profit_factor"], pb["profit_factor"], 4),
            "avg_exposure_diff_pp": _diff_opt(pc["avg_capital_exposure_pct"], pb["avg_capital_exposure_pct"], 4),
            "stress_2x_cagr_diff_pp": _diff_opt(sc["cagr_pct"], sb["cagr_pct"], 4),
            "drop_top3_stocks_cagr_base": rb["account_drop_top3_stocks"]["cagr_pct"],
            "drop_top3_stocks_cagr_cand": rc["account_drop_top3_stocks"]["cagr_pct"],
            "decomposition": {
                "both_accepted_count": len(both_u),
                "both_accepted_pnl": round(sum(acc_c[u]["net_pnl"] for u in both_u), 2),
                "excluded_accepted_in_base_count": len(excl_in_b),
                "excluded_accepted_in_base_pnl": round(sum(acc_b[u]["net_pnl"] for u in excl_in_b), 2),
                "excluded_accepted_in_base_mean_ret_pct": _mean([acc_b[u]["net_return_pct"] for u in excl_in_b]),
                "unlocked_kept_in_cand_count": len(unlocked_kept),
                "unlocked_kept_in_cand_pnl": round(sum(acc_c[u]["net_pnl"] for u in unlocked_kept), 2),
                "unlocked_kept_in_cand_mean_ret_pct": _mean([acc_c[u]["net_return_pct"] for u in unlocked_kept]),
                "displaced_kept_in_cand_count": len(displaced_kept),
                "displaced_kept_in_cand_pnl": round(sum(acc_b[u]["net_pnl"] for u in displaced_kept), 2),
            },
        },
    }


def evaluate_nonseason_matched_controls(
    pairs: list[dict[str, Any]],
    nonseason_controls: list[dict[str, Any]],
    n_boot: int = 1000,
) -> dict[str, Any]:
    """按 (stock, year, week_up, stage) 在同规则下比较季节内(G11)与季节外(G01)差值。"""
    out: dict[str, Any] = {}
    for ck in CANDIDATE_KEYS:
        for em in EXIT_MODES:
            key_e = "e0" if em == "E0" else "e1"
            groups: dict[tuple[Any, ...], dict[bool, list[float]]] = defaultdict(lambda: {True: [], False: []})
            for p in pairs:
                ev = p[key_e]
                if p["candidates"][ck] and _is_filled(ev):
                    f = ev["features"]
                    groups[(ev["code"], ev["year"], f.get("week_up"), f["stage"])][True].append(float(ev["excess_000985_pp"]))
            for c in nonseason_controls:
                ev = c[key_e]
                if c["candidates"][ck] and _is_filled(ev):
                    groups[(c["code"], c["year"], c.get("week_up"), c["stage"])][False].append(float(ev["excess_000985_pp"]))
            diffs = [
                (k, statistics.mean(v[True]) - statistics.mean(v[False]))
                for k, v in groups.items() if v[True] and v[False]
            ]
            yr_ci = _paired_cluster_ci([(k[1], dv) for k, dv in diffs], n_boot=n_boot, seed=20261150)
            st_ci = _paired_cluster_ci([(k[0], dv) for k, dv in diffs], n_boot=n_boot, seed=20261151)
            out[f"{ck}|{em}"] = {
                "matched_cells": len(diffs),
                "unmatched_cells": len(groups) - len(diffs),
                "mean_diff_pp": yr_ci["mean"],
                "year_ci95_pp": yr_ci["ci95"],
                "year_p_one_sided": yr_ci["p_one_sided_gt0"],
                "stock_ci95_pp": st_ci["ci95"],
                "stock_p_one_sided": st_ci["p_one_sided_gt0"],
            }
    return out


def compute_registered_fdr_families(
    cells_6: dict[str, Any],
    exit_comps: dict[str, Any],
    stage_comps: dict[str, Any],
) -> dict[str, Any]:
    """按预先登记的三类检验族及全族13项分别执行 BH-FDR 多重检验校正。"""
    p_fam_a = [
        (k, c["robustness"]["filled_year_cluster_one_sided_p"])
        for k, c in cells_6.items()
        if c["robustness"]["filled_year_cluster_one_sided_p"] is not None
    ]
    p_fam_b = [
        (f"{ck}|E1_vs_E0", ec["paired_events"]["diff_excess_pp_year"]["p_one_sided_gt0"])
        for ck, ec in exit_comps.items()
        if ec["paired_events"]["diff_excess_pp_year"]["p_one_sided_gt0"] is not None
    ]
    p_fam_c = [
        (sk, sc["execution_kept_vs_excluded"]["kept_minus_excluded_ex_year"]["p_one_sided_gt0"])
        for sk, sc in stage_comps.items()
        if sc["execution_kept_vs_excluded"]["kept_minus_excluded_ex_year"]["p_one_sided_gt0"] is not None
    ]
    q_a = compute_bh_fdr(p_fam_a)
    q_b = compute_bh_fdr(p_fam_b)
    q_c = compute_bh_fdr(p_fam_c)
    q_all = compute_bh_fdr(
        [(f"A:{k}", p) for k, p in p_fam_a]
        + [(f"B:{k}", p) for k, p in p_fam_b]
        + [(f"C:{k}", p) for k, p in p_fam_c]
    )
    return {
        "family_A_cells_vs_bench_m6": {"raw_p": dict(p_fam_a), "fdr_q": q_a},
        "family_B_e1_minus_e0_paired_m3": {"raw_p": dict(p_fam_b), "fdr_q": q_b},
        "family_C_stage_kept_vs_excl_m4": {"raw_p": dict(p_fam_c), "fdr_q": q_c},
        "global_all_13": q_all,
    }
