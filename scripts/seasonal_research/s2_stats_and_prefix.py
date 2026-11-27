"""S2 簇相关性统计、年度簇 Bootstrap/留一稳健性及直接调用正式选样函数的前缀不变性验证模块（v3）。"""

import random
from collections import defaultdict


def estimate_cluster_stats(records, val_key="excess"):
    """单列独立年份/股票数，透明估计年度组内相关性 ICC、Kish 折算有效样本及保守年度簇权重数。"""
    if not records:
        return {
            "rawN": 0, "stockN": 0, "yearN": 0,
            "year_cluster_weight_n_conservative": 0.0,
            "icc_year_est": None, "kish_effective_n_est": 0.0,
        }
    by_yr = defaultdict(list)
    for r in records:
        by_yr[r["year"]].append(r[val_key])
    n_tot = len(records)
    k = len(by_yr)
    denom_w = sum(len(v) ** 2 for v in by_yr.values())
    cons_n = round((n_tot * n_tot) / denom_w, 2) if denom_w > 0 else 0.0

    icc = None
    kish_n = float(n_tot)
    if k >= 2 and n_tot > k:
        grand_mean = sum(r[val_key] for r in records) / n_tot
        ssb = sum(len(v) * ((sum(v) / len(v)) - grand_mean) ** 2 for v in by_yr.values())
        ssw = sum(sum((x - (sum(v) / len(v))) ** 2 for x in v) for v in by_yr.values())
        msb = ssb / (k - 1)
        msw = ssw / (n_tot - k)
        m_bar = (n_tot - denom_w / n_tot) / (k - 1) if k > 1 else 1.0
        if (msb + (m_bar - 1.0) * msw) > 0:
            icc = max(0.0, (msb - msw) / (msb + (m_bar - 1.0) * msw))
            avg_m = n_tot / k
            kish_n = n_tot / (1.0 + max(0.0, avg_m - 1.0) * icc)

    return {
        "rawN": n_tot,
        "stockN": len({r["stock"] for r in records}),
        "yearN": k,
        "year_cluster_weight_n_conservative": cons_n,
        "icc_year_est": round(icc, 4) if icc is not None else None,
        "kish_effective_n_est": round(kish_n, 2),
    }


def year_cluster_bootstrap_ci(paired_recs, diff_key, n_boot=500, seed=20261127):
    """按年度簇重采样（固定随机种子）计算配对超额差分的 95% 置信区间，以及留一年/留一股稳健性。"""
    if not paired_recs:
        return {
            "paired_n": 0, "paired_years": 0, "paired_stocks": 0,
            "mean_diff_pp": None, "ci95_low_pp": None, "ci95_high_pp": None,
            "loyo_min_pp": None, "loyo_all_pos": False, "loso_min_pp": None,
        }

    by_yr = defaultdict(list)
    by_st = defaultdict(list)
    all_vals = []
    for r in paired_recs:
        v = r[diff_key]
        all_vals.append(v)
        by_yr[r["year"]].append(v)
        by_st[r["stock"]].append(v)

    mean_d = sum(all_vals) / len(all_vals)
    years = sorted(by_yr.keys())
    rng = random.Random(seed)
    boot_means = []
    for _ in range(n_boot):
        sampled = []
        for _ in range(len(years)):
            y = rng.choice(years)
            sampled.extend(by_yr[y])
        boot_means.append(sum(sampled) / len(sampled))
    boot_means.sort()
    ci_lo = boot_means[int(0.025 * (n_boot - 1))]
    ci_hi = boot_means[int(0.975 * (n_boot - 1))]

    loyo_means = []
    if len(years) >= 2:
        for drop_y in years:
            rem = [r[diff_key] for r in paired_recs if r["year"] != drop_y]
            if rem:
                loyo_means.append(sum(rem) / len(rem))
    loso_means = []
    if len(by_st) >= 2:
        for drop_s in by_st:
            rem = [r[diff_key] for r in paired_recs if r["stock"] != drop_s]
            if rem:
                loso_means.append(sum(rem) / len(rem))

    return {
        "paired_n": len(paired_recs),
        "paired_years": len(years),
        "paired_stocks": len(by_st),
        "mean_diff_pp": round(mean_d * 100.0, 2),
        "ci95_low_pp": round(ci_lo * 100.0, 2),
        "ci95_high_pp": round(ci_hi * 100.0, 2),
        "loyo_min_pp": round(min(loyo_means) * 100.0, 2) if loyo_means else None,
        "loyo_all_pos": bool(loyo_means and min(loyo_means) > 0),
        "loso_min_pp": round(min(loso_means) * 100.0, 2) if loso_means else None,
    }


def run_prefix_invariance_suite(
    sample_stems,
    stocks,
    bench_series,
    open_dates,
    win_spec,
    holiday_anchors,
    compute_bench_regime_fn,
    compute_features_fn,
    formal_select_fn,
    cutoff_date="2020-06-30",
):
    """直接调用正式选样函数 formal_select_fn 的全字段前缀不变性验证（未来改价、未来删行、截止日硬截断）。"""
    def _snap(st_map, bm_map, od_list):
        bm_reg = compute_bench_regime_fn(bm_map, od_list)
        feats = {s: compute_features_fn(st_map[s], bm_map) for s in sample_stems}
        sel = formal_select_fn(win_spec, sample_stems, st_map, feats, od_list, holiday_anchors, bm_reg)
        br, br5 = sel["breadth"], sel["breadth_chg5"]
        f_snap = {}
        for s in sample_stems:
            st = st_map[s]
            ft = feats[s]
            for i, d in enumerate(st["dates"]):
                if d > cutoff_date:
                    break
                f_snap[(s, d)] = (
                    ft["ma20"][i], ft["vol20_avg"][i], ft["ret1"][i], ft["ret5"][i],
                    ft["rs5"][i], ft["std20"][i], ft["pct40_std120"][i],
                    ft["max_close_prev20"][i], ft["max_above_ma20_prev10"][i],
                    br.get(d), br5.get(d), bm_reg.get(d),
                )
        g11_trig = sorted(
            (tid, r["stock"], r["date"], r["year"], r["mkt_regime"], r["stock_state"])
            for tid, recs in sel["g11_selected"].items()
            for r in recs if r["date"] <= cutoff_date
        )
        g01_trig = sorted(
            (tid, r["stock"], r["date"], r["year"], r["mkt_regime"], r["stock_state"])
            for tid, recs in sel["g01_selected"].items()
            for r in recs if r["date"] <= cutoff_date
        )
        return f_snap, g11_trig, g01_trig

    base_f, base_g11, base_g01 = _snap(stocks, bench_series, open_dates)

    mut_scale_st = {}
    for s in sample_stems:
        st = stocks[s]
        mut_scale_st[s] = {
            "meta": st["meta"], "dates": list(st["dates"]), "date_to_idx": dict(st["date_to_idx"]),
            "open": [st["open"][i] * (2.718 if d > cutoff_date else 1.0) for i, d in enumerate(st["dates"])],
            "close": [st["close"][i] * (3.141 if d > cutoff_date else 1.0) for i, d in enumerate(st["dates"])],
            "volume": [st["volume"][i] * (9.99 if d > cutoff_date else 1.0) for i, d in enumerate(st["dates"])],
        }
    mut_scale_bm = {d: ({"open": b["open"] * 2.5, "close": b["close"] * 2.5} if d > cutoff_date else b) for d, b in bench_series.items()}

    mut_del_st = {}
    for s in sample_stems:
        st = stocks[s]
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date or (i % 2 == 0)]
        kd = [st["dates"][i] for i in keep]
        mut_del_st[s] = {
            "meta": st["meta"], "dates": kd, "date_to_idx": {d: j for j, d in enumerate(kd)},
            "open": [st["open"][i] for i in keep], "close": [st["close"][i] for i in keep], "volume": [st["volume"][i] for i in keep],
        }

    trunc_st = {}
    for s in sample_stems:
        st = stocks[s]
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date]
        kd = [st["dates"][i] for i in keep]
        trunc_st[s] = {
            "meta": st["meta"], "dates": kd, "date_to_idx": {d: j for j, d in enumerate(kd)},
            "open": [st["open"][i] for i in keep], "close": [st["close"][i] for i in keep], "volume": [st["volume"][i] for i in keep],
        }
    trunc_bm = {d: b for d, b in bench_series.items() if d <= cutoff_date}
    trunc_od = [d for d in open_dates if d <= cutoff_date]

    scenarios = {}
    all_pass = True
    for cname, st_map, bm_map, od_list in [
        ("future_price_vol_mutated", mut_scale_st, mut_scale_bm, open_dates),
        ("future_bars_deleted", mut_del_st, bench_series, open_dates),
        ("hard_truncated_at_cutoff", trunc_st, trunc_bm, trunc_od),
    ]:
        cf, cg11, cg01 = _snap(st_map, bm_map, od_list)
        feat_diff = sum(1 for k, v in base_f.items() if cf.get(k) != v)
        g11_diff = 0 if cg11 == base_g11 else len(set(cg11) ^ set(base_g11))
        g01_diff = 0 if cg01 == base_g01 else len(set(cg01) ^ set(base_g01))
        ok = (feat_diff == 0 and g11_diff == 0 and g01_diff == 0)
        all_pass = all_pass and ok
        scenarios[cname] = {
            "feature_field_mismatches": feat_diff,
            "formal_g11_selection_mismatches": g11_diff,
            "formal_g01_selection_mismatches": g01_diff,
            "status": "PASS" if ok else "FAIL",
        }

    return {
        "cutoff_date": cutoff_date,
        "uses_formal_selection_function": True,
        "sampled_stocks": sample_stems,
        "checked_prefix_stock_days": len(base_f),
        "checked_formal_g11_triggers": len(base_g11),
        "checked_formal_g01_triggers": len(base_g01),
        "scenarios": scenarios,
        "status": "PASS" if (len(base_f) > 0 and all_pass) else "FAIL",
    }
