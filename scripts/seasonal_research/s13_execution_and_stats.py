"""视频方法提取与季节启动联合复验：真实成交模拟、簇区间统计检验与自动裁定模块。"""

from __future__ import annotations

import math
import random
import statistics
from collections import Counter, defaultdict
from typing import Any

from seasonal_research.s3_execution_v2 import execute_signal_v2

_CLOSED = ("FILLED", "FILLED_DELAYED_EXIT")
_TAIL_OPEN = ("OPEN_AT_CUTOFF", "OPEN_MTM_AT_END")
_UNV_EXIT = ("OPEN_UNVERIFIABLE_EXIT",)


def simulate_basket_event(
    event_date: str,
    members: list[str],
    universe: dict[str, Any],
    horizon_td: int = 5,
    cost_mult: float = 1.0,
    notional_budget: float = 10000.0,
    slippage_bps: float = 10.0,
    cutoff_date: str = "2026-11-26",
    trade_cache: dict[tuple[str, str, int, float], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """按等目标预算调用既有 s3_execution_v2 模拟单个事件日全篮子短持交易。"""
    denom_n = len(members)
    if denom_n == 0:
        return {
            "outcome_status": "EMPTY_BASKET",
            "target_n": 0, "filled_n": 0, "open_tail_n": 0, "unverifiable_exit_n": 0, "rejected_n": 0,
            "filled_stock_exposure_pct": 0.0, "capital_exposure_pct": 0.0,
            "net_ret_pct": None, "excess_000985_pp": None, "filled_trades": [],
        }

    filled_rets: list[float] = []
    filled_ex: list[float] = []
    filled_trades: list[dict[str, Any]] = []
    open_tail_n = 0
    unv_exit_n = 0
    right_censored_n = 0
    rej_reasons: Counter[str] = Counter()
    invested_cost = 0.0

    for code in members:
        ckey = (code, event_date, horizon_td, cost_mult)
        if trade_cache is not None and ckey in trade_cache:
            tr = trade_cache[ckey]
        else:
            raw_tr = execute_signal_v2(
                code, event_date, horizon_td, universe,
                notional_budget=notional_budget, slippage_bps=slippage_bps,
                cost_mult=cost_mult, cutoff_date=cutoff_date,
            )
            # 仅保留汇总所需的 5 个精简字段，防止长周期多方向缓存撑爆内存
            tr = {
                "code": code,
                "status": raw_tr.get("status"),
                "net_return_pct": raw_tr.get("net_return_pct"),
                "excess_000985_pp": raw_tr.get("excess_000985_pp"),
                "total_cost": raw_tr.get("total_cost"),
            }
            if trade_cache is not None:
                trade_cache[ckey] = tr

        st = str(tr.get("status") or "REJECTED")
        if st in _CLOSED and tr.get("net_return_pct") is not None:
            filled_rets.append(float(tr["net_return_pct"]))
            if tr.get("excess_000985_pp") is not None:
                filled_ex.append(float(tr["excess_000985_pp"]))
            invested_cost += float(tr.get("total_cost") or 0.0)
            filled_trades.append(tr)
        elif st in _TAIL_OPEN:
            open_tail_n += 1
            invested_cost += float(tr.get("total_cost") or 0.0)
        elif st in _UNV_EXIT:
            unv_exit_n += 1
            invested_cost += float(tr.get("total_cost") or 0.0)
        elif st == "RIGHT_CENSORED_ENTRY":
            right_censored_n += 1
        else:
            rej_reasons[st] += 1

    invested_n = len(filled_rets) + open_tail_n + unv_exit_n
    target_capital = denom_n * notional_budget
    stock_exp_pct = round(100.0 * invested_n / denom_n, 2)
    cap_exp_pct = round(100.0 * invested_cost / target_capital, 2) if target_capital > 0 else 0.0

    if unv_exit_n > 0:
        outcome = "OPEN_UNVERIFIABLE_EXIT"
    elif open_tail_n > 0:
        outcome = "OPEN_TAIL_INCOMPLETE"
    elif right_censored_n > 0:
        outcome = "RIGHT_CENSORED_ENTRY"
    else:
        outcome = "COMPLETE"

    # 拒单留现金（0%收益），仅全部已入场标闭环时输出含现金留存每批净收益
    if outcome == "COMPLETE":
        net_ret = round(sum(filled_rets) / denom_n, 4)
        ex_ret = round(sum(filled_ex) / denom_n, 4) if len(filled_ex) == len(filled_rets) else None
    else:
        net_ret = None
        ex_ret = None

    return {
        "outcome_status": outcome,
        "target_n": denom_n,
        "filled_n": len(filled_rets),
        "open_tail_n": open_tail_n,
        "unverifiable_exit_n": unv_exit_n,
        "right_censored_n": right_censored_n,
        "rejected_n": sum(rej_reasons.values()),
        "rej_reasons": dict(rej_reasons),
        "filled_stock_exposure_pct": stock_exp_pct,
        "capital_exposure_pct": cap_exp_pct,
        "net_ret_pct": net_ret,
        "excess_000985_pp": ex_ret,
        "filled_trades": filled_trades,
    }


def cluster_bootstrap_ci(
    values: list[float],
    cluster_ids: list[Any],
    n_boot: int = 2000,
    seed: int = 20261201,
) -> dict[str, Any]:
    """按给定簇（事件簇或年份簇）执行确定性非参数自助法，返回均值、95% CI 与双侧置换/符号翻转 p 值。"""
    n = len(values)
    if n == 0:
        return {"n": 0, "clusters_n": 0, "mean": None, "ci95": [None, None], "p_two_sided": None}
    by_c: dict[Any, list[float]] = defaultdict(list)
    for v, cid in zip(values, cluster_ids):
        by_c[cid].append(v)
    clusters = sorted(by_c.keys(), key=lambda x: str(x))
    k = len(clusters)
    obs_mean = statistics.mean(values)

    if k == 1:
        return {"n": n, "clusters_n": 1, "mean": round(obs_mean, 4), "ci95": [round(obs_mean, 4), round(obs_mean, 4)], "p_two_sided": 1.0}

    rng = random.Random(seed)
    boot_means: list[float] = []
    for _ in range(n_boot):
        picked = [clusters[rng.randrange(k)] for _ in range(k)]
        s_vals = [v for cid in picked for v in by_c[cid]]
        boot_means.append(sum(s_vals) / len(s_vals))
    boot_means.sort()
    lo = boot_means[int(0.025 * n_boot)]
    hi = boot_means[min(n_boot - 1, int(0.975 * n_boot))]

    # 簇级符号翻转双侧检验（精确零假设均值=0）
    c_means = [statistics.mean(by_c[cid]) for cid in clusters]
    rng_p = random.Random(seed + 7919)
    ge_cnt = 0
    for _ in range(n_boot):
        signed = [m if rng_p.randrange(2) == 0 else -m for m in c_means]
        if abs(sum(signed) / k) >= abs(statistics.mean(c_means)) - 1e-12:
            ge_cnt += 1
    p_val = (ge_cnt + 1) / (n_boot + 1)
    return {
        "n": n,
        "clusters_n": k,
        "mean": round(obs_mean, 4),
        "ci95": [round(lo, 4), round(hi, 4)],
        "p_two_sided": round(p_val, 4),
    }


def compute_kish_effective_n(trade_rets: list[float], cluster_ids: list[Any]) -> dict[str, Any]:
    """按项目规范计算簇内相关系数 ICC 与 Kish 折算等效样本量 effectiveN。"""
    raw_n = len(trade_rets)
    if raw_n < 2:
        return {"rawN": raw_n, "icc": 0.0, "effectiveN": float(raw_n)}
    by_c: dict[Any, list[float]] = defaultdict(list)
    for r, cid in zip(trade_rets, cluster_ids):
        by_c[cid].append(r)
    k = len(by_c)
    if k < 2:
        return {"rawN": raw_n, "icc": 1.0, "effectiveN": 1.0}
    grand = statistics.mean(trade_rets)
    ss_between = sum(len(vs) * (statistics.mean(vs) - grand) ** 2 for vs in by_c.values())
    ss_within = sum((v - statistics.mean(vs)) ** 2 for vs in by_c.values() for v in vs)
    df_b = k - 1
    df_w = raw_n - k
    if df_w <= 0:
        return {"rawN": raw_n, "icc": 0.0, "effectiveN": float(raw_n)}
    ms_b = ss_between / df_b
    ms_w = ss_within / df_w
    sum_sq = sum(len(vs) ** 2 for vs in by_c.values())
    m0 = (raw_n - sum_sq / raw_n) / df_b
    denom = ms_b + (m0 - 1.0) * ms_w
    icc = max(0.0, min(1.0, (ms_b - ms_w) / denom)) if denom > 1e-12 else 0.0
    m_avg = raw_n / k
    eff_n = raw_n / (1.0 + max(0.0, m_avg - 1.0) * icc)
    return {"rawN": raw_n, "icc": round(icc, 4), "effectiveN": round(eff_n, 1)}


def apply_bh_fdr(p_map: dict[str, float | None]) -> dict[str, float | None]:
    """对同检验族执行 Benjamini-Hochberg FDR 校正。"""
    valid = [(k, p) for k, p in p_map.items() if p is not None]
    if not valid:
        return {k: None for k in p_map}
    valid.sort(key=lambda x: x[1])
    m = len(valid)
    q_res: dict[str, float | None] = {k: None for k in p_map}
    prev_q = 1.0
    for rank in range(m, 0, -1):
        k, p = valid[rank - 1]
        q = min(prev_q, p * m / rank)
        q_res[k] = round(min(1.0, q), 4)
        prev_q = q
    return q_res


def summarize_event_group(evals: list[dict[str, Any]]) -> dict[str, Any]:
    """汇总一组事件（如 A3_AND_B 或 NEITHER）的收益、胜率、盈亏比、暴露与四数量。"""
    complete = [e for e in evals if e["outcome_status"] == "COMPLETE" and e["net_ret_pct"] is not None]
    incomplete = [e for e in evals if e["outcome_status"] != "COMPLETE"]
    if not complete:
        return {
            "eventN": 0, "incomplete_eventN": len(incomplete), "year_clusters_n": 0,
            "rawN": 0, "hitN": 0, "stockN": 0,
            "effectiveN_event": 0.0, "effectiveN_year": 0.0,
            "mean_net_ret_pct": None, "mean_excess_000985_pp": None,
            "win_rate_pct": None, "profit_loss_ratio": None,
            "mean_stock_exposure_pct": None, "mean_capital_exposure_pct": None,
        }

    rets = [float(e["net_ret_pct"]) for e in complete]
    exs = [float(e["excess_000985_pp"]) for e in complete if e["excess_000985_pp"] is not None]
    wins = [r for r in rets if r > 0]
    losses = [r for r in rets if r < 0]
    pl_ratio = round(statistics.mean(wins) / abs(statistics.mean(losses)), 3) if (wins and losses) else None

    trade_rets, trade_evs, trade_yrs, stocks = [], [], [], set()
    for e in complete:
        for tr in e["filled_trades"]:
            trade_rets.append(float(tr["net_return_pct"]))
            trade_evs.append(e["event_date"])
            trade_yrs.append(e["calendar_year"])
            stocks.add(tr["code"])

    kish_ev = compute_kish_effective_n(trade_rets, trade_evs)
    kish_yr = compute_kish_effective_n(trade_rets, trade_yrs)

    return {
        "eventN": len(complete),
        "incomplete_eventN": len(incomplete),
        "year_clusters_n": len({e["calendar_year"] for e in complete}),
        "rawN": len(trade_rets),
        "hitN": sum(1 for r in trade_rets if r > 0),
        "stockN": len(stocks),
        "effectiveN_event": kish_ev["effectiveN"],
        "icc_event": kish_ev["icc"],
        "effectiveN_year": kish_yr["effectiveN"],
        "icc_year": kish_yr["icc"],
        "mean_net_ret_pct": round(statistics.mean(rets), 4),
        "mean_excess_000985_pp": round(statistics.mean(exs), 4) if exs else None,
        "win_rate_pct": round(100.0 * len(wins) / len(rets), 2),
        "profit_loss_ratio": pl_ratio,
        "mean_stock_exposure_pct": round(statistics.mean(e["filled_stock_exposure_pct"] for e in complete), 2),
        "mean_capital_exposure_pct": round(statistics.mean(e["capital_exposure_pct"] for e in complete), 2),
    }


def evaluate_paired_robustness(
    paired_evals: list[dict[str, Any]],
    gate_cfg: dict[str, Any],
    q_value: float | None = None,
) -> dict[str, Any]:
    """对完整配对事件计算主差值、事件/年份簇区间、留一年、剔最大贡献年/事件与冻结门槛自动裁定。"""
    complete = [
        p for p in paired_evals
        if p["ev_eval"]["outcome_status"] == "COMPLETE"
        and p["ctrl_eval"]["outcome_status"] == "COMPLETE"
        and p["ev_eval"]["net_ret_pct"] is not None
        and p["ctrl_eval"]["net_ret_pct"] is not None
    ]
    if not complete:
        return {
            "paired_eventN": 0, "year_clusters_n": 0, "verdict": "INSUFFICIENT_SAMPLE",
            "checks": {"enough_paired_events": False, "enough_year_clusters": False, "enough_effective_n": False},
        }

    diffs = [float(p["ev_eval"]["net_ret_pct"]) - float(p["ctrl_eval"]["net_ret_pct"]) for p in complete]
    ev_rets = [float(p["ev_eval"]["net_ret_pct"]) for p in complete]
    ctrl_rets = [float(p["ctrl_eval"]["net_ret_pct"]) for p in complete]
    ev_dates = [p["event_date"] for p in complete]
    years = [p["calendar_year"] for p in complete]

    ev_ci = cluster_bootstrap_ci(diffs, ev_dates, seed=20261201)
    yr_ci = cluster_bootstrap_ci(diffs, years, seed=20261202)

    # 留一年（LOYO）与剔除最大贡献年/事件
    by_yr: dict[int, list[float]] = defaultdict(list)
    for d, y in zip(diffs, years):
        by_yr[y].append(d)
    yr_contrib = {y: sum(vs) for y, vs in by_yr.items()}
    top_yr = max(yr_contrib.items(), key=lambda x: x[1])[0]
    loyo = {str(y): round(statistics.mean([d for d, yy in zip(diffs, years) if yy != y]), 4) for y in sorted(by_yr) if len(by_yr) > 1}
    drop_top_yr = loyo.get(str(top_yr))

    sorted_idx = sorted(range(len(diffs)), key=lambda i: diffs[i], reverse=True)
    drop_top1_ev = round(statistics.mean([diffs[i] for i in sorted_idx[1:]]), 4) if len(diffs) > 1 else None
    drop_top3_ev = round(statistics.mean([diffs[i] for i in sorted_idx[3:]]), 4) if len(diffs) > 3 else None

    ev_sum = summarize_event_group([p["ev_eval"] for p in complete])
    eff_n = ev_sum["effectiveN_event"]

    checks = {
        "enough_paired_events": len(complete) >= int(gate_cfg["min_paired_events"]),
        "enough_year_clusters": len(by_yr) >= int(gate_cfg["min_year_clusters"]),
        "enough_effective_n": eff_n >= float(gate_cfg["min_effective_n_trades"]),
        "net_return_positive": statistics.mean(ev_rets) > 0.0,
        "event_ci95_lower_gt_zero": (ev_ci["ci95"][0] is not None and ev_ci["ci95"][0] > 0.0),
        "year_ci95_lower_gt_zero": (yr_ci["ci95"][0] is not None and yr_ci["ci95"][0] > 0.0),
        "bh_fdr_q_ok": (q_value is not None and q_value <= float(gate_cfg["max_bh_fdr_q"])),
        "drop_top_year_positive": (drop_top_yr is not None and drop_top_yr > 0.0),
    }

    if not (checks["enough_paired_events"] and checks["enough_year_clusters"] and checks["enough_effective_n"]):
        verdict = "INSUFFICIENT_SAMPLE"
    elif all(checks.values()):
        verdict = "PRESCREEN_PASS"
    else:
        verdict = "INCREMENT_NOT_PASSED"

    return {
        "paired_eventN": len(complete),
        "year_clusters_n": len(by_yr),
        "event_group_summary": ev_sum,
        "mean_event_net_ret_pct": round(statistics.mean(ev_rets), 4),
        "mean_control_net_ret_pct": round(statistics.mean(ctrl_rets), 4),
        "mean_diff_pct": round(statistics.mean(diffs), 4),
        "event_cluster_ci": ev_ci,
        "year_cluster_ci": yr_ci,
        "top_contributing_year": [top_yr, round(yr_contrib[top_yr], 4)],
        "drop_top_year_diff_pct": drop_top_yr,
        "drop_top1_event_diff_pct": drop_top1_ev,
        "drop_top3_event_diff_pct": drop_top3_ev,
        "loyo_diff_pct": loyo,
        "bh_fdr_q": q_value,
        "checks": checks,
        "verdict": verdict,
    }


def evaluate_wait_3d_paired_paths(
    a1b_events: list[dict[str, Any]],
    gmap: dict[str, dict[str, Any]],
    window_dates_set: set[str],
    open_dates: list[str],
    universe: dict[str, Any],
    cutoff_date: str,
    trade_cache: dict[tuple[str, str, int, float], dict[str, Any]],
    max_wait_td: int = 5,
    horizon_td: int = 5,
) -> dict[str, Any]:
    """以每一次首日提示(A1_AND_B)为同一行，配对比较“立即入场”与“等待确认（未确认留现金=0%）”两条路径。"""
    rows: list[dict[str, Any]] = []
    incomplete_n = 0

    for ev in a1b_events:
        t0 = ev["event_date"]
        i0 = int(ev["event_idx"])
        sim_imm = simulate_basket_event(t0, ev["active_members"], universe, horizon_td, 1.0, 10000.0, 10.0, cutoff_date, trade_cache)
        if sim_imm["outcome_status"] != "COMPLETE" or sim_imm["net_ret_pct"] is None:
            incomplete_n += 1
            continue
        imm_ret = float(sim_imm["net_ret_pct"])

        # 在 [t0, t0+max_wait_td] 的窗口内寻找最早满足 A3_AND_B 的确认日
        conf_date = None
        wait_td = None
        for step in range(0, max_wait_td + 1):
            idx = i0 + step
            if idx >= len(open_dates):
                break
            cand_d = open_dates[idx]
            if cand_d not in window_dates_set:
                break
            crec = gmap.get(cand_d)
            if crec and crec.get("cell") == "A3_AND_B":
                conf_date = cand_d
                wait_td = step
                break

        if conf_date is None:
            status = "UNCONFIRMED_CASH"
            wait_ret = 0.0
        elif wait_td == 0:
            status = "CONFIRMED_SAME_DAY"
            wait_ret = imm_ret
        else:
            status = "CONFIRMED_DELAYED"
            sim_w = simulate_basket_event(
                conf_date, gmap[conf_date]["active_members"], universe, horizon_td, 1.0, 10000.0, 10.0, cutoff_date, trade_cache
            )
            if sim_w["outcome_status"] != "COMPLETE" or sim_w["net_ret_pct"] is None:
                incomplete_n += 1
                continue
            wait_ret = float(sim_w["net_ret_pct"])

        rows.append({
            "hint_date": t0,
            "confirm_date": conf_date,
            "status": status,
            "wait_td": wait_td,
            "immediate_ret_pct": round(imm_ret, 4),
            "wait_path_ret_pct": round(wait_ret, 4),
            "wait_minus_imm_pp": round(wait_ret - imm_ret, 4),
        })

    if not rows:
        return {
            "hint_n": 0, "incomplete_n": incomplete_n,
            "confirmed_same_day_n": 0, "confirmed_delayed_n": 0, "unconfirmed_cash_n": 0,
            "immediate_mean_pct": None, "wait_path_mean_pct": None, "paired_wait_minus_imm_pp": None,
            "confirmed_delayed_diag": {"n": 0}, "unconfirmed_cash_diag": {"n": 0}, "rows": [],
        }

    same_day = [r for r in rows if r["status"] == "CONFIRMED_SAME_DAY"]
    delayed = [r for r in rows if r["status"] == "CONFIRMED_DELAYED"]
    unconf = [r for r in rows if r["status"] == "UNCONFIRMED_CASH"]

    imm_mean = statistics.mean(r["immediate_ret_pct"] for r in rows)
    wait_mean = statistics.mean(r["wait_path_ret_pct"] for r in rows)

    delayed_diag: dict[str, Any] = {"n": len(delayed)}
    if delayed:
        d_imm = statistics.mean(r["immediate_ret_pct"] for r in delayed)
        d_wait = statistics.mean(r["wait_path_ret_pct"] for r in delayed)
        delayed_diag.update({
            "mean_wait_td": round(statistics.mean(r["wait_td"] for r in delayed), 2),
            "immediate_mean_pct": round(d_imm, 4),
            "wait_mean_pct": round(d_wait, 4),
            "wait_minus_imm_pp": round(d_wait - d_imm, 4),
        })

    unconf_diag: dict[str, Any] = {"n": len(unconf)}
    if unconf:
        u_imm_list = [r["immediate_ret_pct"] for r in unconf]
        avoided = [x for x in u_imm_list if x < 0.0]
        missed = [x for x in u_imm_list if x > 0.0]
        u_imm_mean = statistics.mean(u_imm_list)
        unconf_diag.update({
            "immediate_mean_pct": round(u_imm_mean, 4),
            "cash_filter_net_effect_pp": round(0.0 - u_imm_mean, 4),
            "avoided_loss_n": len(avoided),
            "avoided_loss_avg_pct": round(statistics.mean(avoided), 4) if avoided else None,
            "missed_gain_n": len(missed),
            "missed_gain_avg_pct": round(statistics.mean(missed), 4) if missed else None,
        })

    return {
        "hint_n": len(rows),
        "incomplete_n": incomplete_n,
        "confirmed_same_day_n": len(same_day),
        "confirmed_delayed_n": len(delayed),
        "unconfirmed_cash_n": len(unconf),
        "immediate_mean_pct": round(imm_mean, 4),
        "wait_path_mean_pct": round(wait_mean, 4),
        "paired_wait_minus_imm_pp": round(wait_mean - imm_mean, 4),
        "confirmed_delayed_diag": delayed_diag,
        "unconfirmed_cash_diag": unconf_diag,
        "rows": rows,
    }


def aggregate_overall_verdict(
    primary_dirs: list[dict[str, Any]],
    by_direction: dict[str, Any],
    intraday_res: dict[str, Any],
    prefix_res: dict[str, Any],
    run_id: str,
) -> dict[str, Any]:
    """统一汇总各方向冻结门槛裁定：正确识别 INSUFFICIENT_SAMPLE，全为样本不足时总判 INSUFFICIENT_EVIDENCE。"""
    passed_dirs = [
        d["direction_id"] for d in primary_dirs
        if by_direction[d["direction_id"]]["paired_1x"]["verdict"] == "PRESCREEN_PASS"
    ]
    insuff_dirs = [
        d["direction_id"] for d in primary_dirs
        if by_direction[d["direction_id"]]["paired_1x"]["verdict"] in ("INSUFFICIENT_SAMPLE", "INSUFFICIENT_EVIDENCE")
    ]
    not_passed_dirs = [
        d["direction_id"] for d in primary_dirs
        if by_direction[d["direction_id"]]["paired_1x"]["verdict"] == "INCREMENT_NOT_PASSED"
    ]
    if passed_dirs:
        overall_v = "PRESCREEN_PASS"
    elif len(insuff_dirs) == len(primary_dirs):
        overall_v = "INSUFFICIENT_EVIDENCE"
    else:
        overall_v = "INCREMENT_NOT_PASSED"
    proceed_acct = bool(passed_dirs) and bool(prefix_res.get("overall_real_prefix_passed"))

    wait_parts: list[str] = []
    for d in primary_dirs:
        blk = by_direction[d["direction_id"]]
        wp = blk.get("wait_3d_paired_path") or {}
        if wp.get("paired_wait_minus_imm_pp") is not None:
            ud = wp.get("unconfirmed_cash_diag") or {}
            cash_eff = ud.get("cash_filter_net_effect_pp")
            c_str = f"（未确认留现金净效 {cash_eff:+.2f}pp）" if cash_eff is not None else ""
            wait_parts.append(f"{blk['direction_name']} {wp['paired_wait_minus_imm_pp']:+.2f}pp{c_str}")
    wait_txt = "；".join(wait_parts) if wait_parts else "样本不足无法计算"

    b28 = intraday_res["baseline_all_28"]
    return {
        "run_id": run_id,
        "overall_verdict": overall_v,
        "tested_directions_count": len(primary_dirs),
        "passed_directions_count": len(passed_dirs),
        "passed_directions": passed_dirs,
        "insufficient_sample_directions": insuff_dirs,
        "insufficient_evidence_directions": insuff_dirs,
        "increment_not_passed_directions": not_passed_dirs,
        "real_prefix_passed": bool(prefix_res.get("overall_real_prefix_passed")),
        "proceed_to_account_capacity": proceed_acct,
        "summary_answers": {
            "cross_year_conditions": (
                f"通过全部冻结门槛的季节主方向：{', '.join(passed_dirs)}"
                if passed_dirs
                else (
                    f"8 个季节主方向全部为样本不足（{len(insuff_dirs)}/{len(primary_dirs)}），0 个通过冻结门槛，总裁定为 INSUFFICIENT_EVIDENCE，不进入账户与容量验证。"
                    if overall_v == "INSUFFICIENT_EVIDENCE"
                    else "8 个季节主方向在 A3 且 B 联合条件下均未通过全部冻结门槛，未观察到跨年份稳定的增量启动信号。"
                )
            ),
            "wait_3d_cost": f"按同起点(每次 A1&B 首日提示)配对比较“等待确认(未确认留现金=0%) − 立即入场”的 5 日净收益差值：{wait_txt}。",
            "s12_selection_increment": (
                f"在原 S12 电力 28 批上，C 组相对随机选半 B 的每批均差为 {b28['C_minus_B_mean_pp']:+.4f}pp"
                f"（第 {b28['c_percentile_in_b_100seeds']} 分位，p={b28['C_minus_B_p']}），"
                f"相对近三日涨幅前半组 D 为 {b28['C_minus_D_mean_pp']:+.4f}pp，选股增量仍属 INSUFFICIENT_EVIDENCE。"
            ),
            "claims_to_abandon": (
                "1) 第35、63条关于低点方向的相互矛盾表述（已排除出主检验）；"
                "2) 第24条盘中 14:30 过半候选股回到开盘价上方作为常规过滤（7 年仅出现 1 批 2026-05-08，无统计外推价值）；"
                "3) 将“每年必然有一轮稳定可捕获启动”作为先验前提（逐年存在大量无行情、漏判、假启动及早年输入不足）。"
            ),
        },
    }
