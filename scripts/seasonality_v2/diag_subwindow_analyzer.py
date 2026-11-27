"""seasonality-v2 子窗口拆分与价格/账户双口径诊断模块。

职责：
1. 将三大方向拆分为 10 个独立子窗口（电力 M05/M06/M07、煤炭 M08/M09/M10/M11、零售 春节/五一/国庆），
   同时覆盖 5/10/15 交易日，严禁只报最优组合；
2. 严格分离“价格描述统计（后复权绝对收益、双基准超额、同状态普通窗配对、正负年份）”
   与“扣费可执行账户统计（原始价撮合、费用、分红占比、CAGR/回撤/Calmar）”；
3. 对每个子窗口执行年份簇与股票簇 95% 块自助法区间、前后时段（2010-2017 vs 2018-2025）、
   留一年（LOYO）、留一股（LOSO）及剔除最大贡献敏感性检验。
"""

from __future__ import annotations

import statistics

from seasonality_v2.s1_seasonality_map import _calc_window_return
from seasonality_v2.s2_window_matcher import build_matched_observation_windows
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.s4_robustness_replay import _block_bootstrap_ci

SUBWINDOW_SPECS = (
    ('power_summer', 'M05', '电力-5月'),
    ('power_summer', 'M06', '电力-6月'),
    ('power_summer', 'M07', '电力-7月'),
    ('coal_heating', 'M08', '煤炭能源-8月'),
    ('coal_heating', 'M09', '煤炭能源-9月'),
    ('coal_heating', 'M10', '煤炭能源-10月'),
    ('coal_heating', 'M11', '煤炭能源-11月'),
    ('retail_holiday', '春节', '零售出行-春节前'),
    ('retail_holiday', '五一', '零售出行-五一前'),
    ('retail_holiday', '国庆', '零售出行-国庆前'),
)


def _safe_mean(vals: list[float]) -> float | None:
    return round(statistics.mean(vals), 4) if vals else None


def _safe_median(vals: list[float]) -> float | None:
    return round(statistics.median(vals), 4) if vals else None


def _sensitivity_from_obs(obs_rows: list[dict], value_key: str, seed_base: int = 20261125) -> dict:
    """对子窗口观测行执行年份簇/股票簇 95% CI、前后时段、LOYO、LOSO 与剔除最大贡献检查。"""
    valid = [r for r in obs_rows if r.get(value_key) is not None]
    if not valid:
        return {
            'obs_count': 0, 'year_count': 0, 'stock_count': 0,
            'year_cluster_ci95': _block_bootstrap_ci({}),
            'stock_cluster_ci95': _block_bootstrap_ci({}),
            'early_2010_2017_mean': None, 'late_2018_2025_mean': None,
            'both_halves_positive': False,
            'loyo_min_mean': None, 'loyo_all_positive': False,
            'loso_min_mean': None, 'loso_all_positive': False,
            'drop_top1_obs_mean': None, 'drop_top1_year_mean': None,
            'top1_year': None, 'top1_stock': None,
        }

    by_year: dict[int, list[float]] = {}
    by_stock: dict[str, list[float]] = {}
    for r in valid:
        v = float(r[value_key])
        by_year.setdefault(int(r['year']), []).append(v)
        by_stock.setdefault(r['code'], []).append(v)

    years = sorted(by_year.keys())
    stocks = sorted(by_stock.keys())
    vals = [float(r[value_key]) for r in valid]

    early = [float(r[value_key]) for r in valid if int(r['year']) <= 2017]
    late = [float(r[value_key]) for r in valid if 2018 <= int(r['year']) <= 2025]
    e_mean, l_mean = _safe_mean(early), _safe_mean(late)

    loyo_means = [
        statistics.mean([float(r[value_key]) for r in valid if int(r['year']) != dy])
        for dy in years if any(int(r['year']) != dy for r in valid)
    ]
    loso_means = [
        statistics.mean([float(r[value_key]) for r in valid if r['code'] != dc])
        for dc in stocks if any(r['code'] != dc for r in valid)
    ]

    top1_idx = max(range(len(vals)), key=lambda i: vals[i])
    drop_top1_obs = [v for i, v in enumerate(vals) if i != top1_idx]
    best_year = max(years, key=lambda y: statistics.mean(by_year[y]))
    drop_top1_yr = [float(r[value_key]) for r in valid if int(r['year']) != best_year]
    best_stock = max(stocks, key=lambda c: statistics.mean(by_stock[c]))

    loyo_min = round(min(loyo_means), 4) if loyo_means else None
    loso_min = round(min(loso_means), 4) if loso_means else None

    return {
        'obs_count': len(valid),
        'year_count': len(years),
        'stock_count': len(stocks),
        'year_cluster_ci95': _block_bootstrap_ci(by_year, seed=seed_base),
        'stock_cluster_ci95': _block_bootstrap_ci(by_stock, seed=seed_base + 1),
        'early_2010_2017_mean': e_mean,
        'late_2018_2025_mean': l_mean,
        'both_halves_positive': bool(e_mean is not None and l_mean is not None and e_mean > 0 and l_mean > 0),
        'loyo_min_mean': loyo_min,
        'loyo_all_positive': bool(loyo_min is not None and loyo_min > 0),
        'loso_min_mean': loso_min,
        'loso_all_positive': bool(loso_min is not None and loso_min > 0),
        'drop_top1_obs_mean': _safe_mean(drop_top1_obs),
        'drop_top1_year_mean': _safe_mean(drop_top1_yr),
        'top1_year': {'year': best_year, 'year_mean': round(statistics.mean(by_year[best_year]), 4)},
        'top1_stock': {'code': best_stock, 'stock_mean': round(statistics.mean(by_stock[best_stock]), 4)},
    }


def _evaluate_subwindow_horizon(
    sub_all_windows: list[dict],
    sub_paired_sw: list[dict],
    paired_ow_by_id: dict[str, dict],
    horizon: int,
    calendar: list[str],
    cal_index: dict[str, int],
    cal_2010_2025: list[str],
    raw_prices: dict[str, dict],
    raw_dates_map: dict[str, list[str]],
    hfq_prices: dict[str, dict],
    corp_actions_map: dict[str, dict[str, list[dict]]],
    bench_300: dict,
    bench_985: dict,
    cutoff_main: str = '2025-12-31',
) -> dict:
    """计算单个子窗口在指定持有期下的价格描述统计、同状态普通窗对照与扣费可执行账户。"""
    # 1. 价格层描述统计（后复权，严格与扣费账户分开）
    price_obs = []
    for w in sub_all_windows:
        sd = w['anchor_signal_date']
        if sd not in cal_index:
            continue
        entry_idx = cal_index[sd] + 1
        r = _calc_window_return(hfq_prices.get(w['code'], {}), calendar, entry_idx, horizon)
        if r is None:
            continue
        b3 = _calc_window_return(bench_300, calendar, entry_idx, horizon)
        b9 = _calc_window_return(bench_985, calendar, entry_idx, horizon)
        price_obs.append({
            'window_id': w['window_id'], 'code': w['code'], 'year': int(w['year']),
            'ret_pct': r,
            'ex300_pp': (r - b3) if b3 is not None else None,
            'ex985_pp': (r - b9) if b9 is not None else None,
        })

    # 按年份汇总成功与失败年份，并同步计算“年度等权均值”与“观测等权均值”防口径混淆
    yr_groups: dict[int, list[float]] = {}
    for row in price_obs:
        yr_groups.setdefault(row['year'], []).append(row['ret_pct'])
    yr_means = [statistics.mean(yr_groups[y]) for y in sorted(yr_groups.keys())]
    pos_years = sorted(y for y, vs in yr_groups.items() if statistics.mean(vs) > 0)
    neg_years = sorted(y for y, vs in yr_groups.items() if statistics.mean(vs) <= 0)

    # 同状态 1-to-1 配对普通窗价格对照
    paired_obs = []
    for sw in sub_paired_sw:
        pid = sw.get('pair_id')
        ow = paired_ow_by_id.get(pid)
        if not ow or sw['anchor_signal_date'] not in cal_index or ow['anchor_signal_date'] not in cal_index:
            continue
        rs = _calc_window_return(hfq_prices.get(sw['code'], {}), calendar, cal_index[sw['anchor_signal_date']] + 1, horizon)
        ro = _calc_window_return(hfq_prices.get(ow['code'], {}), calendar, cal_index[ow['anchor_signal_date']] + 1, horizon)
        if rs is None or ro is None:
            continue
        paired_obs.append({
            'pair_id': pid, 'code': sw['code'], 'year': int(sw['year']),
            'seasonal_pct': rs, 'ordinary_pct': ro, 'spread_pp': rs - ro,
        })

    rets = [r['ret_pct'] for r in price_obs]
    ex300 = [r['ex300_pp'] for r in price_obs if r['ex300_pp'] is not None]
    ex985 = [r['ex985_pp'] for r in price_obs if r['ex985_pp'] is not None]
    ord_rets = [r['ordinary_pct'] for r in paired_obs]
    spreads = [r['spread_pp'] for r in paired_obs]

    price_desc = {
        'role': 'PRICE_LEVEL_DESCRIPTIVE_HFQ_SEPARATE_FROM_ACCOUNT',
        'obs_count': len(price_obs),
        'mean_return_pct': _safe_mean(rets),
        'observation_equal_weight_mean_pct': _safe_mean(rets),
        'yearly_equal_weight_mean_pct': _safe_mean(yr_means),
        'median_return_pct': _safe_median(rets),
        'win_rate_obs_pct': round(100.0 * sum(1 for v in rets if v > 0) / len(rets), 2) if rets else None,
        'excess_000300_mean_pp': _safe_mean(ex300),
        'excess_000985_mean_pp': _safe_mean(ex985),
        'year_count': len(yr_groups),
        'positive_years': pos_years,
        'negative_years': neg_years,
        'win_rate_years_pct': round(100.0 * len(pos_years) / len(yr_groups), 2) if yr_groups else None,
        'paired_same_state_count': len(paired_obs),
        'paired_seasonal_mean_pct': _safe_mean([r['seasonal_pct'] for r in paired_obs]),
        'paired_ordinary_mean_pct': _safe_mean(ord_rets),
        'paired_spread_vs_ordinary_pp': _safe_mean(spreads),
        'sensitivity_absolute': _sensitivity_from_obs(price_obs, 'ret_pct', seed_base=20261125 + horizon),
        'sensitivity_excess_000300': _sensitivity_from_obs(price_obs, 'ex300_pp', seed_base=20261225 + horizon),
        'sensitivity_paired_vs_ordinary': _sensitivity_from_obs(paired_obs, 'spread_pp', seed_base=20261325 + horizon),
    }

    # 2. 扣费可执行账户统计（复用已审计执行引擎，原始价 + 费用 + 公司行动独立入账）
    cands = []
    for w in sub_all_windows:
        c = w['code']
        tr = execute_single_signal(
            code=c, signal_date=w['anchor_signal_date'], horizon=horizon,
            calendar=calendar, cal_index=cal_index,
            raw_bars=raw_prices.get(c, {}), raw_dates=raw_dates_map.get(c, []),
            hfq_bars=hfq_prices.get(c, {}), corp_actions_by_date=corp_actions_map.get(c, {}),
            bench_300=bench_300, bench_985=bench_985,
            notional_budget=30000.0, slippage_bps=10.0, cutoff_date=cutoff_main,
        )
        tr['window_id'] = w['window_id']
        cands.append(tr)

    sim = simulate_portfolio_account(
        cands, cal_2010_2025, initial_capital=300000.0,
        raw_prices=raw_prices, corp_actions_map=corp_actions_map, cutoff_date=cutoff_main,
    )
    pnl = sim['total_net_pnl']
    divs = sim['total_cash_dividends']
    div_share = round(100.0 * divs / pnl, 2) if (pnl is not None and pnl > 1e-6) else None

    account_stats = {
        'role': 'AFTER_COST_EXECUTABLE_ACCOUNT_RAW_PRICE_SEPARATE_FROM_PRICE',
        'observation_windows': len(sub_all_windows),
        'closed_trades': sim['closed_trades'],
        'rejected_execution_count': sim['rejected_execution_count'],
        'rejected_account_count': sim['rejected_account_count'],
        'win_rate_pct': sim['win_rate_pct'],
        'mean_trade_return_pct': sim['mean_trade_return_pct'],
        'median_trade_return_pct': sim['median_trade_return_pct'],
        'total_net_pnl': pnl,
        'cagr_pct': sim['cagr_pct'],
        'max_drawdown_pct': sim['max_drawdown_pct'],
        'calmar': sim['calmar'],
        'profit_factor': sim['profit_factor'],
        'total_fees_paid': sim['total_fees_paid'],
        'total_cash_dividends': divs,
        'dividend_share_of_positive_pnl_pct': div_share,
        'valuation_reliability': sim.get('valuation_reliability', 'RELIABLE'),
    }

    return {'horizon': horizon, 'price_descriptive': price_desc, 'after_cost_executable_account': account_stats}


def analyze_all_subwindows(
    calendar: list[str],
    raw_prices: dict[str, dict],
    raw_dates_map: dict[str, list[str]],
    hfq_prices: dict[str, dict],
    hfq_seqs: dict[str, list[dict]],
    corp_actions_map: dict[str, dict[str, list[dict]]],
    bench_300: dict,
    bench_985: dict,
    stock_meta: list[dict],
    holiday_rows: list[dict],
    horizons: tuple[int, ...] = (5, 10, 15),
) -> dict:
    """运行全部 10 个拆分季节子窗口 × 5/10/15 日的完整诊断分析。"""
    cal_index = {d: i for i, d in enumerate(calendar)}
    cal_2010_2025 = [d for d in calendar if '2010-01-01' <= d <= '2025-12-31']

    direction_stocks = {
        'power_summer': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith('电力-')]),
        'coal_heating': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith(('煤炭', '天然气'))]),
        'retail_holiday': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith(('商贸零售', '旅游', '酒店'))]),
    }

    win_cache = {
        d: build_matched_observation_windows(
            d, codes, calendar, cal_index, hfq_seqs, holiday_rows, 2010, 2025, bench_300=bench_300
        )
        for d, codes in direction_stocks.items()
    }

    subwindow_results = []
    for direction, label, zh_name in SUBWINDOW_SPECS:
        wset = win_cache[direction]
        sub_all = [w for w in wset['all_eligible_seasonal_windows'] if w['label'] == label]
        sub_paired_sw = [w for w in wset['seasonal_windows'] if w['label'] == label]
        paired_ow_by_id = {w['pair_id']: w for w in wset['ordinary_windows'] if w.get('pair_id')}

        by_horizon = {}
        for h in horizons:
            by_horizon[f'h{h}'] = _evaluate_subwindow_horizon(
                sub_all, sub_paired_sw, paired_ow_by_id, h,
                calendar, cal_index, cal_2010_2025,
                raw_prices, raw_dates_map, hfq_prices, corp_actions_map,
                bench_300, bench_985,
            )

        # 跨持有期一致性检查（5/10/15 日价格均值与普通窗配对差是否同向为正）
        h_means = [by_horizon[f'h{h}']['price_descriptive']['mean_return_pct'] for h in horizons]
        h_spreads = [by_horizon[f'h{h}']['price_descriptive']['paired_spread_vs_ordinary_pp'] for h in horizons]
        subwindow_results.append({
            'direction': direction,
            'subwindow_label': label,
            'zh_name': zh_name,
            'stock_codes': direction_stocks[direction],
            'stock_count': len(direction_stocks[direction]),
            'eligible_window_count': len(sub_all),
            'paired_same_state_window_count': len(sub_paired_sw),
            'horizons_all_positive_price': all(v is not None and v > 0 for v in h_means),
            'horizons_all_beat_ordinary': all(v is not None and v > 0 for v in h_spreads),
            'horizons': by_horizon,
        })

    return {
        'monthly_scan_scope_note': '既有月度宽扫为月初首个交易日开盘进入后持有 5/10/15 实际交易日，不代表整个自然月或完整季节路径。',
        'sample_universe_scope_note': '当前 22 股为固定代表股，历史 ST 状态未知且非全市场 PIT 历史成分，结论不可外推至全行业或全 A 股。',
        'history_exposure_note': '2010-2025 全部历史与 2026 案例均已被研究接触，严禁重新包装为未见样本外。',
        'subwindow_count': len(subwindow_results),
        'subwindows': subwindow_results,
    }
