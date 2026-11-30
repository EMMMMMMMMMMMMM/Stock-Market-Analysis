"""季节窗口内共同抛压后承接辨识研究：第一关辨识检验（兼重导出前缀不变性与旧锚点验证）。"""

from __future__ import annotations

import random
import statistics
from collections import Counter, defaultdict
from typing import Any

from seasonal_research.s11_batch_rank_stats import (
    _spearman_corr,
    cluster_boot_stats,
)
from seasonal_research.s12_pressure_invariance import (  # noqa: F401
    run_pressure_prefix_invariance,
    verify_s11_settlement_anchor,
)
from seasonal_research.s3_execution_v2 import execute_signal_v2
from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS, compute_bh_fdr
from seasonal_research.s7_power_attribution_and_stats import _estimate_icc_and_kish

_CLOSED_STATUSES = ("FILLED", "FILLED_DELAYED_EXIT")
_TAIL_OPEN_STATUSES = ("OPEN_MTM_AT_END",)
_UNVERIFIABLE_EXIT_STATUSES = ("OPEN_UNVERIFIABLE_EXIT",)
_RIGHT_CENSORED_STATUSES = ("RIGHT_CENSORED_ENTRY",)


def _eval_event_group_return(
    codes: list[str],
    denom_n: int,
    trade_cache: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """区分正常闭环、真正拒单、尾部持仓与退出不可核验；非闭环持仓绝不填 0% 收益与 0% 暴露。"""
    filled_rets: list[float] = []
    filled_ex985: list[float] = []
    filled_codes: list[str] = []
    open_tail_codes: list[str] = []
    unverifiable_exit_codes: list[str] = []
    right_censored_codes: list[str] = []
    rej_reasons: Counter[str] = Counter()
    invested_cost_total = 0.0

    for c in codes:
        tr = trade_cache[c]
        st = str(tr.get("status") or "REJECTED")
        if st in _CLOSED_STATUSES and tr.get("net_return_pct") is not None:
            filled_rets.append(float(tr["net_return_pct"]))
            if tr.get("excess_000985_pp") is not None:
                filled_ex985.append(float(tr["excess_000985_pp"]))
            filled_codes.append(c)
            invested_cost_total += float(tr.get("total_cost") or 0.0)
        elif st in _TAIL_OPEN_STATUSES:
            open_tail_codes.append(c)
            invested_cost_total += float(tr.get("total_cost") or 0.0)
        elif st in _UNVERIFIABLE_EXIT_STATUSES:
            unverifiable_exit_codes.append(c)
            invested_cost_total += float(tr.get("total_cost") or 0.0)
        elif st in _RIGHT_CENSORED_STATUSES:
            right_censored_codes.append(c)
        else:
            rej_reasons[st] += 1

    open_tail_n = len(open_tail_codes)
    unv_exit_n = len(unverifiable_exit_codes)
    rc_n = len(right_censored_codes)
    rejected_n = sum(rej_reasons.values())
    invested_n = len(filled_rets) + open_tail_n + unv_exit_n
    exposure_pct = round(100.0 * invested_n / denom_n, 2) if denom_n > 0 else 0.0

    if unv_exit_n > 0:
        outcome_status = "OPEN_UNVERIFIABLE_EXIT"
    elif open_tail_n > 0:
        outcome_status = "OPEN_TAIL_INCOMPLETE"
    elif rc_n > 0:
        outcome_status = "RIGHT_CENSORED_ENTRY"
    else:
        outcome_status = "COMPLETE"

    # 只有全部已入场标均正常闭环（其余仅真正入场前拒单留现金）时，才可计算含现金留存收益
    if outcome_status == "COMPLETE":
        cash_incl_ret: float | None = (sum(filled_rets) / denom_n) if denom_n > 0 else 0.0
        cash_incl_ex985: float | None = (
            (sum(filled_ex985) / denom_n)
            if (denom_n > 0 and len(filled_ex985) == len(filled_rets))
            else None
        )
        filled_only_mean: float | None = statistics.mean(filled_rets) if filled_rets else None
    else:
        cash_incl_ret = None
        cash_incl_ex985 = None
        filled_only_mean = None

    return {
        "outcome_status": outcome_status,
        "target_n": denom_n,
        "filled_n": len(filled_rets),
        "open_tail_n": open_tail_n,
        "unverifiable_exit_n": unv_exit_n,
        "right_censored_n": rc_n,
        "rejected_n": rejected_n,
        "invested_n": invested_n,
        "invested_cost_total": round(invested_cost_total, 2),
        "actual_exposure_pct": exposure_pct,
        "cash_inclusive_net_ret_pct": cash_incl_ret,
        "cash_inclusive_ex985_pp": cash_incl_ex985,
        "filled_only_mean_ret_pct": filled_only_mean,
        "filled_codes": filled_codes,
        "open_tail_codes": open_tail_codes,
        "unverifiable_exit_codes": unverifiable_exit_codes,
        "rej_reasons": dict(rej_reasons),
    }


def evaluate_gate1_checks(
    event_n: int,
    eff_trade: float,
    ci_cd_ev: dict[str, Any],
    ci_ca_ev: dict[str, Any],
    ci_cb_ev: dict[str, Any],
    ci_cd_yr: dict[str, Any],
    ci_ca_yr: dict[str, Any],
    ci_cb_yr: dict[str, Any],
    c_pct_in_b: float | None,
    fdr_q: dict[str, float],
    subperiods: dict[str, Any],
    unverifiable_exit_events_count: int,
    proto: dict[str, Any],
) -> tuple[dict[str, bool], bool, str]:
    """统一执行第一关布尔门槛判定（同时纳入事件簇与年份簇 CI95/p/FDR 及不可核验退出门禁）。"""
    th = proto["gate1_prescreen_thresholds"]
    min_yr_clusters = int(th.get("min_year_clusters", 4))
    max_q = float(th["max_fdr_q"])

    cd_ev_ci = ci_cd_ev.get("ci95") or [None, None]
    ca_ev_ci = ci_ca_ev.get("ci95") or [None, None]
    cb_ev_ci = ci_cb_ev.get("ci95") or [None, None]
    cd_yr_ci = ci_cd_yr.get("ci95") or [None, None]
    ca_yr_ci = ci_ca_yr.get("ci95") or [None, None]
    cb_yr_ci = ci_cb_yr.get("ci95") or [None, None]

    enough_events = event_n >= int(th["min_events"])
    enough_effective_n = eff_trade >= float(th["min_effective_n_trade"])
    enough_year_clusters = bool(
        ci_cd_yr.get("clusters_n", 0) >= min_yr_clusters
        and ci_ca_yr.get("clusters_n", 0) >= min_yr_clusters
        and cd_yr_ci[0] is not None and ca_yr_ci[0] is not None
        and ci_cd_yr.get("p_two_sided") is not None and ci_ca_yr.get("p_two_sided") is not None
    )
    no_unverifiable_exits = (unverifiable_exit_events_count == 0) if th.get("require_no_unverifiable_exits", True) else True

    sub_ok_cnt = sum(
        1 for sk in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025")
        if subperiods.get(sk, {}).get("c_minus_d_pct") is not None
        and subperiods[sk]["c_minus_d_pct"] > 0
        and subperiods.get(sk, {}).get("c_minus_a_pct") is not None
        and subperiods[sk]["c_minus_a_pct"] > 0
    )
    fdr_keys = ("C_vs_D_event", "C_vs_A_event", "C_vs_B_event", "C_vs_D_year", "C_vs_A_year", "C_vs_B_year")

    gates = {
        "enough_events": enough_events,
        "enough_effective_n": enough_effective_n,
        "enough_year_clusters": enough_year_clusters,
        "no_unverifiable_exits": no_unverifiable_exits,
        "c_beats_d_positive": bool(ci_cd_ev.get("mean") is not None and ci_cd_ev["mean"] > 0 and cd_ev_ci[0] is not None and cd_ev_ci[0] > 0),
        "c_beats_a_positive": bool(ci_ca_ev.get("mean") is not None and ci_ca_ev["mean"] > 0 and ca_ev_ci[0] is not None and ca_ev_ci[0] > 0),
        "c_beats_b_event_positive": bool(ci_cb_ev.get("mean") is not None and ci_cb_ev["mean"] > 0 and cb_ev_ci[0] is not None and cb_ev_ci[0] > 0),
        "c_beats_d_year_cluster": bool(
            ci_cd_yr.get("mean") is not None and ci_cd_yr["mean"] > 0
            and cd_yr_ci[0] is not None and cd_yr_ci[0] > 0
            and ci_cd_yr.get("p_two_sided") is not None and ci_cd_yr["p_two_sided"] <= max_q
        ),
        "c_beats_a_year_cluster": bool(
            ci_ca_yr.get("mean") is not None and ci_ca_yr["mean"] > 0
            and ca_yr_ci[0] is not None and ca_yr_ci[0] > 0
            and ci_ca_yr.get("p_two_sided") is not None and ci_ca_yr["p_two_sided"] <= max_q
        ),
        "c_beats_b_year_cluster": bool(
            ci_cb_yr.get("mean") is not None and ci_cb_yr["mean"] > 0
            and cb_yr_ci[0] is not None and cb_yr_ci[0] > 0
            and ci_cb_yr.get("p_two_sided") is not None and ci_cb_yr["p_two_sided"] <= max_q
        ),
        "c_beats_b_p90": bool(c_pct_in_b is not None and c_pct_in_b >= float(th["min_c_percentile_in_b"])),
        "fdr_significant": all(fdr_q.get(k) is not None and fdr_q[k] <= max_q for k in fdr_keys),
        "subperiod_consistent": sub_ok_cnt >= 2,
    }
    passed = all(gates.values())
    if passed:
        status = "GATE1_PASS"
    elif not (enough_events and enough_effective_n and enough_year_clusters):
        status = "INSUFFICIENT_EVIDENCE"
    else:
        status = "GATE1_FAIL_STOP"
    return gates, passed, status


def run_gate1_information_test(
    universe: dict[str, Any],
    events: list[dict[str, Any]],
    proto: dict[str, Any],
    cutoff_date: str = "2026-11-26",
    n_boot: int = 500,
) -> dict[str, Any]:
    """第一关信息有效性检验：保持 A/B/C/D 同事件集合可比，纳入事件与年份双簇及 FDR 门槛。"""
    comp_events = [e for e in events if e.get("status") == "COMPARABLE"]
    if not comp_events:
        return {
            "gate1_status": "STOP_NO_COMPARABLE_EVENTS",
            "gate1_passed": False,
            "gate1_checks": {"enough_events": False, "enough_effective_n": False, "enough_year_clusters": False, "no_unverifiable_exits": True},
            "rawN": 0, "hitN": 0, "effectiveN_event_kish": 0.0, "effectiveN_year_kish": 0.0,
            "stockN": 0, "eventN": 0, "year_clusters_n": 0,
            "incomplete_events_count": 0, "tail_open_events_count": 0, "unverifiable_exit_events_count": 0, "right_censored_events_count": 0,
            "incomplete_events": [],
            "effectiveN_explanation": "无有效可比事件（K>=2），有效样本为 0。",
        }

    slip = float(proto["execution_rules"]["slippage_bps_one_way"])
    batch_tgt = float(proto["execution_rules"]["batch_target_budget"])
    b_seeds = list(proto["comparison_groups"]["B_seeds"])

    paired_rows: list[dict[str, Any]] = []
    incomplete_events: list[dict[str, Any]] = []
    all_c_trades: list[tuple[str, str, int, float]] = []
    all_cand_res: list[tuple[float, float]] = []
    all_cand_rec: list[tuple[float, float]] = []
    within_sp_res: list[float] = []
    within_sp_rec: list[float] = []
    res_half_diffs: list[float] = []
    rec_half_diffs: list[float] = []
    c_stocks: set[str] = set()
    b_seed_event_means: dict[int, list[float]] = defaultdict(list)

    for ev in comp_events:
        sd = ev["event_date"]
        yr = int(ev["year"])
        k_obs, k_sel = int(ev["k_obs"]), int(ev["k_sel"])
        per_budget_sel = batch_tgt / max(1, k_sel)
        per_budget_all = batch_tgt / max(1, k_obs)

        cache_sel: dict[str, dict[str, Any]] = {}
        cache_all: dict[str, dict[str, Any]] = {}
        for c_obj in ev["candidates"]:
            code = c_obj["code"]
            cache_sel[code] = execute_signal_v2(code, sd, 5, universe, notional_budget=per_budget_sel, slippage_bps=slip, cutoff_date=cutoff_date)
            cache_all[code] = execute_signal_v2(code, sd, 5, universe, notional_budget=per_budget_all, slippage_bps=slip, cutoff_date=cutoff_date)

        res_a = _eval_event_group_return(ev["group_A_codes"], k_obs, cache_all)
        res_c = _eval_event_group_return(ev["group_C_codes"], k_sel, cache_sel)
        res_d = _eval_event_group_return(ev["group_D_codes"], k_sel, cache_sel)

        # 检查该事件全部候选在 A(cache_all) 与 B/C/D(cache_sel) 预算下是否均已闭环或明确入场前拒单
        pool_statuses = [str(cache_all[c].get("status")) for c in ev["group_A_codes"]] + [
            str(cache_sel[c_obj["code"]].get("status")) for c_obj in ev["candidates"]
        ]
        has_unv = any(s in _UNVERIFIABLE_EXIT_STATUSES for s in pool_statuses)
        has_tail = any(s in _TAIL_OPEN_STATUSES for s in pool_statuses)
        has_rc = any(s in _RIGHT_CENSORED_STATUSES for s in pool_statuses)

        if has_unv or has_tail or has_rc:
            sd_int = int(sd.replace("-", ""))
            b_exps_inc = []
            for s_id in b_seeds:
                rng = random.Random(s_id * 1000003 + sd_int)
                picked = rng.sample(sorted(ev["group_A_codes"]), k_sel)
                rb = _eval_event_group_return(picked, k_sel, cache_sel)
                b_exps_inc.append(rb["actual_exposure_pct"])
            inc_status = "OPEN_UNVERIFIABLE_EXIT" if has_unv else ("OPEN_TAIL_INCOMPLETE" if has_tail else "RIGHT_CENSORED_ENTRY")
            incomplete_events.append({
                "event_date": sd,
                "year": yr,
                "status": inc_status,
                "k_obs": k_obs,
                "k_sel": k_sel,
                "group_A": res_a,
                "group_B_mean_exposure_pct": round(statistics.mean(b_exps_inc), 2) if b_exps_inc else 0.0,
                "group_C": res_c,
                "group_D": res_d,
            })
            continue

        # 全部候选已闭环（或入场前明确拒单）：各组 A/B/C/D 严格在同一可比事件集合上配对
        sd_int = int(sd.replace("-", ""))
        b_rets_ev: list[float] = []
        b_exps_ev: list[float] = []
        for s_id in b_seeds:
            rng = random.Random(s_id * 1000003 + sd_int)
            picked = rng.sample(sorted(ev["group_A_codes"]), k_sel)
            rb = _eval_event_group_return(picked, k_sel, cache_sel)
            assert rb["cash_inclusive_net_ret_pct"] is not None
            b_rets_ev.append(rb["cash_inclusive_net_ret_pct"])
            b_exps_ev.append(rb["actual_exposure_pct"])
            b_seed_event_means[s_id].append(rb["cash_inclusive_net_ret_pct"])

        b_mean_ret = statistics.mean(b_rets_ev)
        b_mean_exp = statistics.mean(b_exps_ev)

        for code in ev["group_C_codes"]:
            tr = cache_sel[code]
            if tr.get("status") in _CLOSED_STATUSES and tr.get("net_return_pct") is not None:
                c_stocks.add(code)
                all_c_trades.append((sd, code, yr, float(tr["net_return_pct"])))

        ev_res_pairs, ev_rec_pairs = [], []
        for c_obj in ev["candidates"]:
            tr = cache_sel[c_obj["code"]]
            if tr.get("status") in _CLOSED_STATUSES and tr.get("net_return_pct") is not None:
                nr = float(tr["net_return_pct"])
                all_cand_res.append((c_obj["resilience_a"], nr))
                all_cand_rec.append((c_obj["recovery_b"], nr))
                ev_res_pairs.append((c_obj["code"], c_obj["resilience_a"], nr))
                ev_rec_pairs.append((c_obj["code"], c_obj["recovery_b"], nr))
        if len(ev_res_pairs) >= 3:
            sp1 = _spearman_corr([x[1] for x in ev_res_pairs], [x[2] for x in ev_res_pairs])
            sp2 = _spearman_corr([x[1] for x in ev_rec_pairs], [x[2] for x in ev_rec_pairs])
            if sp1 is not None:
                within_sp_res.append(sp1)
            if sp2 is not None:
                within_sp_rec.append(sp2)
        if len(ev_res_pairs) >= 2:
            m_half = len(ev_res_pairs) // 2
            s_a = sorted(ev_res_pairs, key=lambda x: (-x[1], x[0]))
            s_b = sorted(ev_rec_pairs, key=lambda x: (-x[1], x[0]))
            res_half_diffs.append(statistics.mean(x[2] for x in s_a[:m_half]) - statistics.mean(x[2] for x in s_a[-m_half:]))
            rec_half_diffs.append(statistics.mean(x[2] for x in s_b[:m_half]) - statistics.mean(x[2] for x in s_b[-m_half:]))

        c_ret = float(res_c["cash_inclusive_net_ret_pct"])
        a_ret = float(res_a["cash_inclusive_net_ret_pct"])
        d_ret = float(res_d["cash_inclusive_net_ret_pct"])
        paired_rows.append({
            "event_date": sd,
            "year": yr,
            "k_obs": k_obs,
            "k_sel": k_sel,
            "c_ret_pct": round(c_ret, 4),
            "a_ret_pct": round(a_ret, 4),
            "b_mean_ret_pct": round(b_mean_ret, 4),
            "d_ret_pct": round(d_ret, 4),
            "diff_c_minus_a_pct": round(c_ret - a_ret, 4),
            "diff_c_minus_b_pct": round(c_ret - b_mean_ret, 4),
            "diff_c_minus_d_pct": round(c_ret - d_ret, 4),
            "c_win_flag": int(c_ret > 0),
            "d_win_flag": int(d_ret > 0),
            "a_win_flag": int(a_ret > 0),
            "exp_a_pct": res_a["actual_exposure_pct"],
            "exp_b_mean_pct": round(b_mean_exp, 2),
            "exp_c_pct": res_c["actual_exposure_pct"],
            "exp_d_pct": res_d["actual_exposure_pct"],
        })

    tail_cnt = sum(1 for x in incomplete_events if x["status"] == "OPEN_TAIL_INCOMPLETE")
    unv_cnt = sum(1 for x in incomplete_events if x["status"] == "OPEN_UNVERIFIABLE_EXIT")
    rc_cnt = sum(1 for x in incomplete_events if x["status"] == "RIGHT_CENSORED_ENTRY")

    if not paired_rows:
        return {
            "gate1_status": "INSUFFICIENT_EVIDENCE",
            "gate1_passed": False,
            "gate1_checks": {
                "enough_events": False, "enough_effective_n": False,
                "enough_year_clusters": False, "no_unverifiable_exits": (unv_cnt == 0),
            },
            "rawN": 0, "hitN": 0, "effectiveN_event_kish": 0.0, "effectiveN_year_kish": 0.0,
            "stockN": 0, "eventN": 0, "year_clusters_n": 0,
            "incomplete_events_count": len(incomplete_events),
            "tail_open_events_count": tail_cnt,
            "unverifiable_exit_events_count": unv_cnt,
            "right_censored_events_count": rc_cnt,
            "incomplete_events": incomplete_events,
            "effectiveN_explanation": "存在未平仓/不可核验尾部事件或无可闭环事件，完整可比事件数为 0（未平仓与不可核验持仓未填零）。",
        }

    # 统计汇总：事件配对 CI、年份簇 CI、BH-FDR、Kish 有效样本与集中度
    diffs_ca = [(r["event_date"], r["diff_c_minus_a_pct"]) for r in paired_rows]
    diffs_cb = [(r["event_date"], r["diff_c_minus_b_pct"]) for r in paired_rows]
    diffs_cd = [(r["event_date"], r["diff_c_minus_d_pct"]) for r in paired_rows]
    yr_diffs_cd = [(r["year"], r["diff_c_minus_d_pct"]) for r in paired_rows]
    yr_diffs_ca = [(r["year"], r["diff_c_minus_a_pct"]) for r in paired_rows]
    yr_diffs_cb = [(r["year"], r["diff_c_minus_b_pct"]) for r in paired_rows]

    ci_ca_ev = cluster_boot_stats(diffs_ca, n_boot=n_boot, seed=20261130)
    ci_cb_ev = cluster_boot_stats(diffs_cb, n_boot=n_boot, seed=20261131)
    ci_cd_ev = cluster_boot_stats(diffs_cd, n_boot=n_boot, seed=20261132)
    ci_cd_yr = cluster_boot_stats(yr_diffs_cd, n_boot=n_boot, seed=20261133)
    ci_ca_yr = cluster_boot_stats(yr_diffs_ca, n_boot=n_boot, seed=20261134)
    ci_cb_yr = cluster_boot_stats(yr_diffs_cb, n_boot=n_boot, seed=20261135)

    fdr_q = compute_bh_fdr([
        ("C_vs_D_event", ci_cd_ev["p_two_sided"]),
        ("C_vs_A_event", ci_ca_ev["p_two_sided"]),
        ("C_vs_B_event", ci_cb_ev["p_two_sided"]),
        ("C_vs_D_year", ci_cd_yr["p_two_sided"]),
        ("C_vs_A_year", ci_ca_yr["p_two_sided"]),
        ("C_vs_B_year", ci_cb_yr["p_two_sided"]),
    ])

    raw_n = len(all_c_trades)
    hit_n = sum(1 for _, _, _, r in all_c_trades if r > 0)
    icc_ev, kish_ev = _estimate_icc_and_kish([(sd, r) for sd, _, _, r in all_c_trades]) if raw_n >= 4 else (None, float(raw_n))
    icc_yr, kish_yr = _estimate_icc_and_kish([(yr, r) for _, _, yr, r in all_c_trades]) if raw_n >= 4 else (None, float(raw_n))

    c_grand_mean = statistics.mean(r["c_ret_pct"] for r in paired_rows)
    b_seed_means = [statistics.mean(b_seed_event_means[s]) for s in b_seeds if b_seed_event_means[s]]
    c_pct_in_b = round(100.0 * sum(1 for x in b_seed_means if c_grand_mean > x) / len(b_seed_means), 2) if b_seed_means else None

    c_win_pp = 100.0 * sum(r["c_win_flag"] for r in paired_rows) / len(paired_rows)
    a_win_pp = 100.0 * sum(r["a_win_flag"] for r in paired_rows) / len(paired_rows)
    d_win_pp = 100.0 * sum(r["d_win_flag"] for r in paired_rows) / len(paired_rows)

    subperiods = {}
    for sk, (y0, y1) in PERIOD_BUCKETS.items():
        sub = [r for r in paired_rows if y0 <= r["year"] <= y1]
        subperiods[sk] = {
            "eventN": len(sub),
            "c_minus_a_pct": round(statistics.mean(r["diff_c_minus_a_pct"] for r in sub), 4) if sub else None,
            "c_minus_d_pct": round(statistics.mean(r["diff_c_minus_d_pct"] for r in sub), 4) if sub else None,
            "c_minus_b_pct": round(statistics.mean(r["diff_c_minus_b_pct"] for r in sub), 4) if sub else None,
        }

    ev_sorted = sorted(paired_rows, key=lambda x: -x["diff_c_minus_d_pct"])
    by_yr_diff: dict[int, list[float]] = defaultdict(list)
    for r in paired_rows:
        by_yr_diff[r["year"]].append(r["diff_c_minus_d_pct"])
    yr_means = sorted(((y, statistics.mean(vs)) for y, vs in by_yr_diff.items()), key=lambda x: -x[1])

    eff_trade = min(x for x in (kish_ev, kish_yr) if x is not None) if (kish_ev is not None or kish_yr is not None) else 0.0
    gates, passed, status = evaluate_gate1_checks(
        len(paired_rows), eff_trade,
        ci_cd_ev, ci_ca_ev, ci_cb_ev,
        ci_cd_yr, ci_ca_yr, ci_cb_yr,
        c_pct_in_b, fdr_q, subperiods, unv_cnt, proto,
    )

    return {
        "gate1_status": status,
        "gate1_passed": passed,
        "gate1_checks": gates,
        "rawN": raw_n,
        "hitN": hit_n,
        "effectiveN_event_kish": kish_ev,
        "effectiveN_year_kish": kish_yr,
        "icc_event": icc_ev,
        "icc_year": icc_yr,
        "effectiveN_explanation": "采用一维组内方差比估计簇内相关系数 ICC，再按 Kish 公式 effectiveN = rawN / (1 + (m_avg - 1) * ICC) 将同事件/同年份内多只股票的高度共线性折算为独立等效样本数。",
        "stockN": len(c_stocks),
        "eventN": len(paired_rows),
        "year_clusters_n": ci_cd_yr["clusters_n"],
        "incomplete_events_count": len(incomplete_events),
        "tail_open_events_count": tail_cnt,
        "unverifiable_exit_events_count": unv_cnt,
        "right_censored_events_count": rc_cnt,
        "incomplete_events": incomplete_events,
        "group_means_pct": {
            "A_ret_pct": round(statistics.mean(r["a_ret_pct"] for r in paired_rows), 4),
            "B_mean_ret_pct": round(statistics.mean(r["b_mean_ret_pct"] for r in paired_rows), 4),
            "C_ret_pct": round(c_grand_mean, 4),
            "D_ret_pct": round(statistics.mean(r["d_ret_pct"] for r in paired_rows), 4),
        },
        "actual_exposure_means_pct": {
            "A_exp_pct": round(statistics.mean(r["exp_a_pct"] for r in paired_rows), 2),
            "B_mean_exp_pct": round(statistics.mean(r["exp_b_mean_pct"] for r in paired_rows), 2),
            "C_exp_pct": round(statistics.mean(r["exp_c_pct"] for r in paired_rows), 2),
            "D_exp_pct": round(statistics.mean(r["exp_d_pct"] for r in paired_rows), 2),
        },
        "win_rate_diffs_pp": {
            "C_win_pct": round(c_win_pp, 2),
            "C_minus_A_pp": round(c_win_pp - a_win_pp, 2),
            "C_minus_D_pp": round(c_win_pp - d_win_pp, 2),
        },
        "paired_comparisons": {
            "C_minus_A_event": ci_ca_ev,
            "C_minus_B_event": ci_cb_ev,
            "C_minus_D_event": ci_cd_ev,
            "C_minus_D_year_cluster": ci_cd_yr,
            "C_minus_A_year_cluster": ci_ca_yr,
            "C_minus_B_year_cluster": ci_cb_yr,
            "c_percentile_in_b_100seeds": c_pct_in_b,
            "bh_fdr_q": fdr_q,
        },
        "component_associations": {
            "resilience_a_pooled_spearman": _spearman_corr([x[0] for x in all_cand_res], [x[1] for x in all_cand_res]),
            "recovery_b_pooled_spearman": _spearman_corr([x[0] for x in all_cand_rec], [x[1] for x in all_cand_rec]),
            "resilience_a_within_event_spearman_mean": round(statistics.mean(within_sp_res), 4) if within_sp_res else None,
            "recovery_b_within_event_spearman_mean": round(statistics.mean(within_sp_rec), 4) if within_sp_rec else None,
            "resilience_a_top_minus_bot_pct": round(statistics.mean(res_half_diffs), 4) if res_half_diffs else None,
            "recovery_b_top_minus_bot_pct": round(statistics.mean(rec_half_diffs), 4) if rec_half_diffs else None,
        },
        "subperiods": subperiods,
        "concentration": {
            "top1_event_c_minus_d": ev_sorted[0]["event_date"] if ev_sorted else None,
            "top1_year_c_minus_d": yr_means[0] if yr_means else None,
            "worst_year_c_minus_d": yr_means[-1] if yr_means else None,
        },
        "paired_events_table": paired_rows,
    }
