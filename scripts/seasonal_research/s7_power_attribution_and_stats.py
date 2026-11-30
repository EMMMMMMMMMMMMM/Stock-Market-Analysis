"""计划03 电力季节行情（S7）：PIT 子行业统计、四项归因拆解、双口径对比与相关性稳健性模块。"""

from __future__ import annotations

import random
import statistics
from collections import Counter, defaultdict
from typing import Any

from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS, compute_bh_fdr
from seasonal_research.s6_capture_attribution import _max_drawdown_between, classify_episode_reason
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account


def _is_filled(t: dict[str, Any]) -> bool:
    return t.get("status") in ("FILLED", "FILLED_DELAYED_EXIT") and t.get("excess_000985_pp") is not None


def _summarize_trade_slice(trades: list[dict[str, Any]], accepted_uids: set[str]) -> dict[str, Any]:
    filled = [t for t in trades if _is_filled(t)]
    acc = [t for t in filled if t.get("trade_uid") in accepted_uids]
    rets = [t["net_return_pct"] for t in filled]
    exs = [t["excess_000985_pp"] for t in filled]
    ac_rets = [t["net_return_pct"] for t in acc]
    ac_exs = [t["excess_000985_pp"] for t in acc]
    return {
        "triggers": len(trades),
        "filled": len(filled),
        "account_closed": len(acc),
        "r2_triggers": sum(1 for t in trades if t.get("round_no") == 2),
        "r2_filled": sum(1 for t in filled if t.get("round_no") == 2),
        "r2_account_closed": sum(1 for t in acc if t.get("round_no") == 2),
        "filled_win_rate_pct": round(100.0 * sum(1 for r in rets if r > 0) / len(rets), 2) if rets else None,
        "filled_mean_ret_pct": round(statistics.mean(rets), 4) if rets else None,
        "filled_mean_ex_pp": round(statistics.mean(exs), 4) if exs else None,
        "account_win_rate_pct": round(100.0 * sum(1 for r in ac_rets if r > 0) / len(ac_rets), 2) if ac_rets else None,
        "account_mean_ret_pct": round(statistics.mean(ac_rets), 4) if ac_rets else None,
        "account_mean_ex_pp": round(statistics.mean(ac_exs), 4) if ac_exs else None,
        "account_total_pnl": round(sum(t.get("net_pnl") or 0.0 for t in acc), 2),
    }


def summarize_by_pit_subindustry(trades: list[dict[str, Any]], accepted_uids: set[str]) -> dict[str, Any]:
    """严格按信号日当时 PIT 申万子行业（不回填当前快照）汇总精确三级与归并组统计。"""
    by_exact: dict[str, list[dict[str, Any]]] = defaultdict(list)
    by_group: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for t in trades:
        by_exact[t.get("pit_subindustry") or "UNKNOWN_NO_PIT_RECORD"].append(t)
        by_group[t.get("subindustry_group") or "未知或非电力PIT"].append(t)
    return {
        "by_group": {k: _summarize_trade_slice(v, accepted_uids) for k, v in sorted(by_group.items())},
        "by_exact_pit": {k: _summarize_trade_slice(v, accepted_uids) for k, v in sorted(by_exact.items())},
    }


def _to_ep_rec(t: dict[str, Any], st_obj: dict[str, Any] | None) -> dict[str, Any]:
    """将 S7 成交记录适配为 classify_episode_reason 所需的只读字段。"""
    filled = t.get("status") in ("FILLED", "FILLED_DELAYED_EXIT")
    mae = None
    if filled and st_obj and t.get("entry_date") and t.get("actual_exit_date"):
        mae = _max_drawdown_between(st_obj, t["entry_date"], t["actual_exit_date"])
    return {
        "filled": filled,
        "trade_status": t.get("status"),
        "entry_date": t.get("entry_date"),
        "exit_date": t.get("actual_exit_date") or t.get("scheduled_exit_date"),
        "net_return_pct": t.get("net_return_pct"),
        "mae": mae,
    }


_REASON_RANK = {
    "R0": 0, "R8": 1, "R6": 2, "R5": 3, "R2": 4, "R3a": 5, "R3b": 6, "R7": 7, "R1": 8, "R4": 9,
}


def _best_reason(reasons: list[str]) -> str:
    return min(reasons, key=lambda r: _REASON_RANK.get(r.split("_")[0], 99))


def decompose_a1_vs_a0(
    a0_trades: list[dict[str, Any]],
    a0_sum: dict[str, Any],
    a1_trades: list[dict[str, Any]],
    a1_sum: dict[str, Any],
    ep_axis: dict[str, Any],
    stocks_hfq: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """对同一模板同一持有期的 A1 vs A0 拆解：①R1变化 ②R2新增 ③机会置换 ④波段捕获与漏判。"""
    a0_acc = a0_sum["_replay_full"]["accepted_trades"]
    a1_acc = a1_sum["_replay_full"]["accepted_trades"]
    a0_acc_uids = {t["trade_uid"] for t in a0_acc}
    a1_acc_uids = {t["trade_uid"] for t in a1_acc}

    # ① Round 1 变化
    r1_a0_map = {t["trade_uid"]: t for t in a0_acc}
    r1_a1_acc = [t for t in a1_acc if t.get("round_no", 1) == 1]
    r1_a1_map = {t["trade_uid"]: t for t in r1_a1_acc}
    displaced_r1 = [r1_a0_map[u] for u in sorted(set(r1_a0_map) - set(r1_a1_map))]
    unlocked_r1 = [r1_a1_map[u] for u in sorted(set(r1_a1_map) - set(r1_a0_map))]
    r1_a0_pnl = sum(t.get("net_pnl") or 0.0 for t in a0_acc)
    r1_a1_pnl = sum(t.get("net_pnl") or 0.0 for t in r1_a1_acc)
    part1_r1 = {
        "r1_a0_closed": len(a0_acc),
        "r1_a1_closed": len(r1_a1_acc),
        "r1_both_closed": len(set(r1_a0_map) & set(r1_a1_map)),
        "r1_displaced_in_a1_count": len(displaced_r1),
        "r1_unlocked_in_a1_count": len(unlocked_r1),
        "r1_a0_net_pnl": round(r1_a0_pnl, 2),
        "r1_a1_net_pnl": round(r1_a1_pnl, 2),
        "r1_net_pnl_diff": round(r1_a1_pnl - r1_a0_pnl, 2),
        "r1_a0_mean_ret_pct": round(statistics.mean([t["net_return_pct"] for t in a0_acc]), 4) if a0_acc else None,
        "r1_a1_mean_ret_pct": round(statistics.mean([t["net_return_pct"] for t in r1_a1_acc]), 4) if r1_a1_acc else None,
    }

    # ② Round 2 新增成交、盈亏与来源拆解
    r2_all = [t for t in a1_trades if t.get("round_no") == 2]
    r2_filled = [t for t in r2_all if _is_filled(t)]
    r2_acct = [t for t in a1_acc if t.get("round_no") == 2]
    r2_exec_rej = Counter(t["status"] for t in r2_all if not _is_filled(t))
    r2_acct_rej = Counter(
        t.get("account_reject_reason", "UNKNOWN")
        for t in a1_sum["_replay_full"]["rejected_account_list"]
        if t.get("round_no") == 2
    )
    r2_after_win = [t for t in r2_filled if (t.get("r1_net_return_pct") or 0.0) > 0]
    r2_after_loss = [t for t in r2_filled if (t.get("r1_net_return_pct") or 0.0) <= 0]
    part2_r2 = {
        "r2_triggers": len(r2_all),
        "r2_filled": len(r2_filled),
        "r2_exec_rejected_breakdown": dict(r2_exec_rej),
        "r2_account_closed": len(r2_acct),
        "r2_account_rejected_breakdown": dict(r2_acct_rej),
        "r2_filled_win_count": sum(1 for t in r2_filled if t["net_return_pct"] > 0),
        "r2_filled_loss_count": sum(1 for t in r2_filled if t["net_return_pct"] <= 0),
        "r2_filled_mean_ret_pct": round(statistics.mean([t["net_return_pct"] for t in r2_filled]), 4) if r2_filled else None,
        "r2_filled_mean_ex_pp": round(statistics.mean([t["excess_000985_pp"] for t in r2_filled]), 4) if r2_filled else None,
        "r2_account_win_count": sum(1 for t in r2_acct if t["net_return_pct"] > 0),
        "r2_account_loss_count": sum(1 for t in r2_acct if t["net_return_pct"] <= 0),
        "r2_account_mean_ret_pct": round(statistics.mean([t["net_return_pct"] for t in r2_acct]), 4) if r2_acct else None,
        "r2_account_mean_ex_pp": round(statistics.mean([t["excess_000985_pp"] for t in r2_acct]), 4) if r2_acct else None,
        "r2_account_total_pnl": round(sum(t.get("net_pnl") or 0.0 for t in r2_acct), 2),
        "r2_account_total_fees": round(sum(t.get("total_fee") or 0.0 for t in r2_acct), 2),
        "r2_after_r1_win_filled": len(r2_after_win),
        "r2_after_r1_win_mean_ret_pct": round(statistics.mean([t["net_return_pct"] for t in r2_after_win]), 4) if r2_after_win else None,
        "r2_after_r1_loss_filled": len(r2_after_loss),
        "r2_after_r1_loss_mean_ret_pct": round(statistics.mean([t["net_return_pct"] for t in r2_after_loss]), 4) if r2_after_loss else None,
    }

    # ③ 资金不足、同股重叠和排序造成的新增与机会置换
    disp_pnl = sum(t.get("net_pnl") or 0.0 for t in displaced_r1)
    unl_pnl = sum(t.get("net_pnl") or 0.0 for t in unlocked_r1)
    r2_pnl = sum(t.get("net_pnl") or 0.0 for t in r2_acct)
    a0_nav = a0_sum["portfolio"].get("final_nav")
    a1_nav = a1_sum["portfolio"].get("final_nav")
    part3_disp = {
        "a0_rejected_account_breakdown": a0_sum["rejected_account_breakdown"],
        "a1_rejected_account_breakdown": a1_sum["rejected_account_breakdown"],
        "added_r2_accepted_count": len(r2_acct),
        "added_r2_accepted_pnl": round(r2_pnl, 2),
        "displaced_r1_count": len(displaced_r1),
        "displaced_r1_pnl_lost": round(disp_pnl, 2),
        "displaced_r1_win_count": sum(1 for t in displaced_r1 if t["net_return_pct"] > 0),
        "unlocked_r1_count": len(unlocked_r1),
        "unlocked_r1_pnl_gained": round(unl_pnl, 2),
        "net_closed_pnl_diff": round(r2_pnl - disp_pnl + unl_pnl, 2),
        "final_nav_diff": round(a1_nav - a0_nav, 2) if (a0_nav is not None and a1_nav is not None) else None,
    }

    # ④ 冻结 10 日波段标签捕获与漏判拆解（严格仅评价，不参与决策）
    a0_by_sy = defaultdict(list)
    for t in a0_trades:
        a0_by_sy[(t["code"], t["season_year"])].append(t)
    a1_by_sy = defaultdict(list)
    for t in a1_trades:
        a1_by_sy[(t["code"], t["season_year"])].append(t)

    pit_eps = [ep for ep in ep_axis["episodes"] if ep.get("member_on_onset")]
    exec_a0_cnt, exec_a1_cnt = Counter(), Counter()
    acct_a0_cnt, acct_a1_cnt = Counter(), Counter()
    exec_extra_cap = 0
    acct_extra_cap = 0
    acct_lost_cap = 0
    r2_band_outcomes = Counter()

    for ep in pit_eps:
        key = (ep["stock"], ep["year"])
        st_obj = stocks_hfq.get(ep["stock"])
        t0s = a0_by_sy.get(key, [])
        t1s = a1_by_sy.get(key, [])

        # 执行层原因
        rs_e0 = [classify_episode_reason(ep, {"date": t["signal_date"]}, _to_ep_rec(t, st_obj)) for t in t0s] or ["R1_未触发"]
        rs_e1 = [classify_episode_reason(ep, {"date": t["signal_date"]}, _to_ep_rec(t, st_obj)) for t in t1s] or ["R1_未触发"]
        b_e0, b_e1 = _best_reason(rs_e0), _best_reason(rs_e1)
        exec_a0_cnt[b_e0] += 1
        exec_a1_cnt[b_e1] += 1
        if b_e0 != "R0_持仓覆盖峰值" and b_e1 == "R0_持仓覆盖峰值":
            exec_extra_cap += 1

        # 账户实盘成交层原因（未进账户者记对应拒单原因）
        t0_acc = [t for t in t0s if t.get("trade_uid") in a0_acc_uids]
        t1_acc = [t for t in t1s if t.get("trade_uid") in a1_acc_uids]
        rs_a0 = [classify_episode_reason(ep, {"date": t["signal_date"]}, _to_ep_rec(t, st_obj)) for t in t0_acc] or ["R1_未触发或被账户拒单"]
        rs_a1 = [classify_episode_reason(ep, {"date": t["signal_date"]}, _to_ep_rec(t, st_obj)) for t in t1_acc] or ["R1_未触发或被账户拒单"]
        b_a0, b_a1 = _best_reason(rs_a0), _best_reason(rs_a1)
        acct_a0_cnt[b_a0] += 1
        acct_a1_cnt[b_a1] += 1
        if b_a0 != "R0_持仓覆盖峰值" and b_a1 == "R0_持仓覆盖峰值":
            acct_extra_cap += 1
        elif b_a0 == "R0_持仓覆盖峰值" and b_a1 != "R0_持仓覆盖峰值":
            acct_lost_cap += 1

        for t in t1s:
            if t.get("round_no") == 2 and _is_filled(t):
                r2_band_outcomes[classify_episode_reason(ep, {"date": t["signal_date"]}, _to_ep_rec(t, st_obj))] += 1

    part4_band = {
        "pit_member_episodes": len(pit_eps),
        "exec_layer_a0_reasons": dict(exec_a0_cnt),
        "exec_layer_a1_reasons": dict(exec_a1_cnt),
        "exec_extra_captured_by_r2": exec_extra_cap,
        "account_layer_a0_reasons": dict(acct_a0_cnt),
        "account_layer_a1_reasons": dict(acct_a1_cnt),
        "account_extra_captured_by_r2": acct_extra_cap,
        "account_lost_capture_by_displacement": acct_lost_cap,
        "r2_filled_episode_interactions": dict(r2_band_outcomes),
    }

    return {
        "round1_changes": part1_r1,
        "round2_additions": part2_r2,
        "opportunity_displacement": part3_disp,
        "band_capture_attribution": part4_band,
    }


def compare_r2_against_controls(
    r2_trades: list[dict[str, Any]],
    g01_pairs: list[tuple[dict[str, Any], dict[str, Any]]],
    g10_candidates: list[dict[str, Any]],
    g00_candidates: list[dict[str, Any]],
    exec_fn: Any,
) -> dict[str, Any]:
    """A1 新增（Round 2）成交与全年同股同模板同状态（G01/G00/G10）严格配对，无匹配单列不替补。"""
    valid_r2 = [t for t in r2_trades if _is_filled(t)]
    needed = {(t["code"], t["season_year"], t["mkt_regime"], t["stock_state"]) for t in valid_r2}

    g01_by_key: dict[tuple, list[float]] = defaultdict(list)
    for tr, td in g01_pairs:
        if _is_filled(td):
            k = (tr["stock"], tr["year"], tr["mkt_regime"], tr["stock_state"])
            if k in needed:
                g01_by_key[k].append(float(td["excess_000985_pp"]))

    g10_by_key: dict[tuple, list[tuple[str, float]]] = defaultdict(list)
    for c in g10_candidates:
        k = (c["stock"], c["year"], c["mkt_regime"], c["stock_state"])
        if k in needed:
            td = exec_fn(c["stock"], c["date"])
            if _is_filled(td):
                g10_by_key[k].append((c["date"], float(td["excess_000985_pp"])))

    g00_by_key: dict[tuple, list[float]] = defaultdict(list)
    for c in g00_candidates:
        k = (c["stock"], c["year"], c["mkt_regime"], c["stock_state"])
        if k in needed:
            td = exec_fn(c["stock"], c["date"])
            if _is_filled(td):
                g00_by_key[k].append(float(td["excess_000985_pp"]))

    def _pair_stats(items: list[tuple[int, str, float]], unm: int) -> dict[str, Any]:
        diffs = [v for _, _, v in items]
        yr_ci = _cluster_boot_ci([(y, v) for y, _, v in items], n_boot=400, seed=20261129)
        st_ci = _cluster_boot_ci([(s, v) for _, s, v in items], n_boot=400, seed=20261130)
        return {
            "paired_count": len(diffs),
            "unmatched_count": unm,
            "mean_diff_pp": round(statistics.mean(diffs), 4) if diffs else None,
            "median_diff_pp": round(statistics.median(diffs), 4) if diffs else None,
            "year_ci95_pp": [yr_ci[0], yr_ci[1]],
            "year_one_sided_p": yr_ci[2],
            "stock_ci95_pp": [st_ci[0], st_ci[1]],
            "stock_one_sided_p": st_ci[2],
        }

    d01, d00, d10 = [], [], []
    u01 = u00 = u10 = 0
    for t in valid_r2:
        k = (t["code"], t["season_year"], t["mkt_regime"], t["stock_state"])
        yr, st_code = int(t["year"]), t["code"]
        ex = float(t["excess_000985_pp"])
        if g01_by_key.get(k):
            d01.append((yr, st_code, ex - statistics.mean(g01_by_key[k])))
        else:
            u01 += 1
        if g00_by_key.get(k):
            d00.append((yr, st_code, ex - statistics.mean(g00_by_key[k])))
        else:
            u00 += 1
        c10 = [v for dt, v in g10_by_key.get(k, []) if dt != t["signal_date"]]
        if c10:
            d10.append((yr, st_code, ex - statistics.mean(c10)))
        else:
            u10 += 1

    return {
        "r2_filled_total": len(valid_r2),
        "vs_G01_same_stock_tpl_year_state": _pair_stats(d01, u01),
        "vs_G00_same_stock_year_state": _pair_stats(d00, u00),
        "vs_G10_same_stock_season_state": _pair_stats(d10, u10),
    }


def _cluster_boot_ci(items: list[tuple[Any, float]], n_boot: int = 500, seed: int = 20261129) -> tuple[float | None, float | None, float | None]:
    """按指定簇键（年份或股票）整簇 Bootstrap 95% 置信区间与单侧 p 值。"""
    clusters: dict[Any, list[float]] = defaultdict(list)
    for k, v in items:
        clusters[k].append(v)
    keys = sorted(clusters.keys())
    if len(keys) < 4:
        return None, None, None
    rng = random.Random(seed)
    boots = []
    for _ in range(n_boot):
        sampled = rng.choices(keys, k=len(keys))
        vals = [v for k in sampled for v in clusters[k]]
        if vals:
            boots.append(statistics.mean(vals))
    if not boots:
        return None, None, None
    boots.sort()
    ci_lo = round(boots[int(0.025 * len(boots))], 4)
    ci_hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
    p_one = round(sum(1 for b in boots if b <= 0.0) / len(boots), 4)
    return ci_lo, ci_hi, p_one


def _estimate_icc_and_kish(items: list[tuple[Any, float]]) -> tuple[float | None, float | None]:
    """用一维组内方差比估计簇内相关性 ICC 与 Kish 有效样本量。"""
    groups: dict[Any, list[float]] = defaultdict(list)
    for k, v in items:
        groups[k].append(v)
    n_tot = len(items)
    g_cnt = len(groups)
    if g_cnt < 2 or n_tot <= g_cnt:
        return None, float(n_tot)
    grand = statistics.mean(v for _, v in items)
    ss_between = sum(len(vs) * (statistics.mean(vs) - grand) ** 2 for vs in groups.values())
    ss_within = sum((v - statistics.mean(vs)) ** 2 for vs in groups.values() for v in vs)
    ms_b = ss_between / (g_cnt - 1)
    ms_w = ss_within / (n_tot - g_cnt)
    k0 = (n_tot - sum(len(vs) ** 2 for vs in groups.values()) / n_tot) / (g_cnt - 1)
    denom = ms_b + (k0 - 1.0) * ms_w
    icc = max(0.0, (ms_b - ms_w) / denom) if denom > 1e-12 else 0.0
    m_avg = n_tot / g_cnt
    kish = n_tot / (1.0 + (m_avg - 1.0) * icc)
    return round(icc, 4), round(kish, 1)


def evaluate_cell_robustness(
    trades: list[dict[str, Any]],
    cell_sum: dict[str, Any],
    universe: dict[str, Any],
    entry_mode: str,
    n_boot: int = 500,
    seed: int = 20261129,
) -> dict[str, Any]:
    """计算四数量与有效样本、分期、双簇 Bootstrap CI、留一及账户级 Top1/Top3 剔除重放。"""
    filled = [t for t in trades if _is_filled(t)]
    acc = cell_sum["_replay_full"]["accepted_trades"]

    def _sample_stats(lst: list[dict[str, Any]]) -> dict[str, Any]:
        if not lst:
            return {"rawN": 0, "hitN": 0, "stockN": 0, "yearN": 0, "eventN": 0}
        yr_items = [(int(t["year"]), float(t["excess_000985_pp"])) for t in lst]
        st_items = [(t["code"], float(t["excess_000985_pp"])) for t in lst]
        icc_y, kish_y = _estimate_icc_and_kish(yr_items)
        icc_s, kish_s = _estimate_icc_and_kish(st_items)
        return {
            "rawN": len(lst),
            "hitN": sum(1 for t in lst if float(t["excess_000985_pp"]) > 0),
            "hit_net_N": sum(1 for t in lst if float(t["net_return_pct"]) > 0),
            "stockN": len({t["code"] for t in lst}),
            "yearN": len({int(t["year"]) for t in lst}),
            "eventN": len({(int(t["year"]), t["signal_date"]) for t in lst}),
            "icc_year": icc_y, "effectiveN_year_kish": kish_y,
            "icc_stock": icc_s, "effectiveN_stock_kish": kish_s,
            "effectiveN_conservative": min(kish_y or 0.0, kish_s or 0.0),
        }

    subperiods = {}
    for label, (y0, y1) in PERIOD_BUCKETS.items():
        sub_f = [t for t in filled if y0 <= int(t["year"]) <= y1]
        sub_a = [t for t in acc if y0 <= int(t["year"]) <= y1]
        subperiods[label] = {
            "filled_n": len(sub_f),
            "filled_win_rate_pct": round(100.0 * sum(1 for t in sub_f if t["net_return_pct"] > 0) / len(sub_f), 2) if sub_f else None,
            "filled_mean_ret_pct": round(statistics.mean([t["net_return_pct"] for t in sub_f]), 4) if sub_f else None,
            "filled_mean_ex_pp": round(statistics.mean([t["excess_000985_pp"] for t in sub_f]), 4) if sub_f else None,
            "acct_n": len(sub_a),
            "acct_win_rate_pct": round(100.0 * sum(1 for t in sub_a if t["net_return_pct"] > 0) / len(sub_a), 2) if sub_a else None,
            "acct_mean_ret_pct": round(statistics.mean([t["net_return_pct"] for t in sub_a]), 4) if sub_a else None,
            "acct_mean_ex_pp": round(statistics.mean([t["excess_000985_pp"] for t in sub_a]), 4) if sub_a else None,
        }

    yr_items_f = [(int(t["year"]), float(t["excess_000985_pp"])) for t in filled]
    st_items_f = [(t["code"], float(t["excess_000985_pp"])) for t in filled]
    yr_ci = _cluster_boot_ci(yr_items_f, n_boot=n_boot, seed=seed)
    st_ci = _cluster_boot_ci(st_items_f, n_boot=n_boot, seed=seed + 1)

    yr_items_a = [(int(t["year"]), float(t["excess_000985_pp"])) for t in acc]
    st_items_a = [(t["code"], float(t["excess_000985_pp"])) for t in acc]
    acc_yr_ci = _cluster_boot_ci(yr_items_a, n_boot=n_boot, seed=seed + 2)
    acc_st_ci = _cluster_boot_ci(st_items_a, n_boot=n_boot, seed=seed + 3)

    # LOYO & LOSO（执行层）
    by_y = defaultdict(list)
    by_s = defaultdict(list)
    for t in filled:
        by_y[int(t["year"])].append(float(t["excess_000985_pp"]))
        by_s[t["code"]].append(float(t["excess_000985_pp"]))
    loyo = [(y, statistics.mean([v for y2, vs in by_y.items() if y2 != y for v in vs])) for y in sorted(by_y) if len(by_y) > 1]
    loso = [(s, statistics.mean([v for s2, vs in by_s.items() if s2 != s for v in vs])) for s in sorted(by_s) if len(by_s) > 1]
    worst_loyo = min(loyo, key=lambda x: x[1]) if loyo else (None, None)
    worst_loso = min(loso, key=lambda x: x[1]) if loso else (None, None)

    # 账户级 Top1 / Top3 股票与年份贡献剔除重放
    pnl_by_stock: dict[str, float] = defaultdict(float)
    pnl_by_year: dict[int, float] = defaultdict(float)
    for t in acc:
        pnl_by_stock[t["code"]] += float(t.get("net_pnl") or 0.0)
        pnl_by_year[int(t["year"])] += float(t.get("net_pnl") or 0.0)
    top_stocks = [k for k, _ in sorted(pnl_by_stock.items(), key=lambda kv: kv[1], reverse=True)]
    top_years = [k for k, _ in sorted(pnl_by_year.items(), key=lambda kv: kv[1], reverse=True)]

    def _acct_drop(drop_stocks=None, drop_years=None):
        ds = set(drop_stocks or [])
        dy = set(drop_years or [])
        sub = [t for t in trades if t.get("code") not in ds and int(t.get("season_year") or t.get("year") or 0) not in dy]
        rep = simulate_portfolio_account(
            sub, universe["open_dates"], initial_capital=300000.0,
            raw_prices=universe["raw_prices"], corp_actions_map=universe["ca_map"],
            cutoff_date="2026-11-26", include_daily_series=False,
            require_parent_accepted=(entry_mode == "A1"),
        )
        return {
            "dropped_stocks": sorted(ds), "dropped_years": sorted(dy),
            "closed_trades": rep["closed_trades"], "cagr_pct": rep["cagr_pct"],
            "max_drawdown_pct": rep["max_drawdown_pct"], "profit_factor": rep["profit_factor"],
            "calmar": rep["calmar"],
        }

    return {
        "sample_counts_filled": _sample_stats(filled),
        "sample_counts_account": _sample_stats(acc),
        "subperiods": subperiods,
        "filled_year_cluster_ci95_pp": [yr_ci[0], yr_ci[1]],
        "filled_year_cluster_one_sided_p": yr_ci[2],
        "filled_stock_cluster_ci95_pp": [st_ci[0], st_ci[1]],
        "account_year_cluster_ci95_pp": [acc_yr_ci[0], acc_yr_ci[1]],
        "account_stock_cluster_ci95_pp": [acc_st_ci[0], acc_st_ci[1]],
        "worst_loyo_year": worst_loyo[0],
        "worst_loyo_excess_pp": round(worst_loyo[1], 4) if worst_loyo[1] is not None else None,
        "worst_loso_stock": worst_loso[0],
        "worst_loso_excess_pp": round(worst_loso[1], 4) if worst_loso[1] is not None else None,
        "top1_stock_by_pnl": top_stocks[0] if top_stocks else None,
        "top1_stock_pnl": round(pnl_by_stock[top_stocks[0]], 2) if top_stocks else None,
        "top3_stocks_pnl_sum": round(sum(pnl_by_stock[s] for s in top_stocks[:3]), 2),
        "top1_year_by_pnl": top_years[0] if top_years else None,
        "top1_year_pnl": round(pnl_by_year[top_years[0]], 2) if top_years else None,
        "account_drop_top1_stock": _acct_drop(drop_stocks=top_stocks[:1]),
        "account_drop_top3_stocks": _acct_drop(drop_stocks=top_stocks[:3]),
        "account_drop_top1_year": _acct_drop(drop_years=top_years[:1]),
        "account_drop_top3_years": _acct_drop(drop_years=top_years[:3]),
    }


def classify_power_verdict(
    cell_sum: dict[str, Any],
    rob: dict[str, Any],
    q_val: float | None,
    stress_sum: dict[str, Any],
) -> str:
    """严厉零吹牛裁定：账户质量、子期一致性、双簇CI、FDR、2x成本与头部剔除全过方可 PASS。"""
    port = cell_sum["portfolio"]
    if cell_sum["filled_count"] < 25 or cell_sum.get("unverifiable_exit_count", 0) > 0:
        return "FAIL"
    if port.get("valuation_reliability") != "RELIABLE":
        return "FAIL"
    if (cell_sum.get("mean_net_ret_pct") or -999) <= 0 or (cell_sum.get("mean_excess_985_pp") or -999) <= 0:
        return "FAIL"
    if (port.get("cagr_pct") or -999) <= 0 or (port.get("profit_factor") or 0) < 1.0 or abs(port.get("max_drawdown_pct") or 999) > 50.0:
        return "FAIL"

    sp = rob["subperiods"]
    devs = [sp[k]["filled_mean_ex_pp"] for k in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025")]
    sub_pos = sum(1 for v in devs if v is not None and v > 0)
    st_port = stress_sum["portfolio"]
    stress_ok = (
        (stress_sum.get("mean_excess_985_pp") or -999) > 0
        and (st_port.get("cagr_pct") or -999) > 0
    )
    yr_lo = (rob.get("filled_year_cluster_ci95_pp") or [None])[0]
    st_lo = (rob.get("filled_stock_cluster_ci95_pp") or [None])[0]
    top3_ok = (rob["account_drop_top3_stocks"].get("cagr_pct") or -999) > 0 and (rob["account_drop_top3_years"].get("cagr_pct") or -999) > 0

    if (
        yr_lo is not None and yr_lo > 0
        and st_lo is not None and st_lo > 0
        and q_val is not None and q_val <= 0.10
        and sub_pos == 3
        and stress_ok
        and top3_ok
    ):
        return "PASS"
    if (cell_sum.get("mean_excess_985_pp") or -999) > 0 and (port.get("cagr_pct") or -999) > 0 and sub_pos >= 2 and stress_ok:
        return "WEAK_MARGIN"
    return "FAIL"
