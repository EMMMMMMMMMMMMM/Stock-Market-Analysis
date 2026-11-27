"""seasonality-v2 入场规则四因子收益差拆解与“先跌后涨”重复性诊断模块（终审修正版）。

核心保证：
1. 共同固定退出日仅在有效重叠区间（模板入场日 <= 锚点实际退出日，含边界同日）内计算进入/退出分解；
   模板晚于锚点退出日的不重叠窗口严禁填 0，单列为 non_overlapping_undecomposed_gap_pp；
2. 分别报告“全观察窗分母”与“仅有效重叠双边成交分母”的归因分解及样本量；
3. “先跌后涨”严格保留实际交易日索引与原定基准日，缺报价（首日缺、中间缺、连续缺）标为不完整/未知并单列分母；
4. 同时实现事前已知前 5 日与前 10 日涨跌分桶（零前视），事后谷底/反弹仅标诊断标签。
"""

from __future__ import annotations

import statistics

from seasonality_v2.s1_seasonality_map import _calc_window_return
from seasonality_v2.s2_four_group_and_s4_s5 import extract_window_group_signals
from seasonality_v2.s2_window_matcher import build_matched_observation_windows
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.s4_robustness_replay import _block_bootstrap_ci
from seasonality_v2.diag_subwindow_analyzer import SUBWINDOW_SPECS


def _safe_mean(vals: list[float]) -> float | None:
    return round(statistics.mean(vals), 4) if vals else None


def _safe_median(vals: list[float]) -> float | None:
    return round(statistics.median(vals), 4) if vals else None


def _gross_price_return_pct(
    entry_price: float,
    exit_price: float,
    code_ca: dict[str, list[dict]],
    entry_date: str,
    exit_date: str,
) -> float:
    """计算纯价格（仅调整送转股数变化、不含现金分红与交易费用）的区间涨幅百分比。"""
    if not (entry_price and entry_price > 0 and exit_price and exit_price > 0):
        return 0.0
    share_mult = 1.0
    for ex_d in sorted(code_ca.keys()):
        if entry_date < ex_d <= exit_date:
            for ev in code_ca[ex_d]:
                share_mult *= (1.0 + (ev.get('bonus_per_10', 0.0) + ev.get('split_per_10', 0.0)) / 10.0)
    return 100.0 * ((exit_price * share_mult) / entry_price - 1.0)


def decompose_four_factor_gap(
    windows: list[dict],
    anchor_sim: dict,
    tpl_sim: dict,
    tpl_untriggered: list[dict],
    raw_prices: dict[str, dict],
    corp_actions_map: dict[str, dict[str, list[dict]]],
    cal_index: dict[str, int],
) -> dict:
    """严格区分有效重叠区间与不重叠窗口的收益差拆解（严禁对不重叠窗口填 0 伪造归因）。"""
    n_obs = len(windows)
    if n_obs == 0:
        return {'observation_windows': 0, 'reconciliation_error_pp': 0.0}

    a_map = {t['window_id']: t for t in anchor_sim['accepted_trades']}
    t_map = {t['window_id']: t for t in tpl_sim['accepted_trades']}
    untrig_ids = {w['window_id'] for w in tpl_untriggered}

    wait_days = []
    # 全观察窗分母（5 项互斥累加 = 总净差，零伪造填零）
    sel_terms, entry_terms, exit_terms, cost_ca_terms, non_overlap_terms, total_terms = [], [], [], [], [], []
    # 仅有效重叠双边成交分母（独立均值，避免被不重叠/未触发稀释）
    ov_entry, ov_exit, ov_cost_ca, ov_total = [], [], [], []
    common_exit_anc_gross, common_exit_tpl_gross = [], []
    non_ov_anc_rets, non_ov_tpl_rets = [], []

    overlap_cnt = non_overlap_cnt = only_anchor_cnt = only_tpl_cnt = neither_cnt = 0

    for w in windows:
        wid, code = w['window_id'], w['code']
        ta, tt = a_map.get(wid), t_map.get(wid)

        if tt is not None and w['anchor_signal_date'] in cal_index and tt['signal_date'] in cal_index:
            wait_days.append(cal_index[tt['signal_date']] - cal_index[w['anchor_signal_date']])

        ra_net = float(ta['net_return_pct']) if ta is not None else 0.0
        rt_net = float(tt['net_return_pct']) if tt is not None else 0.0
        total_diff = rt_net - ra_net
        total_terms.append(total_diff)

        if ta is not None and tt is not None:
            if tt['entry_date'] <= ta['actual_exit_date']:
                # 有效重叠区间（含边界同日）：可合法计算共同固定退出日与进入/退出分解
                overlap_cnt += 1
                code_ca = corp_actions_map.get(code, {})
                ra_gross = _gross_price_return_pct(ta['raw_open_entry'], ta['raw_close_exit'], code_ca, ta['entry_date'], ta['actual_exit_date'])
                rt_gross = _gross_price_return_pct(tt['raw_open_entry'], tt['raw_close_exit'], code_ca, tt['entry_date'], tt['actual_exit_date'])
                rt_fixed_exit = _gross_price_return_pct(
                    tt['raw_open_entry'], ta['raw_close_exit'], code_ca, tt['entry_date'], ta['actual_exit_date']
                )
                common_exit_anc_gross.append(ra_gross)
                common_exit_tpl_gross.append(rt_fixed_exit)

                entry_eff = rt_fixed_exit - ra_gross
                exit_eff = rt_gross - rt_fixed_exit
                cost_ca_eff = (rt_net - rt_gross) - (ra_net - ra_gross)
                sel_eff = non_ov_eff = 0.0

                ov_entry.append(entry_eff)
                ov_exit.append(exit_eff)
                ov_cost_ca.append(cost_ca_eff)
                ov_total.append(total_diff)
            else:
                # 模板入场晚于锚点退出：不重叠窗口，禁止填 0 伪造共同退出日，单列为未分解不重叠差
                non_overlap_cnt += 1
                non_ov_anc_rets.append(ra_net)
                non_ov_tpl_rets.append(rt_net)
                entry_eff = exit_eff = cost_ca_eff = sel_eff = 0.0
                non_ov_eff = total_diff
        elif ta is not None and tt is None:
            only_anchor_cnt += 1
            sel_eff, entry_eff, exit_eff, cost_ca_eff, non_ov_eff = -ra_net, 0.0, 0.0, 0.0, 0.0
        elif ta is None and tt is not None:
            only_tpl_cnt += 1
            sel_eff, entry_eff, exit_eff, cost_ca_eff, non_ov_eff = rt_net, 0.0, 0.0, 0.0, 0.0
        else:
            neither_cnt += 1
            sel_eff = entry_eff = exit_eff = cost_ca_eff = non_ov_eff = 0.0

        sel_terms.append(sel_eff)
        entry_terms.append(entry_eff)
        exit_terms.append(exit_eff)
        cost_ca_terms.append(cost_ca_eff)
        non_overlap_terms.append(non_ov_eff)

    mean_total = statistics.mean(total_terms)
    mean_entry = statistics.mean(entry_terms)
    mean_exit = statistics.mean(exit_terms)
    mean_sel = statistics.mean(sel_terms)
    mean_cost_ca = statistics.mean(cost_ca_terms)
    mean_non_ov = statistics.mean(non_overlap_terms)
    recon_err = mean_total - (mean_entry + mean_exit + mean_sel + mean_cost_ca + mean_non_ov)

    missed_anchor_trades = [a_map[wid] for wid in sorted(untrig_ids) if wid in a_map]
    missed_rets = [t['net_return_pct'] for t in missed_anchor_trades]

    return {
        'observation_windows': n_obs,
        'both_filled_windows': overlap_cnt + non_overlap_cnt,
        'overlapping_both_filled_windows': overlap_cnt,
        'non_overlapping_both_filled_windows': non_overlap_cnt,
        'only_anchor_filled_windows': only_anchor_cnt,
        'only_template_filled_windows': only_tpl_cnt,
        'neither_filled_windows': neither_cnt,
        'trigger_rate_pct': round(100.0 * (n_obs - len(tpl_untriggered)) / n_obs, 2),
        'untriggered_cash_windows': len(tpl_untriggered),
        'avg_wait_trading_days': _safe_mean(wait_days),
        'median_wait_trading_days': _safe_median(wait_days),
        'anchor_exec_rejected': anchor_sim['rejected_execution_count'],
        'anchor_cash_rejected': anchor_sim['rejected_account_count'],
        'template_exec_rejected': tpl_sim['rejected_execution_count'],
        'template_cash_rejected': tpl_sim['rejected_account_count'],
        'missed_in_untriggered_windows': {
            'anchor_filled_count': len(missed_anchor_trades),
            'anchor_mean_net_return_pct': _safe_mean(missed_rets),
            'anchor_total_net_pnl': round(sum(t['net_pnl'] for t in missed_anchor_trades), 2),
        },
        'non_overlapping_windows_separate': {
            'window_count': non_overlap_cnt,
            'anchor_mean_net_return_pct': _safe_mean(non_ov_anc_rets),
            'template_mean_net_return_pct': _safe_mean(non_ov_tpl_rets),
            'note': '模板入场晚于锚点实际退出日，不存在共同退出区间，严禁填 0 混入进入/退出分解。',
        },
        'common_fixed_exit_diagnostic_control': {
            'isAttributionOnly': True,
            'executableStrategy': False,
            'denominator_overlapping_pairs': overlap_cnt,
            'anchor_gross_mean_pct': _safe_mean(common_exit_anc_gross),
            'template_to_anchor_exit_gross_mean_pct': _safe_mean(common_exit_tpl_gross),
        },
        'overlapping_only_decomposition_pp': {
            'denominator_count': overlap_cnt,
            'total_net_gap_pp': _safe_mean(ov_total),
            'factor1_entry_timing_price_pp': _safe_mean(ov_entry),
            'factor2_exit_date_shift_pp': _safe_mean(ov_exit),
            'factor4_cost_and_corp_action_pp': _safe_mean(ov_cost_ca),
        },
        'four_factor_gap_per_obs_window_pp': {
            'denominator_count': n_obs,
            'total_net_gap_tpl_minus_anchor_pp': round(mean_total, 4),
            'factor1_entry_timing_price_pp': round(mean_entry, 4),
            'factor2_exit_date_shift_pp': round(mean_exit, 4),
            'factor3_selection_missed_opp_pp': round(mean_sel, 4),
            'factor4_cost_and_corp_action_pp': round(mean_cost_ca, 4),
            'non_overlapping_undecomposed_gap_pp': round(mean_non_ov, 4),
            'reconciliation_error_pp': round(recon_err, 6),
        },
        'account_pnl_gap_cny': round((tpl_sim['total_net_pnl'] or 0.0) - (anchor_sim['total_net_pnl'] or 0.0), 2),
    }


def _summarize_pre_buckets(buckets: dict[str, dict[int, list[dict]]], horizons: tuple[int, ...], seed_base: int) -> dict:
    """汇总事前已知回撤分桶的各持有期均值、胜率与年份簇 95% 区间。"""
    out = {}
    for idx_b, (bname, by_h) in enumerate(buckets.items()):
        out[bname] = {}
        for h in horizons:
            rows = by_h[h]
            vals = [r['ret_pct'] for r in rows]
            yr_map: dict[int, list[float]] = {}
            for r in rows:
                yr_map.setdefault(r['year'], []).append(r['ret_pct'])
            out[bname][f'h{h}'] = {
                'obs_count': len(vals),
                'year_count': len(yr_map),
                'mean_return_pct': _safe_mean(vals),
                'win_rate_pct': round(100.0 * sum(1 for v in vals if v > 0) / len(vals), 2) if vals else None,
                'year_cluster_ci95': _block_bootstrap_ci(yr_map, seed=seed_base + idx_b * 17 + h),
            }
    return out


def analyze_dip_then_rebound_repeatability(
    windows: list[dict],
    calendar: list[str],
    cal_index: dict[str, int],
    hfq_prices: dict[str, dict],
    horizons: tuple[int, ...] = (5, 10, 15),
) -> dict:
    """核查“先跌后涨”重复性：保留实际交易日索引与缺报价单列分母，补齐前 5 日与前 10 日事前分桶。"""
    ex_post_complete = []
    first_day_missing_cnt = interior_missing_cnt = consecutive_missing_cnt = short_window_cnt = 0
    pre5_missing_cnt = pre10_missing_cnt = 0

    pre5_buckets: dict[str, dict[int, list[dict]]] = {
        'DEEP_DIP_5D_LE_MINUS3': {h: [] for h in horizons},
        'MILD_DIP_5D_MINUS3_TO_0': {h: [] for h in horizons},
        'UP_5D_GT_0': {h: [] for h in horizons},
    }
    pre10_buckets: dict[str, dict[int, list[dict]]] = {
        'DEEP_DIP_10D_LE_MINUS5': {h: [] for h in horizons},
        'MILD_DIP_10D_MINUS5_TO_0': {h: [] for h in horizons},
        'UP_10D_GT_0': {h: [] for h in horizons},
    }

    for w in windows:
        code = w['code']
        bars = hfq_prices.get(code, {})
        obs_sds = w['obs_signal_dates']
        # 严格保留按实际交易日历派生的预定交易日序列（严禁跳过缺报价压缩索引）
        sched_dates = [
            calendar[cal_index[sd] + 1]
            for sd in obs_sds
            if sd in cal_index and cal_index[sd] + 1 < len(calendar)
        ]
        if len(sched_dates) < 3:
            short_window_cnt += 1
        else:
            missing_flags = [d not in bars or bars[d]['open'] <= 0 or bars[d]['close'] <= 0 for d in sched_dates]
            if any(missing_flags):
                if missing_flags[0]:
                    first_day_missing_cnt += 1
                else:
                    interior_missing_cnt += 1
                if any(missing_flags[i] and missing_flags[i + 1] for i in range(len(missing_flags) - 1)):
                    consecutive_missing_cnt += 1
            else:
                first_op = bars[sched_dates[0]]['open']
                closes = [bars[d]['close'] for d in sched_dates]
                trough_i = min(range(len(closes)), key=lambda i: closes[i])
                trough_px = closes[trough_i]
                dip_pct = 100.0 * (trough_px / first_op - 1.0)
                peak_after = max(closes[trough_i:])
                rebound_pct = 100.0 * (peak_after / trough_px - 1.0) if trough_px > 0 else 0.0
                ex_post_complete.append({
                    'window_id': w['window_id'], 'code': code, 'year': int(w['year']),
                    'trough_day_offset': trough_i + 1,
                    'dip_from_open_pct': round(dip_pct, 4),
                    'rebound_from_trough_pct': round(rebound_pct, 4),
                    'dip_ge3_and_rebound_ge5': (dip_pct <= -3.0) and (rebound_pct >= 5.0),
                })

        # 严格事前已知：分别按前 5 日与前 10 日涨跌幅分桶（缺端点报价记入缺失分母，不跳过）
        sd0 = w['anchor_signal_date']
        if sd0 in cal_index:
            s_idx = cal_index[sd0]
            entry_idx = s_idx + 1
            if s_idx >= 5 and sd0 in bars and calendar[s_idx - 5] in bars and bars[calendar[s_idx - 5]]['close'] > 0:
                pre5 = 100.0 * (bars[sd0]['close'] / bars[calendar[s_idx - 5]]['close'] - 1.0)
                b5 = 'DEEP_DIP_5D_LE_MINUS3' if pre5 <= -3.0 else ('MILD_DIP_5D_MINUS3_TO_0' if pre5 <= 0.0 else 'UP_5D_GT_0')
                for h in horizons:
                    fwd = _calc_window_return(bars, calendar, entry_idx, h)
                    if fwd is not None:
                        pre5_buckets[b5][h].append({'year': int(w['year']), 'code': code, 'ret_pct': fwd})
            else:
                pre5_missing_cnt += 1

            if s_idx >= 10 and sd0 in bars and calendar[s_idx - 10] in bars and bars[calendar[s_idx - 10]]['close'] > 0:
                pre10 = 100.0 * (bars[sd0]['close'] / bars[calendar[s_idx - 10]]['close'] - 1.0)
                b10 = 'DEEP_DIP_10D_LE_MINUS5' if pre10 <= -5.0 else ('MILD_DIP_10D_MINUS5_TO_0' if pre10 <= 0.0 else 'UP_10D_GT_0')
                for h in horizons:
                    fwd = _calc_window_return(bars, calendar, entry_idx, h)
                    if fwd is not None:
                        pre10_buckets[b10][h].append({'year': int(w['year']), 'code': code, 'ret_pct': fwd})
            else:
                pre10_missing_cnt += 1

    incomplete_cnt = first_day_missing_cnt + interior_missing_cnt
    pos_rebounds = sorted([r['rebound_from_trough_pct'] for r in ex_post_complete if r['rebound_from_trough_pct'] > 0], reverse=True)
    sum_reb = sum(pos_rebounds)
    top1_share = round(100.0 * pos_rebounds[0] / sum_reb, 2) if (pos_rebounds and sum_reb > 1e-9) else None
    top3_share = round(100.0 * sum(pos_rebounds[:3]) / sum_reb, 2) if (pos_rebounds and sum_reb > 1e-9) else None

    return {
        'ex_post_diagnostic_labels': {
            'isExPostDiagnosticLabelOnly': True,
            'notBuySignal': True,
            'total_windows_checked': len(windows),
            'complete_path_window_count': len(ex_post_complete),
            'incomplete_missing_quote_window_count': incomplete_cnt,
            'first_day_missing_count': first_day_missing_cnt,
            'interior_missing_count': interior_missing_cnt,
            'consecutive_missing_count': consecutive_missing_cnt,
            'short_window_excluded_count': short_window_cnt,
            'data_completeness_status': 'COMPLETE' if incomplete_cnt == 0 else 'PARTIAL_MISSING_QUOTES_EXCLUDED',
            'dip_ge3_and_rebound_ge5_count': sum(1 for r in ex_post_complete if r['dip_ge3_and_rebound_ge5']),
            'dip_ge3_and_rebound_ge5_rate_pct': round(
                100.0 * sum(1 for r in ex_post_complete if r['dip_ge3_and_rebound_ge5']) / len(ex_post_complete), 2
            ) if ex_post_complete else None,
            'median_trough_day_offset': _safe_median([r['trough_day_offset'] for r in ex_post_complete]),
            'median_dip_from_open_pct': _safe_median([r['dip_from_open_pct'] for r in ex_post_complete]),
            'median_rebound_from_trough_pct': _safe_median([r['rebound_from_trough_pct'] for r in ex_post_complete]),
            'top1_case_share_of_total_rebound_pct': top1_share,
            'top3_cases_share_of_total_rebound_pct': top3_share,
        },
        'pre_known_dip_state_forward_test': {
            'isPreKnownAtSignalDate': True,
            'pre5d_missing_endpoint_count': pre5_missing_cnt,
            'pre10d_missing_endpoint_count': pre10_missing_cnt,
            'buckets': _summarize_pre_buckets(pre5_buckets, horizons, seed_base=20261425),
            'buckets_pre10d': _summarize_pre_buckets(pre10_buckets, horizons, seed_base=20261525),
        },
    }


def analyze_entry_and_dip_all_subwindows(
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
) -> tuple[dict, dict]:
    """对全部 10 个子窗口运行同窗入场归因拆解与先跌后涨重复性诊断。"""
    cal_index = {d: i for i, d in enumerate(calendar)}
    cutoff_main = '2025-12-31'
    cal_2010_2025 = [d for d in calendar if '2010-01-01' <= d <= cutoff_main]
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

    def _run(trigs: list[dict], horizon: int) -> dict:
        cands = []
        for item in trigs:
            c = item['code']
            tr = execute_single_signal(
                code=c, signal_date=item['signal_date'], horizon=horizon,
                calendar=calendar, cal_index=cal_index,
                raw_bars=raw_prices.get(c, {}), raw_dates=raw_dates_map.get(c, []),
                hfq_bars=hfq_prices.get(c, {}), corp_actions_by_date=corp_actions_map.get(c, {}),
                bench_300=bench_300, bench_985=bench_985,
                notional_budget=30000.0, slippage_bps=10.0, cutoff_date=cutoff_main,
            )
            tr['window_id'] = item['window_id']
            cands.append(tr)
        return simulate_portfolio_account(
            cands, cal_2010_2025, initial_capital=300000.0,
            raw_prices=raw_prices, corp_actions_map=corp_actions_map, cutoff_date=cutoff_main,
        )

    entry_rows, dip_rows = [], []
    for direction, label, zh_name in SUBWINDOW_SPECS:
        sub_all = [w for w in win_cache[direction]['all_eligible_seasonal_windows'] if w['label'] == label]
        anc_trigs, _ = extract_window_group_signals(sub_all, False, 'T1_RECLAIM_MA5', hfq_seqs)
        t1_trigs, t1_untrig = extract_window_group_signals(sub_all, True, 'T1_RECLAIM_MA5', hfq_seqs)
        t2_trigs, t2_untrig = extract_window_group_signals(sub_all, True, 'T2_PULLBACK_SHRINK_STABILIZE', hfq_seqs)

        by_h = {}
        for h in horizons:
            anc_sim = _run(anc_trigs, h)
            t1_sim = _run(t1_trigs, h)
            t2_sim = _run(t2_trigs, h)
            by_h[f'h{h}'] = {
                'anchor_summary': {
                    'closed_trades': anc_sim['closed_trades'],
                    'mean_trade_return_pct': anc_sim['mean_trade_return_pct'],
                    'total_net_pnl': anc_sim['total_net_pnl'],
                },
                'T1_vs_anchor': decompose_four_factor_gap(
                    sub_all, anc_sim, t1_sim, t1_untrig, raw_prices, corp_actions_map, cal_index
                ),
                'T2_vs_anchor': decompose_four_factor_gap(
                    sub_all, anc_sim, t2_sim, t2_untrig, raw_prices, corp_actions_map, cal_index
                ),
            }

        entry_rows.append({
            'direction': direction, 'subwindow_label': label, 'zh_name': zh_name,
            'observation_windows': len(sub_all), 'horizons': by_h,
        })
        dip_rows.append({
            'direction': direction, 'subwindow_label': label, 'zh_name': zh_name,
            'repeatability': analyze_dip_then_rebound_repeatability(sub_all, calendar, cal_index, hfq_prices, horizons),
        })

    return (
        {'status': 'ENTRY_FOUR_FACTOR_ATTRIBUTION_COMPLETED', 'subwindows': entry_rows},
        {'status': 'DIP_REPEATABILITY_DIAGNOSTIC_COMPLETED', 'subwindows': dip_rows},
    )
