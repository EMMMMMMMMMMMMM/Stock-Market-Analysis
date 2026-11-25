"""S2 严格同状态四组增量对照、S4 稳健性与 S5 自动裁定调度模块（R2/R3/R4 最终收口）。

核心约束：
1. 主比较严格仅使用同事前市场状态的 1-to-1 同长配对（见 s2_window_matcher.py）；
2. 异状态备用对照单列至 fallback_diff_state_diagnostic，严禁参与主比较与主裁定；
3. 缺少合格同状态对照时，向 S5 传入 pairing_audit 明确标记证据不足；
4. R1 截止日强隔离、R4 静态剔除与完整机会流留一重放并列、R2 唯一必需门槛集合裁定。
"""

from __future__ import annotations

from pathlib import Path
import statistics

from seasonality_v2.s0_protocol_and_adapt import write_json
from seasonality_v2.s2_window_matcher import _compute_pre_market_states, build_matched_observation_windows
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.s4_robustness_replay import calc_static_contribution_drop, run_dual_robustness
from seasonality_v2.s5_verdict_gates import evaluate_direction_verdict


def _calc_robustness_from_trades(accepted_trades: list[dict]) -> dict:
    """兼容旧版静态留一测试入口（内部委托 calc_static_contribution_drop）。"""
    s = calc_static_contribution_drop(accepted_trades)
    return {
        **s,
        'loyo_all_positive': s['loyo_static_all_positive'],
        'loyo_min_pnl': s['loyo_static_min_pnl'],
        'drop_top1_year_pnl': s['drop_top1_year_static_pnl'],
    }


def detect_trend_template(template_id: str, hfq_seq: list[dict], idx: int) -> bool:
    """严格基于 <= idx 前缀后复权量价判定走势模板是否触发（预热 >= 20 根）。"""
    if idx < 20:
        return False
    cur, prev, prev2 = hfq_seq[idx], hfq_seq[idx - 1], hfq_seq[idx - 2]
    ma5 = sum(hfq_seq[k]['close'] for k in range(idx - 4, idx + 1)) / 5.0
    ma20 = sum(hfq_seq[k]['close'] for k in range(idx - 19, idx + 1)) / 20.0
    c_10ago = hfq_seq[idx - 10]['close']
    if c_10ago <= 0 or (cur['close'] / c_10ago - 1.0) * 100.0 > 15.0:
        return False

    if template_id == 'T1_RECLAIM_MA5':
        if cur['close'] < ma20 * 0.90:
            return False
        had_below = any(
            hfq_seq[k]['close'] < (sum(hfq_seq[j]['close'] for j in range(k - 4, k + 1)) / 5.0)
            for k in range(idx - 4, idx) if k >= 4
        )
        return had_below and cur['close'] > ma5 and cur['close'] > prev['close']

    if template_id == 'T2_PULLBACK_SHRINK_STABILIZE':
        if not (ma5 > ma20 and cur['close'] > ma20):
            return False
        ma5_prev = sum(hfq_seq[k]['close'] for k in range(idx - 5, idx)) / 5.0
        ma5_vol = sum(hfq_seq[k]['volume'] for k in range(idx - 4, idx + 1)) / 5.0
        had_pullback = (prev['low'] <= ma5_prev * 1.01) or (prev['close'] < prev2['close'])
        shrink_stabilize = (cur['volume'] < ma5_vol) and (cur['close'] >= cur['open']) and (cur['close'] > prev['close'])
        return had_pullback and shrink_stabilize

    raise ValueError(f'未知走势模板: {template_id}')


def extract_window_group_signals(
    windows: list[dict],
    use_trend: bool,
    template_id: str,
    hfq_seqs: dict[str, list[dict]],
) -> tuple[list[dict], list[dict]]:
    """在同一观察窗母集上提取触发信号与未触发（等待现金）窗口列表。"""
    date_maps = {c: {b['date']: i for i, b in enumerate(seq)} for c, seq in hfq_seqs.items()}
    triggered, untriggered = [], []

    for w in windows:
        code = w['code']
        if not use_trend:
            triggered.append({'window_id': w['window_id'], 'pair_id': w.get('pair_id'), 'code': code, 'signal_date': w['anchor_signal_date']})
            continue
        seq = hfq_seqs.get(code, [])
        dmap = date_maps.get(code, {})
        hit_sd = None
        for sd in w['obs_signal_dates']:
            s_idx = dmap.get(sd)
            if s_idx is not None and detect_trend_template(template_id, seq, s_idx):
                hit_sd = sd
                break
        if hit_sd is not None:
            triggered.append({'window_id': w['window_id'], 'pair_id': w.get('pair_id'), 'code': code, 'signal_date': hit_sd})
        else:
            untriggered.append({'window_id': w['window_id'], 'pair_id': w.get('pair_id'), 'code': code, 'year': w['year'], 'label': w['label']})
    return triggered, untriggered


def _compact_account_metrics(sim: dict, opp_stats: dict) -> dict:
    """汇总四组对照账户指标及机会母集统计（触发/未触发/拒单/资金占用/估值可靠性）。"""
    return {
        'valuation_reliability': sim.get('valuation_reliability', 'RELIABLE'),
        'valuation_unknown_days': sim.get('valuation_unknown_days', 0),
        'observation_windows': opp_stats['observation_windows'],
        'triggered_opportunities': opp_stats['triggered_opportunities'],
        'untriggered_cash_windows': opp_stats['untriggered_cash_windows'],
        'closed_trades': sim['closed_trades'],
        'open_mtm_trades': sim['open_mtm_trades'],
        'delayed_exit_trades': sim['delayed_exit_trades'],
        'rejected_execution_count': sim['rejected_execution_count'],
        'rejected_account_count': sim['rejected_account_count'],
        'win_rate_pct': sim['win_rate_pct'],
        'mean_trade_return_pct': sim['mean_trade_return_pct'],
        'median_trade_return_pct': sim['median_trade_return_pct'],
        'total_net_pnl': sim['total_net_pnl'],
        'total_return_pct': sim['total_return_pct'],
        'cagr_pct': sim['cagr_pct'],
        'max_drawdown_pct': sim['max_drawdown_pct'],
        'calmar': sim['calmar'],
        'profit_factor': sim['profit_factor'],
        'total_fees_paid': sim['total_fees_paid'],
        'total_cash_dividends': sim['total_cash_dividends'],
        'capital_days': sim['capital_days'],
        'active_days_count': sim['active_days_count'],
        'avg_capital_exposure_pct': sim['avg_capital_exposure_pct'],
        'time_in_market_pct': sim['time_in_market_pct'],
    }


def _calc_missed_and_exposure_ref(g10_sim: dict, g11_sim: dict, g11_untriggered: list[dict]) -> dict:
    """计算 G11 未触发窗口对应的 G10 错失机会统计，以及事后等暴露归因参照（非可执行策略）。"""
    untrig_ids = {w['window_id'] for w in g11_untriggered}
    missed_trades = [t for t in g10_sim['accepted_trades'] if t.get('window_id') in untrig_ids]
    missed_rets = [t['net_return_pct'] for t in missed_trades]

    cd10, cd11 = g10_sim['capital_days'], g11_sim['capital_days']
    scale = (cd11 / cd10) if cd10 > 0 else None
    g10_scaled_pnl = round(g10_sim['total_net_pnl'] * scale, 2) if (scale is not None and g10_sim['total_net_pnl'] is not None) else None

    return {
        'missed_opportunities_in_untriggered_windows': {
            'untriggered_window_count': len(g11_untriggered),
            'g10_filled_in_those_windows': len(missed_trades),
            'g10_missed_win_rate_pct': round(100.0 * sum(1 for r in missed_rets if r > 0) / len(missed_rets), 2) if missed_rets else None,
            'g10_missed_mean_return_pct': round(statistics.mean(missed_rets), 4) if missed_rets else None,
            'g10_missed_total_pnl': round(sum(t['net_pnl'] for t in missed_trades), 2),
        },
        'ex_post_equal_exposure_reference': {
            'isExPostReferenceOnly': True,
            'executableStrategy': False,
            'g10_capital_days': cd10,
            'g11_capital_days': cd11,
            'exposure_ratio_g11_over_g10': round(scale, 4) if scale is not None else None,
            'g10_pnl_scaled_to_g11_exposure': g10_scaled_pnl,
            'g11_actual_pnl': g11_sim['total_net_pnl'],
            'g11_minus_scaled_g10_pnl': round(g11_sim['total_net_pnl'] - g10_scaled_pnl, 2) if (g10_scaled_pnl is not None and g11_sim['total_net_pnl'] is not None) else None,
        },
    }


def run_s2_s3_s4_s5(
    output_dir: Path,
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
) -> dict:
    """运行修复后的 S2/S3/S4/S5 全流程并落盘。"""
    cal_index = {d: i for i, d in enumerate(calendar)}
    cutoff_main = '2025-12-31'
    cal_2010_2025 = [d for d in calendar if '2010-01-01' <= d <= cutoff_main]
    cal_2026 = [d for d in calendar if d >= '2026-01-01']
    cutoff_2026 = cal_2026[-1] if cal_2026 else None

    direction_stocks = {
        'power_summer': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith('电力-')]),
        'coal_heating': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith(('煤炭', '天然气'))]),
        'retail_holiday': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith(('商贸零售', '旅游', '酒店'))]),
    }
    templates = ('T1_RECLAIM_MA5', 'T2_PULLBACK_SHRINK_STABILIZE')
    horizons = (5, 10, 15)

    def _run_group(
        triggered_items: list[dict],
        horizon: int,
        sub_cal: list[str],
        cutoff: str,
        slippage_bps: float = 10.0,
        include_daily: bool = False,
    ) -> tuple[list[dict], dict]:
        cands = []
        for item in triggered_items:
            c, sd = item['code'], item['signal_date']
            res = execute_single_signal(
                code=c, signal_date=sd, horizon=horizon,
                calendar=calendar, cal_index=cal_index,
                raw_bars=raw_prices.get(c, {}), raw_dates=raw_dates_map.get(c, []),
                hfq_bars=hfq_prices.get(c, {}), corp_actions_by_date=corp_actions_map.get(c, {}),
                bench_300=bench_300, bench_985=bench_985,
                notional_budget=30000.0, slippage_bps=slippage_bps, cutoff_date=cutoff,
            )
            res['window_id'] = item['window_id']
            res['pair_id'] = item.get('pair_id')
            cands.append(res)
        sim = simulate_portfolio_account(
            cands, sub_cal, initial_capital=300000.0,
            raw_prices=raw_prices, corp_actions_map=corp_actions_map,
            cutoff_date=cutoff, include_daily_series=include_daily,
        )
        return cands, sim

    s2_matrix, s4_robustness, s5_verdicts = [], [], []
    s3_ledgers, s3_daily_nav = {}, {}

    for direction, codes in direction_stocks.items():
        win_sets = build_matched_observation_windows(
            direction, codes, calendar, cal_index, hfq_seqs, holiday_rows, 2010, 2025, bench_300=bench_300
        )
        fb = win_sets['fallback_diff_state_diagnostic']

        for tpl in templates:
            trig_g00, untrig_g00 = extract_window_group_signals(win_sets['ordinary_windows'], False, tpl, hfq_seqs)
            trig_g10, untrig_g10 = extract_window_group_signals(win_sets['seasonal_windows'], False, tpl, hfq_seqs)
            trig_g01, untrig_g01 = extract_window_group_signals(win_sets['full_year_windows'], True, tpl, hfq_seqs)
            trig_g11, untrig_g11 = extract_window_group_signals(win_sets['seasonal_windows'], True, tpl, hfq_seqs)

            # 异状态备用对照单列诊断信号（不进主比较）
            fb_trig_g00, _ = extract_window_group_signals(fb['ordinary_windows'], False, tpl, hfq_seqs)
            fb_trig_g10, _ = extract_window_group_signals(fb['seasonal_windows'], False, tpl, hfq_seqs)

            group_defs = {
                'G00': (win_sets['ordinary_windows'], trig_g00, untrig_g00),
                'G10': (win_sets['seasonal_windows'], trig_g10, untrig_g10),
                'G01': (win_sets['full_year_windows'], trig_g01, untrig_g01),
                'G11': (win_sets['seasonal_windows'], trig_g11, untrig_g11),
            }

            for h in horizons:
                group_runs, group_metrics = {}, {}
                for grp, (wlist, trigs, untrigs) in group_defs.items():
                    cands, sim = _run_group(trigs, h, cal_2010_2025, cutoff_main, 10.0, include_daily=(h == 10 and grp == 'G11'))
                    opp_stats = {
                        'observation_windows': len(wlist),
                        'triggered_opportunities': len(trigs),
                        'untriggered_cash_windows': len(untrigs),
                    }
                    group_runs[grp] = (trigs, cands, sim, opp_stats)
                    group_metrics[grp] = _compact_account_metrics(sim, opp_stats)

                fb_diag_summary = None
                if h == 10:
                    _, fb_sim_g00 = _run_group(fb_trig_g00, h, cal_2010_2025, cutoff_main, 10.0, False)
                    _, fb_sim_g10 = _run_group(fb_trig_g10, h, cal_2010_2025, cutoff_main, 10.0, False)
                    fb_diag_summary = {
                        'isDiagnosticOnly': True,
                        'excludedFromPrimaryVerdict': True,
                        'pair_count': len(fb['seasonal_windows']),
                        'G00_fallback_diff_state': {
                            'closed_trades': fb_sim_g00['closed_trades'],
                            'mean_trade_return_pct': fb_sim_g00['mean_trade_return_pct'],
                            'total_net_pnl': fb_sim_g00['total_net_pnl'],
                        },
                        'G10_fallback_diff_state': {
                            'closed_trades': fb_sim_g10['closed_trades'],
                            'mean_trade_return_pct': fb_sim_g10['mean_trade_return_pct'],
                            'total_net_pnl': fb_sim_g10['total_net_pnl'],
                        },
                    }

                attr = _calc_missed_and_exposure_ref(group_runs['G10'][2], group_runs['G11'][2], untrig_g11)
                s2_matrix.append({
                    'direction': direction,
                    'template_id': tpl,
                    'horizon': h,
                    'is_primary_horizon': h == 10,
                    'stock_count': len(codes),
                    'pairing_audit': win_sets['pairing_audit'],
                    'fallback_diff_state_diagnostic': fb_diag_summary,
                    'unmatched_seasonal_windows': win_sets['unmatched_seasonal_windows'],
                    'groups': group_metrics,
                    'comparability_attribution': attr,
                })

                if h == 10:
                    key = f'{direction}__{tpl}__h10'
                    g11_trigs, g11_cands, g11_sim, _ = group_runs['G11']
                    s3_daily_nav[key] = g11_sim.pop('daily_nav_series', [])
                    s3_ledgers[key] = {
                        'direction': direction,
                        'template_id': tpl,
                        'horizon': h,
                        'cutoff_date': cutoff_main,
                        'st_history_known': False,
                        'summary': group_metrics['G11'],
                        'untriggered_windows': untrig_g11,
                        'accepted_trades': g11_sim['accepted_trades'],
                        'open_mtm_list': g11_sim['open_mtm_list'],
                        'rejected_execution_list': g11_sim['rejected_execution_list'],
                        'rejected_account_list': g11_sim['rejected_account_list'],
                    }

                    stress_grid = {}
                    for bps in (0.0, 10.0, 20.0, 30.0):
                        sim_s = g11_sim if bps == 10.0 else _run_group(g11_trigs, h, cal_2010_2025, cutoff_main, bps, False)[1]
                        stress_grid[f'slip_{int(bps)}bp'] = _compact_account_metrics(sim_s, group_runs['G11'][3])

                    dual_g11 = run_dual_robustness(
                        g11_cands, g11_sim, cal_2010_2025, raw_prices, corp_actions_map,
                        initial_capital=300000.0, cutoff_date=cutoff_main,
                    )
                    dual_g10 = run_dual_robustness(
                        group_runs['G10'][1], group_runs['G10'][2], cal_2010_2025, raw_prices, corp_actions_map,
                        initial_capital=300000.0, cutoff_date=cutoff_main,
                    )

                    d26_metrics = None
                    if cal_2026 and cutoff_2026:
                        w26 = build_matched_observation_windows(
                            direction, codes, calendar, cal_index, hfq_seqs, holiday_rows, 2026, 2026, bench_300=bench_300
                        )
                        tr26, un26 = extract_window_group_signals(w26['seasonal_windows'], True, tpl, hfq_seqs)
                        _, sim26 = _run_group(tr26, h, cal_2026, cutoff_2026, 10.0, False)
                        d26_metrics = _compact_account_metrics(sim26, {
                            'observation_windows': len(w26['seasonal_windows']),
                            'triggered_opportunities': len(tr26),
                            'untriggered_cash_windows': len(un26),
                        })

                    s4_robustness.append({
                        'direction': direction,
                        'template_id': tpl,
                        'horizon': h,
                        'g11_robustness': dual_g11,
                        'g10_robustness': dual_g10,
                        'g11_cost_stress': stress_grid,
                        'diagnostic_2026_not_oos': d26_metrics,
                    })

                    s5_verdicts.append(
                        evaluate_direction_verdict(
                            direction=direction,
                            template_id=tpl,
                            g_metrics=group_metrics,
                            rob_replay=dual_g11['account_replay_leave_one'],
                            stress_20bp=stress_grid['slip_20bp'],
                            st_history_known=False,
                            pairing_audit=win_sets['pairing_audit'],
                        )
                    )

    s2_out = {
        'status': 'S2_STRICT_SAME_STATE_FOUR_GROUP_COMPLETED',
        'isAdoptedInProduction': False,
        'preregistered_combinations': len(s2_matrix),
        'primary_horizon': 10,
        'matrix': s2_matrix,
    }
    s3_out = {
        'status': 'S3_RAW_MTM_EXECUTION_SIMULATED_CONSTRAINED',
        'cutoff_date': cutoff_main,
        'st_history_known': False,
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
        'ledgers': s3_ledgers,
    }
    s4_out = {
        'status': 'S4_DUAL_ROBUSTNESS_REPLAY_COMPLETED',
        'isAdoptedInProduction': False,
        'robustness': s4_robustness,
    }
    s5_out = {
        'status': 'S5_UNIFIED_GATE_VERDICT_ISSUED',
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
        'overall_governance_note': '本裁定仅基于同事前市场状态严格配对与唯一必需门槛集合自动生成，异状态备用对照单列诊断；仅约束已测样本、窗口与模板，生产隔离不变。',
        'verdicts': s5_verdicts,
    }

    write_json(output_dir / 's2_four_group_compare.json', s2_out)
    write_json(output_dir / 's3_execution_ledgers.json', s3_out)
    write_json(output_dir / 's3_daily_nav.json', {'cutoff_date': cutoff_main, 'series': s3_daily_nav})
    write_json(output_dir / 's4_robustness.json', s4_out)
    write_json(output_dir / 's5_verdict.json', s5_out)

    return {'s2': s2_out, 's3': s3_out, 's4': s4_out, 's5': s5_out}


__all__ = [
    '_calc_robustness_from_trades', '_compute_pre_market_states',
    'build_matched_observation_windows', 'detect_trend_template',
    'extract_window_group_signals', 'run_s2_s3_s4_s5',
]
