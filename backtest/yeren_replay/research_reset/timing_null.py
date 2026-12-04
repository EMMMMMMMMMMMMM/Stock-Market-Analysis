"""P2 按年循环平移日历安慰剂（保留年度信号日数与簇结构，显式记录首尾接缝跨界簇）。"""
from collections import defaultdict
import random
from statistics import mean, median


def _count_boundary_wrapped_clusters(shifted_indices, n_days):
    """若索引 0 与 n_days - 1 同时命中且并非全满，则存在一个跨年度首尾接缝的循环簇。"""
    if n_days <= 1 or not shifted_indices:
        return 0
    s = set(shifted_indices)
    if len(s) == n_days:
        return 0
    return 1 if (0 in s and (n_days - 1) in s) else 0


def _score_signals_on_waves(sig_day_set, waves, day_to_idx, early_max_td=2):
    hit_all = 0
    hit_early = 0
    in_wave_sig_days = set()
    for w in waves:
        a_d, b_d = w['onset_date'], w['band_end_date']
        sigs = sorted(d for d in sig_day_set if a_d <= d <= b_d)
        if sigs:
            hit_all += 1
            in_wave_sig_days.update(sigs)
            if sigs[0] in day_to_idx and a_d in day_to_idx:
                if day_to_idx[sigs[0]] - day_to_idx[a_d] <= early_max_td:
                    hit_early += 1
    n_sig = len(sig_day_set)
    return (
        hit_all,
        hit_early,
        (len(in_wave_sig_days) / n_sig) if n_sig else None,
    )


def _summarize_dist(vals, observed):
    if not vals:
        return None
    s = sorted(vals)
    n = len(s)
    return {
        'observed': observed,
        'placebo_mean': round(mean(s), 4),
        'placebo_median': round(median(s), 4),
        'placebo_p10': round(s[int(0.10 * (n - 1))], 4),
        'placebo_p90': round(s[int(0.90 * (n - 1))], 4),
        'placebo_p95': round(s[int(0.95 * (n - 1))], 4),
        'placebo_min': round(s[0], 4),
        'placebo_max': round(s[-1], 4),
        'placebo_exceedance_rate': round(sum(v >= observed - 1e-12 for v in s) / n, 6),
        'calibration_warning': '该尾部频率仅检验“同等频率与簇结构的随机日历移位是否容易碰到波段”，不代表真实可执行随机策略，也不得冒称已校准统计显著性 p 值。',
    }


def annual_circular_shift_placebo(
    eligible_days,
    signal_days,
    waves,
    all_calendar_days,
    n_draws=2000,
    seed=20261204,
    early_max_td=2,
):
    """按自然年循环平移信号日期，保持每年信号次数和簇结构不变。"""
    day_to_idx = {d: i for i, d in enumerate(all_calendar_days)}
    sig_set = set(signal_days) & set(eligible_days)
    by_year_days = defaultdict(list)
    for d in sorted(set(eligible_days)):
        by_year_days[d[:4]].append(d)

    year_plan = []
    annual_counts = {}
    for yr, yds in sorted(by_year_days.items()):
        sig_pos = [i for i, d in enumerate(yds) if d in sig_set]
        year_plan.append((yr, yds, sig_pos))
        annual_counts[yr] = {'eligible_days': len(yds), 'signal_days': len(sig_pos)}

    obs_hit, obs_early, obs_prec = _score_signals_on_waves(sig_set, waves, day_to_idx, early_max_td=early_max_td)
    if not sig_set or not waves:
        return {
            'method': 'annual_circular_shift',
            'seed': seed,
            'n_draws': 0,
            'annual_counts': annual_counts,
            'annual_counts_preserved': True,
            'observed': {
                'waves_hit_all': obs_hit,
                'waves_hit_early_0_2d': obs_early,
                'signal_day_in_wave_rate': round(obs_prec, 6) if obs_prec is not None else None,
            },
            'hit_all_distribution': None,
            'hit_early_distribution': None,
            'precision_distribution': None,
            'boundary_wrapped_clusters_mean': 0.0,
            'note': '无信号或无波段，安慰剂分布为 null。',
        }

    rng = random.Random(seed)
    hit_draws, early_draws, prec_draws, wrap_counts = [], [], [], []
    for _ in range(n_draws):
        shifted = set()
        wraps = 0
        for _, yds, sig_pos in year_plan:
            if not sig_pos:
                continue
            L = len(yds)
            shift = rng.randrange(L)
            new_pos = [(p + shift) % L for p in sig_pos]
            wraps += _count_boundary_wrapped_clusters(new_pos, L)
            for p in new_pos:
                shifted.add(yds[p])
        if len(shifted) != len(sig_set):
            raise AssertionError('循环移位破坏了年度信号日数守恒')
        h_all, h_early, prec = _score_signals_on_waves(shifted, waves, day_to_idx, early_max_td=early_max_td)
        hit_draws.append(h_all)
        early_draws.append(h_early)
        if prec is not None:
            prec_draws.append(prec)
        wrap_counts.append(wraps)

    return {
        'method': 'annual_circular_shift',
        'seed': seed,
        'n_draws': n_draws,
        'early_max_td_exploratory': early_max_td,
        'annual_counts': annual_counts,
        'annual_counts_preserved': True,
        'observed': {
            'waves_hit_all': obs_hit,
            'waves_hit_early_0_2d': obs_early,
            'signal_day_in_wave_rate': round(obs_prec, 6) if obs_prec is not None else None,
        },
        'hit_all_distribution': _summarize_dist(hit_draws, obs_hit),
        'hit_early_distribution': _summarize_dist(early_draws, obs_early),
        'precision_distribution': _summarize_dist(prec_draws, round(obs_prec, 6)) if obs_prec is not None else None,
        'boundary_wrapped_clusters_mean': round(mean(wrap_counts), 4),
        'boundary_wrapped_clusters_max': max(wrap_counts),
    }
