"""野人研究重整（P3）专项验证脚本：覆盖 5 项复查反例（对照侧未知权重、退出路径不确定性、固定篮子权重、E3 统一口径、单分支方向裁定）与双跑复现。"""
import argparse
import copy
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backtest.yeren_replay.phase2.market import Bar, Market, Opp
from backtest.yeren_replay.research_reset.p3_account import evaluate_single_branch_decision
from backtest.yeren_replay.research_reset.p3_selection_season import (
    _eval_single_opp_at_horizon,
    run_e1_e3_for_branch,
)
from backtest.yeren_replay.research_reset.p3_statistics import (
    bh_fdr,
    summarize_paired_series,
    summarize_two_group_diff,
)
from backtest.yeren_replay.research_reset.p3_timing import (
    _pre_signal_state,
    evaluate_fixed_pit_basket,
)


def _strip_volatile(obj):
    if isinstance(obj, dict):
        return {k: _strip_volatile(v) for k, v in obj.items() if k not in ('generated_at', 'batch_id')}
    if isinstance(obj, list):
        return [_strip_volatile(x) for x in obj]
    return obj


class P3ResearchResetTests(unittest.TestCase):
    """覆盖 §7、§11.2 及 P3 复查全部 5 项反例要求。"""

    def test_1_control_side_unknown_weight_preserved_and_both_sides_sensitivity(self):
        """复查反例 1：覆盖无缺失、部分对照缺失、全部对照缺失，固定抽样分母保留未知权重，禁止重归一化冒称完整总体。"""
        days = [f'2025-05-{i:02d}' for i in range(1, 15)]
        b_ok = Bar(10.0, 10.5, 9.8, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0)
        b_up = Bar(10.0, 11.2, 10.0, 11.0, 10000, 100000, 12.1, 9.0, True, 1.0)  # +10%
        b_miss_lim = Bar(10.0, 10.4, 9.9, 10.1, 10000, 100000, None, None, False, 1.0, status_reason='MISSING_PRICE_LIMIT')

        # A: 买入 10 -> 第 5 日收 11 (+10% 扣费约 +9.7%)；B: 缺限价（未知）；C: 平盘 10 -> 10 (扣费约 -0.3%)
        bars = {
            'A': {d: (b_up if i >= 2 else b_ok) for i, d in enumerate(days)},
            'B': {d: (b_miss_lim if i == 1 else b_ok) for i, d in enumerate(days)},
            'C': {d: b_ok for d in days},
        }
        m = Market(days, bars)
        m.signals['E'] = [
            Opp(days[0], 'C', ('A', 'C')),     # 无缺失（所有对照均已知）
            Opp(days[0], 'C', ('A', 'B')),     # 部分对照缺失（A 已知约 +9.7%，B 未知）
            Opp(days[0], 'C', ('B',)),         # 全部对照缺失
        ]
        _, rows = run_e1_e3_for_branch(m, 'E', 'intraday', horizons=(5,), seeds=tuple(range(20)), costs=(1,))

        # 1) 无缺失：STRICT_COMPLETE_PAIR，未知权重=0，严格差==可观察子集差==双侧空仓零收益差
        r_clean = rows[0]
        self.assertEqual(r_clean['pair_status'], 'STRICT_COMPLETE_PAIR')
        self.assertEqual(r_clean['ctrl_unknown_weight'], 0.0)
        self.assertEqual(r_clean['diff_strict_complete'], r_clean['diff_observable_subset'])
        self.assertEqual(r_clean['diff_strict_complete'], r_clean['diff_cash_zero_both_sides'])
        self.assertEqual(len(r_clean['ctrl_draws']), 20)

        # 2) 部分对照缺失：PARTIAL_CTRL_OBSERVABLE，diff_strict_complete 必为 None，未知权重 > 0，
        #    双侧空仓零假设按固定 20 抽分母把未知 B 计为 0%，必然不同于重归一化子集均值
        r_part = rows[1]
        self.assertEqual(r_part['pair_status'], 'PARTIAL_CTRL_OBSERVABLE')
        self.assertIsNone(r_part['diff_strict_complete'])
        self.assertGreater(r_part['ctrl_unknown_weight'], 0.0)
        self.assertLess(r_part['ctrl_unknown_weight'], 1.0)
        self.assertNotEqual(r_part['diff_observable_subset'], r_part['diff_cash_zero_both_sides'])

        # 3) 全部对照缺失：ALL_CTRLS_UNCERTAIN，未知权重=1.0，可观察子集差为 None，双侧空仓零假设对照均值为 0.0
        r_all_unk = rows[2]
        self.assertEqual(r_all_unk['pair_status'], 'ALL_CTRLS_UNCERTAIN')
        self.assertEqual(r_all_unk['ctrl_unknown_weight'], 1.0)
        self.assertIsNone(r_all_unk['diff_strict_complete'])
        self.assertIsNone(r_all_unk['diff_observable_subset'])
        self.assertEqual(r_all_unk['ctrl_cash_zero_fixed_denom_mean_ret_pct'], 0.0)

    def test_2_exit_and_holding_path_uncertainty_propagates(self):
        """复查反例 2：分别验证正常退出、确定封死跌停、盘中开板顺序未知与持仓期缺行情。"""
        days = [f'2025-05-{i:02d}' for i in range(1, 10)]
        b_ok = Bar(10.0, 10.2, 9.9, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0)
        b_stop = Bar(9.4, 9.6, 9.2, 9.4, 10000, 100000, 11.0, 9.0, True, 1.0)
        # 确定封死一字跌停（o=h=l=c=down=9.0 -> CONFIRMED_REJECT / LOCKED_LIMIT_DOWN，路径确定）
        b_locked_dn = Bar(9.0, 9.0, 9.0, 9.0, 1000, 9000, 11.0, 9.0, True, 1.0)
        # 跌停开板但日线不知开板时刻（o=9.0=down, h=9.5 > down -> UNKNOWN_QUEUE_ORDER / UNLOCK_TIME_UNKNOWN）
        b_unlock_dn = Bar(9.0, 9.5, 9.0, 9.2, 10000, 92000, 11.0, 9.0, True, 1.0)

        # 1) 正常止损退出 -> EVALUABLE_SETTLED
        m_norm = Market(days, {'A': {d: (b_stop if i == 2 else b_ok) for i, d in enumerate(days)}})
        r_norm = _eval_single_opp_at_horizon(m_norm, 1, 'A', days[0], 'intraday', 5, 1, {})
        self.assertEqual(r_norm['status'], 'EVALUABLE_SETTLED')
        self.assertIsNotNone(r_norm['ret_pct'])

        # 2) 盘中开板顺序未知（b_unlock_dn）必标 EXIT_PATH_UNCERTAIN 且 ret_pct=None
        m_unlock = Market(days, {'A': {d: (b_unlock_dn if i == 2 else (b_stop if i == 3 else b_ok)) for i, d in enumerate(days)}})
        r_unlock = _eval_single_opp_at_horizon(m_unlock, 1, 'A', days[0], 'intraday', 5, 1, {})
        self.assertEqual(r_unlock['status'], 'EXIT_PATH_UNCERTAIN')
        self.assertIsNone(r_unlock['ret_pct'])

        # 3) 确定封死一字跌停（LOCKED_LIMIT_DOWN）后次日正常卖出 -> 必须保留收益，严格断言 EVALUABLE_SETTLED
        m_locked = Market(days, {'A': {d: (b_locked_dn if i == 2 else (b_stop if i == 3 else b_ok)) for i, d in enumerate(days)}})
        r_locked = _eval_single_opp_at_horizon(m_locked, 1, 'A', days[0], 'intraday', 5, 1, {})
        self.assertEqual(r_locked['status'], 'EVALUABLE_SETTLED')
        self.assertIsNotNone(r_locked['ret_pct'])

        # 4) 持仓期中间交易日缺行情（days[3] 缺日线）-> HOLDING_PATH_DATA_GAP 且 ret_pct=None
        bars_gap = {d: b_ok for i, d in enumerate(days) if i != 3}
        m_gap = Market(days, {'A': bars_gap})
        r_gap = _eval_single_opp_at_horizon(m_gap, 1, 'A', days[0], 'intraday', 5, 1, {})
        self.assertEqual(r_gap['status'], 'HOLDING_PATH_DATA_GAP')
        self.assertIsNone(r_gap['ret_pct'])

        # 5) 残留红股四态验收：正常估值、期末缺价、到账后出售、仅剩已确定应收股息
        #    days[1] 买入并登记日确权，days[2] 止损卖出原股，days[3] 除权送 20% 红股（约 1,940 股）
        act_bonus_late = {'record_date': days[1], 'ex_date': days[3], 'shares_credit_date': '2025-06-30', 'bonus_ratio': 0.2}
        # 5a) 红股仍在且评价日 days[6] 行情完整 -> EVALUABLE_MTM
        m_b_ok = Market(days, {'A': {d: (b_stop if i == 2 else b_ok) for i, d in enumerate(days)}})
        m_b_ok.actions[('A', days[3])] = [act_bonus_late]
        m_b_ok.actions_by_record[('A', days[1])] = [act_bonus_late]
        r_b_ok = _eval_single_opp_at_horizon(m_b_ok, 1, 'A', days[0], 'intraday', 5, 1, {})
        self.assertEqual(r_b_ok['status'], 'EVALUABLE_MTM')
        self.assertIsNotNone(r_b_ok['ret_pct'])

        # 5b) 红股仍在但评价日 days[6] 缺行情 -> 必须标 OUTCOME_MISSING 且 ret_pct=None（不得沿用旧价）
        m_b_miss = Market(days, {'A': {d: (b_stop if i == 2 else b_ok) for i, d in enumerate(days) if i != 6}})
        m_b_miss.actions[('A', days[3])] = [act_bonus_late]
        m_b_miss.actions_by_record[('A', days[1])] = [act_bonus_late]
        r_b_miss = _eval_single_opp_at_horizon(m_b_miss, 1, 'A', days[0], 'intraday', 5, 1, {})
        self.assertEqual(r_b_miss['status'], 'OUTCOME_MISSING')
        self.assertIsNone(r_b_miss['ret_pct'])

        # 5c) 红股在 days[4] 到账并卖出（BONUS_UNLOCK_SELL），即使 days[6] 缺行情也已完成全部处置 -> EVALUABLE_SETTLED
        act_bonus_sell = {'record_date': days[1], 'ex_date': days[3], 'shares_credit_date': days[4], 'bonus_ratio': 0.2}
        m_b_sold = Market(days, {'A': {d: (b_stop if i == 2 else b_ok) for i, d in enumerate(days) if i != 6}})
        m_b_sold.actions[('A', days[3])] = [act_bonus_sell]
        m_b_sold.actions_by_record[('A', days[1])] = [act_bonus_sell]
        r_b_sold = _eval_single_opp_at_horizon(m_b_sold, 1, 'A', days[0], 'intraday', 5, 1, {})
        self.assertEqual(r_b_sold['status'], 'EVALUABLE_SETTLED')
        self.assertIsNotNone(r_b_sold['ret_pct'])

        # 5d) 原股已卖且无红股，仅剩已确定金额的应收现金股息，即使 days[6] 缺股价也属已知估值 -> EVALUABLE_MTM
        act_div_only = {'record_date': days[1], 'ex_date': days[3], 'pay_date': '2025-06-30', 'cash_per_share': 0.1}
        m_div_only = Market(days, {'A': {d: (b_stop if i == 2 else b_ok) for i, d in enumerate(days) if i != 6}})
        m_div_only.actions[('A', days[3])] = [act_div_only]
        m_div_only.actions_by_record[('A', days[1])] = [act_div_only]
        r_div_only = _eval_single_opp_at_horizon(m_div_only, 1, 'A', days[0], 'intraday', 5, 1, {})
        self.assertEqual(r_div_only['status'], 'EVALUABLE_MTM')
        self.assertIsNotNone(r_div_only['ret_pct'])

    def test_3_e2_fixed_pit_basket_preserves_unknown_weight_and_no_future_leak(self):
        """复查反例 3：验证完整篮子、部分缺失（两股一股+10%、一股未知不得报+10%）、全部缺失及 T-1 无未来泄露。"""
        d0, d1 = '2025-05-06', '2025-05-13'
        b_entry = Bar(10.0, 10.5, 9.8, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0)
        b_up10 = Bar(10.5, 11.2, 10.4, 11.0, 10000, 100000, 12.1, 9.0, True, 1.0)
        b_flat = Bar(10.0, 10.2, 9.9, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0)

        # 1) 完整篮子（A +10%, B 0%）-> 固定篮子收益 +5.0%，未知权重 0.0
        m_full = Market([d0, d1], {'A': {d0: b_entry, d1: b_up10}, 'B': {d0: b_entry, d1: b_flat}})
        r_full = evaluate_fixed_pit_basket(m_full, ('A', 'B'), d0, d1)
        self.assertEqual(r_full['status'], 'COMPLETE_FIXED_BASKET')
        self.assertEqual(r_full['unknown_weight'], 0.0)
        self.assertEqual(r_full['fixed_basket_ret_pct'], 5.0)

        # 2) 部分缺失（A +10%, B 缺期末价）-> 固定篮子收益必须为 None，未知权重 0.5，未知零假设为 +5.0%
        m_part = Market([d0, d1], {'A': {d0: b_entry, d1: b_up10}, 'B': {d0: b_entry}})
        r_part = evaluate_fixed_pit_basket(m_part, ('A', 'B'), d0, d1)
        self.assertEqual(r_part['status'], 'PARTIAL_BASKET_UNKNOWN_WEIGHT')
        self.assertEqual(r_part['unknown_weight'], 0.5)
        self.assertIsNone(r_part['fixed_basket_ret_pct'])
        self.assertEqual(r_part['observable_subset_ret_pct'], 10.0)
        self.assertEqual(r_part['cash_zero_fixed_weight_ret_pct'], 5.0)

        # 3) 全部缺失 -> ALL_UNKNOWN_BASKET，未知权重 1.0，固定收益与可观察子集收益均为 None
        m_all_unk = Market([d0, d1], {'A': {d0: b_entry}, 'B': {}})
        r_all_unk = evaluate_fixed_pit_basket(m_all_unk, ('A', 'B'), d0, d1)
        self.assertEqual(r_all_unk['status'], 'ALL_UNKNOWN_BASKET')
        self.assertEqual(r_all_unk['unknown_weight'], 1.0)
        self.assertIsNone(r_all_unk['fixed_basket_ret_pct'])
        self.assertIsNone(r_all_unk['observable_subset_ret_pct'])

        # 4) 事前 T-1 状态不受信号日 T 及未来数据扰动影响
        days30 = [f'2025-05-{i:02d}' for i in range(1, 31)]
        m_st = Market(days30, {})
        m_st.bench = {d: (1000.0 + i, 1000.0 + i) for i, d in enumerate(days30)}
        daily_ret = {d: 0.005 * ((i % 3) - 1) for i, d in enumerate(days30)}
        st1 = _pre_signal_state(m_st, daily_ret, 25)
        m_st_mut = copy.deepcopy(m_st)
        dr_mut = dict(daily_ret)
        for j in range(25, 30):
            m_st_mut.bench[days30[j]] = (99999.0, 99999.0)
            dr_mut[days30[j]] = 0.99
        self.assertEqual(st1, _pre_signal_state(m_st_mut, dr_mut, 25))

    def test_4_e3_unified_estimand_simpson_imbalance_and_single_sided_year(self):
        """复查反例 4：验证均衡年份、严重不均衡辛普森悖论反例（每年差为 0 但池化差 +9.802 pp）与单侧缺样年份。"""
        # 1) 严重不均衡反例：2021 年内 1 笔 +10、外 100 笔 +10；2022 年内 100 笔 +20、外 1 笔 +20
        in_imb = [{'diff': 10.0, 'year': '2021'}] + [{'diff': 20.0, 'year': '2022'}] * 100
        off_imb = [{'diff': 10.0, 'year': '2021'}] * 100 + [{'diff': 20.0, 'year': '2022'}]
        e3_imb = summarize_two_group_diff(in_imb, off_imb)
        # 主估计量（双侧有样年份年内差等权均值）必须为 0.0，与检验对象完全一致
        self.assertEqual(e3_imb['interaction_diff_pp'], 0.0)
        self.assertEqual(e3_imb['year_ci95_pp'], [0.0, 0.0])
        self.assertIsNone(e3_imb['year_p'])
        self.assertEqual(e3_imb['null_reason'], 'ZERO_VARIANCE')
        # 池化参考单列并体现辛普森差异
        self.assertAlmostEqual(e3_imb['pooled_opportunity_weighted_reference']['pooled_diff_pp'], 9.802, places=3)

        # 2) 单侧缺样年份（2023 仅有季节内、无季节外）必须被排除在主配对年份外并显式列出
        in_ss = [{'diff': 4.0, 'year': '2021'}, {'diff': 6.0, 'year': '2022'}, {'diff': 99.0, 'year': '2023'}]
        off_ss = [{'diff': 1.0, 'year': '2021'}, {'diff': 2.0, 'year': '2022'}]
        e3_ss = summarize_two_group_diff(in_ss, off_ss)
        self.assertEqual(e3_ss['paired_years'], ['2021', '2022'])
        self.assertEqual(e3_ss['single_sided_years_excluded'], ['2023'])
        self.assertEqual(e3_ss['interaction_diff_pp'], 3.5)  # mean([4-1, 6-2]) = 3.5

        # 3) CGM 双向簇与 BH-FDR 退化保护
        s_one = summarize_paired_series([{'diff': 2.0, 'sid': 'A', 'year': '2025', 'date': '2025-05-01'}])
        self.assertEqual(s_one['year_cluster']['null_reason'], 'FEWER_THAN_2_CLUSTERS')
        q = bh_fdr({'a': 0.01, 'b': None, 'c': None, 'd': None})
        self.assertEqual(q['a'], 0.04)

    def test_5_branch_decision_rejects_negative_significant_and_missing_q(self):
        """复查反例 5：负向显著、缺失 q 值与账户不稳健均不得通过，仅同分支正向显著且账户稳健才通过。"""
        robust_acct = {
            'main_metrics': {'delta_vs_random_pp': 15.0},
            'scenarios': {
                'omit_top1': {'delta_vs_random_pp': 8.0},
                'omit_top3': {'delta_vs_random_pp': 5.0},
                'cost2': {'delta_vs_random_pp': 10.0},
            },
        }
        weak_acct = {
            'main_metrics': {'delta_vs_random_pp': 8.0},
            'scenarios': {
                'omit_top1': {'delta_vs_random_pp': -20.0},
                'omit_top3': {'delta_vs_random_pp': -30.0},
                'cost2': {'delta_vs_random_pp': 5.0},
            },
        }
        # 1) 负向显著（avg=-2.0, q=0.001）+ 稳健账户 -> 绝不得通过
        d_neg = evaluate_single_branch_decision('E_intraday_season', {'avg_pp': -2.0}, 0.001, robust_acct)
        self.assertEqual(d_neg['verdict'], 'PROXY_NOT_SUPPORTED_NEGATIVE_OR_ZERO')
        self.assertFalse(d_neg['checks']['e1_stat_sig_positive'])

        # 2) 缺失 q 值 + 稳健账户 -> 绝不得通过
        d_miss = evaluate_single_branch_decision('E_intraday_season', {'avg_pp': 2.0}, None, robust_acct)
        self.assertEqual(d_miss['verdict'], 'UNIDENTIFIED_OR_INSUFFICIENT_EVIDENCE')

        # 3) 正向显著 + 同分支账户去 Top1 翻负 -> 不得通过
        d_weak = evaluate_single_branch_decision('E_intraday_season', {'avg_pp': 2.0}, 0.01, weak_acct)
        self.assertEqual(d_weak['verdict'], 'PROXY_NOT_SUPPORTED_STOP_TUNING')

        # 4) 同分支正向显著 + 同分支稳健账户 -> 通过
        d_ok = evaluate_single_branch_decision('E_intraday_season', {'avg_pp': 2.0}, 0.01, robust_acct)
        self.assertEqual(d_ok['verdict'], 'EXPLORATORY_SUPPORT_GO_P5')


def verify_double_run(dir_a, dir_b):
    da, db = Path(dir_a).resolve(), Path(dir_b).resolve()
    for name in ('statistics.json', 'account_attribution.json'):
        ja = _strip_volatile(json.loads((da / name).read_bytes()))
        jb = _strip_volatile(json.loads((db / name).read_bytes()))
        if ja != jb:
            raise AssertionError(f'P3 双跑核心产物语义不一致: {name}')
    if (da / 'comparison_rows.jsonl').read_bytes() != (db / 'comparison_rows.jsonl').read_bytes():
        raise AssertionError('P3 双跑 comparison_rows.jsonl 字节不一致')
    print(f'PASS: P3 double-run semantic+byte check ({da.name} vs {db.name})', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--double-run-a', type=Path, default=None)
    parser.add_argument('--double-run-b', type=Path, default=None)
    args = parser.parse_args()
    res = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(P3ResearchResetTests))
    if not res.wasSuccessful():
        sys.exit(1)
    if args.double_run_a and args.double_run_b:
        verify_double_run(args.double_run_a, args.double_run_b)
