"""S2 受限事前条件排查模块（v3 返修版：纯因果正式选样与未来标签彻底解耦 + G01 严格匹配 stock_state）。"""

import math
from collections import defaultdict

from seasonal_research.s1_yearly_paths import compute_forward_label, get_window_dates_for_year
from seasonal_research.s2_stats_and_prefix import (
    estimate_cluster_stats as _estimate_cluster_stats,
    run_prefix_invariance_suite,
    year_cluster_bootstrap_ci as _year_cluster_bootstrap_ci,
)

FROZEN_TEMPLATES = [
    {
        "template_id": "T1A_VolBreak20",
        "family": "F1_量价初启",
        "formula": "close[t] > max(close[t-20..t-1]) 且 volume[t] >= 1.5*mean(vol[t-20..t-1]) 且 0 < ret_1d[t] < 8%",
        "warmup_days": 21,
    },
    {
        "template_id": "T1B_MA20TurnVol",
        "family": "F1_量价初启",
        "formula": "close[t] > ma20[t] 且 close[t-1] <= ma20[t-1] 且 ma20[t] >= ma20[t-5] 且 volume[t] >= 1.3*mean(vol[t-20..t-1])",
        "warmup_days": 25,
    },
    {
        "template_id": "T2A_RS5Lead",
        "family": "F2_相对强弱与板块共振",
        "formula": "rs_5d_vs_bench[t] >= +3.0% 且 close[t] > ma20[t] 且 ret_5d[t] < 12.0%",
        "warmup_days": 21,
    },
    {
        "template_id": "T2B_BreadthTurn",
        "family": "F2_相对强弱与板块共振",
        "formula": "同组站上MA20宽度 breadth[t] >= 50% 且 5日宽度增量 >= +8pp，且个股 close[t] > ma20[t] 且 rs_5d[t] > 0",
        "warmup_days": 25,
    },
    {
        "template_id": "T3A_SqueezeBreak",
        "family": "F3_低波蓄势转强",
        "formula": "vol_20d[t-1] <= 自身过去120日波动率40%分位 且 ret_1d[t] >= +2.0% 且 volume[t] >= 1.3*mean(vol[t-20..t-1])",
        "warmup_days": 141,
    },
    {
        "template_id": "T3B_PullbackHoldMA20",
        "family": "F3_低波蓄势转强",
        "formula": "过去10日最高收盘曾高于MA20>=3%，昨日收盘回踩MA20±2%内，当日 ret_1d[t] >= +1.5% 且 close[t] > ma20[t]",
        "warmup_days": 30,
    },
]


def compute_bench_regime_map(bench_series, open_dates):
    """严格仅用 <= t 基准收盘价计算每日市场短周期状态（close > MA20 记 bull_short，否则 bear_short）。"""
    regime = {}
    closes_hist = []
    for d in open_dates:
        bar = bench_series.get(d)
        if not bar:
            continue
        c = bar["close"]
        closes_hist.append(c)
        if len(closes_hist) >= 20:
            ma20 = sum(closes_hist[-20:]) / 20.0
            regime[d] = "bull_short" if c > ma20 else "bear_short"
        else:
            regime[d] = None
    return regime


def compute_causal_stock_features(stock_obj, bench_series):
    """严格仅用 <= t 数据计算单只股票每日事前量价特征与基准相对强弱。"""
    dates = stock_obj["dates"]
    closes = stock_obj["close"]
    vols = stock_obj["volume"]
    n = len(dates)

    ma20 = [None] * n
    vol20_avg = [None] * n
    ret1 = [None] * n
    ret5 = [None] * n
    rs5 = [None] * n
    std20 = [None] * n
    pct40_std120 = [None] * n
    max_close_prev20 = [None] * n
    max_above_ma20_prev10 = [None] * n

    c_sum = 0.0
    v_sum = 0.0
    r1_hist = []

    for i in range(n):
        c = closes[i]
        v = vols[i]
        c_sum += c
        v_sum += v
        if i >= 20:
            c_sum -= closes[i - 20]
            v_sum -= vols[i - 20]
        if i >= 19:
            ma20[i] = c_sum / 20.0
        if i >= 20:
            vol20_avg[i] = (v_sum - v + vols[i - 20]) / 20.0
            max_close_prev20[i] = max(closes[i - 20:i])

        if i >= 1 and closes[i - 1] > 0:
            r = (c - closes[i - 1]) / closes[i - 1]
            ret1[i] = r
            r1_hist.append(r)
        else:
            r1_hist.append(None)

        if i >= 5 and closes[i - 5] > 0:
            r5 = (c - closes[i - 5]) / closes[i - 5]
            ret5[i] = r5
            b_now = bench_series.get(dates[i])
            b_prev = bench_series.get(dates[i - 5])
            if b_now and b_prev and b_prev["close"] > 0:
                rs5[i] = r5 - (b_now["close"] - b_prev["close"]) / b_prev["close"]

        if i >= 20:
            win_r = [x for x in r1_hist[i - 19:i + 1] if x is not None]
            if len(win_r) >= 15:
                mean_r = sum(win_r) / len(win_r)
                var_r = sum((x - mean_r) ** 2 for x in win_r) / len(win_r)
                std20[i] = math.sqrt(var_r)

        if i >= 140 and std20[i - 1] is not None:
            hist_s = sorted(x for x in std20[i - 120:i] if x is not None)
            if len(hist_s) >= 60:
                pct40_std120[i] = hist_s[int(0.4 * (len(hist_s) - 1))]

        if i >= 29:
            mx = None
            for k in range(i - 10, i):
                if ma20[k] and ma20[k] > 0:
                    dist = (closes[k] - ma20[k]) / ma20[k]
                    if mx is None or dist > mx:
                        mx = dist
            max_above_ma20_prev10[i] = mx

    return {
        "ma20": ma20,
        "vol20_avg": vol20_avg,
        "ret1": ret1,
        "ret5": ret5,
        "rs5": rs5,
        "std20": std20,
        "pct40_std120": pct40_std120,
        "max_close_prev20": max_close_prev20,
        "max_above_ma20_prev10": max_above_ma20_prev10,
    }


def compute_group_breadth(group_stems, stocks, feat_map, open_dates):
    """按交易日严格基于当日 <= t 的收盘价>MA20 比例计算组内宽度（带 current_snapshot 偏差说明）。"""
    date_above = defaultdict(int)
    date_total = defaultdict(int)
    for stem in group_stems:
        st = stocks[stem]
        ft = feat_map[stem]
        for i, d in enumerate(st["dates"]):
            m20 = ft["ma20"][i]
            if m20 is not None:
                date_total[d] += 1
                if st["close"][i] > m20:
                    date_above[d] += 1
    breadth = {}
    breadth_chg5 = {}
    prev_vals = []
    for d in open_dates:
        tot = date_total.get(d, 0)
        b = (date_above[d] / tot) if tot >= 5 else None
        breadth[d] = b
        if b is not None and len(prev_vals) >= 5 and prev_vals[-5] is not None:
            breadth_chg5[d] = b - prev_vals[-5]
        else:
            breadth_chg5[d] = None
        prev_vals.append(b)
    return breadth, breadth_chg5


def evaluate_templates_at_idx(st, ft, i, d, breadth, breadth_chg5):
    """在单只股票的第 i 日（严格仅用 <= i 信息）判定 6 个冻结模板是否触发。"""
    c = st["close"][i]
    v = st["volume"][i]
    m20 = ft["ma20"][i]
    v20 = ft["vol20_avg"][i]
    r1 = ft["ret1"][i]
    r5 = ft["ret5"][i]
    rs5 = ft["rs5"][i]

    hits = {}
    mc20 = ft["max_close_prev20"][i]
    hits["T1A_VolBreak20"] = bool(
        mc20 is not None and v20 and v20 > 0 and r1 is not None
        and c > mc20 and v >= 1.5 * v20 and 0.0 < r1 < 0.08
    )
    m20_prev = ft["ma20"][i - 1] if i >= 1 else None
    m20_5 = ft["ma20"][i - 5] if i >= 5 else None
    hits["T1B_MA20TurnVol"] = bool(
        m20 is not None and m20_prev is not None and m20_5 is not None and v20 and v20 > 0
        and c > m20 and st["close"][i - 1] <= m20_prev and m20 >= m20_5 and v >= 1.3 * v20
    )
    hits["T2A_RS5Lead"] = bool(
        rs5 is not None and r5 is not None and m20 is not None
        and rs5 >= 0.03 and c > m20 and r5 < 0.12
    )
    br = breadth.get(d)
    br5 = breadth_chg5.get(d)
    hits["T2B_BreadthTurn"] = bool(
        br is not None and br5 is not None and m20 is not None and rs5 is not None
        and br >= 0.50 and br5 >= 0.08 and c > m20 and rs5 > 0.0
    )
    s_prev = ft["std20"][i - 1] if i >= 1 else None
    p40 = ft["pct40_std120"][i]
    hits["T3A_SqueezeBreak"] = bool(
        s_prev is not None and p40 is not None and r1 is not None and v20 and v20 > 0
        and s_prev <= p40 and r1 >= 0.02 and v >= 1.3 * v20
    )
    mx10 = ft["max_above_ma20_prev10"][i]
    c_prev = st["close"][i - 1] if i >= 1 else None
    hits["T3B_PullbackHoldMA20"] = bool(
        mx10 is not None and m20 is not None and m20_prev and m20_prev > 0
        and c_prev is not None and r1 is not None
        and mx10 >= 0.03
        and -0.02 <= (c_prev - m20_prev) / m20_prev <= 0.02
        and r1 >= 0.015 and c > m20
    )
    return hits


def select_causal_triggers_for_direction(
    win_spec,
    stock_stems,
    stocks,
    feat_map,
    open_dates,
    holiday_anchors,
    bench_regime,
    start_date="2010-01-01",
    end_date="2026-11-26",
):
    """正式纯因果选样函数（严禁接触任何未来标签）：先固定全部首次触发记录，后续再附加未来标签。"""
    breadth, breadth_chg5 = compute_group_breadth(stock_stems, stocks, feat_map, open_dates)

    season_date_to_yr = {}
    for yr in range(2010, 2027):
        for d in get_window_dates_for_year(win_spec, yr, open_dates, holiday_anchors):
            season_date_to_yr[d] = yr

    g11_selected = {t["template_id"]: [] for t in FROZEN_TEMPLATES}
    g01_selected = {t["template_id"]: [] for t in FROZEN_TEMPLATES}

    for stem in stock_stems:
        st = stocks[stem]
        ft = feat_map[stem]
        dates = st["dates"]
        used_season_yr = {t["template_id"]: set() for t in FROZEN_TEMPLATES}
        used_nonseason_yr = {t["template_id"]: set() for t in FROZEN_TEMPLATES}

        for i, d in enumerate(dates):
            if d < start_date or d > end_date:
                continue
            yr = int(d[:4])
            mkt_reg = bench_regime.get(d)
            m20 = ft["ma20"][i]
            v20 = ft["vol20_avg"][i]
            if mkt_reg is None or m20 is None or m20 <= 0 or v20 is None or v20 <= 0 or ft["rs5"][i] is None:
                continue

            in_season = d in season_date_to_yr
            s_yr = season_date_to_yr.get(d, yr)
            st_state = "above_ma20" if st["close"][i] > m20 else "below_ma20"
            f_snap = {
                "dist_ma20": (st["close"][i] - m20) / m20,
                "vol_ratio": st["volume"][i] / v20,
                "rs5": ft["rs5"][i],
                "std20": ft["std20"][i],
                "breadth": breadth.get(d),
            }

            hits = evaluate_templates_at_idx(st, ft, i, d, breadth, breadth_chg5)
            for tid, fired in hits.items():
                if not fired:
                    continue
                rec = {
                    "stock": stem,
                    "date": d,
                    "year": s_yr if in_season else yr,
                    "mkt_regime": mkt_reg,
                    "stock_state": st_state,
                    "feat": f_snap,
                }
                if in_season:
                    if s_yr not in used_season_yr[tid]:
                        used_season_yr[tid].add(s_yr)
                        g11_selected[tid].append(rec)
                else:
                    if yr not in used_nonseason_yr[tid]:
                        used_nonseason_yr[tid].add(yr)
                        g01_selected[tid].append(rec)

    return {
        "breadth": breadth,
        "breadth_chg5": breadth_chg5,
        "season_date_to_yr": season_date_to_yr,
        "g11_selected": g11_selected,
        "g01_selected": g01_selected,
    }


def _avg_feat(items, key):
    vals = [x[key] for x in items if x.get(key) is not None]
    return round(sum(vals) / len(vals), 4) if vals else None


def _summarize_feat_bucket(items):
    return {
        "count": len(items),
        "mean_dist_ma20": _avg_feat(items, "dist_ma20"),
        "mean_vol_ratio": _avg_feat(items, "vol_ratio"),
        "mean_rs5": _avg_feat(items, "rs5"),
        "mean_std20": _avg_feat(items, "std20"),
        "mean_breadth": _avg_feat(items, "breadth"),
    }


def _summarize_simple(recs):
    if not recs:
        return {"rawN": 0, "hitN": 0, "hit_rate": None, "mean_ret_10d": None, "mean_excess_10d": None}
    hits = sum(1 for r in recs if r["qualifies"])
    return {
        "rawN": len(recs),
        "hitN": hits,
        "hit_rate": round(hits / len(recs), 4),
        "mean_ret_10d": round(sum(r["ret"] for r in recs) / len(recs), 4),
        "mean_excess_10d": round(sum(r["excess"] for r in recs) / len(recs), 4),
    }


def pair_g11_with_controls(g11_valid, g01_valid, g10_pool, g00_pool):
    """严格按 (stock, year, mkt_regime, stock_state) 四元键执行 G10/G00/G01 共同样本配对，绝不降级跨状态匹配。"""
    g01_by_key = defaultdict(list)
    for r in g01_valid:
        k = (r["stock"], r["year"], r["mkt_regime"], r["stock_state"])
        g01_by_key[k].append(r)

    paired_g10, unmatched_g10 = [], 0
    paired_g00, unmatched_g00 = [], 0
    paired_g01, unmatched_g01 = [], 0
    g01_match_details = []

    for r in g11_valid:
        k_full = (r["stock"], r["year"], r["mkt_regime"], r["stock_state"])

        c_g10 = g10_pool.get(k_full)
        if c_g10 and len(c_g10) >= 2:
            ctrl_ex = (sum(c_g10) - r["excess"]) / (len(c_g10) - 1)
            paired_g10.append({"stock": r["stock"], "year": r["year"], "diff_ex": r["excess"] - ctrl_ex})
        else:
            unmatched_g10 += 1

        c_g00 = g00_pool.get(k_full)
        if c_g00:
            ctrl_ex = sum(c_g00) / len(c_g00)
            paired_g00.append({"stock": r["stock"], "year": r["year"], "diff_ex": r["excess"] - ctrl_ex})
        else:
            unmatched_g00 += 1

        c_g01 = g01_by_key.get(k_full)
        if c_g01:
            ctrl_ex = sum(x["excess"] for x in c_g01) / len(c_g01)
            paired_g01.append({"stock": r["stock"], "year": r["year"], "diff_ex": r["excess"] - ctrl_ex})
            g01_match_details.append({
                "stock": r["stock"], "year": r["year"], "g11_date": r["date"],
                "g11_state": r["stock_state"], "g01_dates": [x["date"] for x in c_g01],
                "g01_states": [x["stock_state"] for x in c_g01],
            })
        else:
            unmatched_g01 += 1

    return {
        "paired_g10": paired_g10, "unmatched_g10": unmatched_g10,
        "paired_g00": paired_g00, "unmatched_g00": unmatched_g00,
        "paired_g01": paired_g01, "unmatched_g01": unmatched_g01,
        "g01_match_details": g01_match_details,
    }


def run_s2_audit_for_direction(
    win_id,
    win_spec,
    stock_stems,
    stocks,
    feat_map,
    open_dates,
    open_idx,
    holiday_anchors,
    bench_series,
    bench_regime,
    s1_cluster_first_onsets,
    s1_cluster_member_days,
    horizon=10,
):
    """执行 v3 S2 核验：先纯因果选样锁定全部首次触发，再独立附加市场日历标签与四元严格配对。"""
    # 第一步：纯因果正式选样（不读任何未来标签，未来缺报价绝不释放首次触发名额）
    sel = select_causal_triggers_for_direction(
        win_spec, stock_stems, stocks, feat_map, open_dates, holiday_anchors, bench_regime
    )
    breadth = sel["breadth"]
    season_date_to_yr = sel["season_date_to_yr"]

    # 第二步：构建普通日对照池与无偏事前对比桶（仅统计未来标签有效的日，不影响任何触发选样）
    cluster_first_feats, non_cluster_season_feats = [], []
    equal_surge_success_feats, equal_surge_fail_feats = [], []
    g10_pool, g00_pool = defaultdict(list), defaultdict(list)
    missing_quote_pool_skipped = 0

    for stem in stock_stems:
        st = stocks[stem]
        ft = feat_map[stem]
        for i, d in enumerate(st["dates"]):
            if d < "2010-01-01" or d > "2026-11-26":
                continue
            mkt_reg = bench_regime.get(d)
            m20, v20 = ft["ma20"][i], ft["vol20_avg"][i]
            if mkt_reg is None or m20 is None or m20 <= 0 or v20 is None or v20 <= 0 or ft["rs5"][i] is None:
                continue
            lbl = compute_forward_label(st, d, horizon, open_dates, open_idx, bench_series, 0.05, 0.02)
            if lbl["right_censored"]:
                continue
            if lbl["missing_quote_unknown"]:
                missing_quote_pool_skipped += 1
                continue
            in_season = d in season_date_to_yr
            s_yr = season_date_to_yr.get(d, int(d[:4]))
            st_state = "above_ma20" if st["close"][i] > m20 else "below_ma20"
            f_snap = {
                "dist_ma20": (st["close"][i] - m20) / m20,
                "vol_ratio": st["volume"][i] / v20,
                "rs5": ft["rs5"][i],
                "std20": ft["std20"][i],
                "breadth": breadth.get(d),
            }
            if in_season:
                g10_pool[(stem, s_yr, mkt_reg, st_state)].append(lbl["excess"])
                if (stem, d) in s1_cluster_first_onsets:
                    cluster_first_feats.append(f_snap)
                elif (stem, d) not in s1_cluster_member_days:
                    non_cluster_season_feats.append(f_snap)
                if ft["ret1"][i] is not None and ft["ret1"][i] >= 0.03:
                    if lbl["qualifies"]:
                        equal_surge_success_feats.append(f_snap)
                    elif lbl["ret"] <= -0.02:
                        equal_surge_fail_feats.append(f_snap)
            else:
                g00_pool[(stem, int(d[:4]), mkt_reg, st_state)].append(lbl["excess"])

    # 第三步：对已锁定的首次触发记录附加未来标签；缺失/删失仅记为未知，不替补后续日期
    template_results = []
    for t in FROZEN_TEMPLATES:
        tid = t["template_id"]
        g11_valid, g11_unknown, g11_censored = [], 0, 0
        for rec in sel["g11_selected"][tid]:
            lbl = compute_forward_label(stocks[rec["stock"]], rec["date"], horizon, open_dates, open_idx, bench_series, 0.05, 0.02)
            if lbl["right_censored"]:
                g11_censored += 1
            elif lbl["missing_quote_unknown"]:
                g11_unknown += 1
            else:
                g11_valid.append({**rec, "ret": lbl["ret"], "excess": lbl["excess"], "qualifies": lbl["qualifies"]})

        g01_valid, g01_unknown, g01_censored = [], 0, 0
        for rec in sel["g01_selected"][tid]:
            lbl = compute_forward_label(stocks[rec["stock"]], rec["date"], horizon, open_dates, open_idx, bench_series, 0.05, 0.02)
            if lbl["right_censored"]:
                g01_censored += 1
            elif lbl["missing_quote_unknown"]:
                g01_unknown += 1
            else:
                g01_valid.append({**rec, "ret": lbl["ret"], "excess": lbl["excess"], "qualifies": lbl["qualifies"]})

        pm = pair_g11_with_controls(g11_valid, g01_valid, g10_pool, g00_pool)
        c_stats = _estimate_cluster_stats(g11_valid, "excess")
        g11_simple = _summarize_simple(g11_valid)
        boot_g10 = _year_cluster_bootstrap_ci(pm["paired_g10"], "diff_ex")
        boot_g01 = _year_cluster_bootstrap_ci(pm["paired_g01"], "diff_ex")
        boot_g00 = _year_cluster_bootstrap_ci(pm["paired_g00"], "diff_ex")

        splits = {
            "dev_2010_2017": _summarize_simple([r for r in g11_valid if 2010 <= r["year"] <= 2017]),
            "stability_2018_2021": _summarize_simple([r for r in g11_valid if 2018 <= r["year"] <= 2021]),
            "late_2022_2025": _summarize_simple([r for r in g11_valid if 2022 <= r["year"] <= 2025]),
            "contacted_2026": _summarize_simple([r for r in g11_valid if r["year"] == 2026]),
        }

        ci10_ok = boot_g10["ci95_low_pp"] is not None and boot_g10["ci95_low_pp"] > 0
        ci01_ok = boot_g01["ci95_low_pp"] is not None and boot_g01["ci95_low_pp"] > 0
        loyo_ok = boot_g10["loyo_all_pos"] and boot_g01["loyo_all_pos"]
        all3_ok = all(
            splits[s]["mean_excess_10d"] is not None and splits[s]["mean_excess_10d"] > 0
            for s in ["dev_2010_2017", "stability_2018_2021", "late_2022_2025"]
        )
        if ci10_ok and ci01_ok and loyo_ok and all3_ok:
            grade = "ROBUST_PAIRED_PRICE_CANDIDATE"
        elif (boot_g10["mean_diff_pp"] or -99) > 0 and (boot_g01["mean_diff_pp"] or -99) > 0 and all3_ok:
            grade = "WEAK_EXPLORATORY_CI_CROSSES_ZERO"
        else:
            grade = "NO_PAIRED_INCREMENT"

        template_results.append({
            "template_id": tid,
            "family": t["family"],
            "formula": t["formula"],
            "label_nature": "DESCRIPTIVE_PRICE_LAYER_ONLY",
            "G11_selected_total": len(sel["g11_selected"][tid]),
            "G11_label_missing_quote_unknown": g11_unknown,
            "G11_label_right_censored": g11_censored,
            "G01_selected_total": len(sel["g01_selected"][tid]),
            "G01_label_missing_quote_unknown": g01_unknown,
            "G11_summary": g11_simple,
            "cluster_sample_stats": c_stats,
            "paired_vs_G10_same_stock_year_regime_state": {**boot_g10, "unmatched_count": pm["unmatched_g10"]},
            "paired_vs_G01_same_stock_year_regime_state": {**boot_g01, "unmatched_count": pm["unmatched_g01"]},
            "paired_vs_G00_same_stock_year_regime_state": {**boot_g00, "unmatched_count": pm["unmatched_g00"]},
            "within_template_success_vs_fail_precond": {
                "success": _summarize_feat_bucket([r["feat"] for r in g11_valid if r["qualifies"]]),
                "fail": _summarize_feat_bucket([r["feat"] for r in g11_valid if not r["qualifies"]]),
            },
            "period_splits_G11": splits,
            "evidence_grade": grade,
        })

    return {
        "window_id": win_id,
        "window_name": win_spec["name"],
        "missing_quote_unknown_pool_skipped": missing_quote_pool_skipped,
        "unbiased_precondition_comparison": {
            "cluster_first_onset_only": _summarize_feat_bucket(cluster_first_feats),
            "non_cluster_seasonal_days": _summarize_feat_bucket(non_cluster_season_feats),
            "equal_start_surge3pct_then_success": _summarize_feat_bucket(equal_surge_success_feats),
            "equal_start_surge3pct_then_fail": _summarize_feat_bucket(equal_surge_fail_feats),
        },
        "templates": template_results,
    }


def verify_prefix_invariance(
    sample_stems,
    stocks,
    bench_series,
    open_dates,
    win_spec,
    holiday_anchors,
    cutoff_date="2020-06-30",
):
    """直接调用正式选样函数 select_causal_triggers_for_direction 的四场景前缀不变性验证。"""
    return run_prefix_invariance_suite(
        sample_stems, stocks, bench_series, open_dates,
        win_spec, holiday_anchors,
        compute_bench_regime_map, compute_causal_stock_features,
        select_causal_triggers_for_direction,
        cutoff_date=cutoff_date,
    )
