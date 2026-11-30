"""计划03 贯通诊断（表B）：S8 三类季节金叉触发前后全过程对照与分化检验（纯因果前置特征）。"""

from __future__ import annotations

import random
import statistics
from collections import Counter, defaultdict
from datetime import date
from typing import Any

from seasonal_research.s1_yearly_paths import compute_forward_label
from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS
from seasonal_research.s6_episode_axis import load_sw_index
from seasonal_research.s7_power_quota_engine import group_power_subindustry, load_pit_subindustries, pit_subindustry_at
from seasonal_research.s8_joint_features import TRIGGERS, build_joint_features, macd
from seasonal_research.s10_pipeline_linking import is_data_unknown_exec, is_filled_trade

PRE_OFFSETS = (-10, -5, -1, 0)
POST_OFFSETS = (1, 3)
ALL_OFFSETS = (-10, -5, -1, 0, 1, 3)

PROC_FIELDS = (
    "dist_ma20_pct",
    "dif",
    "dea",
    "dif_minus_dea",
    "dif_pct",
    "dea_pct",
    "macd_hist_pct",
    "week_hist_pct",
    "volume_ratio",
    "rs5_pp",
    "rs1_pp",
    "ret5_pct",
    "breadth_pct",
    "breadth_chg5_pp",
    "sw_excess5_pp",
    "mkt_dist_ma20_pct",
    "mkt_ret5_pct",
)


def _mean(vals: list[float]) -> float | None:
    return round(statistics.mean(vals), 4) if vals else None


def _median(vals: list[float]) -> float | None:
    return round(statistics.median(vals), 4) if vals else None


def _pct(num: int, den: int) -> float | None:
    return round(100.0 * num / den, 2) if den > 0 else None


def build_causal_process_feature_store(
    universe: dict[str, Any],
    std_root: Any,
    pit_stems: list[str] | None = None,
) -> dict[str, Any]:
    """基于既有指标口径严格因果构建每日个股、板块与大盘特征序列（严禁使用未来信息）。"""
    base_feats = build_joint_features(universe)
    stocks = universe["stocks_hfq"]
    od = universe["open_dates"]
    oi = universe["open_idx"]
    bm985 = universe["benchmarks"]["000985"]

    # 1. 大盘（000985）与申万公用事业（801160）纯因果特征
    sw801160 = load_sw_index(std_root, "801160") if (std_root / "pack_A/index_daily/sw_l1/801160.json").exists() else {}
    mkt_map: dict[str, dict[str, Any]] = {}
    bm_closes: list[float] = []
    bm_dates: list[str] = []
    for d in od:
        b = bm985.get(d)
        if not b:
            continue
        c = float(b["close"])
        bm_closes.append(c)
        bm_dates.append(d)
        m20 = sum(bm_closes[-20:]) / 20.0 if len(bm_closes) >= 20 else None
        r5 = (c / bm_closes[-6] - 1.0) * 100.0 if len(bm_closes) >= 6 and bm_closes[-6] > 0 else None
        sw_ex5 = None
        if len(bm_dates) >= 6 and d in sw801160 and bm_dates[-6] in sw801160 and r5 is not None:
            sc0 = sw801160[bm_dates[-6]]["close"]
            if sc0 > 0:
                sw_ex5 = (sw801160[d]["close"] / sc0 - 1.0) * 100.0 - r5
        mkt_map[d] = {
            "mkt_dist_ma20_pct": ((c / m20 - 1.0) * 100.0) if m20 and m20 > 0 else None,
            "mkt_ret5_pct": r5,
            "mkt_bull": (c > m20) if m20 is not None else None,
            "sw_excess5_pp": sw_ex5,
        }

    # 2. 板块每日宽度与 5 日变化（严格按市场日期检索，复现 s8_joint_features）
    breadth_day: dict[str, float] = {}
    breadth_chg5_day: dict[str, float] = {}
    for s, fs in base_feats.items():
        for f in fs:
            d = f["date"]
            if f.get("breadth") is not None and d not in breadth_day:
                breadth_day[d] = f["breadth"] * 100.0
            if f.get("breadth_chg5") is not None and d not in breadth_chg5_day:
                breadth_chg5_day[d] = f["breadth_chg5"] * 100.0

    # 3. 逐股补齐 MACD DIF/DEA、已完成周线连续差值与 rs1（全用 <= i 数据）
    target_stems = sorted(pit_stems) if pit_stems is not None else sorted(base_feats.keys())
    by_stock_date: dict[str, dict[str, dict[str, Any]]] = {}
    for s in target_stems:
        if s not in base_feats or s not in stocks:
            continue
        st = stocks[s]
        ds, cs = st["dates"], st["close"]
        ms = macd(cs)
        weekly, wk_macd, wk, last_close = [], [], None, None
        s_map: dict[str, dict[str, Any]] = {}
        for i, (f, d, c) in enumerate(zip(base_feats[s], ds, cs)):
            key = date.fromisoformat(d).isocalendar()[:2]
            if wk is not None and key != wk:
                weekly.append(last_close)
                wk_macd = macd(weekly)
            wk, last_close_prev = key, last_close
            last_close = c
            w_dif, w_dea = wk_macd[-1] if len(wk_macd) >= 26 else (None, None)
            w_hist_pct = (
                ((w_dif - w_dea) / weekly[-1] * 100.0)
                if (w_dif is not None and w_dea is not None and weekly and weekly[-1] > 0)
                else None
            )
            dif, dea = ms[i]
            idx_cal = oi.get(d, -1)
            prev1 = od[idx_cal - 1] if idx_cal >= 1 else None
            pi1 = st["date_to_idx"].get(prev1) if prev1 else None
            rs1_pp = None
            if pi1 is not None and d in bm985 and prev1 in bm985 and st["close"][pi1] > 0 and bm985[prev1]["close"] > 0:
                r1 = c / st["close"][pi1] - 1.0
                bm1 = bm985[d]["close"] / bm985[prev1]["close"] - 1.0
                rs1_pp = (r1 - bm1) * 100.0

            mkt_d = mkt_map.get(d, {})
            s_map[d] = {
                "date": d,
                "dist_ma20_pct": f["dist_ma20"] * 100.0 if f.get("dist_ma20") is not None else None,
                "dif": dif,
                "dea": dea,
                "dif_minus_dea": dif - dea,
                "dif_pct": (dif / c * 100.0) if c > 0 else None,
                "dea_pct": (dea / c * 100.0) if c > 0 else None,
                "macd_hist_pct": ((dif - dea) / c * 100.0) if c > 0 else None,
                "dif_positive": f.get("dif_positive"),
                "week_up": f.get("week_up"),
                "week_hist_pct": w_hist_pct,
                "volume_ratio": f.get("volume_ratio"),
                "rs5_pp": f["rs5"] * 100.0 if f.get("rs5") is not None else None,
                "ret5_pct": f["ret5"] * 100.0 if f.get("ret5") is not None else None,
                "rs1_pp": rs1_pp,
                "breadth_pct": breadth_day.get(d),
                "breadth_chg5_pp": breadth_chg5_day.get(d),
                "sw_excess5_pp": mkt_d.get("sw_excess5_pp"),
                "mkt_dist_ma20_pct": mkt_d.get("mkt_dist_ma20_pct"),
                "mkt_ret5_pct": mkt_d.get("mkt_ret5_pct"),
                "mkt_bull": mkt_d.get("mkt_bull"),
            }
        by_stock_date[s] = s_map

    return {"by_stock_date": by_stock_date, "base_feats": base_feats}


def _snapshot_offsets_for_event(
    code: str,
    sig_date: str,
    by_stock_date: dict[str, dict[str, dict[str, Any]]],
    open_dates: list[str],
    open_idx: dict[str, int],
) -> tuple[dict[int, dict[str, Any] | None], dict[int, str | None]]:
    """按市场交易日历取 T-10/-5/-1/T（事前）及 T+1/+3（后续确认）特征快照，缺失不填零。"""
    si = open_idx.get(sig_date)
    s_map = by_stock_date.get(code, {})
    snaps: dict[int, dict[str, Any] | None] = {}
    dates_at: dict[int, str | None] = {}
    for off in ALL_OFFSETS:
        j = (si + off) if si is not None else None
        if j is None or j < 0 or j >= len(open_dates):
            dates_at[off] = None
            snaps[off] = None
            continue
        d_off = open_dates[j]
        dates_at[off] = d_off
        if off <= 0:
            assert d_off <= sig_date, f"事前偏移日期越界: {d_off} > {sig_date}"
            if off < 0:
                assert d_off < sig_date, f"负偏移未严格早于信号日: {d_off} >= {sig_date}"
        snaps[off] = s_map.get(d_off)
    return snaps, dates_at


def _summarize_bucket_process(items: list[dict[str, Any]]) -> dict[str, Any]:
    """汇总某结果桶在各时点（事前与确认窗分开）的特征水平、变化与缺失数。"""
    n = len(items)
    if n == 0:
        return {"n": 0, "offsets": {}, "deltas": {}}
    offsets_out: dict[str, Any] = {}
    for off in ALL_OFFSETS:
        ok_items = [it for it in items if it["snaps"].get(off) is not None]
        miss_n = n - len(ok_items)
        stats_map: dict[str, Any] = {
            "observable_n": len(ok_items),
            "unobservable_missing_bar_n": miss_n,
            "is_post_signal_confirmation": off > 0,
        }
        wk_vals = [it["snaps"][off]["week_up"] for it in ok_items if it["snaps"][off].get("week_up") is not None]
        stats_map["week_up_pct"] = _pct(sum(1 for v in wk_vals if v), len(wk_vals))
        stats_map["week_up_none_n"] = len(ok_items) - len(wk_vals)
        dif_pos = [it["snaps"][off]["dif_positive"] for it in ok_items if it["snaps"][off].get("dif_positive") is not None]
        stats_map["dif_positive_pct"] = _pct(sum(1 for v in dif_pos if v), len(dif_pos))
        mb = [it["snaps"][off]["mkt_bull"] for it in ok_items if it["snaps"][off].get("mkt_bull") is not None]
        stats_map["mkt_bull_pct"] = _pct(sum(1 for v in mb if v), len(mb))

        for fld in PROC_FIELDS:
            vals = [it["snaps"][off][fld] for it in ok_items if it["snaps"][off].get(fld) is not None]
            stats_map[fld] = {"mean": _mean(vals), "median": _median(vals), "n": len(vals)}
        offsets_out[str(off)] = stats_map

    deltas_out: dict[str, Any] = {}
    for label, a, b, post_flag in (
        ("pre_T_minus_T10", 0, -10, False),
        ("pre_T_minus_T5", 0, -5, False),
        ("pre_T_minus_T1", 0, -1, False),
        ("post_T1_minus_T", 1, 0, True),
        ("post_T3_minus_T", 3, 0, True),
    ):
        d_map: dict[str, Any] = {"is_post_signal_confirmation": post_flag}
        for fld in ("dist_ma20_pct", "macd_hist_pct", "dif_pct", "volume_ratio", "rs5_pp", "breadth_pct", "mkt_dist_ma20_pct"):
            diffs = []
            for it in items:
                sa, sb = it["snaps"].get(a), it["snaps"].get(b)
                if sa and sb and sa.get(fld) is not None and sb.get(fld) is not None:
                    diffs.append(sa[fld] - sb[fld])
            d_map[fld] = {"mean": _mean(diffs), "median": _median(diffs), "n": len(diffs)}
        deltas_out[label] = d_map
    return {"n": n, "offsets": offsets_out, "deltas": deltas_out}


def _fast_two_sample_cluster_diff(
    pos_items: list[tuple[Any, float]],
    neg_items: list[tuple[Any, float]],
    n_boot: int = 400,
    seed: int = 20261129,
) -> dict[str, Any]:
    """按年或股的并集整簇抽样比较两组均值差（预聚合簇和与计数，数值与逐元素等价且提速百倍）。"""
    if not pos_items or not neg_items:
        return {"mean_diff": None, "ci95": [None, None], "p_one_sided_gt0": None, "p_two_sided": None}
    pos_sum: dict[Any, float] = defaultdict(float)
    pos_cnt: dict[Any, int] = defaultdict(int)
    neg_sum: dict[Any, float] = defaultdict(float)
    neg_cnt: dict[Any, int] = defaultdict(int)
    for k, v in pos_items:
        pos_sum[k] += v
        pos_cnt[k] += 1
    for k, v in neg_items:
        neg_sum[k] += v
        neg_cnt[k] += 1
    keys = sorted(set(pos_cnt) | set(neg_cnt))
    diff_raw = round(sum(pos_sum.values()) / len(pos_items) - sum(neg_sum.values()) / len(neg_items), 4)
    if len(keys) < 4:
        return {"mean_diff": diff_raw, "ci95": [None, None], "p_one_sided_gt0": None, "p_two_sided": None}
    rng = random.Random(seed)
    boots = []
    k_len = len(keys)
    for _ in range(n_boot):
        sampled = rng.choices(keys, k=k_len)
        sp = sum(pos_sum.get(k, 0.0) for k in sampled)
        cp = sum(pos_cnt.get(k, 0) for k in sampled)
        sn = sum(neg_sum.get(k, 0.0) for k in sampled)
        cn = sum(neg_cnt.get(k, 0) for k in sampled)
        if cp > 0 and cn > 0:
            boots.append(sp / cp - sn / cn)
    if not boots:
        return {"mean_diff": diff_raw, "ci95": [None, None], "p_one_sided_gt0": None, "p_two_sided": None}
    boots.sort()
    lo = round(boots[int(0.025 * len(boots))], 4)
    hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
    p_pos = round(sum(1 for b in boots if b <= 0.0) / len(boots), 4)
    p_neg = sum(1 for b in boots if b >= 0.0) / len(boots)
    p_two = round(min(1.0, 2.0 * min(p_pos, p_neg)), 4)
    return {"mean_diff": diff_raw, "ci95": [lo, hi], "p_one_sided_gt0": p_pos, "p_two_sided": p_two}


def _divergence_tests(
    pos_items: list[dict[str, Any]],
    neg_items: list[dict[str, Any]],
    n_boot: int = 400,
) -> dict[str, Any]:
    """按年份簇与个股簇检验各时点（事前与确认窗）特征差异显著性与出现时机。"""
    key_fields = ("dist_ma20_pct", "dif_pct", "macd_hist_pct", "week_hist_pct", "volume_ratio", "rs5_pp", "breadth_pct", "breadth_chg5_pp", "mkt_dist_ma20_pct")
    out: dict[str, Any] = {}
    for off in ALL_OFFSETS:
        off_res: dict[str, Any] = {"is_post_signal_confirmation": off > 0}
        for fld in key_fields:
            p_yr = [(it["year"], it["snaps"][off][fld]) for it in pos_items if it["snaps"].get(off) and it["snaps"][off].get(fld) is not None]
            n_yr = [(it["year"], it["snaps"][off][fld]) for it in neg_items if it["snaps"].get(off) and it["snaps"][off].get(fld) is not None]
            p_st = [(it["code"], it["snaps"][off][fld]) for it in pos_items if it["snaps"].get(off) and it["snaps"][off].get(fld) is not None]
            n_st = [(it["code"], it["snaps"][off][fld]) for it in neg_items if it["snaps"].get(off) and it["snaps"][off].get(fld) is not None]
            yr_d = _fast_two_sample_cluster_diff(p_yr, n_yr, n_boot=n_boot, seed=20261129 + off)
            st_d = _fast_two_sample_cluster_diff(p_st, n_st, n_boot=n_boot, seed=20261140 + off)
            off_res[fld] = {
                "diff_mean": yr_d["mean_diff"],
                "year_ci95": yr_d["ci95"],
                "year_p_two": yr_d["p_two_sided"],
                "stock_ci95": st_d["ci95"],
                "stock_p_two": st_d["p_two_sided"],
            }
        out[str(off)] = off_res
    return out


def _stability_slices(items: list[dict[str, Any]]) -> dict[str, Any]:
    """按子期、年份、PIT子行业及阶段/周线/大盘场景拆解成功与失败的 T 日/T-5 日分化稳定性。"""
    def _pair_slice(sub: list[dict[str, Any]]) -> dict[str, Any]:
        win = [x for x in sub if x["exec_bucket"] == "NET_WIN"]
        loss = [x for x in sub if x["exec_bucket"] == "NET_LOSS"]
        qual = [x for x in sub if x["label_bucket"] == "LABEL_QUAL"]
        nonq = [x for x in sub if x["label_bucket"] == "LABEL_NONQUAL"]

        def _d(a, b, off, fld):
            va = [x["snaps"][off][fld] for x in a if x["snaps"].get(off) and x["snaps"][off].get(fld) is not None]
            vb = [x["snaps"][off][fld] for x in b if x["snaps"].get(off) and x["snaps"][off].get(fld) is not None]
            return round(statistics.mean(va) - statistics.mean(vb), 4) if (va and vb) else None

        return {
            "total_n": len(sub),
            "filled_n": len(win) + len(loss),
            "net_win_n": len(win),
            "net_loss_n": len(loss),
            "win_rate_filled_pct": _pct(len(win), len(win) + len(loss)),
            "label_qual_n": len(qual),
            "label_valid_n": len(qual) + len(nonq),
            "label_qual_rate_valid_pct": _pct(len(qual), len(qual) + len(nonq)),
            "win_minus_loss_T_dist_ma20": _d(win, loss, 0, "dist_ma20_pct"),
            "win_minus_loss_T_vol_ratio": _d(win, loss, 0, "volume_ratio"),
            "win_minus_loss_T_rs5": _d(win, loss, 0, "rs5_pp"),
            "win_minus_loss_T_dif_pct": _d(win, loss, 0, "dif_pct"),
            "win_minus_loss_T_breadth_chg5": _d(win, loss, 0, "breadth_chg5_pp"),
            "win_minus_loss_Tminus5_dist_ma20": _d(win, loss, -5, "dist_ma20_pct"),
            "win_minus_loss_Tplus3_dist_ma20": _d(win, loss, 3, "dist_ma20_pct"),
            "qual_minus_nonq_T_dist_ma20": _d(qual, nonq, 0, "dist_ma20_pct"),
        }

    by_subperiod = {
        k: _pair_slice([x for x in items if y0 <= x["year"] <= y1])
        for k, (y0, y1) in PERIOD_BUCKETS.items()
    }
    by_year = {
        str(yr): _pair_slice([x for x in items if x["year"] == yr])
        for yr in sorted({x["year"] for x in items})
    }
    by_subind = {
        grp: _pair_slice([x for x in items if x["subindustry_group"] == grp])
        for grp in sorted({x["subindustry_group"] for x in items})
    }
    by_scenario = {}
    for stg in ("BELOW_MA20", "ABOVE_NOT_EXTENDED", "EXTENDED_10PCT"):
        for wu in (True, False):
            sub = [x for x in items if x["stage"] == stg and x["week_up"] is wu]
            by_scenario[f"{stg}|week_up={wu}"] = _pair_slice(sub)
    for mb in (True, False):
        by_scenario[f"mkt_bull={mb}"] = _pair_slice([x for x in items if x["mkt_bull"] is mb])

    return {
        "by_subperiod": by_subperiod,
        "by_year": by_year,
        "by_pit_subindustry": by_subind,
        "by_scenario": by_scenario,
    }


def _summarize_no_signal_episodes(ep_list: list[dict[str, Any]], by_stock_date: dict[str, dict[str, dict[str, Any]]]) -> dict[str, Any]:
    """事后单独描述无信号波段的起点几何与当时状态，严禁与失败信号日混比。"""
    if not ep_list:
        return {"n": 0, "note": "EX_POST_ONSET_NO_SIGNAL_EPISODES"}
    durs = [e["band_duration_td"] for e in ep_list if e.get("band_duration_td") is not None]
    pks = [e["band_to_peak_td"] for e in ep_list if e.get("band_to_peak_td") is not None]
    rets = [e["band_ret_to_peak"] * 100.0 for e in ep_list if e.get("band_ret_to_peak") is not None]
    onset_feats = [by_stock_date.get(e["stock"], {}).get(e["onset_date"]) for e in ep_list]
    valid_of = [f for f in onset_feats if f is not None]
    return {
        "note": "EX_POST_ONSET_NO_SIGNAL_EPISODES（仅事后描述，严禁与信号日特征直接混比）",
        "episode_n": len(ep_list),
        "stock_n": len({e["stock"] for e in ep_list}),
        "year_n": len({e["year"] for e in ep_list}),
        "median_band_duration_td": _median(durs),
        "median_band_to_peak_td": _median(pks),
        "median_band_ret_to_peak_pct": _median(rets),
        "onset_observable_n": len(valid_of),
        "onset_dist_ma20_mean_pct": _mean([f["dist_ma20_pct"] for f in valid_of if f.get("dist_ma20_pct") is not None]),
        "onset_volume_ratio_mean": _mean([f["volume_ratio"] for f in valid_of if f.get("volume_ratio") is not None]),
        "onset_rs5_mean_pp": _mean([f["rs5_pp"] for f in valid_of if f.get("rs5_pp") is not None]),
        "onset_week_up_pct": _pct(sum(1 for f in valid_of if f.get("week_up") is True), sum(1 for f in valid_of if f.get("week_up") is not None)),
    }


def analyze_signal_process_comparisons(
    universe: dict[str, Any],
    std_root: Any,
    s8_season_events: list[dict[str, Any]],
    s8_ledgers: dict[str, dict[str, Any]],
    pit_episodes: list[dict[str, Any]],
    no_any_s8_ep_ids: list[str],
    no_macd_ep_ids: list[str],
    n_boot: int = 400,
) -> dict[str, Any]:
    """执行表B：三类金叉完整触发池（独立撮合+实际账户+双评价标准）的过程轨迹、分化与无信号波段分析。"""
    store = build_causal_process_feature_store(universe, std_root)
    by_sd = store["by_stock_date"]
    od, oi = universe["open_dates"], universe["open_idx"]
    bm985 = universe["benchmarks"]["000985"]
    pit_sub = load_pit_subindustries(std_root)

    # 索引各触发在 S8 季节基础账户（*|SEASON）中的接受状态
    acct_status_by_trig: dict[str, dict[str, str]] = {}
    for trig in TRIGGERS:
        led = s8_ledgers[f"{trig}|SEASON"]
        m: dict[str, str] = {}
        for t in led["accepted_trades"]:
            m[t["trade_uid"]] = "ACCEPTED"
        for t in led["rejected_account_list"]:
            m[t["trade_uid"]] = t.get("account_reject_reason", "REJECT_ACCOUNT")
        acct_status_by_trig[trig] = m

    enriched_by_trig: dict[str, list[dict[str, Any]]] = defaultdict(list)
    csv_summary_rows: list[dict[str, Any]] = []
    unobservable_t1_t3: dict[str, Any] = {}

    for ev in s8_season_events:
        trig = ev["trigger"]
        code = ev["code"]
        sd = ev["signal_date"]
        st = universe["stocks_hfq"][code]
        lbl = compute_forward_label(st, sd, 10, od, oi, bm985, 0.05, 0.02)
        if lbl["missing_quote_unknown"] or lbl["right_censored"]:
            lbl_bucket = "LABEL_UNKNOWN"
        elif lbl["qualifies"]:
            lbl_bucket = "LABEL_QUAL"
        else:
            lbl_bucket = "LABEL_NONQUAL"

        if is_filled_trade(ev):
            exec_bucket = "NET_WIN" if ev["net_return_pct"] > 0 else "NET_LOSS"
        elif is_data_unknown_exec(ev):
            exec_bucket = "EXEC_UNKNOWN"
        else:
            exec_bucket = "EXEC_RESTRICTED"

        snaps, _ = _snapshot_offsets_for_event(code, sd, by_sd, od, oi)
        _, pit_name = pit_subindustry_at(pit_sub, code, sd)
        f = ev["features"]
        enriched_by_trig[trig].append({
            "trade_uid": ev["trade_uid"],
            "code": code,
            "year": ev["year"],
            "signal_date": sd,
            "trigger": trig,
            "stage": f["stage"],
            "week_up": f.get("week_up"),
            "mkt_bull": snaps[0].get("mkt_bull") if snaps.get(0) else None,
            "subindustry_group": group_power_subindustry(pit_name),
            "exec_bucket": exec_bucket,
            "label_bucket": lbl_bucket,
            "account_status_season": acct_status_by_trig[trig].get(ev["trade_uid"], "REJECTED_EXEC"),
            "net_return_pct": ev.get("net_return_pct"),
            "excess_000985_pp": ev.get("excess_000985_pp"),
            "snaps": snaps,
        })

    trigger_reports: dict[str, Any] = {}
    for trig in TRIGGERS:
        items = enriched_by_trig[trig]
        groups = {
            "ALL_TRIGGERS": items,
            "EXEC_NET_WIN": [x for x in items if x["exec_bucket"] == "NET_WIN"],
            "EXEC_NET_LOSS": [x for x in items if x["exec_bucket"] == "NET_LOSS"],
            "EXEC_UNKNOWN": [x for x in items if x["exec_bucket"] == "EXEC_UNKNOWN"],
            "EXEC_RESTRICTED": [x for x in items if x["exec_bucket"] == "EXEC_RESTRICTED"],
            "LABEL_QUAL": [x for x in items if x["label_bucket"] == "LABEL_QUAL"],
            "LABEL_NONQUAL": [x for x in items if x["label_bucket"] == "LABEL_NONQUAL"],
            "LABEL_UNKNOWN": [x for x in items if x["label_bucket"] == "LABEL_UNKNOWN"],
            "ACCT_SEASON_ACCEPTED_ALL": [x for x in items if x["account_status_season"] == "ACCEPTED"],
            "ACCT_SEASON_ACCEPTED_WIN": [x for x in items if x["account_status_season"] == "ACCEPTED" and x["exec_bucket"] == "NET_WIN"],
            "ACCT_SEASON_ACCEPTED_LOSS": [x for x in items if x["account_status_season"] == "ACCEPTED" and x["exec_bucket"] == "NET_LOSS"],
            "ACCT_SEASON_REJECTED": [x for x in items if x["account_status_season"] not in ("ACCEPTED", "REJECTED_EXEC")],
        }
        group_summaries = {gk: _summarize_bucket_process(gv) for gk, gv in groups.items()}

        # 单列 T+1 与 T+3 无法继续观察样本的 H10 结果
        u_t1 = [x for x in items if x["snaps"].get(1) is None]
        u_t3 = [x for x in items if x["snaps"].get(3) is None]
        unobservable_t1_t3[trig] = {
            "T_plus_1_unobservable_n": len(u_t1),
            "T_plus_1_exec_breakdown": dict(Counter(x["exec_bucket"] for x in u_t1)),
            "T_plus_1_label_breakdown": dict(Counter(x["label_bucket"] for x in u_t1)),
            "T_plus_3_unobservable_n": len(u_t3),
            "T_plus_3_exec_breakdown": dict(Counter(x["exec_bucket"] for x in u_t3)),
            "T_plus_3_label_breakdown": dict(Counter(x["label_bucket"] for x in u_t3)),
        }

        cross_tab = Counter((x["exec_bucket"], x["label_bucket"]) for x in items)
        trigger_reports[trig] = {
            "total_triggers": len(items),
            "exec_vs_label_crosstab": {f"{k[0]}|{k[1]}": v for k, v in sorted(cross_tab.items())},
            "groups": group_summaries,
            "tests_exec_win_vs_loss": _divergence_tests(groups["EXEC_NET_WIN"], groups["EXEC_NET_LOSS"], n_boot=n_boot),
            "tests_label_qual_vs_nonqual": _divergence_tests(groups["LABEL_QUAL"], groups["LABEL_NONQUAL"], n_boot=n_boot),
            "tests_acct_win_vs_loss": _divergence_tests(groups["ACCT_SEASON_ACCEPTED_WIN"], groups["ACCT_SEASON_ACCEPTED_LOSS"], n_boot=n_boot),
            "stability": _stability_slices(items),
        }

        for gk, gs in group_summaries.items():
            for off in ALL_OFFSETS:
                os_rec = gs["offsets"].get(str(off), {})
                if not os_rec:
                    continue
                row_csv = {
                    "trigger": trig,
                    "group": gk,
                    "offset": off,
                    "is_post_signal_confirmation": off > 0,
                    "group_n": gs["n"],
                    "observable_n": os_rec.get("observable_n", 0),
                    "unobservable_missing_bar_n": os_rec.get("unobservable_missing_bar_n", 0),
                    "week_up_pct": os_rec.get("week_up_pct"),
                    "week_up_none_n": os_rec.get("week_up_none_n"),
                    "dif_positive_pct": os_rec.get("dif_positive_pct"),
                    "mkt_bull_pct": os_rec.get("mkt_bull_pct"),
                }
                for fld in PROC_FIELDS:
                    row_csv[f"{fld}_mean"] = (os_rec.get(fld) or {}).get("mean")
                    row_csv[f"{fld}_median"] = (os_rec.get(fld) or {}).get("median")
                csv_summary_rows.append(row_csv)

    ep_map = {e["episode_id"]: e for e in pit_episodes}
    no_any_eps = [ep_map[eid] for eid in no_any_s8_ep_ids if eid in ep_map]
    no_macd_eps = [ep_map[eid] for eid in no_macd_ep_ids if eid in ep_map]

    return {
        "trigger_reports": trigger_reports,
        "unobservable_post_samples": unobservable_t1_t3,
        "no_signal_episodes_ex_post": {
            "no_any_s8_trigger": _summarize_no_signal_episodes(no_any_eps, by_sd),
            "no_macd_trigger": _summarize_no_signal_episodes(no_macd_eps, by_sd),
        },
        "no_signal_episode_rows": [
            {
                "scope": "NO_ANY_S8_TRIGGER",
                "episode_id": e["episode_id"],
                "stock": e["stock"],
                "year": e["year"],
                "onset_date": e["onset_date"],
                "band_start_date": e["band_start_date"],
                "band_peak_date": e["band_peak_date"],
                "band_end_date": e["band_end_date"],
                "band_duration_td": e["band_duration_td"],
                "band_to_peak_td": e["band_to_peak_td"],
                "band_ret_to_peak": e["band_ret_to_peak"],
                "onset_dist_ma20_pct": (by_sd.get(e["stock"], {}).get(e["onset_date"]) or {}).get("dist_ma20_pct"),
                "onset_volume_ratio": (by_sd.get(e["stock"], {}).get(e["onset_date"]) or {}).get("volume_ratio"),
                "onset_rs5_pp": (by_sd.get(e["stock"], {}).get(e["onset_date"]) or {}).get("rs5_pp"),
                "onset_week_up": (by_sd.get(e["stock"], {}).get(e["onset_date"]) or {}).get("week_up"),
            }
            for e in no_any_eps
        ],
        "table_b_csv_rows": csv_summary_rows,
        "causal_store": by_sd,
    }
