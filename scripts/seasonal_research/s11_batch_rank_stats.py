"""计划03 批次强弱排序统计检验模块（第一步）：批内配对、年/股簇检验与子期稳健性。"""

from __future__ import annotations

import math
import random
import statistics
from collections import defaultdict
from typing import Any

from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS
from seasonal_research.s7_power_attribution_and_stats import _estimate_icc_and_kish


def _mean(vals: list[float]) -> float | None:
    return round(statistics.mean(vals), 4) if vals else None


def _median(vals: list[float]) -> float | None:
    return round(statistics.median(vals), 4) if vals else None


def _pct(num: int, den: int) -> float | None:
    return round(100.0 * num / den, 2) if den > 0 else None


def _spearman_corr(xs: list[float], ys: list[float]) -> float | None:
    """计算两列有限实数的 Spearman 秩相关系数（含并列平均秩处理）。"""
    if len(xs) != len(ys) or len(xs) < 3:
        return None

    def _ranks(vals: list[float]) -> list[float]:
        indexed = sorted(enumerate(vals), key=lambda kv: kv[1])
        rnks = [0.0] * len(vals)
        i = 0
        while i < len(indexed):
            j = i
            while j + 1 < len(indexed) and indexed[j + 1][1] == indexed[i][1]:
                j += 1
            avg_r = (i + j) / 2.0 + 1.0
            for k in range(i, j + 1):
                rnks[indexed[k][0]] = avg_r
            i = j + 1
        return rnks

    rx, ry = _ranks(xs), _ranks(ys)
    mx, my = statistics.mean(rx), statistics.mean(ry)
    dx = [a - mx for a in rx]
    dy = [b - my for b in ry]
    den = math.sqrt(sum(a * a for a in dx) * sum(b * b for b in dy))
    return round(sum(a * b for a, b in zip(dx, dy)) / den, 4) if den > 1e-12 else None


def cluster_boot_stats(
    items: list[tuple[Any, float]],
    n_boot: int = 500,
    seed: int = 20261129,
) -> dict[str, Any]:
    """按簇键整簇 Bootstrap 均值、95% CI 与双侧 p 值（簇数 < 4 返回 None）。"""
    if not items:
        return {"n": 0, "clusters_n": 0, "mean": None, "ci95": [None, None], "p_two_sided": None}
    c_sum: dict[Any, float] = defaultdict(float)
    c_cnt: dict[Any, int] = defaultdict(int)
    for k, v in items:
        c_sum[k] += float(v)
        c_cnt[k] += 1
    keys = sorted(c_cnt.keys())
    raw_mean = round(sum(c_sum.values()) / len(items), 4)
    if len(keys) < 4:
        return {"n": len(items), "clusters_n": len(keys), "mean": raw_mean, "ci95": [None, None], "p_two_sided": None}
    rng = random.Random(seed)
    boots: list[float] = []
    for _ in range(n_boot):
        sampled = rng.choices(keys, k=len(keys))
        s = sum(c_sum[k] for k in sampled)
        c = sum(c_cnt[k] for k in sampled)
        if c > 0:
            boots.append(s / c)
    if not boots:
        return {"n": len(items), "clusters_n": len(keys), "mean": raw_mean, "ci95": [None, None], "p_two_sided": None}
    boots.sort()
    lo = round(boots[int(0.025 * len(boots))], 4)
    hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
    p_le0 = sum(1 for b in boots if b <= 0.0) / len(boots)
    p_ge0 = sum(1 for b in boots if b >= 0.0) / len(boots)
    p_two = round(min(1.0, 2.0 * min(p_le0, p_ge0)), 4)
    return {"n": len(items), "clusters_n": len(keys), "mean": raw_mean, "ci95": [lo, hi], "p_two_sided": p_two}


def two_sample_cluster_diff(
    pos_items: list[tuple[Any, float]],
    neg_items: list[tuple[Any, float]],
    n_boot: int = 500,
    seed: int = 20261129,
) -> dict[str, Any]:
    """两组按同簇键并集整簇自助法比较均值差（处理同批/同年/同股相关性）。"""
    if not pos_items or not neg_items:
        return {"mean_diff": None, "ci95": [None, None], "p_two_sided": None, "clusters_n": 0}
    p_sum, p_cnt = defaultdict(float), defaultdict(int)
    n_sum, n_cnt = defaultdict(float), defaultdict(int)
    for k, v in pos_items:
        p_sum[k] += float(v)
        p_cnt[k] += 1
    for k, v in neg_items:
        n_sum[k] += float(v)
        n_cnt[k] += 1
    keys = sorted(set(p_cnt) | set(n_cnt))
    raw_diff = round(sum(p_sum.values()) / len(pos_items) - sum(n_sum.values()) / len(neg_items), 4)
    if len(keys) < 4:
        return {"mean_diff": raw_diff, "ci95": [None, None], "p_two_sided": None, "clusters_n": len(keys)}
    rng = random.Random(seed)
    boots: list[float] = []
    for _ in range(n_boot):
        sampled = rng.choices(keys, k=len(keys))
        sp = sum(p_sum.get(k, 0.0) for k in sampled)
        cp = sum(p_cnt.get(k, 0) for k in sampled)
        sn = sum(n_sum.get(k, 0.0) for k in sampled)
        cn = sum(n_cnt.get(k, 0) for k in sampled)
        if cp > 0 and cn > 0:
            boots.append(sp / cp - sn / cn)
    if not boots:
        return {"mean_diff": raw_diff, "ci95": [None, None], "p_two_sided": None, "clusters_n": len(keys)}
    boots.sort()
    lo = round(boots[int(0.025 * len(boots))], 4)
    hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
    p_le0 = sum(1 for b in boots if b <= 0.0) / len(boots)
    p_ge0 = sum(1 for b in boots if b >= 0.0) / len(boots)
    p_two = round(min(1.0, 2.0 * min(p_le0, p_ge0)), 4)
    return {"mean_diff": raw_diff, "ci95": [lo, hi], "p_two_sided": p_two, "clusters_n": len(keys)}


def _summarize_paired_batches(
    batch_rows: list[dict[str, Any]],
    n_boot: int,
    seed: int,
) -> dict[str, Any]:
    """汇总批内配对差值（消除共同日度冲击），并按年份簇做 Bootstrap 与 LOYO。"""
    if not batch_rows:
        return {"batch_n": 0}
    d_gross = [r["delta_hold_gross_pct"] for r in batch_rows]
    d_ex985 = [r["delta_hold_ex985_pp"] for r in batch_rows if r["delta_hold_ex985_pp"] is not None]
    d_rest = [r["delta_hold_vs_rest_pct"] for r in batch_rows]
    d_add = [r["delta_add_net_pct"] for r in batch_rows if r["delta_add_net_pct"] is not None]
    sp_vals = [r["spearman_rho"] for r in batch_rows if r["spearman_rho"] is not None]

    yr_items = [(r["year"], r["delta_hold_ex985_pp"]) for r in batch_rows if r["delta_hold_ex985_pp"] is not None]
    yr_ci = cluster_boot_stats(yr_items, n_boot=n_boot, seed=seed)
    icc_y, kish_y = _estimate_icc_and_kish(yr_items) if len(yr_items) >= 4 else (None, float(len(yr_items)))

    by_yr: dict[int, list[float]] = defaultdict(list)
    for y, v in yr_items:
        by_yr[y].append(v)
    loyo = [
        (y, statistics.mean([v for y2, vs in by_yr.items() if y2 != y for v in vs]))
        for y in sorted(by_yr) if len(by_yr) > 1
    ]
    worst_loyo = min(loyo, key=lambda x: x[1]) if loyo else (None, None)

    return {
        "batch_n": len(batch_rows),
        "year_n": len(by_yr),
        "icc_year": icc_y,
        "effectiveN_year_kish": kish_y,
        "top_win_rate_vs_bot_pct": _pct(sum(1 for x in d_gross if x > 0), len(d_gross)),
        "mean_delta_hold_gross_pct": _mean(d_gross),
        "median_delta_hold_gross_pct": _median(d_gross),
        "mean_delta_hold_ex985_pp": _mean(d_ex985),
        "mean_delta_hold_vs_rest_pct": _mean(d_rest),
        "add_paired_batch_n": len(d_add),
        "mean_delta_add_net_pct": _mean(d_add),
        "mean_spearman_rho": _mean(sp_vals),
        "spearman_batch_n": len(sp_vals),
        "year_cluster_delta_ex985": yr_ci,
        "worst_loyo_year": worst_loyo[0],
        "worst_loyo_delta_ex985_pp": round(worst_loyo[1], 4) if worst_loyo[1] is not None else None,
    }


def _pool_summary(pool: list[dict[str, Any]]) -> dict[str, Any]:
    """汇总前半组或后半组全部样本的延续与可追加收益，以及股票/年份 Kish 有效样本量。"""
    h_ok = [x for x in pool if x["hold_d4_d10_gross_pct"] is not None and x["hold_d4_d10_ex985_pp"] is not None]
    a_ok = [x for x in pool if x["add_d4_d10_net_pct"] is not None and x["add_d4_d10_ex985_pp"] is not None]
    st_items = [(x["code"], x["hold_d4_d10_ex985_pp"]) for x in h_ok]
    yr_items = [(x["year"], x["hold_d4_d10_ex985_pp"]) for x in h_ok]
    icc_s, kish_s = _estimate_icc_and_kish(st_items) if len(st_items) >= 4 else (None, float(len(st_items)))
    icc_y, kish_y = _estimate_icc_and_kish(yr_items) if len(yr_items) >= 4 else (None, float(len(yr_items)))
    return {
        "rawN": len(pool),
        "hold_valid_n": len(h_ok),
        "stockN": len({x["code"] for x in h_ok}),
        "yearN": len({x["year"] for x in h_ok}),
        "effectiveN_stock_kish": kish_s,
        "effectiveN_year_kish": kish_y,
        "icc_stock": icc_s,
        "icc_year": icc_y,
        "d4_limit_up_open_n": sum(1 for x in pool if x["d4_tradability"] == "LIMIT_UP_OPEN_D4"),
        "mean_rel_sw_3d_pp": _mean([x["rel_sw_3d_pp"] for x in pool if x["rel_sw_3d_pp"] is not None]),
        "hold_win_rate_pct": _pct(sum(1 for x in h_ok if x["hold_d4_d10_gross_pct"] > 0), len(h_ok)),
        "hold_mean_gross_pct": _mean([x["hold_d4_d10_gross_pct"] for x in h_ok]),
        "hold_mean_ex985_pp": _mean([x["hold_d4_d10_ex985_pp"] for x in h_ok]),
        "hold_mean_exsw_pp": _mean([x["hold_d4_d10_exsw_pp"] for x in h_ok if x["hold_d4_d10_exsw_pp"] is not None]),
        "add_valid_n": len(a_ok),
        "add_win_rate_pct": _pct(sum(1 for x in a_ok if x["add_d4_d10_net_pct"] > 0), len(a_ok)),
        "add_mean_net_pct": _mean([x["add_d4_d10_net_pct"] for x in a_ok]),
        "add_mean_ex985_pp": _mean([x["add_d4_d10_ex985_pp"] for x in a_ok]),
    }


def analyze_step1_rank_predictability(
    collected: dict[str, Any],
    n_boot: int = 500,
) -> dict[str, Any]:
    """执行第一步辨识检验：前半组 vs 后半组后续表现、多维相关性与跨期稳健性。"""
    comp_batches = [b for b in collected["batches"] if b["status"] == "COMPARABLE" and b.get("sw_ret_3d_pct") is not None]
    batch_rows: list[dict[str, Any]] = []
    batch_rows_ew: list[dict[str, Any]] = []
    top_pool: list[dict[str, Any]] = []
    bot_sym_pool: list[dict[str, Any]] = []
    bot_rest_pool: list[dict[str, Any]] = []
    yearly_batches: dict[int, list[dict[str, Any]]] = defaultdict(list)

    for b in comp_batches:
        items = sorted(b["items"], key=lambda x: (-x["rel_sw_3d_pp"], x["code"]))
        k_obs = len(items)
        m = k_obs // 2
        top_g = items[:m]
        bot_sym = items[k_obs - m:]
        bot_rest = items[m:]

        top_pool.extend(top_g)
        bot_sym_pool.extend(bot_sym)
        bot_rest_pool.extend(bot_rest)

        th = [x["hold_d4_d10_gross_pct"] for x in top_g if x["hold_d4_d10_gross_pct"] is not None]
        bh = [x["hold_d4_d10_gross_pct"] for x in bot_sym if x["hold_d4_d10_gross_pct"] is not None]
        rh = [x["hold_d4_d10_gross_pct"] for x in bot_rest if x["hold_d4_d10_gross_pct"] is not None]
        tex = [x["hold_d4_d10_ex985_pp"] for x in top_g if x["hold_d4_d10_ex985_pp"] is not None]
        bex = [x["hold_d4_d10_ex985_pp"] for x in bot_sym if x["hold_d4_d10_ex985_pp"] is not None]
        ta = [x["add_d4_d10_net_pct"] for x in top_g if x["add_d4_d10_net_pct"] is not None]
        ba = [x["add_d4_d10_net_pct"] for x in bot_sym if x["add_d4_d10_net_pct"] is not None]

        if th and bh:
            valid_sp = [x for x in items if x["hold_d4_d10_gross_pct"] is not None]
            rho = _spearman_corr(
                [x["rel_sw_3d_pp"] for x in valid_sp],
                [x["hold_d4_d10_gross_pct"] for x in valid_sp],
            )
            row = {
                "signal_date": b["signal_date"],
                "year": b["year"],
                "k_obs": k_obs,
                "keep_n": m,
                "common_weak": b["common_weak"],
                "sw_ret_3d_pct": b["sw_ret_3d_pct"],
                "top_hold_gross_pct": statistics.mean(th),
                "bot_hold_gross_pct": statistics.mean(bh),
                "delta_hold_gross_pct": statistics.mean(th) - statistics.mean(bh),
                "delta_hold_ex985_pp": (statistics.mean(tex) - statistics.mean(bex)) if (tex and bex) else None,
                "delta_hold_vs_rest_pct": (statistics.mean(th) - statistics.mean(rh)) if rh else None,
                "delta_add_net_pct": (statistics.mean(ta) - statistics.mean(ba)) if (ta and ba) else None,
                "spearman_rho": rho,
            }
            batch_rows.append(row)
            yearly_batches[b["year"]].append(row)

        if all(x["rel_ew_3d_pp"] is not None for x in items):
            items_ew = sorted(items, key=lambda x: (-x["rel_ew_3d_pp"], x["code"]))
            th_e = [x["hold_d4_d10_gross_pct"] for x in items_ew[:m] if x["hold_d4_d10_gross_pct"] is not None]
            bh_e = [x["hold_d4_d10_gross_pct"] for x in items_ew[k_obs - m:] if x["hold_d4_d10_gross_pct"] is not None]
            tex_e = [x["hold_d4_d10_ex985_pp"] for x in items_ew[:m] if x["hold_d4_d10_ex985_pp"] is not None]
            bex_e = [x["hold_d4_d10_ex985_pp"] for x in items_ew[k_obs - m:] if x["hold_d4_d10_ex985_pp"] is not None]
            if th_e and bh_e:
                batch_rows_ew.append({
                    "signal_date": b["signal_date"],
                    "year": b["year"],
                    "delta_hold_gross_pct": statistics.mean(th_e) - statistics.mean(bh_e),
                    "delta_hold_ex985_pp": (statistics.mean(tex_e) - statistics.mean(bex_e)) if (tex_e and bex_e) else None,
                    "delta_hold_vs_rest_pct": statistics.mean(th_e) - statistics.mean(bh_e),
                    "delta_add_net_pct": None,
                    "spearman_rho": None,
                })

    top_s = _pool_summary(top_pool)
    bot_sym_s = _pool_summary(bot_sym_pool)
    bot_rest_s = _pool_summary(bot_rest_pool)

    top_h = [x for x in top_pool if x["hold_d4_d10_ex985_pp"] is not None]
    bot_h = [x for x in bot_sym_pool if x["hold_d4_d10_ex985_pp"] is not None]
    stock_diff = two_sample_cluster_diff(
        [(x["code"], x["hold_d4_d10_ex985_pp"]) for x in top_h],
        [(x["code"], x["hold_d4_d10_ex985_pp"]) for x in bot_h],
        n_boot=n_boot, seed=20261131,
    )
    year_pool_diff = two_sample_cluster_diff(
        [(x["year"], x["hold_d4_d10_ex985_pp"]) for x in top_h],
        [(x["year"], x["hold_d4_d10_ex985_pp"]) for x in bot_h],
        n_boot=n_boot, seed=20261132,
    )

    slices = {
        "all_comparable_batches": _summarize_paired_batches(batch_rows, n_boot, 20261140),
        "large_batches_k_ge_4": _summarize_paired_batches([r for r in batch_rows if r["k_obs"] >= 4], n_boot, 20261141),
        "excl_common_weakness": _summarize_paired_batches([r for r in batch_rows if not r["common_weak"]], n_boot, 20261142),
        "common_weakness_only": _summarize_paired_batches([r for r in batch_rows if r["common_weak"]], n_boot, 20261143),
        "sector_3d_positive": _summarize_paired_batches([r for r in batch_rows if r["sw_ret_3d_pct"] > 0], n_boot, 20261144),
        "sector_3d_non_positive": _summarize_paired_batches([r for r in batch_rows if r["sw_ret_3d_pct"] <= 0], n_boot, 20261145),
        "pit_ew_sector_sensitivity": _summarize_paired_batches(batch_rows_ew, n_boot, 20261146),
    }

    subperiods = {}
    for sp_k, (y0, y1) in PERIOD_BUCKETS.items():
        sub_r = [r for r in batch_rows if y0 <= r["year"] <= y1]
        subperiods[sp_k] = _summarize_paired_batches(sub_r, n_boot=min(200, n_boot), seed=20261150)

    by_year = {}
    for yr in sorted(yearly_batches):
        rs = yearly_batches[yr]
        by_year[str(yr)] = {
            "batch_n": len(rs),
            "common_weak_n": sum(1 for r in rs if r["common_weak"]),
            "mean_top_hold_pct": _mean([r["top_hold_gross_pct"] for r in rs]),
            "mean_bot_hold_pct": _mean([r["bot_hold_gross_pct"] for r in rs]),
            "mean_delta_gross_pct": _mean([r["delta_hold_gross_pct"] for r in rs]),
            "mean_delta_ex985_pp": _mean([r["delta_hold_ex985_pp"] for r in rs if r["delta_hold_ex985_pp"] is not None]),
        }

    all_s = slices["all_comparable_batches"]
    yr_ci_lo = (all_s.get("year_cluster_delta_ex985", {}).get("ci95") or [None])[0]
    yr_p = all_s.get("year_cluster_delta_ex985", {}).get("p_two_sided")
    st_p = stock_diff.get("p_two_sided")
    pos_hist_subs = sum(
        1 for sk in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025")
        if (subperiods[sk].get("mean_delta_ex985_pp") or -1.0) > 0
    )
    late_pos = (subperiods["late_2022_2025"].get("mean_delta_ex985_pp") or -1.0) > 0
    step1_pass = bool(
        all_s.get("batch_n", 0) >= 30
        and (all_s.get("mean_delta_ex985_pp") or -1.0) > 0
        and yr_ci_lo is not None and yr_ci_lo > 0
        and yr_p is not None and yr_p <= 0.05
        and st_p is not None and st_p <= 0.05
        and pos_hist_subs >= 2
        and late_pos
    )
    verdict = {
        "status": "PASS_RANK_PREDICTIVE" if step1_pass else "FAIL_NO_FORWARD_DISCRIMINATION",
        "comparable_batches": len(comp_batches),
        "common_weak_batches": sum(1 for b in comp_batches if b["common_weak"]),
        "batch_paired_delta_hold_gross_pct": all_s.get("mean_delta_hold_gross_pct"),
        "batch_paired_delta_hold_ex985_pp": all_s.get("mean_delta_hold_ex985_pp"),
        "year_cluster_ci95_pp": all_s.get("year_cluster_delta_ex985", {}).get("ci95"),
        "year_cluster_p_two": yr_p,
        "stock_cluster_diff_ex985_pp": stock_diff.get("mean_diff"),
        "stock_cluster_ci95_pp": stock_diff.get("ci95"),
        "stock_cluster_p_two": st_p,
    }

    return {
        "batch_sufficiency": {
            "total_triggers": collected["total_triggers"],
            "entry_ok_count": sum(b["entry_ok_count"] for b in collected["batches"]),
            "total_signal_days": len(collected["batches"]),
            "comparable_batches_k_ge_2": len(comp_batches),
            "large_batches_k_ge_4": sum(1 for b in comp_batches if b["obs_d3_count"] >= 4),
            "common_weak_batches": sum(1 for b in comp_batches if b["common_weak"]),
            "singleton_batches_k_lt_2": sum(1 for b in collected["batches"] if b["status"] == "SINGLETON_NO_PEER"),
            "d3_unobservable_count": collected["d3_unobservable_count"],
            "entry_status_breakdown": collected["entry_status_breakdown"],
            "batch_size_all_dist": collected["batch_size_all_dist"],
            "batch_size_ok_dist": collected["batch_size_ok_dist"],
            "d4_tradability_in_ge2_batches": collected["d4_tradability_in_ge2_batches"],
        },
        "top_half_pool": top_s,
        "bottom_half_sym_pool": bot_sym_s,
        "bottom_rest_pool": bot_rest_s,
        "pool_top_minus_bot_sym_stock_cluster": stock_diff,
        "pool_top_minus_bot_sym_year_cluster": year_pool_diff,
        "batch_paired_slices": slices,
        "subperiods": subperiods,
        "by_year": by_year,
        "step1_verdict": verdict,
    }
