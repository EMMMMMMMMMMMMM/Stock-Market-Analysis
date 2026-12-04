"""P3 E2 固定 PIT 行业篮子择时（事前锁定成员权重、保留未知权重、共同支持与匹配距离诊断）。"""
from collections import defaultdict
import math
from statistics import mean, stdev

from backtest.yeren_replay.phase2.market import END, START, rows, stock
from .p3_statistics import summarize_paired_series, summarize_two_group_diff

HORIZONS_DEFAULT = (5, 1, 3, 10)


def _in_season(group, d):
    m = int(d[5:7])
    return (4 <= m <= 8) if group == 'E' else (7 <= m <= 12)


def _build_pit_membership_by_day(std_dir, m, group):
    spans = defaultdict(list)
    for r in rows(std_dir / 'pack_B/industry_membership.json', ['effective_from', 'group_id']):
        if r['group_id'] == group and (r['effective_from'] or '') <= END:
            spans[stock(r)].append((
                max(r['effective_from'] or '', r['announcement_date'] or ''),
                r['effective_to'] or '9999',
            ))
    pit = {}
    for d in m.days:
        if not (START <= d <= END):
            continue
        pit[d] = tuple(sorted(
            sid for sid, ivs in spans.items()
            if any(a <= d <= b for a, b in ivs)
        ))
    return pit


def evaluate_fixed_pit_basket(m, members, d_entry, d_eval):
    """按事前锁定的 1/N 固定权重评估 PIT 篮子，严格保留未知权重，禁止按未来数据完整度重分配权重。"""
    n_tot = len(members)
    if n_tot == 0:
        return {
            'status': 'EMPTY_BASKET', 'total_members': 0,
            'observed_members': 0, 'confirmed_unbuyable_members': 0, 'unknown_members': 0,
            'observed_weight': 0.0, 'confirmed_unbuyable_weight': 0.0, 'unknown_weight': 1.0,
            'fixed_basket_ret_pct': None, 'observable_subset_ret_pct': None, 'cash_zero_fixed_weight_ret_pct': None,
        }

    obs_rets = []
    confirmed_unbuyable = 0
    unknown_cnt = 0
    for sid in members:
        b0 = m.bars.get(sid, {}).get(d_entry)
        b1 = m.bars.get(sid, {}).get(d_eval)
        if b0 is None:
            unknown_cnt += 1
            continue
        is_conf_unbuyable = (
            getattr(b0, 'suspended', False)
            or (getattr(b0, 'tradestatus', None) is not None and b0.tradestatus != 1)
            or (not getattr(b0, 'vol_missing', False) and b0.vol is not None and b0.vol == 0)
        )
        if is_conf_unbuyable:
            confirmed_unbuyable += 1
            continue
        if (b1 is None or getattr(b0, 'vol_missing', False)
                or not b0.factor or not b1.factor
                or b0.o is None or b0.o <= 0 or b1.c is None or b1.c <= 0):
            unknown_cnt += 1
            continue
        obs_rets.append(100.0 * ((b1.c * b1.factor) / (b0.o * b0.factor) - 1.0))

    obs_n = len(obs_rets)
    obs_w = round(obs_n / n_tot, 6)
    unbuy_w = round(confirmed_unbuyable / n_tot, 6)
    unk_w = round(unknown_cnt / n_tot, 6)

    obs_subset_ret = round(mean(obs_rets), 6) if obs_n > 0 else None
    cash_zero_ret = round(sum(obs_rets) / n_tot, 6) if (obs_n > 0 or confirmed_unbuyable > 0) else (0.0 if unknown_cnt > 0 else None)

    if unknown_cnt == 0 and (obs_n > 0 or confirmed_unbuyable > 0):
        status = 'COMPLETE_FIXED_BASKET'
        fixed_ret = round(sum(obs_rets) / n_tot, 6)
    elif obs_n == 0 and confirmed_unbuyable == 0:
        status = 'ALL_UNKNOWN_BASKET'
        fixed_ret = None
    else:
        status = 'PARTIAL_BASKET_UNKNOWN_WEIGHT'
        fixed_ret = None  # 存在未知权重时，严格固定篮子收益不可直接重归一化冒充

    return {
        'status': status,
        'total_members': n_tot,
        'observed_members': obs_n,
        'confirmed_unbuyable_members': confirmed_unbuyable,
        'unknown_members': unknown_cnt,
        'observed_weight': obs_w,
        'confirmed_unbuyable_weight': unbuy_w,
        'unknown_weight': unk_w,
        'fixed_basket_ret_pct': fixed_ret,
        'observable_subset_ret_pct': obs_subset_ret,
        'cash_zero_fixed_weight_ret_pct': cash_zero_ret,
    }


def _compute_daily_pit_index_series(m, pit_by_day):
    """计算用于事前 T-1 市场状态匹配的每日 PIT 等权行业日收益率序列（严格只用 <= T-1 数据）。"""
    daily_ret = {}
    days = m.days
    for i in range(1, len(days)):
        d_prev, d_cur = days[i - 1], days[i]
        members = pit_by_day.get(d_cur, ())
        rs = []
        for sid in members:
            b0 = m.bars.get(sid, {}).get(d_prev)
            b1 = m.bars.get(sid, {}).get(d_cur)
            if b0 and b1 and b0.factor and b1.factor and b0.c > 0 and b1.c > 0 and not b1.suspended:
                rs.append((b1.c * b1.factor) / (b0.c * b0.factor) - 1.0)
        daily_ret[d_cur] = mean(rs) if rs else None
    return daily_ret


def _pre_signal_state(m, daily_ind_ret, idx_d):
    """严格仅使用截点前（截至 T-1 的 20 日）行业收益、大盘收益与行业波动率，绝不读取信号日 T 当日行情。"""
    if idx_d < 21:
        return None
    days = m.days
    ind_rs = [daily_ind_ret.get(days[j]) for j in range(idx_d - 20, idx_d)]
    if any(x is None for x in ind_rs):
        return None
    ind_cum20 = 1.0
    for r in ind_rs:
        ind_cum20 *= (1.0 + r)
    ind_ret20 = 100.0 * (ind_cum20 - 1.0)
    ind_vol20 = 100.0 * stdev(ind_rs)

    b_start = m.bench.get(days[idx_d - 21])
    b_end = m.bench.get(days[idx_d - 1])
    if not b_start or not b_end or b_start[1] <= 0:
        return None
    bench_ret20 = 100.0 * (b_end[1] / b_start[1] - 1.0)
    return (ind_ret20, bench_ret20, ind_vol20)


def run_e2_fixed_basket_timing(m, std_dir, group, horizons=HORIZONS_DEFAULT, max_controls=5):
    """执行 E2 固定 PIT 行业篮子 1:5 匹配择时检验，保留固定权重与未知权重，补齐共同支持与匹配距离诊断。"""
    pit_by_day = _build_pit_membership_by_day(std_dir, m, group)
    daily_ind_ret = _compute_daily_pit_index_series(m, pit_by_day)

    sig_days = {op.date for op in m.signals.get(group, ())}
    days = m.days
    day_to_idx = {d: i for i, d in enumerate(days)}

    state_by_day = {}
    for i, d in enumerate(days):
        if START <= d <= END and pit_by_day.get(d):
            st = _pre_signal_state(m, daily_ind_ret, i)
            if st is not None:
                state_by_day[d] = st

    all_states = list(state_by_day.values())
    sds = [stdev(s[k] for s in all_states) or 1.0 for k in range(3)] if len(all_states) > 1 else [1.0, 1.0, 1.0]

    def _dist(s1, s2):
        return math.sqrt(sum(((s1[k] - s2[k]) / sds[k]) ** 2 for k in range(3)))

    by_horizon = {}
    comparison_rows = []

    for h in horizons:
        risk_days = [d for d in sorted(state_by_day) if (day_to_idx[d] + 1 + h) < len(days)]
        controls_by_stratum = defaultdict(list)
        treated_days = []
        for d in risk_days:
            stratum = (d[:4], _in_season(group, d))
            if d in sig_days:
                treated_days.append(d)
            else:
                controls_by_stratum[stratum].append(d)

        all_matched = []
        unmatched_days = []
        control_counts = []
        match_dists = []

        tr_states_all = [state_by_day[d] for d in treated_days]
        unm_ctrl_states = [state_by_day[d] for d in risk_days if d not in sig_days]
        m_ctrl_states = []
        tr_states_matched = []

        # 共同支持诊断（处理组相对全部未匹配对照组的 3 维事前状态包络）
        outside_support = 0
        if unm_ctrl_states:
            c_mins = [min(s[k] for s in unm_ctrl_states) for k in range(3)]
            c_maxs = [max(s[k] for s in unm_ctrl_states) for k in range(3)]
            for s in tr_states_all:
                if any(s[k] < c_mins[k] or s[k] > c_maxs[k] for k in range(3)):
                    outside_support += 1
        else:
            c_mins, c_maxs = None, None

        for d in treated_days:
            stratum = (d[:4], _in_season(group, d))
            cands = controls_by_stratum.get(stratum, ())
            if not cands:
                unmatched_days.append({'date': d, 'stratum': list(stratum), 'reason': 'NO_CONTROL_IN_STRATUM'})
                continue
            st_t = state_by_day[d]
            ranked = sorted(((round(_dist(st_t, state_by_day[c]), 6), c) for c in cands), key=lambda x: (x[0], x[1]))
            picked = ranked[:max_controls]

            i_t = day_to_idx[d]
            tr_b = evaluate_fixed_pit_basket(m, pit_by_day[d], days[i_t + 1], days[i_t + 1 + h])
            ctrl_bs = []
            used_ctrls = []
            for dist_val, cd in picked:
                i_c = day_to_idx[cd]
                cb = evaluate_fixed_pit_basket(m, pit_by_day[cd], days[i_c + 1], days[i_c + 1 + h])
                ctrl_bs.append(cb)
                used_ctrls.append(cd)
                match_dists.append(dist_val)
                m_ctrl_states.append(state_by_day[cd])

            tr_states_matched.append(st_t)
            control_counts.append(len(used_ctrls))

            # 1) 严格完整固定篮子（处理日与全部匹配对照日均无未知成员）
            strict_ok = (tr_b['fixed_basket_ret_pct'] is not None) and all(cb['fixed_basket_ret_pct'] is not None for cb in ctrl_bs)
            diff_strict = (
                round(tr_b['fixed_basket_ret_pct'] - mean(cb['fixed_basket_ret_pct'] for cb in ctrl_bs), 4)
                if strict_ok else None
            )
            # 2) 可观察成员重归一化子集诊断（显式保留未知权重）
            obs_c_rets = [cb['observable_subset_ret_pct'] for cb in ctrl_bs if cb['observable_subset_ret_pct'] is not None]
            diff_obs_sub = (
                round(tr_b['observable_subset_ret_pct'] - mean(obs_c_rets), 4)
                if (tr_b['observable_subset_ret_pct'] is not None and obs_c_rets) else None
            )
            # 3) 固定 1/N 权重未知成员零收益敏感性
            cz_c_rets = [cb['cash_zero_fixed_weight_ret_pct'] for cb in ctrl_bs if cb['cash_zero_fixed_weight_ret_pct'] is not None]
            diff_cash_zero = (
                round(tr_b['cash_zero_fixed_weight_ret_pct'] - mean(cz_c_rets), 4)
                if (tr_b['cash_zero_fixed_weight_ret_pct'] is not None and cz_c_rets) else None
            )

            rec = {
                'experiment': 'E2_TIMING',
                'group': group,
                'horizon_td': h,
                'date': d,
                'year': d[:4],
                'sid': f'BASKET:PIT_{group}',
                'in_season': _in_season(group, d),
                'entry_date': days[i_t + 1],
                'eval_date': days[i_t + 1 + h],
                'treated_basket_status': tr_b['status'],
                'treated_total_members': tr_b['total_members'],
                'treated_unknown_weight': tr_b['unknown_weight'],
                'ctrl_avg_unknown_weight': round(mean(cb['unknown_weight'] for cb in ctrl_bs), 6),
                'matched_control_count': len(used_ctrls),
                'matched_control_dates': used_ctrls,
                'avg_match_distance': round(mean(dist_val for dist_val, _ in picked), 4),
                'diff_strict_fixed_basket': diff_strict,
                'diff_observable_subset': diff_obs_sub,
                'diff_cash_zero_fixed_weight': diff_cash_zero,
            }
            all_matched.append(rec)
            if h == 5:
                comparison_rows.append(rec)

        def _bal(st_list):
            if not st_list:
                return None
            return {
                'prior_20d_ind_ret_mean': round(mean(s[0] for s in st_list), 4),
                'prior_20d_bench_ret_mean': round(mean(s[1] for s in st_list), 4),
                'prior_20d_ind_vol_mean': round(mean(s[2] for s in st_list), 4),
            }

        m_sea = [r for r in all_matched if r['in_season']]
        m_off = [r for r in all_matched if not r['in_season']]
        strict_all = [r for r in all_matched if r['diff_strict_fixed_basket'] is not None]
        strict_sea = [r for r in m_sea if r['diff_strict_fixed_basket'] is not None]
        strict_off = [r for r in m_off if r['diff_strict_fixed_basket'] is not None]

        md_sorted = sorted(match_dists)
        dist_diag = {
            'mean': round(mean(md_sorted), 4),
            'median': round(md_sorted[len(md_sorted) // 2], 4),
            'p90': round(md_sorted[int(0.9 * (len(md_sorted) - 1))], 4),
            'max': round(md_sorted[-1], 4),
        } if md_sorted else None

        by_horizon[f'{h}d'] = {
            'horizon_td': h,
            'treated_days_total': len(treated_days),
            'matched_treated_days': len(all_matched),
            'strict_complete_basket_days': len(strict_all),
            'unmatched_treated_days': len(unmatched_days),
            'unmatched_rate': round(len(unmatched_days) / len(treated_days), 4) if treated_days else None,
            'avg_controls_per_treated': round(mean(control_counts), 2) if control_counts else None,
            'min_controls_per_treated': min(control_counts) if control_counts else None,
            'avg_treated_unknown_weight': round(mean(r['treated_unknown_weight'] for r in all_matched), 4) if all_matched else None,
            'avg_control_unknown_weight': round(mean(r['ctrl_avg_unknown_weight'] for r in all_matched), 4) if all_matched else None,
            'matching_distance_summary': dist_diag,
            'common_support': {
                'treated_outside_control_envelope': outside_support,
                'control_envelope_min': [round(x, 4) for x in c_mins] if c_mins else None,
                'control_envelope_max': [round(x, 4) for x in c_maxs] if c_maxs else None,
            },
            'covariate_balance': {
                'treated': _bal(tr_states_matched),
                'all_unmatched_controls': _bal(unm_ctrl_states),
                'matched_controls': _bal(m_ctrl_states),
            },
            'e2_strict_fixed_basket_annual': summarize_paired_series(strict_all, value_key='diff_strict_fixed_basket'),
            'e2_strict_fixed_basket_season': summarize_paired_series(strict_sea, value_key='diff_strict_fixed_basket'),
            'e2_observable_subset_annual': summarize_paired_series(all_matched, value_key='diff_observable_subset'),
            'e2_observable_subset_season': summarize_paired_series(m_sea, value_key='diff_observable_subset'),
            'e2_observable_subset_off_season': summarize_paired_series(m_off, value_key='diff_observable_subset'),
            'e2_cash_zero_fixed_weight_annual': summarize_paired_series(all_matched, value_key='diff_cash_zero_fixed_weight'),
            'e2_cash_zero_fixed_weight_season': summarize_paired_series(m_sea, value_key='diff_cash_zero_fixed_weight'),
            'e2_season_interaction_strict': summarize_two_group_diff(strict_sea, strict_off, value_key='diff_strict_fixed_basket'),
            'e2_season_interaction_observable_subset': summarize_two_group_diff(m_sea, m_off, value_key='diff_observable_subset'),
            'diagnostic_note': (
                '严格固定权重 PIT 篮子仅在成员 0 未知权重时给出收益；若存在未知成员，则固定篮子收益记 null，'
                '另行提供可观察子集与固定 1/N 权重未知零收益敏感性，且零交易成本口径仅作信息诊断。'
            ),
        }

    return by_horizon, comparison_rows
