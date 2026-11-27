"""S2 零前视可执行账户 + 共同窗四组归因对照 + S4 稳健性与 S5 裁定调度模块（P1-1 / P2-5 完整版）。

核心保证：
1. P1-1 零前视分离：可执行策略账户（G10_EXECUTABLE / G11_EXECUTABLE）严格运行在全部事前合格季节窗（all_eligible_seasonal_windows）上，绝不用未来普通月或未来基准回头删除季节窗；
2. P2-5 共同窗口四组归因：在严格 1-to-1 同状态配对窗（matched_ordinary_windows / matched_seasonal_windows）上，同时运行 G00_MATCHED_ANCHOR、G01_MATCHED_ORD_TREND（普通窗走势触发）、G10_MATCHED_ANCHOR、G11_MATCHED_TREND 四组，并保留全年 G01_FULL_YEAR_TREND 参照；
3. 明确区分“已成交单笔平均净收益”与“账户年化 CAGR”，异状态备用对照单列诊断；
4. R4 双口径留一（含有效样本与簇区间）与 R2 14 项唯一必需门槛联动裁定。
"""

from __future__ import annotations

from pathlib import Path
import statistics

from seasonality_v2.s0_protocol_and_adapt import write_json
from seasonality_v2.s2_window_matcher import _compute_pre_market_states, build_matched_observation_windows
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.s4_robustness_replay import (
    calc_paired_increment_cluster_ci, calc_static_contribution_drop, run_dual_robustness,
)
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
    """汇总账户指标及机会母集统计（明确区分已成交单笔均收益与账户年化 CAGR）。"""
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
    """运行零前视可执行账户 + 共同窗四组归因 + 双口径留一与 14 项唯一门槛裁定。"""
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
        all_exec_sw = win_sets['all_eligible_seasonal_windows']
        matched_sw = win_sets['seasonal_windows']
        matched_ow = win_sets['ordinary_windows']
        full_yr_w = win_sets['full_year_windows']
        fb = win_sets['fallback_diff_state_diagnostic']

        for tpl in templates:
            # A. 零前视可执行策略账户（全部事前合格季节窗，绝不受未来普通月或未来基准影响）
            ex_g10_trig, ex_g10_untrig = extract_window_group_signals(all_exec_sw, False, tpl, hfq_seqs)
            ex_g11_trig, ex_g11_untrig = extract_window_group_signals(all_exec_sw, True, tpl, hfq_seqs)

            # B. 严格共同窗四组归因对照（同一批 1-to-1 同状态配对窗：普通窗锚点/普通窗走势/季节窗锚点/季节窗走势）
            mc_g00_trig, mc_g00_untrig = extract_window_group_signals(matched_ow, False, tpl, hfq_seqs)
            mc_g01_trig, mc_g01_untrig = extract_window_group_signals(matched_ow, True, tpl, hfq_seqs)
            mc_g10_trig, mc_g10_untrig = extract_window_group_signals(matched_sw, False, tpl, hfq_seqs)
            mc_g11_trig, mc_g11_untrig = extract_window_group_signals(matched_sw, True, tpl, hfq_seqs)

            # C. 全年 12 个自然月走势参照 & 异状态备用诊断
            fy_g01_trig, fy_g01_untrig = extract_window_group_signals(full_yr_w, True, tpl, hfq_seqs)
            fb_g00_trig, _ = extract_window_group_signals(fb['ordinary_windows'], False, tpl, hfq_seqs)
            fb_g10_trig, _ = extract_window_group_signals(fb['seasonal_windows'], False, tpl, hfq_seqs)

            for h in horizons:
                def _eval(wlist, trigs, untrigs, inc_daily=False):
                    cands, sim = _run_group(trigs, h, cal_2010_2025, cutoff_main, 10.0, include_daily=inc_daily)
                    stats = {'observation_windows': len(wlist), 'triggered_opportunities': len(trigs), 'untriggered_cash_windows': len(untrigs)}
                    return trigs, cands, sim, stats, _compact_account_metrics(sim, stats)

                # 可执行账户（无前视）
                ex10_t, ex10_c, ex10_s, ex10_st, ex10_m = _eval(all_exec_sw, ex_g10_trig, ex_g10_untrig, False)
                ex11_t, ex11_c, ex11_s, ex11_st, ex11_m = _eval(all_exec_sw, ex_g11_trig, ex_g11_untrig, inc_daily=(h == 10))
                # 共同窗四组归因
                _, _, mc00_s, _, mc00_m = _eval(matched_ow, mc_g00_trig, mc_g00_untrig, False)
                _, _, mc01_s, _, mc01_m = _eval(matched_ow, mc_g01_trig, mc_g01_untrig, False)
                _, _, mc10_s, _, mc10_m = _eval(matched_sw, mc_g10_trig, mc_g10_untrig, False)
                _, _, mc11_s, _, mc11_m = _eval(matched_sw, mc_g11_trig, mc_g11_untrig, False)
                # 全年走势参照
                _, _, fy01_s, _, fy01_m = _eval(full_yr_w, fy_g01_trig, fy_g01_untrig, False)

                fb_diag_summary = None
                if h == 10:
                    _, fb_sim_g00 = _run_group(fb_g00_trig, h, cal_2010_2025, cutoff_main, 10.0, False)
                    _, fb_sim_g10 = _run_group(fb_g10_trig, h, cal_2010_2025, cutoff_main, 10.0, False)
                    fb_diag_summary = {
                        'isDiagnosticOnly': True, 'excludedFromPrimaryVerdict': True,
                        'pair_count': len(fb['seasonal_windows']),
                        'G00_fallback_diff_state': {'closed_trades': fb_sim_g00['closed_trades'], 'mean_trade_return_pct': fb_sim_g00['mean_trade_return_pct'], 'total_net_pnl': fb_sim_g00['total_net_pnl']},
                        'G10_fallback_diff_state': {'closed_trades': fb_sim_g10['closed_trades'], 'mean_trade_return_pct': fb_sim_g10['mean_trade_return_pct'], 'total_net_pnl': fb_sim_g10['total_net_pnl']},
                    }

                # 顶层 groups 保留标准四组键：G00/G01 使用共同窗严格对照（G00=普通窗锚点，G01=普通窗走势），G10/G11 使用零前视可执行全季节窗
                groups_primary = {'G00': mc00_m, 'G01': mc01_m, 'G10': ex10_m, 'G11': ex11_m}
                common_win_4grp = {
                    'role': 'EX_POST_MATCHED_COMMON_WINDOW_ATTRIBUTION_ONLY',
                    'G00_matched_ordinary_anchor': mc00_m,
                    'G01_matched_ordinary_trend': mc01_m,
                    'G10_matched_seasonal_anchor': mc10_m,
                    'G11_matched_seasonal_trend': mc11_m,
                    'G01_full_year_trend_reference': fy01_m,
                }
                attr = _calc_missed_and_exposure_ref(ex10_s, ex11_s, ex_g11_untrig)

                s2_matrix.append({
                    'direction': direction, 'template_id': tpl, 'horizon': h,
                    'is_primary_horizon': h == 10, 'stock_count': len(codes),
                    'pairing_audit': win_sets['pairing_audit'],
                    'executable_accounts': {'G10_executable_all_seasonal': ex10_m, 'G11_executable_all_seasonal': ex11_m},
                    'matched_common_window_comparison': common_win_4grp,
                    'fallback_diff_state_diagnostic': fb_diag_summary,
                    'unmatched_seasonal_windows': win_sets['unmatched_seasonal_windows'],
                    'groups': groups_primary,
                    'comparability_attribution': attr,
                })

                if h == 10:
                    key = f'{direction}__{tpl}__h10'
                    s3_daily_nav[key] = ex11_s.pop('daily_nav_series', [])
                    s3_ledgers[key] = {
                        'direction': direction, 'template_id': tpl, 'horizon': h,
                        'cutoff_date': cutoff_main, 'st_history_known': False,
                        'universe_role': 'ALL_PREKNOWN_ELIGIBLE_SEASONAL_WINDOWS_NO_LOOKAHEAD',
                        'summary': ex11_m, 'untriggered_windows': ex_g11_untrig,
                        'accepted_trades': ex11_s['accepted_trades'],
                        'open_mtm_list': ex11_s['open_mtm_list'],
                        'rejected_execution_list': ex11_s['rejected_execution_list'],
                        'rejected_account_list': ex11_s['rejected_account_list'],
                    }

                    stress_grid = {}
                    for bps in (0.0, 10.0, 20.0, 30.0):
                        sim_s = ex11_s if bps == 10.0 else _run_group(ex11_t, h, cal_2010_2025, cutoff_main, bps, False)[1]
                        stress_grid[f'slip_{int(bps)}bp'] = _compact_account_metrics(sim_s, ex11_st)

                    dual_g11 = run_dual_robustness(
                        ex11_c, ex11_s, cal_2010_2025, raw_prices, corp_actions_map,
                        initial_capital=300000.0, cutoff_date=cutoff_main,
                    )
                    dual_g10 = run_dual_robustness(
                        ex10_c, ex10_s, cal_2010_2025, raw_prices, corp_actions_map,
                        initial_capital=300000.0, cutoff_date=cutoff_main,
                    )

                    d26_metrics = None
                    if cal_2026 and cutoff_2026:
                        w26 = build_matched_observation_windows(
                            direction, codes, calendar, cal_index, hfq_seqs, holiday_rows, 2026, 2026, bench_300=bench_300
                        )
                        tr26, un26 = extract_window_group_signals(w26['all_eligible_seasonal_windows'], True, tpl, hfq_seqs)
                        _, sim26 = _run_group(tr26, h, cal_2026, cutoff_2026, 10.0, False)
                        d26_metrics = _compact_account_metrics(sim26, {
                            'observation_windows': len(w26['all_eligible_seasonal_windows']),
                            'triggered_opportunities': len(tr26), 'untriggered_cash_windows': len(un26),
                        })

                    paired_inc_ci = calc_paired_increment_cluster_ci(
                        matched_sw, mc11_s['accepted_trades'], mc00_s['accepted_trades'],
                        mc10_s['accepted_trades'], mc01_s['accepted_trades'],
                    )

                    s4_robustness.append({
                        'direction': direction, 'template_id': tpl, 'horizon': h,
                        'g11_robustness': dual_g11, 'g10_robustness': dual_g10,
                        'paired_increment_cluster_ci': paired_inc_ci,
                        'g11_cost_stress': stress_grid, 'diagnostic_2026_not_oos': d26_metrics,
                    })

                    # P1-1 修复：S5 严格分离共同窗 4 组（增量门槛）与全部事前合格季节窗（可执行账户质量/成本/留一门槛）
                    common_win_4 = {'G00': mc00_m, 'G01': mc01_m, 'G10': mc10_m, 'G11': mc11_m}
                    s5_verdicts.append(
                        evaluate_direction_verdict(
                            direction=direction, template_id=tpl,
                            g_metrics=common_win_4,
                            rob_replay=dual_g11['account_replay_leave_one'],
                            stress_20bp=stress_grid['slip_20bp'],
                            st_history_known=False,
                            pairing_audit=win_sets['pairing_audit'],
                            common_window_metrics=common_win_4,
                            executable_g11_metrics=ex11_m,
                            paired_increment_ci=paired_inc_ci,
                        )
                    )

    s2_out = {
        'status': 'S2_ZERO_LOOKAHEAD_EXEC_AND_COMMON_WINDOW_COMPLETED',
        'isAdoptedInProduction': False, 'preregistered_combinations': len(s2_matrix),
        'primary_horizon': 10, 'matrix': s2_matrix,
    }
    s3_out = {
        'status': 'S3_RAW_MTM_EXECUTION_ZERO_LOOKAHEAD_CONSTRAINED',
        'cutoff_date': cutoff_main, 'st_history_known': False,
        'isAdoptedInProduction': False, 'liveTradingAuthorized': False, 'ledgers': s3_ledgers,
    }
    s4_out = {'status': 'S4_DUAL_ROBUSTNESS_CLUSTER_CI_COMPLETED', 'isAdoptedInProduction': False, 'robustness': s4_robustness}
    s5_out = {
        'status': 'S5_UNIFIED_14GATE_VERDICT_ISSUED',
        'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
        'overall_governance_note': '可执行账户严格零前视，事后同状态配对仅作共同窗归因对照，14 项必需门槛含最大单剔除重放、留一风险与簇区间；仅约束已测样本/窗口/模板，生产隔离不变。',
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
