"""P3 统计推断模块：股票簇、年份簇、CGM 双向簇、统一口径 E3 年度交互、BH-FDR 与退化边界保护。"""
from collections import defaultdict
import itertools
import math
import random
from statistics import mean, stdev


def _cluster_var_of_mean(vals, avg, n):
    """按簇聚合列表 vals=[(n_c, sum_c), ...] 计算均值的簇稳健方差估计。"""
    g = len(vals)
    if g < 2 or n <= 0:
        return None
    ss = sum((s - ni * avg) ** 2 for ni, s in vals)
    return (g / (g - 1)) * ss / (n * n)


def _single_cluster_stats(rows, field, value_key='diff', seed=41):
    groups = defaultdict(list)
    for r in rows:
        groups[r[field]].append(r[value_key])
    vals = [(len(xs), sum(xs)) for xs in groups.values()]
    g = len(vals)
    n = sum(i for i, _ in vals)
    if g < 2 or n == 0:
        return {
            'clusters': g, 'ci95': None, 'p': None, 'se_pp': None,
            'effective_n': None, 'null_reason': 'FEWER_THAN_2_CLUSTERS' if g < 2 else 'EMPTY',
            'leave_one': {},
        }
    total = sum(s for _, s in vals)
    avg = total / n
    var_m = _cluster_var_of_mean(vals, avg, n)
    se = math.sqrt(var_m) if (var_m is not None and var_m > 0) else 0.0
    if se == 0.0:
        return {
            'clusters': g, 'ci95': [round(avg, 4), round(avg, 4)], 'p': None,
            'se_pp': 0.0, 'effective_n': None, 'null_reason': 'ZERO_VARIANCE',
            'leave_one': {str(k): round((total - sum(v)) / (n - len(v)), 4) for k, v in sorted(groups.items()) if n > len(v)},
        }

    rng = random.Random(seed)
    draws = []
    for _ in range(999):
        sample = rng.choices(vals, k=g)
        draws.append(sum(s for _, s in sample) / sum(i for i, _ in sample))
    draws.sort()

    if g <= 12:
        signs = itertools.product((-1, 1), repeat=g)
        exact = True
    else:
        signs = (rng.choices((-1, 1), k=g) for _ in range(1999))
        exact = False
    extreme = count = 0
    for sign in signs:
        extreme += abs(sum(v[1] * k for v, k in zip(vals, sign))) >= abs(total) - 1e-10
        count += 1
    pval = (extreme + int(not exact)) / (count + int(not exact))

    obs_sd = stdev(r[value_key] for r in rows) if n > 1 else 0.0
    eff_n = round((obs_sd / se) ** 2, 2) if (se > 0 and obs_sd > 0) else None
    leave_one = {
        str(k): round((total - sum(v)) / (n - len(v)), 4)
        for k, v in sorted(groups.items()) if n > len(v)
    }
    return {
        'clusters': g,
        'ci95': [round(draws[24], 4), round(draws[974], 4)],
        'p': round(pval, 6),
        'se_pp': round(se, 4),
        'effective_n': eff_n,
        'null_reason': None,
        'leave_one': leave_one,
    }


def _normal_two_sided_p(z):
    return math.erfc(abs(z) / math.sqrt(2.0))


def summarize_paired_series(rows, value_key='diff', stock_field='sid', year_field='year', date_field='date'):
    """汇总样本量、均值、中位数、股票簇、年份簇与 CGM 双向簇（绝不平均两个标准误）。"""
    valid = [r for r in rows if r.get(value_key) is not None and math.isfinite(r[value_key])]
    n = len(valid)
    if n == 0:
        return {
            'n': 0, 'hit_n': 0, 'hit_rate': None,
            'stock_n': 0, 'year_n': 0, 'event_day_n': 0,
            'avg_pp': None, 'median_pp': None,
            'year_cluster': {'clusters': 0, 'ci95': None, 'p': None, 'se_pp': None, 'null_reason': 'EMPTY'},
            'stock_cluster': {'clusters': 0, 'ci95': None, 'p': None, 'se_pp': None, 'null_reason': 'EMPTY'},
            'two_way_cgm': {'se_pp': None, 'ci95_normal': None, 'p_normal': None, 'null_reason': 'EMPTY'},
            'p_conservative': None,
            'effective_n_method': 'ratio_of_sample_variance_to_cluster_variance',
        }

    xs = [r[value_key] for r in valid]
    xs_sorted = sorted(xs)
    mid = n // 2
    med = xs_sorted[mid] if n % 2 else 0.5 * (xs_sorted[mid - 1] + xs_sorted[mid])
    avg = mean(xs)

    yc = _single_cluster_stats(valid, year_field, value_key=value_key)
    sc = _single_cluster_stats(valid, stock_field, value_key=value_key)

    two_way = {'se_pp': None, 'ci95_normal': None, 'p_normal': None, 'null_reason': None}
    if yc['se_pp'] is not None and sc['se_pp'] is not None:
        inter_groups = defaultdict(list)
        for r in valid:
            inter_groups[(r[year_field], r[stock_field])].append(r[value_key])
        inter_vals = [(len(v), sum(v)) for v in inter_groups.values()]
        v_y = yc['se_pp'] ** 2
        v_s = sc['se_pp'] ** 2
        v_ys = _cluster_var_of_mean(inter_vals, avg, n) or 0.0
        v_2way = v_y + v_s - v_ys
        floored = False
        if v_2way < max(v_y, v_s):
            v_2way = max(v_y, v_s)
            floored = True
        se_2way = math.sqrt(v_2way) if v_2way > 0 else 0.0
        if se_2way > 0:
            z = avg / se_2way
            two_way = {
                'se_pp': round(se_2way, 4),
                'ci95_normal': [round(avg - 1.96 * se_2way, 4), round(avg + 1.96 * se_2way, 4)],
                'p_normal': round(_normal_two_sided_p(z), 6),
                'floored_at_max_oneway': floored,
                'null_reason': None,
            }
        else:
            two_way['null_reason'] = 'ZERO_VARIANCE'
    else:
        two_way['null_reason'] = 'INSUFFICIENT_CLUSTERS'

    ps = [p for p in (yc['p'], sc['p']) if p is not None]
    p_cons = max(ps) if len(ps) == 2 else None

    return {
        'n': n,
        'hit_n': sum(1 for x in xs if x > 0),
        'hit_rate': round(sum(1 for x in xs if x > 0) / n, 4),
        'stock_n': len({r[stock_field] for r in valid}),
        'year_n': len({r[year_field] for r in valid}),
        'event_day_n': len({r[date_field] for r in valid}) if date_field else None,
        'avg_pp': round(avg, 4),
        'median_pp': round(med, 4),
        'year_cluster': yc,
        'stock_cluster': sc,
        'two_way_cgm': two_way,
        'p_conservative': round(p_cons, 6) if p_cons is not None else None,
        'effective_n_method': 'ratio_of_sample_variance_to_cluster_variance',
    }


def summarize_two_group_diff(in_rows, off_rows, value_key='diff', year_field='year', seed=41):
    """计算 E3 季节内减季节外交互差：主估计量、重采样区间与符号翻转 p 值严格统一为“双侧有样年份的年内差等权均值”。"""
    in_valid = [r for r in in_rows if r.get(value_key) is not None and math.isfinite(r[value_key])]
    off_valid = [r for r in off_rows if r.get(value_key) is not None and math.isfinite(r[value_key])]
    if not in_valid or not off_valid:
        return {
            'estimand': 'within_year_paired_equal_weight',
            'in_season_n': len(in_valid), 'off_season_n': len(off_valid),
            'paired_years': [], 'single_sided_years_excluded': [],
            'in_season_mean_pp': round(mean(r[value_key] for r in in_valid), 4) if in_valid else None,
            'off_season_mean_pp': round(mean(r[value_key] for r in off_valid), 4) if off_valid else None,
            'interaction_diff_pp': None, 'year_ci95_pp': None, 'year_p': None,
            'pooled_opportunity_weighted_reference': None,
            'null_reason': 'EMPTY_SEASON_OR_OFF_SEASON',
        }

    all_years = sorted({r[year_field] for r in in_valid} | {r[year_field] for r in off_valid})
    by_yr_in = defaultdict(list)
    by_yr_off = defaultdict(list)
    for r in in_valid:
        by_yr_in[r[year_field]].append(r[value_key])
    for r in off_valid:
        by_yr_off[r[year_field]].append(r[value_key])

    paired_yrs = []
    single_sided_yrs = []
    for y in all_years:
        if by_yr_in[y] and by_yr_off[y]:
            mi = mean(by_yr_in[y])
            mo = mean(by_yr_off[y])
            paired_yrs.append((y, mi, mo, mi - mo))
        else:
            single_sided_yrs.append(y)

    # 次要参考：全机会池化加权差（可能受年度样本量不均衡的辛普森悖论影响，仅作旁证）
    pooled_in = mean(r[value_key] for r in in_valid)
    pooled_off = mean(r[value_key] for r in off_valid)
    pooled_ref = {
        'in_season_pooled_mean_pp': round(pooled_in, 4),
        'off_season_pooled_mean_pp': round(pooled_off, 4),
        'pooled_diff_pp': round(pooled_in - pooled_off, 4),
        'simpson_warning': '池化均值受各年样本量不均衡影响，不作为 E3 主检验对象。',
    }

    per_year = {
        y: {
            'in_n': len(by_yr_in[y]),
            'in_mean_pp': round(mean(by_yr_in[y]), 4) if by_yr_in[y] else None,
            'off_n': len(by_yr_off[y]),
            'off_mean_pp': round(mean(by_yr_off[y]), 4) if by_yr_off[y] else None,
            'diff_pp': round(mean(by_yr_in[y]) - mean(by_yr_off[y]), 4) if (by_yr_in[y] and by_yr_off[y]) else None,
            'included_in_primary': bool(by_yr_in[y] and by_yr_off[y]),
        }
        for y in all_years
    }

    if len(paired_yrs) == 0:
        return {
            'estimand': 'within_year_paired_equal_weight',
            'in_season_n': len(in_valid), 'off_season_n': len(off_valid),
            'paired_years': [], 'single_sided_years_excluded': single_sided_yrs,
            'years_with_both': 0,
            'in_season_mean_pp': None, 'off_season_mean_pp': None,
            'interaction_diff_pp': None, 'year_ci95_pp': None, 'year_p': None,
            'pooled_opportunity_weighted_reference': pooled_ref,
            'per_year': per_year,
            'null_reason': 'NO_PAIRED_YEARS',
        }

    # 主估计量：严格在同一 paired_yrs 集合上等权平均，效应、重采样区间与符号翻转 p 值三者完全一致
    dy_list = [x[3] for x in paired_yrs]
    in_eq_mean = mean(x[1] for x in paired_yrs)
    off_eq_mean = mean(x[2] for x in paired_yrs)
    primary_diff = mean(dy_list)

    if len(paired_yrs) < 2:
        return {
            'estimand': 'within_year_paired_equal_weight',
            'in_season_n': len(in_valid), 'off_season_n': len(off_valid),
            'paired_years': [x[0] for x in paired_yrs],
            'single_sided_years_excluded': single_sided_yrs,
            'years_with_both': len(paired_yrs),
            'in_season_mean_pp': round(in_eq_mean, 4),
            'off_season_mean_pp': round(off_eq_mean, 4),
            'interaction_diff_pp': round(primary_diff, 4),
            'year_ci95_pp': None, 'year_p': None,
            'pooled_opportunity_weighted_reference': pooled_ref,
            'per_year': per_year,
            'null_reason': 'FEWER_THAN_2_PAIRED_YEARS',
        }

    if stdev(dy_list) == 0.0:
        return {
            'estimand': 'within_year_paired_equal_weight',
            'in_season_n': len(in_valid), 'off_season_n': len(off_valid),
            'paired_years': [x[0] for x in paired_yrs],
            'single_sided_years_excluded': single_sided_yrs,
            'years_with_both': len(paired_yrs),
            'in_season_mean_pp': round(in_eq_mean, 4),
            'off_season_mean_pp': round(off_eq_mean, 4),
            'interaction_diff_pp': round(primary_diff, 4),
            'year_ci95_pp': [round(primary_diff, 4), round(primary_diff, 4)],
            'year_p': None,
            'pooled_opportunity_weighted_reference': pooled_ref,
            'per_year': per_year,
            'null_reason': 'ZERO_VARIANCE',
        }

    rng = random.Random(seed)
    draws = sorted(mean(rng.choices(dy_list, k=len(dy_list))) for _ in range(999))
    ci95 = [round(draws[24], 4), round(draws[974], 4)]

    extreme = count = 0
    for sign in itertools.product((-1, 1), repeat=len(dy_list)):
        val = sum(d * k for d, k in zip(dy_list, sign)) / len(dy_list)
        extreme += abs(val) >= abs(primary_diff) - 1e-10
        count += 1
    yr_p = round(extreme / count, 6)

    return {
        'estimand': 'within_year_paired_equal_weight',
        'in_season_n': len(in_valid),
        'off_season_n': len(off_valid),
        'paired_years': [x[0] for x in paired_yrs],
        'single_sided_years_excluded': single_sided_yrs,
        'years_with_both': len(paired_yrs),
        'in_season_mean_pp': round(in_eq_mean, 4),
        'off_season_mean_pp': round(off_eq_mean, 4),
        'interaction_diff_pp': round(primary_diff, 4),
        'year_ci95_pp': ci95,
        'year_p': yr_p,
        'pooled_opportunity_weighted_reference': pooled_ref,
        'per_year': per_year,
        'null_reason': None,
    }


def bh_fdr(pvalues):
    """Benjamini-Hochberg FDR 校正；缺失 p 值保留在全族分母中。"""
    m_total = len(pvalues)
    items = sorted(((k, p) for k, p in pvalues.items() if p is not None), key=lambda x: x[1])
    q = 1.0
    out = dict.fromkeys(pvalues)
    for i in reversed(range(len(items))):
        k, p = items[i]
        q = min(q, p * m_total / (i + 1))
        out[k] = round(q, 6)
    return out
