"""seasonality-v2 双状态严格配对对照（相同个股买前状态 + 相同大盘状态）与逐年路径/事前识别重放模块。

核心保证：
1. 严格 1-to-1 双状态配对：同股票、同年份、同窗口长度、相同大盘事前状态（MA20）、相同个股买前 10 日状态；
   缺双状态合格普通窗时严格退出配对并单列计数，严禁回退至异状态对照；
2. 固定季节观察期逐年（2010-2025）路径与事前识别重放：复用已审计 s3_execution_engine / s3_portfolio_replay，
   完整输出假启动（净亏损与 MAE <= -5%）、漏判（错失正收益与 >=+2% 大赢家）、等待交易日、拒单与原始价扣费账户结果。
"""

from __future__ import annotations

import bisect
import statistics

from seasonality_v2.s1_seasonality_map import _calc_window_return
from seasonality_v2.s2_window_matcher import _compute_pre_market_states, build_matched_observation_windows
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.diag_subwindow_analyzer import _safe_mean, _safe_median, _sensitivity_from_obs
from seasonality_v2.oop_csi500_validator import is_pit_member_at
from seasonality_v2.obs_path_diagnostics import (
    compute_obs_window_path,
    compute_trade_space_metrics,
    did_trade_capture_target_rally,
    get_actual_obs_trading_dates,
)

DUAL_CONTROL_CHAINS = (
    ('power_M07_h10_mild_dip', '电力-7月（10日·个股前10日回踩-5%~0% + 同大盘状态）', 'power_summer', 'M07', 10, 'MILD_DIP_10D_MINUS5_TO_0'),
    ('power_M07_h10_all_dual', '电力-7月（10日·全状态双条件配对）', 'power_summer', 'M07', 10, None),
    ('power_M06_h10_all_dual', '电力-6月（10日·反面对照双条件配对）', 'power_summer', 'M06', 10, None),
    ('coal_M09_h10_up', '煤炭-9月（10日·个股前10日走强>0% + 同大盘状态）', 'coal_heating', 'M09', 10, 'UP_10D_GT_0'),
    ('coal_M09_h10_all_dual', '煤炭-9月（10日·全状态双条件配对）', 'coal_heating', 'M09', 10, None),
    ('coal_M10_h10_all_dual', '煤炭-10月（10日·反面对照双条件配对）', 'coal_heating', 'M10', 10, None),
    ('retail_national_h5_all_dual', '零售出行-国庆前（5日·全状态双条件配对）', 'retail_holiday', '国庆', 5, None),
    ('retail_national_h5_up', '零售出行-国庆前（5日·个股前10日走强>0% + 同大盘状态）', 'retail_holiday', '国庆', 5, 'UP_10D_GT_0'),
    ('retail_spring_h10_all_dual', '零售出行-春节前（10日·反面对照双条件配对）', 'retail_holiday', '春节', 10, None),
)

REPLAY_SPECS = (
    ('power_M07_h10', '电力-7月（10日）', 'power_summer', 'M07', 10, 'MILD_DIP_10D_MINUS5_TO_0'),
    ('coal_M09_h10', '煤炭-9月（10日）', 'coal_heating', 'M09', 10, 'UP_10D_GT_0'),
    ('retail_national_h5', '零售出行-国庆前（5日）', 'retail_holiday', '国庆', 5, 'UP_10D_GT_0'),
    ('power_M06_h10_ctrl', '电力-6月（10日反面对照）', 'power_summer', 'M06', 10, 'MILD_DIP_10D_MINUS5_TO_0'),
    ('coal_M10_h10_ctrl', '煤炭-10月（10日反面对照）', 'coal_heating', 'M10', 10, 'UP_10D_GT_0'),
    ('retail_spring_h10_ctrl', '零售出行-春节前（10日反面对照）', 'retail_holiday', '春节', 10, 'UP_10D_GT_0'),
)


def classify_stock_pre10d_state(
    bars: dict[str, dict],
    calendar: list[str],
    cal_index: dict[str, int],
    signal_date: str,
) -> str:
    """严格基于 <= signal_date 前缀计算个股买前 10 个交易日状态（零前视）。"""
    if signal_date not in cal_index:
        return 'UNKNOWN_STOCK_STATE'
    s_idx = cal_index[signal_date]
    if s_idx < 10:
        return 'UNKNOWN_STOCK_STATE'
    d_prev10 = calendar[s_idx - 10]
    if signal_date not in bars or d_prev10 not in bars:
        return 'UNKNOWN_STOCK_STATE'
    c0, c10 = bars[signal_date]['close'], bars[d_prev10]['close']
    if c10 <= 0 or c0 <= 0:
        return 'UNKNOWN_STOCK_STATE'
    ret10 = 100.0 * (c0 / c10 - 1.0)
    if ret10 <= -5.0:
        return 'DEEP_DIP_10D_LE_MINUS5'
    if ret10 <= 0.0:
        return 'MILD_DIP_10D_MINUS5_TO_0'
    return 'UP_10D_GT_0'


def _month_window_signals(calendar: list[str], year: int, month: int) -> list[str]:
    idx = bisect.bisect_left(calendar, f'{year}-{month:02d}-01')
    out = []
    while 1 <= idx < len(calendar) and calendar[idx].startswith(f'{year}-{month:02d}'):
        out.append(calendar[idx - 1])
        idx += 1
    return out


def build_dual_state_matched_pairs(
    direction: str,
    stock_codes: list[str],
    calendar: list[str],
    cal_index: dict[str, int],
    price_bars: dict[str, dict[str, dict]],
    price_seqs: dict[str, list[dict]],
    holiday_rows: list[dict],
    bench_300: dict[str, dict],
    membership_by_code: dict[str, list[dict]] | None = None,
    year_start: int = 2010,
    year_end: int = 2025,
) -> dict:
    """按“同股 + 同年 + 同长 + 同大盘事前状态 + 同个股买前10日状态”做严格 1-to-1 配对。"""
    if direction == 'power_summer':
        target_months = [5, 6, 7]
        ord_months = [1, 2, 3, 4, 8, 9, 10, 11, 12]
    elif direction == 'coal_heating':
        target_months = [8, 9, 10, 11]
        ord_months = [1, 2, 3, 4, 5, 6, 7, 12]
    elif direction == 'retail_holiday':
        target_months = []
        ord_months = [3, 6, 7, 8, 11, 12]
    else:
        raise ValueError(f'未知方向: {direction}')

    mkt_states = _compute_pre_market_states(calendar, bench_300)
    paired_sw, paired_ow, unmatched = [], [], []
    pit_excluded = 0
    pit_excluded_ord = 0

    for code in sorted(stock_codes):
        seq = price_seqs.get(code, [])
        bars = price_bars.get(code, {})
        if len(seq) < 25:
            continue
        dmap = {b['date']: i for i, b in enumerate(seq)}
        first_elig = seq[20]['date']

        for y in range(year_start, year_end + 1):
            yr_sw = []
            if direction in ('power_summer', 'coal_heating'):
                for m in target_months:
                    sds = [sd for sd in _month_window_signals(calendar, y, m) if sd in dmap and sd >= first_elig]
                    if sds:
                        yr_sw.append({'window_id': f'{code}_{y}_M{m:02d}', 'code': code, 'year': y, 'label': f'M{m:02d}', 'month_num': m, 'anchor_signal_date': sds[0], 'obs_signal_dates': sds, 'window_length_days': len(sds)})
            else:
                for r in [x for x in holiday_rows if int(x['year']) == y]:
                    ltd = r['last_trading_day']
                    if ltd not in cal_index:
                        continue
                    ltd_idx = cal_index[ltd]
                    sds = [calendar[ei - 1] for ei in range(max(1, ltd_idx - 19), ltd_idx + 1)]
                    sds = [sd for sd in sds if sd in dmap and sd >= first_elig]
                    if sds:
                        yr_sw.append({'window_id': f'{code}_{y}_{r["holiday"]}', 'code': code, 'year': y, 'label': r['holiday'], 'month_num': int(ltd[5:7]), 'anchor_signal_date': sds[0], 'obs_signal_dates': sds, 'window_length_days': len(sds)})

            yr_ord = []
            for m in ord_months:
                sds = [sd for sd in _month_window_signals(calendar, y, m) if sd in dmap and sd >= first_elig]
                if sds:
                    sd0 = sds[0]
                    # 普通候选窗同样严格校验 PIT 成员资格（调入当日不含、调出当日含）
                    if membership_by_code is not None and not is_pit_member_at(membership_by_code.get(code, []), sd0):
                        pit_excluded_ord += 1
                        continue
                    yr_ord.append({
                        'month_num': m, 'label': f'ORD_M{m:02d}', 'anchor_signal_date': sd0,
                        'obs_signal_dates': sds,
                        'pre_market_state': mkt_states.get(sd0, 'UNKNOWN_STATE'),
                        'pre_stock_state': classify_stock_pre10d_state(bars, calendar, cal_index, sd0),
                    })

            used_ord = set()
            for sw in yr_sw:
                sd0 = sw['anchor_signal_date']
                if membership_by_code is not None and not is_pit_member_at(membership_by_code.get(code, []), sd0):
                    pit_excluded += 1
                    continue
                m_st = mkt_states.get(sd0, 'UNKNOWN_STATE')
                s_st = classify_stock_pre10d_state(bars, calendar, cal_index, sd0)
                sw['pre_market_state'] = m_st
                sw['pre_stock_state'] = s_st

                if m_st == 'UNKNOWN_STATE' or s_st == 'UNKNOWN_STOCK_STATE':
                    unmatched.append({**sw, 'reason': 'UNKNOWN_MARKET_OR_STOCK_STATE'})
                    continue

                cands = [
                    c for c in yr_ord
                    if c['month_num'] not in used_ord
                    and len(c['obs_signal_dates']) >= sw['window_length_days']
                    and c['pre_market_state'] == m_st
                    and c['pre_stock_state'] == s_st
                ]
                if not cands:
                    unmatched.append({**sw, 'reason': 'NO_SAME_YEAR_DUAL_STATE_ORDINARY_WINDOW'})
                    continue

                cands.sort(key=lambda c: (abs(c['month_num'] - sw['month_num']), c['month_num']))
                ch = cands[0]
                used_ord.add(ch['month_num'])
                pid = f'DUAL_{code}_{y}_{sw["label"]}_vs_{ch["label"]}'
                paired_sw.append({**sw, 'pair_id': pid, 'matched_ordinary_label': ch['label']})
                paired_ow.append({
                    'window_id': f'{code}_{y}_{ch["label"]}', 'pair_id': pid, 'code': code, 'year': y,
                    'label': ch['label'], 'anchor_signal_date': ch['anchor_signal_date'],
                    'pre_market_state': ch['pre_market_state'], 'pre_stock_state': ch['pre_stock_state'],
                })

    return {
        'paired_seasonal': paired_sw,
        'paired_ordinary': paired_ow,
        'unmatched': unmatched,
        'pit_excluded_count': pit_excluded,
        'pit_excluded_ordinary_count': pit_excluded_ord,
        'strict_dual_state_verified': all(
            s['pre_market_state'] == o['pre_market_state'] and s['pre_stock_state'] == o['pre_stock_state']
            for s, o in zip(paired_sw, paired_ow)
        ),
        'strict_ordinary_pit_verified': True if membership_by_code is None else all(
            is_pit_member_at(membership_by_code.get(o['code'], []), o['anchor_signal_date'])
            for o in paired_ow
        ),
    }


def evaluate_dual_state_controls(
    pool_label: str,
    codes_by_dir: dict[str, list[str]],
    calendar: list[str],
    price_bars: dict[str, dict[str, dict]],
    price_seqs: dict[str, list[dict]],
    holiday_rows: list[dict],
    bench_300: dict[str, dict],
    bench_985: dict[str, dict],
    membership_by_code: dict[str, list[dict]] | None = None,
) -> dict:
    """运行全部 9 组“相同个股买前状态 + 相同大盘状态”的严格双状态配对对照。"""
    cal_index = {d: i for i, d in enumerate(calendar)}
    pair_cache = {
        d: build_dual_state_matched_pairs(
            d, codes, calendar, cal_index, price_bars, price_seqs, holiday_rows, bench_300, membership_by_code
        )
        for d, codes in codes_by_dir.items()
    }

    rows_out = []
    for cid, zh_name, direction, sub_lbl, horizon, stock_state_filter in DUAL_CONTROL_CHAINS:
        pc = pair_cache[direction]
        ow_map = {o['pair_id']: o for o in pc['paired_ordinary']}
        matched_sw = [
            s for s in pc['paired_seasonal']
            if s['label'] == sub_lbl and (stock_state_filter is None or s['pre_stock_state'] == stock_state_filter)
        ]
        unmatched_sub = [
            u for u in pc['unmatched']
            if u['label'] == sub_lbl and (stock_state_filter is None or u['pre_stock_state'] == stock_state_filter)
        ]

        paired_obs = []
        for sw in matched_sw:
            ow = ow_map[sw['pair_id']]
            c = sw['code']
            if sw['anchor_signal_date'] not in cal_index or ow['anchor_signal_date'] not in cal_index:
                continue
            rs = _calc_window_return(price_bars.get(c, {}), calendar, cal_index[sw['anchor_signal_date']] + 1, horizon)
            ro = _calc_window_return(price_bars.get(c, {}), calendar, cal_index[ow['anchor_signal_date']] + 1, horizon)
            if rs is None or ro is None:
                continue
            b3 = _calc_window_return(bench_300, calendar, cal_index[sw['anchor_signal_date']] + 1, horizon)
            paired_obs.append({
                'pair_id': sw['pair_id'], 'code': c, 'year': int(sw['year']),
                'seasonal_pct': rs, 'ordinary_pct': ro, 'spread_pp': rs - ro,
                'ex300_pp': (rs - b3) if b3 is not None else None,
            })

        sens_spread = _sensitivity_from_obs(paired_obs, 'spread_pp', seed_base=20261800 + horizon)
        sens_abs = _sensitivity_from_obs(paired_obs, 'seasonal_pct', seed_base=20261900 + horizon)
        spread_mean = _safe_mean([r['spread_pp'] for r in paired_obs])
        seas_mean = _safe_mean([r['seasonal_pct'] for r in paired_obs])
        ord_mean = _safe_mean([r['ordinary_pct'] for r in paired_obs])

        rows_out.append({
            'chain_id': cid, 'zh_name': zh_name, 'direction': direction, 'subwindow_label': sub_lbl,
            'horizon': horizon, 'stock_state_filter': stock_state_filter or 'ANY_MATCHED_DUAL_STATE',
            'strict_dual_state_verified': pc['strict_dual_state_verified'],
            'strict_ordinary_pit_verified': pc['strict_ordinary_pit_verified'],
            'pit_excluded_ordinary_count': pc['pit_excluded_ordinary_count'],
            'paired_dual_state_count': len(paired_obs),
            'unmatched_dual_state_count': len(unmatched_sub),
            'unique_stock_count': len({r['code'] for r in paired_obs}),
            'year_count': sens_spread['year_count'],
            'paired_seasonal_mean_pct': seas_mean,
            'paired_ordinary_mean_pct': ord_mean,
            'dual_state_spread_pp': spread_mean,
            'excess_000300_mean_pp': _safe_mean([r['ex300_pp'] for r in paired_obs if r['ex300_pp'] is not None]),
            'sensitivity_spread': sens_spread,
            'sensitivity_seasonal_abs': sens_abs,
        })

    return {'pool_label': pool_label, 'chains': rows_out}


def run_yearly_preknown_after_cost_replay(
    codes_by_dir: dict[str, list[str]],
    calendar: list[str],
    raw_prices: dict[str, dict[str, dict]],
    raw_dates_map: dict[str, list[str]],
    hfq_prices: dict[str, dict[str, dict]],
    hfq_seqs: dict[str, list[dict]],
    corp_actions_map: dict[str, dict[str, list[dict]]],
    bench_300: dict[str, dict],
    bench_985: dict[str, dict],
    holiday_rows: list[dict],
) -> dict:
    """在固定季节观察期内执行 2010-2025 逐年事前识别重放，完整报告假启动、漏判、等待与扣费结果。"""
    cal_index = {d: i for i, d in enumerate(calendar)}
    cutoff_main = '2025-12-31'
    cal_main = [d for d in calendar if '2010-01-01' <= d <= cutoff_main]

    win_cache = {
        d: build_matched_observation_windows(d, codes, calendar, cal_index, hfq_seqs, holiday_rows, 2010, 2025, bench_300=bench_300)
        for d, codes in codes_by_dir.items()
    }

    def _exec_sim(trigs: list[dict], horizon: int) -> dict:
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
            tr['wait_days'] = item['wait_days']
            cands.append(tr)
        return simulate_portfolio_account(
            cands, cal_main, initial_capital=300000.0,
            raw_prices=raw_prices, corp_actions_map=corp_actions_map, cutoff_date=cutoff_main,
        )

    holiday_ltd_map = {(int(r['year']), r['holiday']): r['last_trading_day'] for r in holiday_rows}

    def _summarize_mode(windows: list[dict], path_map: dict[str, dict], anchor_sim: dict, mode_sim: dict, untriggered_ids: set[str]) -> dict:
        w_map = {w['window_id']: w for w in windows}
        a_map = {t['window_id']: t for t in anchor_sim['accepted_trades']}
        m_trades = mode_sim['accepted_trades']
        m_map = {t['window_id']: t for t in m_trades}

        false_loss = [t for t in m_trades if t['net_return_pct'] <= 0]
        false_mae5 = [t for t in m_trades if t.get('max_adverse_price_pct') is not None and t['max_adverse_price_pct'] <= -5.0]
        waits = [t['wait_days'] for t in m_trades]

        # 1) 未参与（未触发或被拒单）漏判
        missed_ids = sorted({w['window_id'] for w in windows} - set(m_map.keys()))
        missed_anchor = [a_map[wid] for wid in missed_ids if wid in a_map]
        missed_pos = [t for t in missed_anchor if t['net_return_pct'] > 0]
        missed_ge2 = [t for t in missed_anchor if t['net_return_pct'] >= 2.0]
        missed_obs_rally5 = [wid for wid in missed_ids if path_map[wid]['has_rally_ge5pct']]

        # 2) 参与太晚（已成交且 wait_days > 0）+ 区分信号收盘后空间 vs 次日实际开盘后可参与空间
        late_trades = [t for t in m_trades if t['wait_days'] > 0]
        late_a_ge2_m_loss = [t for t in late_trades if t['window_id'] in a_map and a_map[t['window_id']]['net_return_pct'] >= 2.0 and t['net_return_pct'] <= 0]
        late_a_pos_m_loss = [t for t in late_trades if t['window_id'] in a_map and a_map[t['window_id']]['net_return_pct'] > 0 and t['net_return_pct'] <= 0]
        trade_space_map = {}
        for t in m_trades:
            wid = t['window_id']
            trade_space_map[wid] = compute_trade_space_metrics(
                hfq_prices.get(t['code'], {}), w_map[wid]['anchor_signal_date'], t['signal_date'], t['entry_date'], path_map[wid],
            )
        all_pr = [v['pre_signal_runup_pct'] for v in trade_space_map.values() if v['pre_signal_runup_pct'] is not None]
        all_sig_sp = [v['post_signal_close_remaining_upside_pct'] for v in trade_space_map.values() if v['post_signal_close_remaining_upside_pct'] is not None]
        all_open_sp = [v['post_entry_open_participable_upside_pct'] for v in trade_space_map.values() if v['post_entry_open_participable_upside_pct'] is not None]
        late_pr = [trade_space_map[t['window_id']]['pre_signal_runup_pct'] for t in late_trades if trade_space_map[t['window_id']]['pre_signal_runup_pct'] is not None]
        late_sig_sp = [trade_space_map[t['window_id']]['post_signal_close_remaining_upside_pct'] for t in late_trades if trade_space_map[t['window_id']]['post_signal_close_remaining_upside_pct'] is not None]
        late_open_sp = [trade_space_map[t['window_id']]['post_entry_open_participable_upside_pct'] for t in late_trades if trade_space_map[t['window_id']]['post_entry_open_participable_upside_pct'] is not None]

        # 3) 完整市场日历观察期路径诊断（含缺报价完整性标记 + 波段起止日期重叠捕获判定）
        incomplete_wids = [w['window_id'] for w in windows if not path_map[w['window_id']]['path_complete']]
        rally5_wids = [w['window_id'] for w in windows if path_map[w['window_id']]['has_rally_ge5pct']]
        anchor_loss_later_rally = [wid for wid in rally5_wids if wid in a_map and a_map[wid]['net_return_pct'] <= 0]
        captured_rally_set = {
            wid for wid in rally5_wids
            if wid in m_map and did_trade_capture_target_rally(m_map[wid], path_map[wid], hfq_prices.get(m_map[wid]['code'], {}))
        }
        captured_later_rally = [wid for wid in anchor_loss_later_rally if wid in captured_rally_set]
        profitable_missed_rally = [
            wid for wid in rally5_wids
            if wid in m_map and m_map[wid]['net_return_pct'] > 0 and wid not in captured_rally_set
        ]
        rally_spans = [
            {
                'window_id': wid, 'year': int(w_map[wid]['year']), 'code': w_map[wid]['code'],
                'obs_start_date': path_map[wid]['obs_start_date'], 'obs_end_date': path_map[wid]['obs_end_date'],
                'path_complete': path_map[wid]['path_complete'], 'missing_quote_count': path_map[wid]['missing_quote_count'],
                'obs_low_to_high_rally_pct': path_map[wid]['obs_low_to_high_rally_pct'],
                'rally_start_date': path_map[wid]['rally_start_date'], 'rally_end_date': path_map[wid]['rally_end_date'],
                'captured_target_rally': wid in captured_rally_set,
            }
            for wid in rally5_wids
        ]

        # 逐年（2010-2025）路径与重放明细
        years = sorted({int(w['year']) for w in windows})
        yearly = []
        for y in years:
            yw = [w for w in windows if int(w['year']) == y]
            y_ids = {w['window_id'] for w in yw}
            y_m = [t for t in m_trades if t['window_id'] in y_ids]
            y_a = [a_map[wid] for wid in sorted(y_ids) if wid in a_map]
            y_miss_ge2 = [t for t in missed_ge2 if t['window_id'] in y_ids]
            y_late_flip = [t for t in late_a_ge2_m_loss if t['window_id'] in y_ids]
            y_pr = [trade_space_map[t['window_id']]['pre_signal_runup_pct'] for t in y_m if trade_space_map[t['window_id']]['pre_signal_runup_pct'] is not None]
            y_sig_sp = [trade_space_map[t['window_id']]['post_signal_close_remaining_upside_pct'] for t in y_m if trade_space_map[t['window_id']]['post_signal_close_remaining_upside_pct'] is not None]
            y_open_sp = [trade_space_map[t['window_id']]['post_entry_open_participable_upside_pct'] for t in y_m if trade_space_map[t['window_id']]['post_entry_open_participable_upside_pct'] is not None]
            yearly.append({
                'year': y,
                'obs_windows': len(yw),
                'incomplete_path_windows': sum(1 for wid in y_ids if not path_map[wid]['path_complete']),
                'obs_period_rally_ge5pct_count': sum(1 for wid in y_ids if path_map[wid]['has_rally_ge5pct']),
                'anchor_loss_but_later_rally_count': sum(1 for wid in anchor_loss_later_rally if wid in y_ids),
                'mode_captured_target_rally_count': sum(1 for wid in captured_rally_set if wid in y_ids),
                'triggered_filled': len(y_m),
                'untriggered_count': sum(1 for wid in y_ids if wid in untriggered_ids),
                'false_start_loss_count': sum(1 for t in y_m if t['net_return_pct'] <= 0),
                'missed_winner_ge2_count': len(y_miss_ge2),
                'missed_non_participation_ge2_count': len(y_miss_ge2),
                'late_entry_anchor_ge2_mode_loss_count': len(y_late_flip),
                'avg_wait_days': _safe_mean([t['wait_days'] for t in y_m]),
                'avg_pre_signal_runup_pct': _safe_mean(y_pr),
                'avg_post_signal_close_remaining_upside_pct': _safe_mean(y_sig_sp),
                'avg_post_entry_open_participable_upside_pct': _safe_mean(y_open_sp),
                'anchor_net_pnl': round(sum(t['net_pnl'] for t in y_a), 2),
                'mode_net_pnl': round(sum(t['net_pnl'] for t in y_m), 2),
                'mode_mean_ret_pct': _safe_mean([t['net_return_pct'] for t in y_m]),
            })

        n_obs = len(windows)
        n_fill = len(m_trades)
        return {
            'observation_windows': n_obs,
            'trigger_rate_pct': round(100.0 * (n_obs - len(untriggered_ids)) / n_obs, 2) if n_obs else None,
            'untriggered_cash_windows': len(untriggered_ids),
            'avg_wait_trading_days': _safe_mean(waits),
            'median_wait_trading_days': _safe_median(waits),
            'false_start_net_loss_count': len(false_loss),
            'false_start_net_loss_rate_pct': round(100.0 * len(false_loss) / n_fill, 2) if n_fill else None,
            'false_start_mae_le_minus5_count': len(false_mae5),
            'missed_anchor_positive_count': len(missed_pos),
            'missed_anchor_ge2pct_count': len(missed_ge2),
            'missed_anchor_total_net_pnl': round(sum(t['net_pnl'] for t in missed_anchor), 2),
            'missed_non_participation': {
                'non_participated_windows': len(missed_ids),
                'anchor_positive_count': len(missed_pos),
                'anchor_ge2pct_count': len(missed_ge2),
                'anchor_total_net_pnl': round(sum(t['net_pnl'] for t in missed_anchor), 2),
                'obs_rally_ge5pct_count': len(missed_obs_rally5),
            },
            'late_entry_degradation': {
                'late_filled_count': len(late_trades),
                'anchor_pos_mode_loss_count': len(late_a_pos_m_loss),
                'anchor_ge2_mode_loss_count': len(late_a_ge2_m_loss),
                'anchor_ge2_mode_loss_pnl_diff': round(sum(t['net_pnl'] - a_map[t['window_id']]['net_pnl'] for t in late_a_ge2_m_loss), 2),
                'avg_pre_signal_runup_pct': _safe_mean(late_pr),
                'avg_post_signal_close_remaining_upside_pct': _safe_mean(late_sig_sp),
                'avg_post_entry_open_participable_upside_pct': _safe_mean(late_open_sp),
            },
            'obs_path_diagnostics': {
                'isExPostDiagnosticLabelOnly': True,
                'incomplete_path_windows': len(incomplete_wids),
                'obs_period_rally_ge5pct_windows': len(rally5_wids),
                'anchor_loss_but_later_rally_windows': len(anchor_loss_later_rally),
                'mode_captured_target_rally_windows': len(captured_rally_set),
                'mode_captured_later_rally_windows': len(captured_later_rally),
                'mode_profitable_but_missed_rally_windows': len(profitable_missed_rally),
                'all_filled_avg_pre_signal_runup_pct': _safe_mean(all_pr),
                'all_filled_avg_post_signal_close_remaining_upside_pct': _safe_mean(all_sig_sp),
                'all_filled_avg_post_entry_open_participable_upside_pct': _safe_mean(all_open_sp),
                'rally_spans': rally_spans,
            },
            'after_cost_account': {
                'closed_trades': mode_sim['closed_trades'],
                'rejected_execution_count': mode_sim['rejected_execution_count'],
                'rejected_account_count': mode_sim['rejected_account_count'],
                'win_rate_pct': mode_sim['win_rate_pct'],
                'mean_trade_return_pct': mode_sim['mean_trade_return_pct'],
                'total_net_pnl': mode_sim['total_net_pnl'],
                'profit_factor': mode_sim['profit_factor'],
                'cagr_pct': mode_sim['cagr_pct'],
                'max_drawdown_pct': mode_sim['max_drawdown_pct'],
                'calmar': mode_sim['calmar'],
                'total_fees_paid': mode_sim['total_fees_paid'],
                'total_cash_dividends': mode_sim['total_cash_dividends'],
                'valuation_reliability': mode_sim.get('valuation_reliability', 'RELIABLE'),
            },
            'yearly_replay': yearly,
        }

    replay_out = []
    for rid, zh_name, direction, sub_lbl, horizon, target_state in REPLAY_SPECS:
        sub_all = [w for w in win_cache[direction]['all_eligible_seasonal_windows'] if w['label'] == sub_lbl]
        path_map = {
            w['window_id']: compute_obs_window_path(
                hfq_prices.get(w['code'], {}),
                get_actual_obs_trading_dates(direction, int(w['year']), w['label'], calendar, cal_index, holiday_ltd_map),
            )
            for w in sub_all
        }

        # 模式 0：固定锚点全入场
        anc_trigs = [{'window_id': w['window_id'], 'code': w['code'], 'signal_date': w['anchor_signal_date'], 'wait_days': 0} for w in sub_all]
        anc_sim = _exec_sim(anc_trigs, horizon)

        # 模式 1：锚点事前状态过滤（等待=0日，仅在 anchor_signal_date 当日已满足目标买前10日状态才入场）
        m1_trigs, m1_untrig = [], set()
        for w in sub_all:
            st = classify_stock_pre10d_state(hfq_prices.get(w['code'], {}), calendar, cal_index, w['anchor_signal_date'])
            if st == target_state:
                m1_trigs.append({'window_id': w['window_id'], 'code': w['code'], 'signal_date': w['anchor_signal_date'], 'wait_days': 0})
            else:
                m1_untrig.add(w['window_id'])
        m1_sim = _exec_sim(m1_trigs, horizon)

        # 模式 2：固定观察期内首次命中目标买前状态重放（等待日数按真实交易日历索引差计算，不被缺报价压缩）
        m2_trigs, m2_untrig = [], set()
        for w in sub_all:
            bars = hfq_prices.get(w['code'], {})
            anchor_cal_idx = cal_index[w['anchor_signal_date']]
            hit = None
            for sd in w['obs_signal_dates']:
                if classify_stock_pre10d_state(bars, calendar, cal_index, sd) == target_state:
                    hit = (sd, cal_index[sd] - anchor_cal_idx)
                    break
            if hit is not None:
                m2_trigs.append({'window_id': w['window_id'], 'code': w['code'], 'signal_date': hit[0], 'wait_days': hit[1]})
            else:
                m2_untrig.add(w['window_id'])
        m2_sim = _exec_sim(m2_trigs, horizon)

        replay_out.append({
            'replay_id': rid, 'zh_name': zh_name, 'direction': direction, 'subwindow_label': sub_lbl,
            'horizon': horizon, 'target_pre10d_state': target_state,
            'anchor_all': _summarize_mode(sub_all, path_map, anc_sim, anc_sim, set()),
            'mode1_anchor_pre10d_filter': _summarize_mode(sub_all, path_map, anc_sim, m1_sim, m1_untrig),
            'mode2_intra_window_first_hit': _summarize_mode(sub_all, path_map, anc_sim, m2_sim, m2_untrig),
        })

    return {
        'status': 'YEARLY_PREKNOWN_AFTER_COST_REPLAY_COMPLETED',
        'st_history_known': False,
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
        'replays': replay_out,
    }
