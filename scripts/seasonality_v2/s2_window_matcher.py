"""S2 严格同状态逐窗配对模块（R3-P2 最终收口）。

核心硬约束：
1. 主比较（seasonal_windows / ordinary_windows）严格仅收录“同股票、同年份、同窗口长度、同事前市场状态（非 UNKNOWN）”的 1-to-1 配对；
2. 异状态备用对照（仅在无同状态同长普通窗时生成）严格单列至 fallback_diff_state_diagnostic，严禁混入主比较与主裁定；
3. 事前市场状态未知或缺少同长普通窗的季节窗记录至 unmatched_seasonal_windows 并退出主配对；
4. 若主配对数为 0，显式标记 control_sufficiency_status='INSUFFICIENT_QUALIFIED_CONTROLS'（证据不足）。
"""

from __future__ import annotations

import bisect


def _compute_pre_market_states(calendar: list[str], bench_300: dict | None) -> dict[str, str]:
    """基于 <= 当日收盘的沪深 300 前缀计算事前市场状态（杜绝未来函数）。"""
    if not bench_300:
        return {}
    states = {}
    closes = []
    for d in calendar:
        bar = bench_300.get(d)
        if bar and bar.get('close', 0.0) > 0:
            closes.append(float(bar['close']))
            if len(closes) >= 20:
                ma20 = sum(closes[-20:]) / 20.0
                states[d] = 'UP_ABOVE_MA20' if closes[-1] >= ma20 else 'DOWN_BELOW_MA20'
            else:
                states[d] = 'UNKNOWN_STATE'
    return states


def build_matched_observation_windows(
    direction: str,
    stock_codes: list[str],
    calendar: list[str],
    cal_index: dict[str, int],
    hfq_seqs: dict[str, list[dict]],
    holiday_rows: list[dict],
    year_start: int = 2010,
    year_end: int = 2025,
    bench_300: dict | None = None,
) -> dict:
    """按同股票、同年份、同长度与同事前市场状态建立严格主配对；异状态备用对照单列诊断，状态未知/缺对照退出主配对。"""
    if direction == 'power_summer':
        target_months = [5, 6, 7]
        candidate_ord_months = [1, 2, 3, 4, 8, 9, 10, 11, 12]
    elif direction == 'coal_heating':
        target_months = [8, 9, 10, 11]
        candidate_ord_months = [1, 2, 3, 4, 5, 6, 7, 12]
    elif direction == 'retail_holiday':
        target_months = []
        candidate_ord_months = [3, 6, 7, 8, 11, 12]
    else:
        raise ValueError(f'未知方向: {direction}')

    market_states = _compute_pre_market_states(calendar, bench_300)

    def _month_window_signals(y: int, m: int) -> list[str]:
        idx = bisect.bisect_left(calendar, f'{y}-{m:02d}-01')
        out = []
        while 1 <= idx < len(calendar) and calendar[idx].startswith(f'{y}-{m:02d}'):
            out.append(calendar[idx - 1])
            idx += 1
        return out

    all_eligible_seasonal_windows = []
    seasonal_windows = []
    ordinary_windows = []
    fallback_seasonal = []
    fallback_ordinary = []
    unmatched_seasonal_windows = []
    full_year_windows = []

    unknown_state_excluded = 0
    no_same_length_excluded = 0

    for code in stock_codes:
        seq = hfq_seqs.get(code, [])
        if len(seq) < 25:
            continue
        date_to_idx = {b['date']: i for i, b in enumerate(seq)}
        first_eligible_sd = seq[20]['date']

        for y in range(year_start, year_end + 1):
            # 1. 构建当年该股所有事前合格季节观察窗（绝不依赖未来普通月或未来基准）
            yr_seasonal = []
            if direction in ('power_summer', 'coal_heating'):
                for m in target_months:
                    sds = [sd for sd in _month_window_signals(y, m) if sd in date_to_idx and sd >= first_eligible_sd]
                    if sds:
                        sw_item = {
                            'window_id': f'{code}_{y}_M{m:02d}',
                            'code': code, 'year': y, 'label': f'M{m:02d}', 'month_num': m,
                            'anchor_signal_date': sds[0],
                            'obs_signal_dates': sds,
                            'window_length_days': len(sds),
                            'pre_market_state': market_states.get(sds[0], 'UNKNOWN_STATE'),
                        }
                        yr_seasonal.append(sw_item)
                        all_eligible_seasonal_windows.append(dict(sw_item))
            else:
                for r in [x for x in holiday_rows if int(x['year']) == y]:
                    ltd = r['last_trading_day']
                    if ltd not in cal_index:
                        continue
                    ltd_idx = cal_index[ltd]
                    raw_sds = [calendar[ei - 1] for ei in range(max(1, ltd_idx - 19), ltd_idx + 1)]
                    sds = [sd for sd in raw_sds if sd in date_to_idx and sd >= first_eligible_sd]
                    if sds:
                        sw_item = {
                            'window_id': f'{code}_{y}_{r["holiday"]}',
                            'code': code, 'year': y, 'label': r['holiday'], 'month_num': int(ltd[5:7]),
                            'anchor_signal_date': sds[0],
                            'obs_signal_dates': sds,
                            'window_length_days': len(sds),
                            'pre_market_state': market_states.get(sds[0], 'UNKNOWN_STATE'),
                        }
                        yr_seasonal.append(sw_item)
                        all_eligible_seasonal_windows.append(dict(sw_item))

            # 2. 构建当年该股全部非目标候选普通月窗
            yr_ord_pool = []
            for m in candidate_ord_months:
                sds = [sd for sd in _month_window_signals(y, m) if sd in date_to_idx and sd >= first_eligible_sd]
                if sds:
                    yr_ord_pool.append({
                        'month_num': m, 'label': f'ORD_M{m:02d}',
                        'obs_signal_dates': sds,
                        'pre_market_state': market_states.get(sds[0], 'UNKNOWN_STATE'),
                    })

            used_primary_ord = set()
            used_fallback_ord = set()

            for sw in yr_seasonal:
                req_len = sw['window_length_days']
                sw_state = sw['pre_market_state']

                # 事前市场状态未知：退出主配对并登记
                if sw_state == 'UNKNOWN_STATE':
                    unknown_state_excluded += 1
                    unmatched_seasonal_windows.append({
                        'window_id': sw['window_id'], 'code': code, 'year': y, 'label': sw['label'],
                        'window_length_days': req_len, 'pre_market_state': sw_state,
                        'unmatched_reason': 'PRE_MARKET_STATE_UNKNOWN',
                    })
                    continue

                # 仅允许严格同状态且长度 >= req_len 的候选进入主配对
                same_state_cands = [
                    c for c in yr_ord_pool
                    if c['month_num'] not in used_primary_ord
                    and len(c['obs_signal_dates']) >= req_len
                    and c['pre_market_state'] == sw_state
                ]
                if same_state_cands:
                    same_state_cands.sort(key=lambda c: (abs(c['month_num'] - sw['month_num']), c['month_num']))
                    chosen = same_state_cands[0]
                    used_primary_ord.add(chosen['month_num'])
                    pair_id = f'PAIR_{code}_{y}_{sw["label"]}_vs_{chosen["label"]}'
                    matched_sds = chosen['obs_signal_dates'][:req_len]
                    seasonal_windows.append({
                        **sw, 'pair_id': pair_id, 'matched_ordinary_label': chosen['label'],
                        'market_state_matched': True,
                        'match_basis': 'SAME_STOCK_YEAR_LENGTH_AND_PRE_MARKET_STATE',
                    })
                    ordinary_windows.append({
                        'window_id': f'{code}_{y}_{chosen["label"]}', 'pair_id': pair_id,
                        'code': code, 'year': y, 'label': chosen['label'],
                        'matched_seasonal_label': sw['label'],
                        'anchor_signal_date': matched_sds[0], 'obs_signal_dates': matched_sds,
                        'window_length_days': len(matched_sds),
                        'pre_market_state': chosen['pre_market_state'],
                        'market_state_matched': True,
                        'match_basis': 'SAME_STOCK_YEAR_LENGTH_AND_PRE_MARKET_STATE',
                    })
                    continue

                # 无同状态普通窗：检查是否存在异状态同长普通窗，有则仅单列至异状态备用诊断（严禁进主配对）
                diff_state_cands = [
                    c for c in yr_ord_pool
                    if c['month_num'] not in used_primary_ord
                    and c['month_num'] not in used_fallback_ord
                    and len(c['obs_signal_dates']) >= req_len
                    and c['pre_market_state'] != 'UNKNOWN_STATE'
                    and c['pre_market_state'] != sw_state
                ]
                if diff_state_cands:
                    diff_state_cands.sort(key=lambda c: (abs(c['month_num'] - sw['month_num']), c['month_num']))
                    chosen = diff_state_cands[0]
                    used_fallback_ord.add(chosen['month_num'])
                    fb_id = f'FALLBACK_DIFF_STATE_{code}_{y}_{sw["label"]}_vs_{chosen["label"]}'
                    matched_sds = chosen['obs_signal_dates'][:req_len]
                    fallback_seasonal.append({
                        **sw, 'pair_id': fb_id, 'matched_ordinary_label': chosen['label'],
                        'market_state_matched': False,
                        'match_basis': 'FALLBACK_DIFF_PRE_MARKET_STATE_DIAGNOSTIC_ONLY',
                    })
                    fallback_ordinary.append({
                        'window_id': f'{code}_{y}_{chosen["label"]}', 'pair_id': fb_id,
                        'code': code, 'year': y, 'label': chosen['label'],
                        'matched_seasonal_label': sw['label'],
                        'anchor_signal_date': matched_sds[0], 'obs_signal_dates': matched_sds,
                        'window_length_days': len(matched_sds),
                        'pre_market_state': chosen['pre_market_state'],
                        'market_state_matched': False,
                        'match_basis': 'FALLBACK_DIFF_PRE_MARKET_STATE_DIAGNOSTIC_ONLY',
                    })
                    unmatched_seasonal_windows.append({
                        'window_id': sw['window_id'], 'code': code, 'year': y, 'label': sw['label'],
                        'window_length_days': req_len, 'pre_market_state': sw_state,
                        'unmatched_reason': 'ONLY_DIFF_PRE_MARKET_STATE_MOVED_TO_FALLBACK_DIAGNOSTIC',
                    })
                else:
                    no_same_length_excluded += 1
                    unmatched_seasonal_windows.append({
                        'window_id': sw['window_id'], 'code': code, 'year': y, 'label': sw['label'],
                        'window_length_days': req_len, 'pre_market_state': sw_state,
                        'unmatched_reason': 'NO_SAME_LENGTH_ORDINARY_WINDOW_IN_SAME_YEAR',
                    })

            # 3. 全年 12 个自然月观察窗（G01 仅走势）
            for m in range(1, 13):
                sds = [sd for sd in _month_window_signals(y, m) if sd in date_to_idx and sd >= first_eligible_sd]
                if sds:
                    full_year_windows.append({
                        'window_id': f'{code}_{y}_ALL_M{m:02d}',
                        'code': code, 'year': y, 'label': f'ALL_M{m:02d}',
                        'anchor_signal_date': sds[0], 'obs_signal_dates': sds,
                        'window_length_days': len(sds),
                    })

    primary_cnt = len(seasonal_windows)
    return {
        'all_eligible_seasonal_windows': all_eligible_seasonal_windows,
        'seasonal_windows': seasonal_windows,
        'ordinary_windows': ordinary_windows,
        'fallback_diff_state_diagnostic': {
            'isDiagnosticOnly': True,
            'excludedFromPrimaryVerdict': True,
            'seasonal_windows': fallback_seasonal,
            'ordinary_windows': fallback_ordinary,
        },
        'unmatched_seasonal_windows': unmatched_seasonal_windows,
        'full_year_windows': full_year_windows,
        'pairing_audit': {
            'executable_seasonal_window_count': len(all_eligible_seasonal_windows),
            'strict_1to1_verified': primary_cnt == len(ordinary_windows),
            'all_primary_same_pre_market_state': all(w['market_state_matched'] for w in seasonal_windows),
            'primary_paired_window_count': primary_cnt,
            'ordinary_window_count': len(ordinary_windows),
            'fallback_diff_state_pair_count': len(fallback_seasonal),
            'unknown_state_excluded_count': unknown_state_excluded,
            'no_same_length_excluded_count': no_same_length_excluded,
            'unmatched_seasonal_count': len(unmatched_seasonal_windows),
            'control_sufficiency_status': 'SUFFICIENT' if primary_cnt > 0 else 'INSUFFICIENT_QUALIFIED_CONTROLS',
            'ex_post_matching_role': 'ATTRIBUTION_ONLY_DOES_NOT_FILTER_EXECUTABLE_ACCOUNT',
        },
    }
