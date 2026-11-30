"""计划03 S4～S5（v2）：子期稳健性、年度簇 Bootstrap/LOYO、BH-FDR 多重检验校正及双口径敏感性分析。"""

from __future__ import annotations

import random
import statistics
from typing import Any

PERIOD_BUCKETS = {
    "dev_2010_2017": (2010, 2017),
    "stab_2018_2021": (2018, 2021),
    "late_2022_2025": (2022, 2025),
    "diag_2026": (2026, 2026),
}


def compute_bh_fdr(p_items: list[tuple[str, float]]) -> dict[str, float]:
    """对多策略假设检验执行 Benjamini-Hochberg FDR 调整（返回每组 q 值）。"""
    valid = [(k, max(0.0, min(1.0, float(p)))) for k, p in p_items if p is not None]
    m = len(valid)
    if m == 0:
        return {}
    valid.sort(key=lambda x: x[1])
    raw_q = [valid[i][1] * m / (i + 1) for i in range(m)]
    adj_q = [0.0] * m
    cur = 1.0
    for i in range(m - 1, -1, -1):
        cur = min(cur, raw_q[i])
        adj_q[i] = round(min(1.0, cur), 6)
    return {valid[i][0]: adj_q[i] for i in range(m)}


def evaluate_robustness_for_trades(
    trades: list[dict[str, Any]],
    n_boot: int = 500,
    seed: int = 20261128,
) -> dict[str, Any]:
    """评估单组可执行成交序列的子期稳健性、年度簇自助法 95%CI、LOYO 及胜率一致性。"""
    filled = [t for t in trades if t["status"] in ("FILLED", "FILLED_DELAYED_EXIT") and t.get("excess_000985_pp") is not None]
    by_year: dict[int, list[float]] = {}
    by_year_ret: dict[int, list[float]] = {}
    for t in filled:
        yr = int(t["year"])
        by_year.setdefault(yr, []).append(float(t["excess_000985_pp"]))
        by_year_ret.setdefault(yr, []).append(float(t["net_return_pct"]))

    subperiods = {}
    for label, (y0, y1) in PERIOD_BUCKETS.items():
        sub = [t for t in filled if y0 <= int(t["year"]) <= y1]
        ex = [t["excess_000985_pp"] for t in sub]
        rets = [t["net_return_pct"] for t in sub]
        subperiods[label] = {
            "n": len(sub),
            "win_rate_pct": round(100.0 * sum(1 for r in rets if r > 0) / len(rets), 2) if rets else None,
            "excess_win_rate_pct": round(100.0 * sum(1 for x in ex if x > 0) / len(ex), 2) if ex else None,
            "mean_net_ret_pct": round(statistics.mean(rets), 4) if rets else None,
            "mean_excess_985_pp": round(statistics.mean(ex), 4) if ex else None,
        }

    years = sorted(by_year.keys())
    year_means = [statistics.mean(by_year[y]) for y in years]
    pos_excess_years = sum(1 for ym in year_means if ym > 0)
    pos_ret_years = sum(1 for y in years if statistics.mean(by_year_ret[y]) > 0)

    # 年度留一（LOYO）最弱均值与最弱年份
    loyo_means: list[tuple[int, float]] = []
    for y_drop in years:
        rem = [v for y, lst in by_year.items() if y != y_drop for v in lst]
        if rem:
            loyo_means.append((y_drop, statistics.mean(rem)))
    worst_loyo = min(loyo_means, key=lambda x: x[1]) if loyo_means else (None, None)

    # 年度整簇 Bootstrap（保留年内个股同方向相关性，不假设单笔独立同分布）
    ci_lo, ci_hi, boot_p = None, None, None
    if len(years) >= 4:
        rng = random.Random(seed)
        boots = []
        for _ in range(n_boot):
            sampled = rng.choices(years, k=len(years))
            vals = [v for y in sampled for v in by_year[y]]
            if vals:
                boots.append(statistics.mean(vals))
        if boots:
            boots.sort()
            ci_lo = round(boots[int(0.025 * len(boots))], 4)
            ci_hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
            boot_p = round(sum(1 for b in boots if b <= 0.0) / len(boots), 4)

    return {
        "n_filled": len(filled),
        "active_years": len(years),
        "positive_excess_years": pos_excess_years,
        "positive_ret_years": pos_ret_years,
        "year_cluster_ci95_excess_pp": [ci_lo, ci_hi],
        "year_cluster_one_sided_p": boot_p,
        "worst_loyo_dropped_year": worst_loyo[0],
        "worst_loyo_excess_pp": round(worst_loyo[1], 4) if worst_loyo[1] is not None else None,
        "subperiods": subperiods,
    }


def classify_verdict(
    rob: dict[str, Any],
    s3_sum: dict[str, Any],
    q_val: float | None,
    stress_mean_ex: float | None,
    paired_ctrl: dict[str, Any] | None = None,
) -> str:
    """严厉零吹牛判定：仅当全期/子期/自助CI/双倍摩擦/FDR/四组配对增量与账户质量均站稳时判 PASS。"""
    n = rob["n_filled"]
    ex = s3_sum.get("mean_excess_985_pp")
    mean_ret = s3_sum.get("mean_net_ret_pct")
    ci_lo = (rob.get("year_cluster_ci95_excess_pp") or [None, None])[0]
    late_ex = (rob["subperiods"]["late_2022_2025"] or {}).get("mean_excess_985_pp")
    dev_ex = (rob["subperiods"]["dev_2010_2017"] or {}).get("mean_excess_985_pp")
    stab_ex = (rob["subperiods"]["stab_2018_2021"] or {}).get("mean_excess_985_pp")

    # 1. 样本量、单笔正收益与超额底线
    if n < 25 or ex is None or ex <= 0:
        return "FAIL"
    if mean_ret is None or mean_ret <= 0:
        return "FAIL"

    # 2. 账户估值可靠性与账户绩效门槛（禁止缺失/未知估值、未知退出持仓或亏损账户通过）
    if s3_sum.get("unverifiable_exit_count", 0) > 0:
        return "FAIL"
    port = s3_sum.get("portfolio")
    if not isinstance(port, dict) or not port:
        return "FAIL"
    if port.get("valuation_reliability") != "RELIABLE":
        return "FAIL"
    cagr = port.get("cagr_pct")
    tot_ret = port.get("total_return_pct")
    pf = port.get("profit_factor")
    max_dd = port.get("max_drawdown_pct")
    if cagr is None or cagr <= 0 or tot_ret is None or tot_ret <= 0:
        return "FAIL"
    if pf is None or pf < 1.0:
        return "FAIL"
    if max_dd is None or abs(max_dd) > 50.0:
        return "FAIL"

    # 3. 四组同成本配对对照门禁（G11 必须同时跑赢同状态 G10 仅季节与 G01 全年同触发）
    if paired_ctrl is not None:
        pg10 = paired_ctrl.get("paired_g10_count", 0)
        pg01 = paired_ctrl.get("paired_g01_count", 0)
        dg10 = paired_ctrl.get("mean_diff_vs_g10_pp")
        dg01 = paired_ctrl.get("mean_diff_vs_g01_pp")
        if pg10 <= 0 or pg01 <= 0 or dg10 is None or dg01 is None:
            return "FAIL"
        if dg10 <= 0 or dg01 <= 0:
            return "FAIL"

    sub_pos = sum(1 for v in (dev_ex, stab_ex, late_ex) if v is not None and v > 0)
    if (
        ci_lo is not None and ci_lo > 0
        and q_val is not None and q_val <= 0.10
        and sub_pos >= 2
        and (late_ex is not None and late_ex > 0)
        and (stress_mean_ex is not None and stress_mean_ex > 0)
    ):
        return "PASS"
    if ex > 0 and sub_pos >= 2 and (stress_mean_ex is not None and stress_mean_ex > 0):
        return "WEAK_MARGIN"
    return "FAIL"
