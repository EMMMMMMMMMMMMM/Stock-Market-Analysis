"""S4 稳健性复核模块：静态贡献剔除、完整机会流留一账户重放、有效样本与簇重采样区间（R4 + P2-6）。

核心保证：
1. 并列输出静态贡献剔除（static_contribution_drop）与完整机会流留一账户重放（account_replay_leave_one）；
2. 留一重放完整汇报最差净收益、最差 PF、最差 CAGR、最差最大回撤与最差 Calmar；
3. 按年份/事件簇计算组内相关系数 ICC、设计效应 DEFF、相关性折算有效样本数 effective_n，以及固定种子年份簇块自助法 95% 置信区间。
"""

from __future__ import annotations

import random
import statistics

from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account


def _trade_key(t: dict) -> tuple[str, str]:
    """唯一标识一笔候选/成交单的键（代码 + 入场日）。"""
    return (t.get('code', ''), t.get('entry_date', ''))


def _calc_pf(trades: list[dict]) -> float:
    """根据交易列表计算盈亏比 PF。"""
    w = sum(t['net_pnl'] for t in trades if t['net_pnl'] > 0)
    l = abs(sum(t['net_pnl'] for t in trades if t['net_pnl'] < 0))
    return round(w / l, 4) if l > 1e-9 else (999.0 if w > 0 else 0.0)


def calc_cluster_effective_n_and_ci(
    accepted_trades: list[dict],
    seed: int = 20261124,
    n_boot: int = 1000,
) -> dict:
    """按年份簇计算相关性折算有效样本 effective_n 与确定性块自助法 95% 置信区间（P2-6）。"""
    raw_n = len(accepted_trades)
    if raw_n == 0:
        return {
            'raw_n': 0, 'cluster_count': 0, 'avg_cluster_size': 0.0,
            'icc_rho': None, 'deff': None, 'effective_n': 0.0,
            'mean_return_pct': None, 'ci95_low_pct': None, 'ci95_high_pct': None,
            'ci95_positive': False, 'bootstrap_resamples': n_boot, 'seed': seed,
        }

    # 按年份分簇（同一季节年份内多只同行业股票高度相关，按年簇避免虚增独立样本）
    clusters: dict[int, list[float]] = {}
    for t in accepted_trades:
        clusters.setdefault(int(t['year']), []).append(float(t['net_return_pct']))

    cluster_keys = sorted(clusters.keys())
    k = len(cluster_keys)
    all_vals = [v for y in cluster_keys for v in clusters[y]]
    grand_mean = statistics.mean(all_vals)
    avg_m = raw_n / k

    # 单因素随机效应 ANOVA 估计组内相关系数 ICC（截断至 [0, 1]）
    if k >= 2 and raw_n > k:
        ss_between = sum(len(clusters[y]) * (statistics.mean(clusters[y]) - grand_mean) ** 2 for y in cluster_keys)
        ss_within = sum(sum((v - statistics.mean(clusters[y])) ** 2 for v in clusters[y]) for y in cluster_keys)
        ms_between = ss_between / (k - 1)
        ms_within = ss_within / (raw_n - k)
        sum_n2 = sum(len(clusters[y]) ** 2 for y in cluster_keys)
        n0 = (raw_n - sum_n2 / raw_n) / (k - 1) if k > 1 else avg_m
        var_b = max(0.0, (ms_between - ms_within) / max(n0, 1e-9))
        denom = var_b + ms_within
        icc = max(0.0, min(1.0, var_b / denom)) if denom > 1e-12 else 0.0
    else:
        icc = 1.0 if raw_n > 1 else 0.0

    deff = 1.0 + max(0.0, avg_m - 1.0) * icc
    effective_n = raw_n / max(deff, 1.0)

    # 确定性年份簇块自助法（Block Bootstrap by Year Cluster）
    ci_low, ci_high = None, None
    if k >= 2:
        rng = random.Random(seed)
        boot_means = []
        cluster_lists = [clusters[y] for y in cluster_keys]
        for _ in range(n_boot):
            total_sum = 0.0
            total_cnt = 0
            for _j in range(k):
                chosen = cluster_lists[rng.randrange(k)]
                total_sum += sum(chosen)
                total_cnt += len(chosen)
            if total_cnt > 0:
                boot_means.append(total_sum / total_cnt)
        boot_means.sort()
        ci_low = round(boot_means[int(0.025 * len(boot_means))], 4)
        ci_high = round(boot_means[min(len(boot_means) - 1, int(0.975 * len(boot_means)))], 4)

    return {
        'raw_n': raw_n,
        'cluster_count': k,
        'avg_cluster_size': round(avg_m, 4),
        'icc_rho': round(icc, 4),
        'deff': round(deff, 4),
        'effective_n': round(effective_n, 2),
        'mean_return_pct': round(grand_mean, 4),
        'ci95_low_pct': ci_low,
        'ci95_high_pct': ci_high,
        'ci95_positive': bool(ci_low is not None and ci_low > 0),
        'bootstrap_resamples': n_boot,
        'seed': seed,
    }


def _block_bootstrap_ci(groups: dict, seed: int = 20261124, n_boot: int = 1000) -> dict:
    """对任意簇字典（如按年份或按股票分簇）执行确定性块自助法 95% 置信区间。"""
    keys = sorted(groups.keys())
    k = len(keys)
    all_vals = [v for key in keys for v in groups[key]]
    if not all_vals:
        return {'cluster_count': 0, 'mean_pp': None, 'ci95_low_pp': None, 'ci95_high_pp': None, 'ci95_positive': False}
    mean_val = round(statistics.mean(all_vals), 4)
    if k < 2:
        return {'cluster_count': k, 'mean_pp': mean_val, 'ci95_low_pp': None, 'ci95_high_pp': None, 'ci95_positive': False}
    rng = random.Random(seed)
    lists = [groups[key] for key in keys]
    boots = []
    for _ in range(n_boot):
        s, c = 0.0, 0
        for _j in range(k):
            ch = lists[rng.randrange(k)]
            s += sum(ch)
            c += len(ch)
        if c > 0:
            boots.append(s / c)
    boots.sort()
    lo = round(boots[int(0.025 * len(boots))], 4)
    hi = round(boots[min(len(boots) - 1, int(0.975 * len(boots)))], 4)
    return {'cluster_count': k, 'mean_pp': mean_val, 'ci95_low_pp': lo, 'ci95_high_pp': hi, 'ci95_positive': lo > 0}


def calc_paired_increment_cluster_ci(
    paired_windows: list[dict],
    g11_trades: list[dict],
    g00_trades: list[dict],
    g10_trades: list[dict],
    g01_trades: list[dict],
    seed: int = 20261124,
    n_boot: int = 1000,
) -> dict:
    """对共同窗配对收益差执行年份簇与股票簇双重块自助法 95% 置信区间（P2-2 修复）。

    按 pair_id 对齐四组收益（未触发/持币等待记 0.0%），同时检验 G11 相对 G00/G10/G01 的配对增量。
    """
    if not paired_windows:
        return {
            'paired_window_count': 0,
            'vs_g00_year_cluster': {'cluster_count': 0, 'mean_pp': None, 'ci95_low_pp': None, 'ci95_high_pp': None, 'ci95_positive': False},
            'vs_g00_stock_cluster': {'cluster_count': 0, 'mean_pp': None, 'ci95_low_pp': None, 'ci95_high_pp': None, 'ci95_positive': False},
            'vs_g10_year_cluster': {'cluster_count': 0, 'mean_pp': None, 'ci95_low_pp': None, 'ci95_high_pp': None, 'ci95_positive': False},
            'vs_g01_year_cluster': {'cluster_count': 0, 'mean_pp': None, 'ci95_low_pp': None, 'ci95_high_pp': None, 'ci95_positive': False},
        }

    def _by_pair(trades: list[dict]) -> dict[str, float]:
        return {t['pair_id']: float(t['net_return_pct']) for t in trades if t.get('pair_id')}

    m11, m00, m10, m01 = _by_pair(g11_trades), _by_pair(g00_trades), _by_pair(g10_trades), _by_pair(g01_trades)
    yr_vs00, st_vs00, yr_vs10, yr_vs01 = {}, {}, {}, {}

    for w in paired_windows:
        pid = w.get('pair_id')
        if not pid:
            continue
        y, c = int(w['year']), w['code']
        r11, r00, r10, r01 = m11.get(pid, 0.0), m00.get(pid, 0.0), m10.get(pid, 0.0), m01.get(pid, 0.0)
        yr_vs00.setdefault(y, []).append(r11 - r00)
        st_vs00.setdefault(c, []).append(r11 - r00)
        yr_vs10.setdefault(y, []).append(r11 - r10)
        yr_vs01.setdefault(y, []).append(r11 - r01)

    return {
        'paired_window_count': len(paired_windows),
        'vs_g00_year_cluster': _block_bootstrap_ci(yr_vs00, seed=seed, n_boot=n_boot),
        'vs_g00_stock_cluster': _block_bootstrap_ci(st_vs00, seed=seed + 1, n_boot=n_boot),
        'vs_g10_year_cluster': _block_bootstrap_ci(yr_vs10, seed=seed + 2, n_boot=n_boot),
        'vs_g01_year_cluster': _block_bootstrap_ci(yr_vs01, seed=seed + 3, n_boot=n_boot),
    }


def calc_static_contribution_drop(accepted_trades: list[dict]) -> dict:
    """静态贡献剔除：仅从既有已平仓列表中删除指定年份/个股/Top1 交易（不含账户替补）。"""
    if not accepted_trades:
        return {
            'method': 'STATIC_CONTRIBUTION_DROP_NO_REPLAY',
            'active_years': 0, 'active_stocks': 0,
            'loyo_static_min_pnl': None, 'loyo_static_min_pf': None, 'loyo_static_all_positive': False,
            'loso_static_min_pnl': None, 'loso_static_min_pf': None, 'loso_static_all_positive': False,
            'top1_trade': None, 'drop_top1_trade_static_pnl': None,
            'top1_year': None, 'drop_top1_year_static_pnl': None,
            'early_2010_2017_trades': 0, 'early_2010_2017_mean_pct': None,
            'late_2018_2025_trades': 0, 'late_2018_2025_mean_pct': None,
        }

    years = sorted({t['year'] for t in accepted_trades})
    stocks = sorted({t['code'] for t in accepted_trades})
    loyo_rows = [{'dropped_year': dy, 'net_pnl': round(sum(t['net_pnl'] for t in accepted_trades if t['year'] != dy), 2),
                  'pf': _calc_pf([t for t in accepted_trades if t['year'] != dy])}
                 for dy in years if any(t['year'] != dy for t in accepted_trades)]
    loso_rows = [{'dropped_stock': dc, 'net_pnl': round(sum(t['net_pnl'] for t in accepted_trades if t['code'] != dc), 2),
                  'pf': _calc_pf([t for t in accepted_trades if t['code'] != dc])}
                 for dc in stocks if any(t['code'] != dc for t in accepted_trades)]

    top1_trade = max(accepted_trades, key=lambda t: t['net_pnl'])
    drop_top1_trade_pnl = round(sum(t['net_pnl'] for t in accepted_trades) - top1_trade['net_pnl'], 2)
    year_pnls = {y: sum(t['net_pnl'] for t in accepted_trades if t['year'] == y) for y in years}
    best_year = max(year_pnls, key=year_pnls.get)
    drop_top1_year_pnl = round(sum(year_pnls.values()) - year_pnls[best_year], 2)

    early = [t['net_return_pct'] for t in accepted_trades if t['year'] <= 2017]
    late = [t['net_return_pct'] for t in accepted_trades if 2018 <= t['year'] <= 2025]
    loyo_min_pnl = min((r['net_pnl'] for r in loyo_rows), default=None)
    loyo_min_pf = min((r['pf'] for r in loyo_rows), default=None)
    loso_min_pnl = min((r['net_pnl'] for r in loso_rows), default=None)
    loso_min_pf = min((r['pf'] for r in loso_rows), default=None)

    return {
        'method': 'STATIC_CONTRIBUTION_DROP_NO_REPLAY',
        'active_years': len(years), 'active_stocks': len(stocks),
        'loyo_static_min_pnl': loyo_min_pnl, 'loyo_static_min_pf': loyo_min_pf,
        'loyo_static_all_positive': bool(loyo_rows) and loyo_min_pnl > 0 and loyo_min_pf > 1.0,
        'loso_static_min_pnl': loso_min_pnl, 'loso_static_min_pf': loso_min_pf,
        'loso_static_all_positive': bool(loso_rows) and loso_min_pnl > 0 and loso_min_pf > 1.0,
        'top1_trade': {'code': top1_trade['code'], 'entry_date': top1_trade['entry_date'], 'net_pnl': top1_trade['net_pnl']},
        'drop_top1_trade_static_pnl': drop_top1_trade_pnl,
        'top1_year': {'year': best_year, 'net_pnl': round(year_pnls[best_year], 2)},
        'drop_top1_year_static_pnl': drop_top1_year_pnl,
        'early_2010_2017_trades': len(early),
        'early_2010_2017_mean_pct': round(statistics.mean(early), 4) if early else None,
        'late_2018_2025_trades': len(late),
        'late_2018_2025_mean_pct': round(statistics.mean(late), 4) if late else None,
    }


def _summarize_replay_run(sim: dict, orig_keys: set[tuple[str, str]]) -> dict:
    """汇总一次留一重放账户结果，统计新增替补成交笔数与核心风险收益指标。"""
    new_keys = {_trade_key(t) for t in sim['accepted_trades']} | {_trade_key(t) for t in sim['open_mtm_list']}
    substituted = sorted(k for k in new_keys if k not in orig_keys)
    return {
        'valuation_reliability': sim.get('valuation_reliability', 'RELIABLE'),
        'final_nav': sim['final_nav'], 'total_net_pnl': sim['total_net_pnl'],
        'cagr_pct': sim['cagr_pct'], 'max_drawdown_pct': sim['max_drawdown_pct'],
        'calmar': sim['calmar'], 'profit_factor': sim['profit_factor'],
        'closed_trades': sim['closed_trades'], 'open_mtm_trades': sim['open_mtm_trades'],
        'rejected_account_count': sim['rejected_account_count'],
        'substituted_trades_count': len(substituted),
        'substituted_trade_keys': [f'{c}@{d}' for c, d in substituted[:20]],
    }


def _safe_min(vals: list) -> float | None:
    clean = [v for v in vals if v is not None]
    return min(clean) if len(clean) == len(vals) and clean else None


def _safe_max(vals: list) -> float | None:
    clean = [v for v in vals if v is not None]
    return max(clean) if len(clean) == len(vals) and clean else None


def calc_account_replay_leave_one(
    candidate_trades: list[dict],
    base_sim: dict,
    calendar: list[str],
    raw_prices: dict[str, dict],
    corp_actions_map: dict[str, dict[str, list[dict]]],
    initial_capital: float = 300000.0,
    cutoff_date: str | None = None,
) -> dict:
    """从完整候选机会流执行留一账户重放，允许替补成交并重算全部风险指标与簇统计。"""
    accepted = base_sim['accepted_trades']
    orig_keys = {_trade_key(t) for t in accepted} | {_trade_key(t) for t in base_sim['open_mtm_list']}
    cluster_stats = calc_cluster_effective_n_and_ci(accepted)

    if not accepted:
        return {
            'method': 'FULL_OPPORTUNITY_STREAM_ACCOUNT_REPLAY',
            'active_years': 0, 'active_stocks': 0,
            'cluster_stats': cluster_stats,
            'drop_top1_trade_replay': None,
            'loyo_replay_min_pnl': None, 'loyo_replay_min_pf': None,
            'loyo_replay_min_cagr_pct': None, 'loyo_replay_worst_dd_pct': None, 'loyo_replay_min_calmar': None,
            'loyo_replay_all_positive': False, 'loyo_replay_total_substitutions': 0,
            'loso_replay_min_pnl': None, 'loso_replay_min_pf': None,
            'loso_replay_min_cagr_pct': None, 'loso_replay_worst_dd_pct': None, 'loso_replay_min_calmar': None,
            'loso_replay_all_positive': False, 'loso_replay_total_substitutions': 0,
            'early_2010_2017_mean_pct': None, 'late_2018_2025_mean_pct': None,
        }

    years = sorted({t['year'] for t in accepted})
    stocks = sorted({t['code'] for t in accepted})

    top1_trade = max(accepted, key=lambda t: t['net_pnl'])
    top1_key = _trade_key(top1_trade)
    cand_no_top1 = [t for t in candidate_trades if _trade_key(t) != top1_key]
    sim_no_top1 = simulate_portfolio_account(
        cand_no_top1, calendar, initial_capital=initial_capital,
        raw_prices=raw_prices, corp_actions_map=corp_actions_map, cutoff_date=cutoff_date,
    )
    drop_top1_replay = {
        'dropped_trade': {'code': top1_trade['code'], 'entry_date': top1_trade['entry_date'], 'net_pnl': top1_trade['net_pnl']},
        **_summarize_replay_run(sim_no_top1, orig_keys),
    }

    loyo_details = []
    for dy in years:
        sub_cand = [t for t in candidate_trades if (t.get('entry_date') or '')[:4] != str(dy)]
        sim_y = simulate_portfolio_account(
            sub_cand, calendar, initial_capital=initial_capital,
            raw_prices=raw_prices, corp_actions_map=corp_actions_map, cutoff_date=cutoff_date,
        )
        loyo_details.append({'dropped_year': dy, **_summarize_replay_run(sim_y, orig_keys)})

    loso_details = []
    for dc in stocks:
        sub_cand = [t for t in candidate_trades if t.get('code') != dc]
        sim_c = simulate_portfolio_account(
            sub_cand, calendar, initial_capital=initial_capital,
            raw_prices=raw_prices, corp_actions_map=corp_actions_map, cutoff_date=cutoff_date,
        )
        loso_details.append({'dropped_stock': dc, **_summarize_replay_run(sim_c, orig_keys)})

    loyo_min_pnl = _safe_min([r['total_net_pnl'] for r in loyo_details])
    loyo_min_pf = _safe_min([r['profit_factor'] for r in loyo_details])
    loyo_min_cagr = _safe_min([r['cagr_pct'] for r in loyo_details])
    loyo_worst_dd = _safe_max([r['max_drawdown_pct'] for r in loyo_details])
    loyo_min_calmar = _safe_min([r['calmar'] for r in loyo_details])

    loso_min_pnl = _safe_min([r['total_net_pnl'] for r in loso_details])
    loso_min_pf = _safe_min([r['profit_factor'] for r in loso_details])
    loso_min_cagr = _safe_min([r['cagr_pct'] for r in loso_details])
    loso_worst_dd = _safe_max([r['max_drawdown_pct'] for r in loso_details])
    loso_min_calmar = _safe_min([r['calmar'] for r in loso_details])

    loyo_ok = (
        None not in (loyo_min_pnl, loyo_min_pf, loyo_min_cagr, loyo_worst_dd, loyo_min_calmar)
        and loyo_min_pnl > 0 and loyo_min_pf > 1.0 and loyo_min_cagr > 0
        and loyo_worst_dd < 25.0 and loyo_min_calmar > 0
    )
    loso_ok = (
        None not in (loso_min_pnl, loso_min_pf, loso_min_cagr, loso_worst_dd, loso_min_calmar)
        and loso_min_pnl > 0 and loso_min_pf > 1.0 and loso_min_cagr > 0
        and loso_worst_dd < 25.0 and loso_min_calmar > 0
    )

    early = [t['net_return_pct'] for t in accepted if t['year'] <= 2017]
    late = [t['net_return_pct'] for t in accepted if 2018 <= t['year'] <= 2025]

    return {
        'method': 'FULL_OPPORTUNITY_STREAM_ACCOUNT_REPLAY',
        'active_years': len(years), 'active_stocks': len(stocks),
        'cluster_stats': cluster_stats,
        'drop_top1_trade_replay': drop_top1_replay,
        'loyo_replay_min_pnl': loyo_min_pnl, 'loyo_replay_min_pf': loyo_min_pf,
        'loyo_replay_min_cagr_pct': loyo_min_cagr, 'loyo_replay_worst_dd_pct': loyo_worst_dd,
        'loyo_replay_min_calmar': loyo_min_calmar, 'loyo_replay_all_positive': loyo_ok,
        'loyo_replay_total_substitutions': sum(r['substituted_trades_count'] for r in loyo_details),
        'loyo_replay_by_year': loyo_details,
        'loso_replay_min_pnl': loso_min_pnl, 'loso_replay_min_pf': loso_min_pf,
        'loso_replay_min_cagr_pct': loso_min_cagr, 'loso_replay_worst_dd_pct': loso_worst_dd,
        'loso_replay_min_calmar': loso_min_calmar, 'loso_replay_all_positive': loso_ok,
        'loso_replay_total_substitutions': sum(r['substituted_trades_count'] for r in loso_details),
        'loso_replay_by_stock': loso_details,
        'early_2010_2017_mean_pct': round(statistics.mean(early), 4) if early else None,
        'late_2018_2025_mean_pct': round(statistics.mean(late), 4) if late else None,
    }


def run_dual_robustness(
    candidate_trades: list[dict],
    base_sim: dict,
    calendar: list[str],
    raw_prices: dict[str, dict],
    corp_actions_map: dict[str, dict[str, list[dict]]],
    initial_capital: float = 300000.0,
    cutoff_date: str | None = None,
) -> dict:
    """并列输出静态贡献剔除与完整机会流留一账户重放（含有效样本与簇区间）两种口径。"""
    return {
        'static_contribution_drop': calc_static_contribution_drop(base_sim['accepted_trades']),
        'account_replay_leave_one': calc_account_replay_leave_one(
            candidate_trades, base_sim, calendar, raw_prices, corp_actions_map,
            initial_capital=initial_capital, cutoff_date=cutoff_date,
        ),
    }
