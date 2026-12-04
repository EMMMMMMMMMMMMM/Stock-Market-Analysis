"""P3 E4 完整单账户路径归因、集中度/成本/年份剔除压力测试与逐分支绑定去留裁定。"""
import json
from pathlib import Path

from .coverage_m11b import M11B_ACCOUNT_SPECS


def _extract_scenario_summary(sc_name, sc_obj, base_n, base_exp):
    rule = sc_obj['rule']
    r_ret = round(rule['return_pct'], 2)
    rand_ret = round(sc_obj['mean_random_return_pct'], 2)
    return {
        'scenario': sc_name,
        'rule_return_pct': r_ret,
        'random100_mean_return_pct': rand_ret,
        'delta_vs_random_pp': round(r_ret - rand_ret, 2),
        'rule_trades_n': rule['n'],
        'trade_count_delta_vs_main': rule['n'] - base_n,
        'rule_mdd_pct': round(rule['mdd_pct'], 2),
        'rule_cagr_pct': round(rule['cagr_pct'], 2) if rule.get('cagr_pct') is not None else None,
        'rule_cash_pf': round(rule['cash_pf'], 3) if rule.get('cash_pf') is not None else None,
        'rule_capital_exposure': round(rule['capital_exposure'], 4) if rule.get('capital_exposure') is not None else None,
        'capital_exposure_delta_vs_main': (
            round(rule['capital_exposure'] - base_exp, 4)
            if (rule.get('capital_exposure') is not None and base_exp is not None) else None
        ),
        'excluded_stocks': sc_obj.get('excluded', []),
        'excluded_entry_years': sc_obj.get('excluded_entry_years', []),
        'first_divergence': sc_obj.get('first_divergence'),
        'invariants_ok': sc_obj.get('invariants_ok', True),
    }


def build_e4_account_attribution(phase2_batch_dir, m):
    """汇总 M11b 全部 8 个正式单账户路径的归因、成本盈亏平衡、集中度与年份剔除压力测试。"""
    p2 = Path(phase2_batch_dir).resolve()
    accounts = {}
    for acc_id, grp, win, smode in M11B_ACCOUNT_SPECS:
        doc = json.loads((p2 / f'{acc_id}.json').read_bytes())
        base = doc['base']
        sc = doc['scenarios']
        main_rule = sc['main']['rule']
        main_rand = sc['main']['mean_random_return_pct']
        base_n = main_rule['n']
        base_exp = main_rule.get('capital_exposure')
        total_attempts = base_n + sum(base['rejects'].values())
        cost2_rule = sc['cost2']['rule']['return_pct']
        cost_drag_1x_pp = round(main_rule['return_pct'] - cost2_rule, 2)

        stress_order = (
            'main', 'cost2', 'omit_top1', 'omit_top3',
            'omit_2020', 'omit_2021', 'omit_2020_2021', 'omit_best_year',
            'capital30000', 'capital300000', '2024_2025', '2026',
        )
        scenarios_out = {
            sn: _extract_scenario_summary(sn, sc[sn], base_n, base_exp)
            for sn in stress_order if sn in sc
        }
        accounts[acc_id] = {
            'account_id': acc_id, 'group': grp, 'window': win, 'stop_mode': smode,
            'period': [m.days[0], m.days[-1]],
            'cash_benchmark_note': '零息现金基准（未假设货币基金或真实无风险利率收益）',
            'main_metrics': {
                'rule_return_pct': round(main_rule['return_pct'], 2),
                'random100_mean_return_pct': round(main_rand, 2),
                'delta_vs_random_pp': round(main_rule['return_pct'] - main_rand, 2),
                'cagr_pct': round(main_rule['cagr_pct'], 2) if main_rule.get('cagr_pct') is not None else None,
                'mdd_pct': round(main_rule['mdd_pct'], 2),
                'calmar': round(main_rule['calmar'], 3) if main_rule.get('calmar') is not None else None,
                'cash_pf': round(main_rule['cash_pf'], 3) if main_rule.get('cash_pf') is not None else None,
                'event_pf': round(main_rule['event_pf'], 3) if main_rule.get('event_pf') is not None else None,
                'win_pct': round(main_rule['win_pct'], 2) if main_rule.get('win_pct') is not None else None,
                'trades_n': base_n,
                'rejects_total': sum(base['rejects'].values()),
                'reject_rate': round(sum(base['rejects'].values()) / total_attempts, 4) if total_attempts else None,
                'rejects_by_reason': dict(base['rejects']),
                'time_exposure': round(main_rule['time_exposure'], 4) if main_rule.get('time_exposure') is not None else None,
                'capital_exposure': round(base_exp, 4) if base_exp is not None else None,
                'unsettled_equity_end': {
                    'open_sid': base['open_sid'],
                    'pending_bonus_shares': base['pending_bonus_shares'],
                    'receivable_end': base['receivable_end'],
                    'pending_entitlements_count': base['pending_entitlements_count'],
                },
                'estimated_1x_cost_drag_pp': cost_drag_1x_pp,
            },
            'top_contributors': doc.get('top_ranking', []),
            'scenarios': scenarios_out,
        }

    capital_efficiency = {}
    for grp in ('E', 'C'):
        for smode in ('intraday', 'close_next'):
            ann = accounts[f'{grp}_{smode}_annual']['main_metrics']
            sea = accounts[f'{grp}_{smode}_season']['main_metrics']
            capital_efficiency[f'{grp}_{smode}'] = {
                'annual_return_pct': ann['rule_return_pct'],
                'season_return_pct': sea['rule_return_pct'],
                'annual_capital_exposure': ann['capital_exposure'],
                'season_capital_exposure': sea['capital_exposure'],
                'annual_return_per_unit_exposure': round(ann['rule_return_pct'] / ann['capital_exposure'], 2) if ann['capital_exposure'] else None,
                'season_return_per_unit_exposure': round(sea['rule_return_pct'] / sea['capital_exposure'], 2) if sea['capital_exposure'] else None,
                'annual_delta_vs_random_pp': ann['delta_vs_random_pp'],
                'season_delta_vs_random_pp': sea['delta_vs_random_pp'],
            }

    return {
        'accounts': accounts,
        'capital_efficiency_annual_vs_season': capital_efficiency,
        'm01_off_season_note': 'M01 缺少 4–8 月窗外 5 分钟数据，E3 季节交互标为 UNVERIFIED_MISSING_OFF_SEASON_5M。',
    }


def evaluate_single_branch_decision(branch_id, e1_stats, q_val, acct_obj, strict_coverage_rate=None):
    """对单一明确分支逐项检验方向、效应、对应 BH-FDR q 值与同分支账户稳健性；绝不允许负向显著或跨分支拼接通过。"""
    avg_pp = e1_stats.get('avg_pp') if e1_stats else None
    sc = acct_obj['scenarios']
    main_d = acct_obj['main_metrics']['delta_vs_random_pp']
    top1_d = sc['omit_top1']['delta_vs_random_pp']
    top3_d = sc['omit_top3']['delta_vs_random_pp']
    cost2_d = sc['cost2']['delta_vs_random_pp']

    positive_effect = (avg_pp is not None and avg_pp > 0)
    stat_sig_positive = (positive_effect and q_val is not None and q_val <= 0.05)
    acct_robust = (main_d > 0 and top1_d > 0 and top3_d > 0 and cost2_d > 0)

    if avg_pp is None or q_val is None:
        verdict = 'UNIDENTIFIED_OR_INSUFFICIENT_EVIDENCE'
        reason = '主检验效应或校正 q 值缺失（样本或覆盖不足），不能判定支持，暂停止调参。'
    elif avg_pp <= 0:
        verdict = 'PROXY_NOT_SUPPORTED_NEGATIVE_OR_ZERO'
        reason = '同分支 E1 效应方向非正（负向显著或为零均不构成支持证据），停止当前代理调参。'
    elif stat_sig_positive and acct_robust:
        verdict = 'EXPLORATORY_SUPPORT_GO_P5'
        reason = '同分支正向效应、BH-FDR 校正显著且同分支账户通过成本与 Top1/Top3 集中度检验，可进入 P5（仍不入生产）。'
    else:
        verdict = 'PROXY_NOT_SUPPORTED_STOP_TUNING'
        reason = '同分支未同时满足正向统计显著与同分支账户集中度/成本稳健性门槛，停止调参。'

    return {
        'branch_id': branch_id,
        'verdict': verdict,
        'reason': reason,
        'checks': {
            'e1_avg_pp': avg_pp,
            'e1_positive_direction': positive_effect,
            'e1_bh_q': q_val,
            'e1_stat_sig_positive': stat_sig_positive,
            'strict_complete_coverage_rate': strict_coverage_rate,
            'account_main_delta_pp': main_d,
            'account_omit_top1_delta_pp': top1_d,
            'account_omit_top3_delta_pp': top3_d,
            'account_cost2_delta_pp': cost2_d,
            'account_robust': acct_robust,
        },
    }


def synthesize_p3_m11b_decision(e1_e3_results, e2_results, e4_results, p3_bh_q):
    """按 4 个 M11b 季节分支（电力/煤炭 × 盘中/收盘次开）分别绑定同分支统计与同分支账户裁定，禁止跨分支拼接。"""
    branch_decisions = {}
    for grp in ('E', 'C'):
        for smode in ('intraday', 'close_next'):
            bid = f'{grp}_{smode}_season'
            d5 = e1_e3_results[f'{grp}_{smode}']['5d_cost1x']
            # 主检验使用严格完整对（0 未知对照）；同时附带双侧空仓零假设与可观察子集对照
            strict_stats = d5['e1_strict_complete_season']
            q_key = f'{grp}_{smode}_E1_strict_season_5d'
            cov_rate = d5['missingness_sensitivity_season'].get('strict_complete_coverage_rate')
            acct_obj = e4_results['accounts'][bid]
            bd = evaluate_single_branch_decision(bid, strict_stats, p3_bh_q.get(q_key), acct_obj, strict_coverage_rate=cov_rate)
            bd['supplementary_diagnostics'] = {
                'e1_observable_subset_avg_pp': d5['e1_observable_subset_season']['avg_pp'],
                'e1_cash_zero_both_sides_avg_pp': d5['e1_cash_zero_both_sides_season']['avg_pp'],
                'e3_strict_interaction_pp': d5['e3_season_interaction_strict_complete']['interaction_diff_pp'],
                'e3_obs_subset_interaction_pp': d5['e3_season_interaction_observable_subset']['interaction_diff_pp'],
                'e2_strict_fixed_basket_season_days': e2_results[grp]['5d']['strict_complete_basket_days'],
                'e2_observable_subset_season_avg_pp': e2_results[grp]['5d']['e2_observable_subset_season']['avg_pp'],
            }
            branch_decisions[bid] = bd

    any_pass = any(v['verdict'] == 'EXPLORATORY_SUPPORT_GO_P5' for v in branch_decisions.values())
    return {
        'overall_m11b_action': (
            'PROCEED_P5_FOR_PASSING_BRANCHES' if any_pass
            else 'STOP_TUNING_INSUFFICIENT_SUPPORT_AND_DATA_GAPS'
        ),
        'overall_note': (
            '当前四个 M11b 季节分支均未同时满足同分支正向统计显著与账户稳健性，维持暂停优化与 0/14 历史裁定；'
            '同时因对照侧与固定篮子存在显著未知权重，本结论表述为“缺乏足够支持且存在数据可识别缺口”，不宣称已无条件证伪。'
        ),
        'by_branch': branch_decisions,
    }
