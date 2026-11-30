"""计划03 贯通诊断（表B扩展）：确认时点之后的严格剩余收益检验与 BH-FDR 多重校正。"""

from __future__ import annotations

import bisect
import random
import statistics
from collections import Counter, defaultdict
from typing import Any

from seasonal_research.s3_execution_v2 import execute_signal_v2
from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS, compute_bh_fdr
from seasonal_research.s8_joint_features import TRIGGERS
from seasonal_research.s10_pipeline_linking import is_data_unknown_exec, is_filled_trade
from seasonal_research.s10_pipeline_process import _fast_two_sample_cluster_diff, _mean, _median, _pct

CONFIRM_STEPS = (
    ("T1_TO_T10", 1, 9, "T+1收盘观察→T+2开盘入场至T+10收盘"),
    ("T3_TO_T10", 3, 7, "T+3收盘观察→T+4开盘入场至T+10收盘"),
)
TEST_FIELDS = (
    "dist_ma20_pct",
    "dif_pct",
    "macd_hist_pct",
    "week_hist_pct",
    "volume_ratio",
    "rs5_pp",
    "breadth_chg5_pp",
)
PRE_SPLITS = (
    ("dist_ma20_pos", "确认日距MA20>0%", "dist_ma20_pct", 0.0, False),
    ("rs5_pos", "确认日RS5>0pp", "rs5_pp", 0.0, False),
    ("macd_hist_pos", "确认日DIF>DEA", "macd_hist_pct", 0.0, False),
    ("breadth_chg5_pos", "确认日板块宽度5日变化>0", "breadth_chg5_pp", 0.0, False),
    ("volume_ratio_ge1", "确认日量比>=1.0", "volume_ratio", 1.0, True),
    ("pre_move_pos", "确认前已涨(T+1开→T+k收>0%)", "_pre_move_pct", 0.0, False),
)


def _single_cluster_stats(
    items: list[tuple[Any, float]],
    n_boot: int = 400,
    seed: int = 20261129,
) -> dict[str, Any]:
    """按年份或股票整簇重抽样估计单组均值、95%CI与双侧p值。"""
    if not items:
        return {"mean": None, "ci95": [None, None], "p_two_sided": None, "clusters_n": 0}
    raw_mean = round(statistics.mean(v for _, v in items), 4)
    c_sum: dict[Any, float] = defaultdict(float)
    c_cnt: dict[Any, int] = defaultdict(int)
    for k, v in items:
        c_sum[k] += float(v)
        c_cnt[k] += 1
    keys = sorted(c_cnt.keys())
    if len(keys) < 4:
        return {"mean": raw_mean, "ci95": [None, None], "p_two_sided": None, "clusters_n": len(keys)}
    rng = random.Random(seed)
    boots: list[float] = []
    for _ in range(n_boot):
        sampled = rng.choices(keys, k=len(keys))
        s = sum(c_sum[k] for k in sampled)
        c = sum(c_cnt[k] for k in sampled)
        if c > 0:
            boots.append(s / c)
    if not boots:
        return {"mean": raw_mean, "ci95": [None, None], "p_two_sided": None, "clusters_n": len(keys)}
    boots.sort()
    lo = round(boots[int(0.025 * len(boots))], 4)
    hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
    p_le0 = sum(1 for b in boots if b <= 0.0) / len(boots)
    p_ge0 = sum(1 for b in boots if b >= 0.0) / len(boots)
    p_two = round(min(1.0, 2.0 * min(p_le0, p_ge0)), 4)
    return {"mean": raw_mean, "ci95": [lo, hi], "p_two_sided": p_two, "clusters_n": len(keys)}


def _calc_pre_confirm_move_pct(
    st_hfq: dict[str, Any],
    od: list[str],
    sig_i: int | None,
    eff_len: int,
    confirm_off: int,
) -> float | None:
    """按后复权股价计算确认前区间（T+1开盘 → T+k收盘）已实现涨跌幅（%）。"""
    if sig_i is None or sig_i + confirm_off >= eff_len:
        return None
    d_entry = od[sig_i + 1]
    d_obs = od[sig_i + confirm_off]
    d2i = st_hfq["date_to_idx"]
    i1, ik = d2i.get(d_entry), d2i.get(d_obs)
    if i1 is None or ik is None:
        return None
    op1 = float(st_hfq["open"][i1])
    cl_k = float(st_hfq["close"][ik])
    if op1 <= 0:
        return None
    return round((cl_k / op1 - 1.0) * 100.0, 4)


def _classify_res_status(res: dict[str, Any] | None) -> str:
    if not res:
        return "RIGHT_CENSORED_OBS"
    st = str(res.get("status") or "")
    if st in ("FILLED", "FILLED_DELAYED_EXIT"):
        return "FILLED" if res.get("excess_000985_pp") is not None else "EXEC_UNKNOWN"
    if st == "REJECT_LIMIT_UP_OPEN":
        return "REJECT_LIMIT_UP_OPEN"
    if st == "RIGHT_CENSORED_ENTRY":
        return "RIGHT_CENSORED_ENTRY"
    if is_data_unknown_exec(res):
        return "EXEC_UNKNOWN"
    return "OTHER_REAL_RESTRICTED"


def _summarize_residual_slice(
    filled_recs: list[dict[str, Any]],
    n_boot: int,
    seed: int,
) -> dict[str, Any]:
    """汇总确认后可成交样本的剩余净收益、超额收益、成本负担、双簇CI及四子期表现。"""
    n = len(filled_recs)
    if n == 0:
        return {
            "n": 0, "stock_n": 0, "year_n": 0,
            "win_rate_pct": None, "excess_win_rate_pct": None,
            "mean_net_ret_pct": None, "median_net_ret_pct": None,
            "mean_excess_985_pp": None, "median_excess_985_pp": None,
            "mean_fee_pct": None, "year_excess": {}, "stock_excess": {}, "subperiods": {},
        }
    rets = [r["res_net_ret_pct"] for r in filled_recs]
    exs = [r["res_excess_985_pp"] for r in filled_recs]
    fees = [r["res_fee_pct"] for r in filled_recs if r.get("res_fee_pct") is not None]
    yr_ex = _single_cluster_stats([(r["year"], r["res_excess_985_pp"]) for r in filled_recs], n_boot=n_boot, seed=seed)
    st_ex = _single_cluster_stats([(r["code"], r["res_excess_985_pp"]) for r in filled_recs], n_boot=n_boot, seed=seed + 17)
    subperiods = {}
    for sp_k, (y0, y1) in PERIOD_BUCKETS.items():
        sub = [r for r in filled_recs if y0 <= r["year"] <= y1]
        subperiods[sp_k] = {
            "n": len(sub),
            "win_rate_pct": _pct(sum(1 for r in sub if r["res_net_ret_pct"] > 0), len(sub)),
            "mean_net_ret_pct": _mean([r["res_net_ret_pct"] for r in sub]),
            "mean_excess_985_pp": _mean([r["res_excess_985_pp"] for r in sub]),
        }
    return {
        "n": n,
        "stock_n": len({r["code"] for r in filled_recs}),
        "year_n": len({r["year"] for r in filled_recs}),
        "win_rate_pct": _pct(sum(1 for x in rets if x > 0), n),
        "excess_win_rate_pct": _pct(sum(1 for x in exs if x > 0), n),
        "mean_net_ret_pct": _mean(rets),
        "median_net_ret_pct": _median(rets),
        "mean_excess_985_pp": _mean(exs),
        "median_excess_985_pp": _median(exs),
        "mean_fee_pct": _mean(fees),
        "year_excess": yr_ex,
        "stock_excess": st_ex,
        "subperiods": subperiods,
    }


def _classify_confirmation_verdict(cells: dict[str, Any]) -> dict[str, Any]:
    """严格根据 BH-FDR 与跨期稳定性规则裁定三选一结果，零主观预设。"""
    total_filled = sum(c["all_filled_summary"]["n"] for c in cells.values())
    total_events = sum(c["total_triggers"] for c in cells.values())
    if total_filled < 25 or (total_events > 0 and total_filled / total_events < 0.25):
        return {
            "verdict": "证据不足",
            "reason": f"可核验剩余成交样本不足（总成交 {total_filled}/{total_events}）。",
            "supported_cells": [],
        }

    supported_cells: list[str] = []
    for cname, cell in sorted(cells.items()):
        # 检查基线或预固定条件切分中是否存在真正通过检验的剩余收益优势
        candidates: list[tuple[str, dict[str, Any], float | None, float | None]] = []
        base_s = cell["all_filled_summary"]
        candidates.append((
            f"{cname}|ALL", base_s,
            base_s["year_excess"].get("q_bh"), base_s["stock_excess"].get("q_bh"),
        ))
        for sp in cell["feature_splits"].values():
            hs = sp["high_summary"]
            candidates.append((
                f"{cname}|{sp['split_id']}:HIGH", hs,
                hs["year_excess"].get("q_bh"), hs["stock_excess"].get("q_bh"),
            ))
        for tag, s, qy, qs in candidates:
            if s["n"] < 25:
                continue
            net_m = s.get("mean_net_ret_pct")
            ex_m = s.get("mean_excess_985_pp")
            ci_lo = (s["year_excess"].get("ci95") or [None])[0]
            late = s["subperiods"].get("late_2022_2025", {})
            pos_sp = sum(1 for v in s["subperiods"].values() if (v.get("mean_excess_985_pp") or -1.0) > 0)
            if (
                net_m is not None and net_m > 0
                and ex_m is not None and ex_m > 0
                and ci_lo is not None and ci_lo > 0
                and qy is not None and qy <= 0.05
                and qs is not None and qs <= 0.05
                and pos_sp >= 3
                and (late.get("mean_excess_985_pp") or -1.0) > 0
                and (late.get("mean_net_ret_pct") or -1.0) > 0
            ):
                supported_cells.append(tag)

        # 检查是否有一项确认特征对高低组产生稳健剩余超额提升且高组净收益>0
        for sp in cell["feature_splits"].values():
            hs = sp["high_summary"]
            d_ex = sp["high_minus_low_excess"]
            qy_d, qs_d = d_ex.get("year_q_bh"), d_ex.get("stock_q_bh")
            sp_pos = sum(1 for v in sp["diff_excess_by_subperiod"].values() if v is not None and v > 0)
            late_d = sp["diff_excess_by_subperiod"].get("late_2022_2025")
            if (
                hs["n"] >= 25
                and (hs.get("mean_net_ret_pct") or -1.0) > 0
                and (hs.get("mean_excess_985_pp") or -1.0) > 0
                and (d_ex.get("mean_diff") or -1.0) > 0
                and qy_d is not None and qy_d <= 0.05
                and qs_d is not None and qs_d <= 0.05
                and sp_pos >= 3
                and late_d is not None and late_d > 0
            ):
                supported_cells.append(f"{cname}|{sp['split_id']}:LIFT")

    if supported_cells:
        return {
            "verdict": "启动后确认有剩余收益支持",
            "reason": f"剔除确认前涨幅并扣除B06费用后，存在通过年/股双簇BH-FDR(q<=0.05)且含2022–2025子期稳健为正的剩余收益单元：{supported_cells}。",
            "supported_cells": sorted(set(supported_cells)),
        }

    return {
        "verdict": "仅为路径描述",
        "reason": (
            "按H10事后盈亏分组观察到的T+1/T+3特征分化包含已计入H10的前1~3日走势；"
            "严格切分至T+2/T+4开盘入场并扣除真实制度摩擦与双边交易费用后，"
            "全池与全部预固定确认特征条件均未能在年簇/股簇BH-FDR(q<=0.05)及跨期（含2022–2025）上证明稳健正向剩余交易优势。"
        ),
        "supported_cells": [],
    }


def analyze_post_confirmation_residuals(
    universe: dict[str, Any],
    s8_season_events: list[dict[str, Any]],
    causal_store: dict[str, dict[str, dict[str, Any]]],
    n_boot: int = 400,
    cutoff_date: str = "2026-11-26",
) -> dict[str, Any]:
    """执行 T+1→T+2..T+10 与 T+3→T+4..T+10 确认后剩余收益、特征关系及 BH-FDR 检验。"""
    od = universe["open_dates"]
    oi = universe["open_idx"]
    eff_len = bisect.bisect_right(od, cutoff_date)
    stocks_hfq = universe["stocks_hfq"]
    exec_cache: dict[tuple[str, str, int], dict[str, Any]] = {}

    # 1. 预先对所有唯一 (stock, obs_date, horizon) 执行严格制度撮合
    def _exec_cached(code: str, obs_d: str, horizon: int) -> dict[str, Any]:
        key = (code, obs_d, horizon)
        if key not in exec_cache:
            exec_cache[key] = execute_signal_v2(code, obs_d, horizon, universe, cutoff_date=cutoff_date)
        return exec_cache[key]

    cells: dict[str, Any] = {}
    split_year_p_items: list[tuple[str, float]] = []
    split_stock_p_items: list[tuple[str, float]] = []
    lift_year_p_items: list[tuple[str, float]] = []
    lift_stock_p_items: list[tuple[str, float]] = []
    div_year_p_items: list[tuple[str, float]] = []
    div_stock_p_items: list[tuple[str, float]] = []

    by_trig: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for ev in s8_season_events:
        by_trig[ev["trigger"]].append(ev)

    for trig in TRIGGERS:
        evs = by_trig[trig]
        for step_id, conf_off, rem_h, step_desc in CONFIRM_STEPS:
            cell_key = f"{trig}|{step_id}"
            status_cnt: Counter[str] = Counter()
            filled_recs: list[dict[str, Any]] = []
            h10_win_res_status: Counter[str] = Counter()
            h10_win_filled: list[dict[str, Any]] = []

            for ev in evs:
                code = ev["code"]
                sd = ev["signal_date"]
                si = oi.get(sd)
                h10_ok = is_filled_trade(ev) and ev.get("excess_000985_pp") is not None
                h10_win = bool(h10_ok and ev["net_return_pct"] > 0)
                if si is None or si + conf_off >= eff_len:
                    status_cnt["RIGHT_CENSORED_OBS"] += 1
                    if h10_win:
                        h10_win_res_status["RIGHT_CENSORED_OBS"] += 1
                    continue

                obs_d = od[si + conf_off]
                res = _exec_cached(code, obs_d, rem_h)
                r_cat = _classify_res_status(res)
                status_cnt[r_cat] += 1
                obs_feat = dict(causal_store.get(code, {}).get(obs_d) or {})
                pre_mv = _calc_pre_confirm_move_pct(stocks_hfq[code], od, si, eff_len, conf_off)
                obs_feat["_pre_move_pct"] = pre_mv

                if h10_win:
                    if r_cat == "FILLED":
                        h10_win_res_status["RES_WIN" if res["net_return_pct"] > 0 else "RES_LOSS_OR_FLAT"] += 1
                    else:
                        h10_win_res_status[r_cat] += 1

                if r_cat != "FILLED":
                    continue

                tc = res.get("total_cost") or 0.0
                tf = res.get("total_fee")
                fee_pct = round(100.0 * tf / tc, 4) if (tf is not None and tc > 0) else None
                rec = {
                    "trade_uid": ev["trade_uid"],
                    "code": code,
                    "year": ev["year"],
                    "signal_date": sd,
                    "obs_date": obs_d,
                    "entry_date": res["entry_date"],
                    "actual_exit_date": res["actual_exit_date"],
                    "res_net_ret_pct": res["net_return_pct"],
                    "res_excess_985_pp": res["excess_000985_pp"],
                    "res_fee_pct": fee_pct,
                    "pre_move_pct": pre_mv,
                    "h10_filled": h10_ok,
                    "h10_net_ret_pct": ev.get("net_return_pct") if h10_ok else None,
                    "h10_excess_985_pp": ev.get("excess_000985_pp") if h10_ok else None,
                    "obs_feat": obs_feat,
                }
                filled_recs.append(rec)
                if h10_win:
                    h10_win_filled.append(rec)

            # 汇总全部残差样本、配对H10拆分及H10赢家拆解
            all_sum = _summarize_residual_slice(filled_recs, n_boot=n_boot, seed=20261131 + conf_off)
            if all_sum["year_excess"].get("p_two_sided") is not None:
                split_year_p_items.append((f"{cell_key}|ALL", all_sum["year_excess"]["p_two_sided"]))
            if all_sum["stock_excess"].get("p_two_sided") is not None:
                split_stock_p_items.append((f"{cell_key}|ALL", all_sum["stock_excess"]["p_two_sided"]))

            matched = [r for r in filled_recs if r["h10_filled"]]
            h10_w_pos = [r for r in h10_win_filled if r["res_net_ret_pct"] > 0]
            h10_w_neg = [r for r in h10_win_filled if r["res_net_ret_pct"] <= 0]

            # 预固定二元特征切分（检验确认特征能否预测确认后的剩余收益）
            splits_out: dict[str, Any] = {}
            for sp_id, sp_label, fld, thr, ge_flag in PRE_SPLITS:
                high_r, low_r = [], []
                for r in filled_recs:
                    v = r["obs_feat"].get(fld)
                    if v is None:
                        continue
                    cond = (v >= thr) if ge_flag else (v > thr)
                    (high_r if cond else low_r).append(r)
                hs = _summarize_residual_slice(high_r, n_boot=n_boot, seed=20261141 + conf_off)
                ls = _summarize_residual_slice(low_r, n_boot=n_boot, seed=20261151 + conf_off)
                if hs["year_excess"].get("p_two_sided") is not None:
                    split_year_p_items.append((f"{cell_key}|{sp_id}", hs["year_excess"]["p_two_sided"]))
                if hs["stock_excess"].get("p_two_sided") is not None:
                    split_stock_p_items.append((f"{cell_key}|{sp_id}", hs["stock_excess"]["p_two_sided"]))

                yr_diff = _fast_two_sample_cluster_diff(
                    [(r["year"], r["res_excess_985_pp"]) for r in high_r],
                    [(r["year"], r["res_excess_985_pp"]) for r in low_r],
                    n_boot=n_boot, seed=20261161 + conf_off,
                )
                st_diff = _fast_two_sample_cluster_diff(
                    [(r["code"], r["res_excess_985_pp"]) for r in high_r],
                    [(r["code"], r["res_excess_985_pp"]) for r in low_r],
                    n_boot=n_boot, seed=20261171 + conf_off,
                )
                if yr_diff.get("p_two_sided") is not None:
                    lift_year_p_items.append((f"{cell_key}|{sp_id}", yr_diff["p_two_sided"]))
                if st_diff.get("p_two_sided") is not None:
                    lift_stock_p_items.append((f"{cell_key}|{sp_id}", st_diff["p_two_sided"]))

                sp_diff_sub = {}
                for sp_k, (y0, y1) in PERIOD_BUCKETS.items():
                    hv = [r["res_excess_985_pp"] for r in high_r if y0 <= r["year"] <= y1]
                    lv = [r["res_excess_985_pp"] for r in low_r if y0 <= r["year"] <= y1]
                    sp_diff_sub[sp_k] = round(statistics.mean(hv) - statistics.mean(lv), 4) if (hv and lv) else None

                splits_out[sp_id] = {
                    "split_id": sp_id,
                    "label": sp_label,
                    "high_summary": hs,
                    "low_summary": ls,
                    "high_minus_low_excess": {
                        "mean_diff": yr_diff["mean_diff"],
                        "year_ci95": yr_diff["ci95"],
                        "year_p_two": yr_diff["p_two_sided"],
                        "stock_ci95": st_diff["ci95"],
                        "stock_p_two": st_diff["p_two_sided"],
                    },
                    "diff_excess_by_subperiod": sp_diff_sub,
                }

            # 按未来剩余盈亏（res_net_ret > 0 vs <= 0）比较确认日特征（严禁重叠）
            res_win = [r for r in filled_recs if r["res_net_ret_pct"] > 0]
            res_loss = [r for r in filled_recs if r["res_net_ret_pct"] <= 0]
            feat_div: dict[str, Any] = {}
            for fld in TEST_FIELDS:
                p_yr = [(r["year"], r["obs_feat"][fld]) for r in res_win if r["obs_feat"].get(fld) is not None]
                n_yr = [(r["year"], r["obs_feat"][fld]) for r in res_loss if r["obs_feat"].get(fld) is not None]
                p_st = [(r["code"], r["obs_feat"][fld]) for r in res_win if r["obs_feat"].get(fld) is not None]
                n_st = [(r["code"], r["obs_feat"][fld]) for r in res_loss if r["obs_feat"].get(fld) is not None]
                yd = _fast_two_sample_cluster_diff(p_yr, n_yr, n_boot=n_boot, seed=20261181 + conf_off)
                sd_b = _fast_two_sample_cluster_diff(p_st, n_st, n_boot=n_boot, seed=20261191 + conf_off)
                if yd.get("p_two_sided") is not None:
                    div_year_p_items.append((f"{cell_key}|{fld}", yd["p_two_sided"]))
                if sd_b.get("p_two_sided") is not None:
                    div_stock_p_items.append((f"{cell_key}|{fld}", sd_b["p_two_sided"]))
                feat_div[fld] = {
                    "win_mean": _mean([v for _, v in p_yr]),
                    "loss_mean": _mean([v for _, v in n_yr]),
                    "diff_mean": yd["mean_diff"],
                    "year_ci95": yd["ci95"],
                    "year_p_two": yd["p_two_sided"],
                    "stock_ci95": sd_b["ci95"],
                    "stock_p_two": sd_b["p_two_sided"],
                }

            cells[cell_key] = {
                "trigger": trig,
                "step_id": step_id,
                "confirm_offset_td": conf_off,
                "residual_horizon_td": rem_h,
                "description": step_desc,
                "total_triggers": len(evs),
                "status_breakdown": dict(status_cnt),
                "all_filled_summary": all_sum,
                "matched_h10_decomposition": {
                    "matched_n": len(matched),
                    "h10_win_rate_pct": _pct(sum(1 for r in matched if r["h10_net_ret_pct"] > 0), len(matched)),
                    "h10_mean_net_ret_pct": _mean([r["h10_net_ret_pct"] for r in matched]),
                    "h10_mean_excess_985_pp": _mean([r["h10_excess_985_pp"] for r in matched]),
                    "pre_confirm_hfq_ret_mean_pct": _mean([r["pre_move_pct"] for r in matched if r["pre_move_pct"] is not None]),
                    "res_win_rate_pct": _pct(sum(1 for r in matched if r["res_net_ret_pct"] > 0), len(matched)),
                    "res_mean_net_ret_pct": _mean([r["res_net_ret_pct"] for r in matched]),
                    "res_mean_excess_985_pp": _mean([r["res_excess_985_pp"] for r in matched]),
                },
                "h10_winners_residual_decomposition": {
                    "h10_win_total": sum(h10_win_res_status.values()),
                    "status_breakdown": dict(h10_win_res_status),
                    "res_still_win_n": len(h10_w_pos),
                    "res_still_win_pre_move_mean_pct": _mean([r["pre_move_pct"] for r in h10_w_pos if r["pre_move_pct"] is not None]),
                    "res_still_win_res_net_mean_pct": _mean([r["res_net_ret_pct"] for r in h10_w_pos]),
                    "res_loss_or_flat_n": len(h10_w_neg),
                    "res_loss_or_flat_pre_move_mean_pct": _mean([r["pre_move_pct"] for r in h10_w_neg if r["pre_move_pct"] is not None]),
                    "res_loss_or_flat_res_net_mean_pct": _mean([r["res_net_ret_pct"] for r in h10_w_neg]),
                },
                "feature_splits": splits_out,
                "res_win_vs_loss_feature_div": feat_div,
            }

    # 2. 对全部多重假设族施加 Benjamini-Hochberg FDR 校正
    q_split_yr = compute_bh_fdr(split_year_p_items)
    q_split_st = compute_bh_fdr(split_stock_p_items)
    q_lift_yr = compute_bh_fdr(lift_year_p_items)
    q_lift_st = compute_bh_fdr(lift_stock_p_items)
    q_div_yr = compute_bh_fdr(div_year_p_items)
    q_div_st = compute_bh_fdr(div_stock_p_items)

    for ckey, cell in cells.items():
        cell["all_filled_summary"]["year_excess"]["q_bh"] = q_split_yr.get(f"{ckey}|ALL")
        cell["all_filled_summary"]["stock_excess"]["q_bh"] = q_split_st.get(f"{ckey}|ALL")
        for sp_id, sp in cell["feature_splits"].items():
            sp["high_summary"]["year_excess"]["q_bh"] = q_split_yr.get(f"{ckey}|{sp_id}")
            sp["high_summary"]["stock_excess"]["q_bh"] = q_split_st.get(f"{ckey}|{sp_id}")
            sp["high_minus_low_excess"]["year_q_bh"] = q_lift_yr.get(f"{ckey}|{sp_id}")
            sp["high_minus_low_excess"]["stock_q_bh"] = q_lift_st.get(f"{ckey}|{sp_id}")
        for fld, fdiv in cell["res_win_vs_loss_feature_div"].items():
            fdiv["year_q_bh"] = q_div_yr.get(f"{ckey}|{fld}")
            fdiv["stock_q_bh"] = q_div_st.get(f"{ckey}|{fld}")

    verdict = _classify_confirmation_verdict(cells)
    return {
        "multiple_testing_method": "Benjamini-Hochberg FDR（分别按触发×确认窗口×条件/特征全族在年份簇与个股簇双侧p值上校正）",
        "hypotheses_counts": {
            "residual_excess_splits_family": len(split_year_p_items),
            "feature_lift_family": len(lift_year_p_items),
            "res_win_loss_feature_div_family": len(div_year_p_items),
        },
        "confirmation_verdict": verdict,
        "cells": cells,
    }


def apply_bh_fdr_to_process_tests(trigger_reports: dict[str, Any]) -> dict[str, Any]:
    """对表B原始过程对照检验（事前T-10..T 与 描述性T+1/T+3）补充 BH-FDR 多重校正 q 值。"""
    counts: dict[str, int] = {}
    for test_key in ("tests_exec_win_vs_loss", "tests_label_qual_vs_nonqual", "tests_acct_win_vs_loss"):
        for fam_name, offs in (("pre_and_T", ("-10", "-5", "-1", "0")), ("post_descriptive", ("1", "3"))):
            yr_ps: list[tuple[str, float]] = []
            st_ps: list[tuple[str, float]] = []
            for trig in TRIGGERS:
                dt = trigger_reports[trig][test_key]
                for off in offs:
                    for fld, rec in dt[off].items():
                        if not isinstance(rec, dict):
                            continue
                        hid = f"{trig}|{off}|{fld}"
                        if rec.get("year_p_two") is not None:
                            yr_ps.append((hid, rec["year_p_two"]))
                        if rec.get("stock_p_two") is not None:
                            st_ps.append((hid, rec["stock_p_two"]))
            qy = compute_bh_fdr(yr_ps)
            qs = compute_bh_fdr(st_ps)
            counts[f"{test_key}|{fam_name}"] = len(yr_ps)
            for trig in TRIGGERS:
                dt = trigger_reports[trig][test_key]
                for off in offs:
                    for fld, rec in dt[off].items():
                        if not isinstance(rec, dict):
                            continue
                        hid = f"{trig}|{off}|{fld}"
                        rec["year_q_bh"] = qy.get(hid)
                        rec["stock_q_bh"] = qs.get(hid)
    return counts


def build_residual_csv_rows(residual_res: dict[str, Any]) -> list[dict[str, Any]]:
    """生成表B确认后剩余收益诊断的可复算明细汇总表（CSV行）。"""
    rows: list[dict[str, Any]] = []
    for ckey, cell in sorted(residual_res["cells"].items()):
        m = cell["matched_h10_decomposition"]
        hw = cell["h10_winners_residual_decomposition"]
        entries: list[tuple[str, str, dict[str, Any], dict[str, Any] | None, dict[str, Any] | None]] = [
            ("ALL_FILLED", "全量确认后可成交样本", cell["all_filled_summary"], None, None),
        ]
        for sp_id, sp in cell["feature_splits"].items():
            entries.append((
                f"SPLIT:{sp_id}", sp["label"], sp["high_summary"],
                sp["high_minus_low_excess"], sp["diff_excess_by_subperiod"],
            ))
        for item_id, item_lbl, s, diff_info, diff_sub in entries:
            sp_sub = s.get("subperiods", {})
            rows.append({
                "cell_key": ckey,
                "trigger": cell["trigger"],
                "step_id": cell["step_id"],
                "confirm_offset_td": cell["confirm_offset_td"],
                "residual_horizon_td": cell["residual_horizon_td"],
                "slice_id": item_id,
                "slice_label": item_lbl,
                "total_triggers": cell["total_triggers"],
                "filled_n": s["n"],
                "limit_up_open_rejected_n": cell["status_breakdown"].get("REJECT_LIMIT_UP_OPEN", 0),
                "exec_unknown_n": cell["status_breakdown"].get("EXEC_UNKNOWN", 0),
                "matched_h10_n": m["matched_n"] if item_id == "ALL_FILLED" else None,
                "matched_h10_net_pct": m["h10_mean_net_ret_pct"] if item_id == "ALL_FILLED" else None,
                "matched_pre_move_pct": m["pre_confirm_hfq_ret_mean_pct"] if item_id == "ALL_FILLED" else None,
                "h10_win_res_still_win_n": hw["res_still_win_n"] if item_id == "ALL_FILLED" else None,
                "h10_win_res_loss_or_flat_n": hw["res_loss_or_flat_n"] if item_id == "ALL_FILLED" else None,
                "res_win_rate_pct": s["win_rate_pct"],
                "res_mean_net_ret_pct": s["mean_net_ret_pct"],
                "res_mean_excess_985_pp": s["mean_excess_985_pp"],
                "res_mean_fee_pct": s["mean_fee_pct"],
                "yr_ex_ci95_lo": (s["year_excess"].get("ci95") or [None, None])[0],
                "yr_ex_ci95_hi": (s["year_excess"].get("ci95") or [None, None])[1],
                "yr_ex_p_two": s["year_excess"].get("p_two_sided"),
                "yr_ex_q_bh": s["year_excess"].get("q_bh"),
                "st_ex_q_bh": s["stock_excess"].get("q_bh"),
                "lift_diff_ex_pp": (diff_info or {}).get("mean_diff"),
                "lift_yr_p_two": (diff_info or {}).get("year_p_two"),
                "lift_yr_q_bh": (diff_info or {}).get("year_q_bh"),
                "lift_st_q_bh": (diff_info or {}).get("stock_q_bh"),
                "ex_2010_2017_pp": (sp_sub.get("dev_2010_2017") or {}).get("mean_excess_985_pp"),
                "ex_2018_2021_pp": (sp_sub.get("stab_2018_2021") or {}).get("mean_excess_985_pp"),
                "ex_2022_2025_pp": (sp_sub.get("late_2022_2025") or {}).get("mean_excess_985_pp"),
                "ex_2026_pp": (sp_sub.get("diag_2026") or {}).get("mean_excess_985_pp"),
                "lift_2022_2025_pp": (diff_sub or {}).get("late_2022_2025"),
            })
    return rows

