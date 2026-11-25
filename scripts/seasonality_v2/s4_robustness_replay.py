"""S4 稳健性复核模块：静态贡献剔除 + 完整机会流留一账户重放（R4 修复模块）。

核心硬约束：
1. 保留现有静态贡献剔除（static_contribution_drop），供与原结果横向对照；
2. 新增完整机会流留一账户重放（account_replay_leave_one）：剔除单年/单股/最高盈利单后，从完整候选流重新回放模拟账户，允许原被资金或重叠拒绝的候选单替补成交，完整重算现金、持仓、年化、PF、回撤与 Calmar；
3. 两种口径分别命名、并列输出，不得混用。
"""

from __future__ import annotations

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


def calc_static_contribution_drop(accepted_trades: list[dict]) -> dict:
    """静态贡献剔除：仅从既有已平仓列表中删除指定年份/个股/Top1 交易（不含账户替补）。"""
    if not accepted_trades:
        return {
            'method': 'STATIC_CONTRIBUTION_DROP_NO_REPLAY',
            'active_years': 0,
            'active_stocks': 0,
            'loyo_static_min_pnl': None,
            'loyo_static_min_pf': None,
            'loyo_static_all_positive': False,
            'loso_static_min_pnl': None,
            'loso_static_min_pf': None,
            'loso_static_all_positive': False,
            'top1_trade': None,
            'drop_top1_trade_static_pnl': None,
            'top1_year': None,
            'drop_top1_year_static_pnl': None,
            'early_2010_2017_trades': 0,
            'early_2010_2017_mean_pct': None,
            'late_2018_2025_trades': 0,
            'late_2018_2025_mean_pct': None,
        }

    years = sorted({t['year'] for t in accepted_trades})
    stocks = sorted({t['code'] for t in accepted_trades})

    loyo_rows = []
    for dy in years:
        sub = [t for t in accepted_trades if t['year'] != dy]
        if sub:
            loyo_rows.append({'dropped_year': dy, 'net_pnl': round(sum(t['net_pnl'] for t in sub), 2), 'pf': _calc_pf(sub)})

    loso_rows = []
    for dc in stocks:
        sub = [t for t in accepted_trades if t['code'] != dc]
        if sub:
            loso_rows.append({'dropped_stock': dc, 'net_pnl': round(sum(t['net_pnl'] for t in sub), 2), 'pf': _calc_pf(sub)})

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
        'active_years': len(years),
        'active_stocks': len(stocks),
        'loyo_static_min_pnl': loyo_min_pnl,
        'loyo_static_min_pf': loyo_min_pf,
        'loyo_static_all_positive': bool(loyo_rows) and loyo_min_pnl > 0 and loyo_min_pf > 1.0,
        'loso_static_min_pnl': loso_min_pnl,
        'loso_static_min_pf': loso_min_pf,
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
        'final_nav': sim['final_nav'],
        'total_net_pnl': sim['total_net_pnl'],
        'cagr_pct': sim['cagr_pct'],
        'max_drawdown_pct': sim['max_drawdown_pct'],
        'calmar': sim['calmar'],
        'profit_factor': sim['profit_factor'],
        'closed_trades': sim['closed_trades'],
        'open_mtm_trades': sim['open_mtm_trades'],
        'rejected_account_count': sim['rejected_account_count'],
        'substituted_trades_count': len(substituted),
        'substituted_trade_keys': [f'{c}@{d}' for c, d in substituted[:20]],
    }


def calc_account_replay_leave_one(
    candidate_trades: list[dict],
    base_sim: dict,
    calendar: list[str],
    raw_prices: dict[str, dict],
    corp_actions_map: dict[str, dict[str, list[dict]]],
    initial_capital: float = 300000.0,
    cutoff_date: str | None = None,
) -> dict:
    """从完整候选机会流执行留一账户重放，允许替补成交并重算全部账户风险指标。"""
    accepted = base_sim['accepted_trades']
    orig_keys = {_trade_key(t) for t in accepted} | {_trade_key(t) for t in base_sim['open_mtm_list']}

    if not accepted:
        return {
            'method': 'FULL_OPPORTUNITY_STREAM_ACCOUNT_REPLAY',
            'active_years': 0,
            'active_stocks': 0,
            'drop_top1_trade_replay': None,
            'loyo_replay_min_pnl': None,
            'loyo_replay_min_pf': None,
            'loyo_replay_min_cagr_pct': None,
            'loyo_replay_worst_dd_pct': None,
            'loyo_replay_all_positive': False,
            'loyo_replay_total_substitutions': 0,
            'loso_replay_min_pnl': None,
            'loso_replay_min_pf': None,
            'loso_replay_min_cagr_pct': None,
            'loso_replay_worst_dd_pct': None,
            'loso_replay_all_positive': False,
            'loso_replay_total_substitutions': 0,
            'early_2010_2017_mean_pct': None,
            'late_2018_2025_mean_pct': None,
        }

    years = sorted({t['year'] for t in accepted})
    stocks = sorted({t['code'] for t in accepted})

    # 1. 剔除最高单笔盈利后完整账户重放（允许替补）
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

    # 2. 年度留一完整账户重放（LOYO Replay）
    loyo_details = []
    for dy in years:
        sub_cand = [t for t in candidate_trades if (t.get('entry_date') or '')[:4] != str(dy)]
        sim_y = simulate_portfolio_account(
            sub_cand, calendar, initial_capital=initial_capital,
            raw_prices=raw_prices, corp_actions_map=corp_actions_map, cutoff_date=cutoff_date,
        )
        loyo_details.append({'dropped_year': dy, **_summarize_replay_run(sim_y, orig_keys)})

    # 3. 个股留一完整账户重放（LOSO Replay）
    loso_details = []
    for dc in stocks:
        sub_cand = [t for t in candidate_trades if t.get('code') != dc]
        sim_c = simulate_portfolio_account(
            sub_cand, calendar, initial_capital=initial_capital,
            raw_prices=raw_prices, corp_actions_map=corp_actions_map, cutoff_date=cutoff_date,
        )
        loso_details.append({'dropped_stock': dc, **_summarize_replay_run(sim_c, orig_keys)})

    loyo_min_pnl = min(r['total_net_pnl'] for r in loyo_details)
    loyo_min_pf = min(r['profit_factor'] for r in loyo_details)
    loyo_min_cagr = min(r['cagr_pct'] for r in loyo_details)
    loyo_worst_dd = max(r['max_drawdown_pct'] for r in loyo_details)

    loso_min_pnl = min(r['total_net_pnl'] for r in loso_details)
    loso_min_pf = min(r['profit_factor'] for r in loso_details)
    loso_min_cagr = min(r['cagr_pct'] for r in loso_details)
    loso_worst_dd = max(r['max_drawdown_pct'] for r in loso_details)

    early = [t['net_return_pct'] for t in accepted if t['year'] <= 2017]
    late = [t['net_return_pct'] for t in accepted if 2018 <= t['year'] <= 2025]

    return {
        'method': 'FULL_OPPORTUNITY_STREAM_ACCOUNT_REPLAY',
        'active_years': len(years),
        'active_stocks': len(stocks),
        'drop_top1_trade_replay': drop_top1_replay,
        'loyo_replay_min_pnl': loyo_min_pnl,
        'loyo_replay_min_pf': loyo_min_pf,
        'loyo_replay_min_cagr_pct': loyo_min_cagr,
        'loyo_replay_worst_dd_pct': loyo_worst_dd,
        'loyo_replay_all_positive': (loyo_min_pnl > 0) and (loyo_min_pf > 1.0) and (loyo_min_cagr > 0),
        'loyo_replay_total_substitutions': sum(r['substituted_trades_count'] for r in loyo_details),
        'loyo_replay_by_year': loyo_details,
        'loso_replay_min_pnl': loso_min_pnl,
        'loso_replay_min_pf': loso_min_pf,
        'loso_replay_min_cagr_pct': loso_min_cagr,
        'loso_replay_worst_dd_pct': loso_worst_dd,
        'loso_replay_all_positive': (loso_min_pnl > 0) and (loso_min_pf > 1.0),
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
    """并列输出静态贡献剔除与完整机会流留一账户重放两种口径。"""
    return {
        'static_contribution_drop': calc_static_contribution_drop(base_sim['accepted_trades']),
        'account_replay_leave_one': calc_account_replay_leave_one(
            candidate_trades, base_sim, calendar, raw_prices, corp_actions_map,
            initial_capital=initial_capital, cutoff_date=cutoff_date,
        ),
    }
