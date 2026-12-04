"""P3 E1（全路径不确定性传播 + 固定 100 抽对照分母 + 双侧缺失敏感性）与 E3（统一年度口径季节交互）。"""
from collections import Counter
import hashlib
import random
from statistics import mean

from backtest.yeren_replay.phase2.account import simulate
from .p3_statistics import summarize_paired_series, summarize_two_group_diff

SEEDS_100 = tuple(range(20261202, 20261302))
HORIZONS_DEFAULT = (5, 1, 3, 10)  # 主期限 5 日，次要预登记期限 1/3/10 日


def _in_season(group, d):
    m = int(d[5:7])
    return (4 <= m <= 8) if group == 'E' else (7 <= m <= 12)


def _eval_single_opp_at_horizon(m, i_entry, sid, sig_date, mode, horizon_td, cost, cache):
    """在共同评价日 d_eval 上评估单笔机会；将整段买入/持仓/退出路径的不确定性完整传播至结果。"""
    key = (i_entry, sid, mode, horizon_td, cost)
    if key in cache:
        return cache[key]
    days_slice = m.days[i_entry:i_entry + horizon_td + 1]
    d_entry = days_slice[0]
    r = simulate(m, days_slice, {d_entry: [(0, sid, sig_date)]}, mode, cost=cost, detail=True, one=False)

    # 1) 买入拒单判定
    if r['rejects']:
        why = next(iter(r['rejects']))
        cert = next(iter(r.get('certainty_counts', {})), 'CONFIRMED_REJECT')
        if str(cert).startswith('UNKNOWN'):
            res = {'status': 'FILL_UNCERTAIN', 'reason': why, 'ret_pct': None, 'unsettled_mtm': False}
        else:
            res = {'status': 'CONFIRMED_UNFILLABLE_CASH', 'reason': why, 'ret_pct': 0.0, 'unsettled_mtm': False}
        cache[key] = res
        return res

    # 2) 全路径执行不确定性传播：结合确定性标记与逐次 EXIT_QUEUE 事件区分“确定封死跌停”与“开板顺序未知”
    certs = r.get('certainty_counts') or {}
    unk_certs = [k for k, v in certs.items() if v > 0 and str(k).startswith('UNKNOWN')]
    if unk_certs:
        res = {'status': 'EXIT_PATH_UNCERTAIN', 'reason': '+'.join(sorted(unk_certs)), 'ret_pct': None, 'unsettled_mtm': False}
        cache[key] = res
        return res

    exit_queue_tags = []
    for ev in r.get('ledger') or ():
        if len(ev) >= 6 and ev[1] == 'EXIT_QUEUE':
            exit_queue_tags.append(ev[5])
            if ev[5] != 'LOCKED_LIMIT_DOWN':
                res = {'status': 'EXIT_PATH_UNCERTAIN', 'reason': str(ev[5]), 'ret_pct': None, 'unsettled_mtm': False}
                cache[key] = res
                return res
        if len(ev) >= 4 and ev[1] == 'HOLD20_DEFERRED' and any(k in str(ev[3]) for k in ('MISSING', 'NO_STATUS')):
            res = {'status': 'HOLDING_PATH_DATA_GAP', 'reason': f'HOLD20_DEFERRED:{ev[3]}', 'ret_pct': None, 'unsettled_mtm': False}
            cache[key] = res
            return res

    trades = r.get('trades') or ()
    for t in trades:
        t_unk = t[7] if len(t) > 7 else None
        if t_unk is None:
            continue
        # 确定封死一字跌停（所有 EXIT_QUEUE 均为 LOCKED_LIMIT_DOWN 且无 UNKNOWN_* 确定性标记）属确定路径，不判未知
        if t_unk == 'LIMIT_QUEUE' and exit_queue_tags and all(tag == 'LOCKED_LIMIT_DOWN' for tag in exit_queue_tags):
            continue
        res = {'status': 'EXIT_PATH_UNCERTAIN', 'reason': str(t_unk), 'ret_pct': None, 'unsettled_mtm': False}
        cache[key] = res
        return res

    # 3) 按全部残留股份/待确权权益检查至最后处置日或评价日（仅剩已确定现金应收股息不依赖期末股价）
    has_residual_shares = (
        r['open_sid'] is not None
        or r['pending_bonus_shares'] > 0
        or r['pending_entitlements_count'] > 0
    )
    if has_residual_shares:
        last_equity_day = days_slice[-1]
    elif trades:
        last_equity_day = max(t[1] for t in trades)
    else:
        last_equity_day = days_slice[-1]

    d_eval = days_slice[-1]
    if has_residual_shares:
        b_ev = m.bars.get(sid, {}).get(d_eval)
        if b_ev is None or b_ev.c is None or b_ev.c <= 0 or not b_ev.factor:
            why_ev = 'MISSING_EVAL_DAY_BAR_FOR_PENDING_BONUS' if (r['open_sid'] is None and r['pending_bonus_shares'] > 0) else 'MISSING_EVAL_DAY_BAR'
            res = {'status': 'OUTCOME_MISSING', 'reason': why_ev, 'ret_pct': None, 'unsettled_mtm': True}
            cache[key] = res
            return res

    for hd in days_slice[1:]:
        if hd > last_equity_day:
            break
        bh = m.bars.get(sid, {}).get(hd)
        if bh is None:
            res = {'status': 'HOLDING_PATH_DATA_GAP', 'reason': f'MISSING_BAR:{hd}', 'ret_pct': None, 'unsettled_mtm': False}
            cache[key] = res
            return res
        if getattr(bh, 'suspended', False) or (getattr(bh, 'tradestatus', None) is not None and bh.tradestatus != 1):
            continue
        if bh.status_reason in ('NO_STATUS', 'MISSING_PRICE_LIMIT') or getattr(bh, 'vol_missing', False) or not bh.factor:
            res = {'status': 'HOLDING_PATH_DATA_GAP', 'reason': f'{bh.status_reason}:{hd}', 'ret_pct': None, 'unsettled_mtm': False}
            cache[key] = res
            return res

    has_unsettled = has_residual_shares or (r['receivable_end'] > 0)
    res = {
        'status': 'EVALUABLE_MTM' if has_unsettled else 'EVALUABLE_SETTLED',
        'reason': 'OK',
        'ret_pct': round(r['return_pct'], 6),
        'unsettled_mtm': has_unsettled,
    }
    cache[key] = res
    return res


def _quantile(sorted_xs, q):
    if not sorted_xs:
        return None
    idx = min(len(sorted_xs) - 1, max(0, int(round(q * (len(sorted_xs) - 1)))))
    return sorted_xs[idx]


def run_e1_e3_for_branch(
    m,
    group,
    stop_mode,
    horizons=HORIZONS_DEFAULT,
    seeds=SEEDS_100,
    costs=(1, 2),
    legacy_complete_keys=None,
):
    """对单一行业 × 止损版本执行 E1（保留完整 100 抽权重与双侧缺失敏感性）与 E3（统一年度口径交互）。"""
    opps = list(m.signals.get(group, ()))
    day_to_idx = {d: i for i, d in enumerate(m.days)}
    sim_cache = {}
    comparison_rows = []
    by_horizon_cost = {}
    n_seeds = len(seeds)

    opp_meta = []
    for op in opps:
        di = day_to_idx.get(op.date)
        i_entry = (di + 1) if di is not None else None
        key_bytes = f'{op.date}|{op.sid}|-1'.encode()
        salt = int.from_bytes(hashlib.sha256(key_bytes).digest()[:8], 'big')
        ctrl_sids = tuple(op.peers[random.Random(salt + sd).randrange(len(op.peers))] for sd in seeds)
        opp_meta.append((op, i_entry, ctrl_sids, _in_season(group, op.date)))

    for h in horizons:
        for cost in costs:
            if h != 5 and cost != 1:
                continue
            all_records = []
            status_counts_all = Counter()
            status_counts_season = Counter()
            pool_diag = Counter()

            for op, i_entry, ctrl_sids, in_sea in opp_meta:
                if i_entry is None or (i_entry + h) >= len(m.days):
                    status_counts_all['ADMIN_RIGHT_CENSORED'] += 1
                    if in_sea:
                        status_counts_season['ADMIN_RIGHT_CENSORED'] += 1
                    continue

                d_entry = m.days[i_entry]
                d_eval = m.days[i_entry + h]
                r_rule = _eval_single_opp_at_horizon(m, i_entry, op.sid, op.date, stop_mode, h, cost, sim_cache)
                r_ctrls = [_eval_single_opp_at_horizon(m, i_entry, s, op.date, stop_mode, h, cost, sim_cache) for s in ctrl_sids]

                ctrl_known_rets = [c['ret_pct'] for c in r_ctrls if c['ret_pct'] is not None]
                ctrl_known_n = len(ctrl_known_rets)
                ctrl_uncertain_n = n_seeds - ctrl_known_n
                ctrl_unknown_weight = round(ctrl_uncertain_n / n_seeds, 6) if n_seeds else 1.0

                # 1) 可观察对照子集均值（仅在存在已知对照时计算，明确标注子集重归一化口径）
                ctrl_obs_mean = round(mean(ctrl_known_rets), 6) if ctrl_known_n > 0 else None
                # 2) 固定 100 抽分母下的空仓零收益假设对照均值（未知对照严格按 0.0 计入 100 抽分母）
                ctrl_zero_mean = round(sum(c['ret_pct'] if c['ret_pct'] is not None else 0.0 for c in r_ctrls) / n_seeds, 6) if n_seeds else None

                rule_ok = r_rule['ret_pct'] is not None
                rule_zero_ret = r_rule['ret_pct'] if rule_ok else 0.0

                if rule_ok and ctrl_uncertain_n == 0:
                    pair_status = 'STRICT_COMPLETE_PAIR'
                elif rule_ok and ctrl_known_n > 0:
                    pair_status = 'PARTIAL_CTRL_OBSERVABLE'
                elif rule_ok and ctrl_known_n == 0:
                    pair_status = 'ALL_CTRLS_UNCERTAIN'
                else:
                    pair_status = f"RULE_{r_rule['status']}"

                # diff（严格完整对）与 diff_observable_subset（可观察对照子集）分列；禁止把重归一化子集冒称完整总体
                diff_strict = round(r_rule['ret_pct'] - ctrl_obs_mean, 4) if pair_status == 'STRICT_COMPLETE_PAIR' else None
                diff_obs_subset = round(r_rule['ret_pct'] - ctrl_obs_mean, 4) if (rule_ok and ctrl_obs_mean is not None) else None
                diff_cash_zero_both = round(rule_zero_ret - ctrl_zero_mean, 4) if ctrl_zero_mean is not None else None

                pool_diag['opportunities_after_admin_tail'] += 1
                if op.sid in op.peers:
                    pool_diag['pool_includes_self'] += 1
                if ctrl_uncertain_n > 0:
                    pool_diag['opps_with_any_uncertain_ctrl'] += 1
                status_counts_all[pair_status] += 1
                if in_sea:
                    status_counts_season[pair_status] += 1

                rec = {
                    'experiment': 'E1',
                    'group': group,
                    'stop_mode': stop_mode,
                    'horizon_td': h,
                    'cost_mult': cost,
                    'date': op.date,
                    'year': op.date[:4],
                    'entry_date': d_entry,
                    'eval_date': d_eval,
                    'sid': op.sid,
                    'in_season': in_sea,
                    'pool_size': len(op.peers),
                    'n_seeds': n_seeds,
                    'ctrl_evaluable_draws': ctrl_known_n,
                    'ctrl_uncertain_draws': ctrl_uncertain_n,
                    'ctrl_unknown_weight': ctrl_unknown_weight,
                    'rule_status': r_rule['status'],
                    'rule_reason': r_rule['reason'],
                    'rule_ret_pct': round(r_rule['ret_pct'], 4) if rule_ok else None,
                    'ctrl_observable_only_mean_ret_pct': round(ctrl_obs_mean, 4) if ctrl_obs_mean is not None else None,
                    'ctrl_cash_zero_fixed_denom_mean_ret_pct': round(ctrl_zero_mean, 4) if ctrl_zero_mean is not None else None,
                    'pair_status': pair_status,
                    'diff_strict_complete': diff_strict,
                    'diff_observable_subset': diff_obs_subset,
                    'diff_cash_zero_both_sides': diff_cash_zero_both,
                    'ctrl_draws': [[s, c['status'], round(c['ret_pct'], 4) if c['ret_pct'] is not None else None] for s, c in zip(ctrl_sids, r_ctrls)],
                }
                all_records.append(rec)
                if h == 5 and cost == 1:
                    comparison_rows.append(rec)

            def _both_sides_missing_sensitivity(recs):
                """同时处理规则侧与对照侧未知权重（在固定 100 抽分母上，绝不重归一化掩盖未知对照）。"""
                tot = len(recs)
                if tot == 0:
                    return {'total_after_admin_tail': 0}
                strict_recs = [r for r in recs if r['pair_status'] == 'STRICT_COMPLETE_PAIR']
                obs_sub_recs = [r for r in recs if r['diff_observable_subset'] is not None]
                rule_unc_n = sum(1 for r in recs if r['rule_ret_pct'] is None)
                ctrl_any_unc_n = sum(1 for r in recs if r['ctrl_uncertain_draws'] > 0)
                avg_ctrl_unk_w = round(mean(r['ctrl_unknown_weight'] for r in recs), 4)

                # 从已证实收益分布取分位数用于显式情景插补（同时作用于规则未知与对照未知权重）
                known_stock_rets = sorted(
                    [r['rule_ret_pct'] for r in recs if r['rule_ret_pct'] is not None]
                    + [d[2] for r in recs for d in r['ctrl_draws'] if d[2] is not None]
                )
                p25 = _quantile(known_stock_rets, 0.25)
                p50 = _quantile(known_stock_rets, 0.50)
                p75 = _quantile(known_stock_rets, 0.75)

                def _scenario_mean(imp_rule, imp_ctrl):
                    vals = []
                    for r in recs:
                        rr = r['rule_ret_pct'] if r['rule_ret_pct'] is not None else imp_rule
                        known_sum = sum(d[2] for d in r['ctrl_draws'] if d[2] is not None)
                        rc = (known_sum + r['ctrl_uncertain_draws'] * imp_ctrl) / r['n_seeds']
                        vals.append(rr - rc)
                    return round(mean(vals), 4) if vals else None

                return {
                    'total_after_admin_tail': tot,
                    'strict_complete_pair_n': len(strict_recs),
                    'strict_complete_coverage_rate': round(len(strict_recs) / tot, 4),
                    'observable_subset_n': len(obs_sub_recs),
                    'rule_uncertain_n': rule_unc_n,
                    'opps_with_partial_or_all_ctrl_uncertain_n': ctrl_any_unc_n,
                    'avg_ctrl_unknown_weight': avg_ctrl_unk_w,
                    'strict_complete_mean_pp': round(mean(r['diff_strict_complete'] for r in strict_recs), 4) if strict_recs else None,
                    'observable_subset_renorm_mean_pp': round(mean(r['diff_observable_subset'] for r in obs_sub_recs), 4) if obs_sub_recs else None,
                    'cash_zero_both_sides_mean_pp': round(mean(r['diff_cash_zero_both_sides'] for r in recs), 4),
                    'scenario_both_p50_mean_pp': _scenario_mean(p50, p50) if p50 is not None else None,
                    'scenario_pessimistic_rule_p25_ctrl_p75_mean_pp': _scenario_mean(p25, p75) if (p25 is not None and p75 is not None) else None,
                    'scenario_optimistic_rule_p75_ctrl_p25_mean_pp': _scenario_mean(p75, p25) if (p25 is not None and p75 is not None) else None,
                    'identifiability_note': (
                        '严格完整对（0 未知对照）与可观察对照重归一化子集已严格分列；'
                        '缺失敏感性在固定 100 抽分母上同时对规则侧与对照侧未知权重做情景赋值，不伪造无假设严格上下界。'
                    ),
                }

            recs_sea = [r for r in all_records if r['in_season']]
            recs_off = [r for r in all_records if not r['in_season']]
            strict_all = [r for r in all_records if r['pair_status'] == 'STRICT_COMPLETE_PAIR']
            strict_sea = [r for r in recs_sea if r['pair_status'] == 'STRICT_COMPLETE_PAIR']
            strict_off = [r for r in recs_off if r['pair_status'] == 'STRICT_COMPLETE_PAIR']
            obs_all = [r for r in all_records if r['diff_observable_subset'] is not None]
            obs_sea = [r for r in recs_sea if r['diff_observable_subset'] is not None]
            obs_off = [r for r in recs_off if r['diff_observable_subset'] is not None]

            key_hc = f'{h}d_cost{cost}x'
            entry_out = {
                'horizon_td': h,
                'cost_mult': cost,
                'status_counts_annual': dict(status_counts_all),
                'status_counts_season': dict(status_counts_season),
                'pool_diagnostics': dict(pool_diag),
                # 严格完整 100 抽无未知对照总体
                'e1_strict_complete_annual': summarize_paired_series(strict_all, value_key='diff_strict_complete'),
                'e1_strict_complete_season': summarize_paired_series(strict_sea, value_key='diff_strict_complete'),
                'e1_strict_complete_off_season': summarize_paired_series(strict_off, value_key='diff_strict_complete'),
                # 可观察对照重归一化子集（明确标注为子集诊断，非完整 100 抽总体）
                'e1_observable_subset_annual': summarize_paired_series(obs_all, value_key='diff_observable_subset'),
                'e1_observable_subset_season': summarize_paired_series(obs_sea, value_key='diff_observable_subset'),
                'e1_observable_subset_off_season': summarize_paired_series(obs_off, value_key='diff_observable_subset'),
                # 固定 100 抽分母双侧空仓零收益敏感性全总体
                'e1_cash_zero_both_sides_annual': summarize_paired_series(all_records, value_key='diff_cash_zero_both_sides'),
                'e1_cash_zero_both_sides_season': summarize_paired_series(recs_sea, value_key='diff_cash_zero_both_sides'),
                # E3 季节交互（分别按严格完整对、可观察子集、双侧空仓零假设报告，且主估计量/区间/p 值严格统一）
                'e3_season_interaction_strict_complete': summarize_two_group_diff(strict_sea, strict_off, value_key='diff_strict_complete'),
                'e3_season_interaction_observable_subset': summarize_two_group_diff(obs_sea, obs_off, value_key='diff_observable_subset'),
                'e3_season_interaction_cash_zero_both': summarize_two_group_diff(recs_sea, recs_off, value_key='diff_cash_zero_both_sides'),
                'missingness_sensitivity_annual': _both_sides_missing_sensitivity(all_records),
                'missingness_sensitivity_season': _both_sides_missing_sensitivity(recs_sea),
            }
            if legacy_complete_keys is not None and h == 5 and cost == 1:
                leg_sub = [r for r in obs_sea if (r['date'], r['sid']) in legacy_complete_keys]
                rec_sub = [r for r in obs_sea if (r['date'], r['sid']) not in legacy_complete_keys]
                entry_out['legacy_82_vs_expanded_audit'] = {
                    'legacy_complete_100_subset_obs': summarize_paired_series(leg_sub, value_key='diff_observable_subset'),
                    'newly_recovered_obs_subset': summarize_paired_series(rec_sub, value_key='diff_observable_subset'),
                    'strict_complete_5d_season': entry_out['e1_strict_complete_season'],
                    'cash_zero_both_sides_5d_season': entry_out['e1_cash_zero_both_sides_season'],
                }
            by_horizon_cost[key_hc] = entry_out

    return by_horizon_cost, comparison_rows
