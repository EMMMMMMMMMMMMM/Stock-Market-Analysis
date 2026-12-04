"""野人研究重整（P0–P2）专项验证脚本：覆盖 §11.2 及复审 6 项反例的正常、异常、边界用例与双跑复现。"""
import argparse
import copy
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backtest.yeren_replay.phase2.account import simulate
from backtest.yeren_replay.phase2.market import Bar, Market, Opp
from backtest.yeren_replay.phase2.run import MIN, STD
from backtest.yeren_replay.research_reset.baseline import (
    BaselineIntegrityError,
    DEFAULT_PHASE2_BATCH_A,
    build_baseline_receipt,
)
from backtest.yeren_replay.research_reset.coverage import (
    STANDARD_5M_TIMES,
    classify_standalone_sim,
    evaluate_m01_at_timepoint,
    evaluate_m01_day_independent,
    evaluate_m11b_candidate_ex_ante,
    index_formal_account_ledger,
)
from backtest.yeren_replay.research_reset.recognition import (
    _bar_end_time_label,
    _bar_open_time_label,
    _post_exec_horizons,
    audit_branch_recognition,
)
from backtest.yeren_replay.research_reset.schema import assert_no_nan, write_json
from backtest.yeren_replay.research_reset.timing_null import annual_circular_shift_placebo


def _strip_volatile(obj):
    if isinstance(obj, dict):
        return {k: _strip_volatile(v) for k, v in obj.items() if k not in ('generated_at', 'batch_id')}
    if isinstance(obj, list):
        return [_strip_volatile(x) for x in obj]
    return obj


def _make_full48(o=10.0, h=10.2, l=9.9, c=10.1, vol=100, amt=1000):
    return [(t, o, h, l, c, vol, amt) for t in STANDARD_5M_TIMES]


class ResearchResetTests(unittest.TestCase):
    """覆盖基线真实输入与冻结源码校验、盘中前缀隔离、M11b 事前隔离、三层账本状态、已知波段命中与 5 日 MAE。"""

    def test_baseline_integrity_rejects_missing_corrupted_inputs_and_frozen_code(self):
        # 1) 真实输入通过并实际核验 745 份唯一输入文件与冻结源码
        rec_ok = build_baseline_receipt('b_ok', 'p1', STD, MIN, phase2_batch_a=DEFAULT_PHASE2_BATCH_A, phase2_batch_b=None)
        lv = rec_ok['live_input_and_frozen_verification']
        self.assertTrue(lv['inputs_match'])
        self.assertTrue(lv['frozen_scripts_match'])
        self.assertEqual(lv['unique_input_files_verified'], 745)

        # 2) 不存在的输入目录必须失败
        with tempfile.TemporaryDirectory() as t:
            missing_dir = Path(t) / 'nonexistent_dir'
            with self.assertRaises(BaselineIntegrityError):
                build_baseline_receipt('b_bad_dir', 'p1', missing_dir, MIN, phase2_batch_a=DEFAULT_PHASE2_BATCH_A, phase2_batch_b=None)
            with self.assertRaises(BaselineIntegrityError):
                build_baseline_receipt('b_bad_min', 'p1', STD, missing_dir, phase2_batch_a=DEFAULT_PHASE2_BATCH_A, phase2_batch_b=None)

            # 3) 缺单文件 / 改单文件必须失败（用轻量化副本验证）
            fake_std = Path(t) / 'std'
            shutil.copytree(STD / 'pack_A', fake_std / 'pack_A')
            # 缺少 pack_B -> 缺文件失败
            with self.assertRaises(BaselineIntegrityError):
                build_baseline_receipt('b_miss_file', 'p1', fake_std, MIN, phase2_batch_a=DEFAULT_PHASE2_BATCH_A, phase2_batch_b=None)

            shutil.copytree(STD / 'pack_B', fake_std / 'pack_B')
            # 改写单文件 calendar.json -> 改单文件失败
            cal_p = fake_std / 'pack_A/calendar.json'
            cal_p.write_bytes(cal_p.read_bytes() + b'\n')
            with self.assertRaises(BaselineIntegrityError):
                build_baseline_receipt('b_mod_file', 'p1', fake_std, MIN, phase2_batch_a=DEFAULT_PHASE2_BATCH_A, phase2_batch_b=None)

            # 4) 替换冻结源码必须失败
            fake_root = Path(t) / 'root'
            for rel in (
                'backtest/yeren_replay/run_m01_power_5m_replay.py',
                'backtest/yeren_replay/run_m04_m07_m11b_local_replay.py',
                'backtest/yeren_replay/m01_r2/loader.py',
                'backtest/yeren_replay/m01_r2/decisions.py',
                'backtest/yeren_replay/m01_r2/settlement.py',
            ):
                dst = fake_root / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(ROOT / rel, dst)
            tampered = fake_root / 'backtest/yeren_replay/m01_r2/decisions.py'
            tampered.write_text(tampered.read_text(encoding='utf8') + '\n# tampered\n', encoding='utf8')
            with self.assertRaises(BaselineIntegrityError):
                build_baseline_receipt(
                    'b_bad_frozen', 'p1', STD, MIN,
                    phase2_batch_a=DEFAULT_PHASE2_BATCH_A, phase2_batch_b=None, root_dir=fake_root,
                )

            # 5) 缺/损历史批次产物必须失败
            bd = Path(t) / 'fake_batch'
            bd.mkdir()
            shutil.copy(DEFAULT_PHASE2_BATCH_A / 'manifest.json', bd / 'manifest.json')
            with self.assertRaises(BaselineIntegrityError):
                build_baseline_receipt('b_miss_art', 'p1', STD, MIN, phase2_batch_a=bd, phase2_batch_b=None)

    def test_no_nan_and_no_overwrite_guards(self):
        with self.assertRaises(ValueError):
            assert_no_nan({'a': float('nan')})
        with self.assertRaises(ValueError):
            assert_no_nan({'a': [1.0, float('inf')]})
        with tempfile.TemporaryDirectory() as t:
            p = Path(t) / 'x.json'
            write_json(p, {'ok': True})
            with self.assertRaises(FileExistsError):
                write_json(p, {'ok': False})

    def test_m01_a_intraday_prefix_isolation_and_fullday_separation(self):
        """反例 1 验收：删改下午数据不得改变上午状态；删除上午必需数据必须变为未知；全天无信号另列。"""
        d0 = '2025-05-06'
        b_ok = Bar(10.0, 10.5, 9.8, 10.2, 10000, 100000, 11.0, 9.0, True, 1.0)
        m = Market([d0], {'A': {d0: b_ok}, 'B': {d0: b_ok}})
        full_bars = {'A': {d0: _make_full48()}, 'B': {d0: _make_full48()}}
        top2 = [{'sid': 'A'}, {'sid': 'B'}]

        # 上午 10:25（bar_idx=10，需前 11 根）与 11:30（bar_idx=23，需前 24 根）均为可评价
        am_full = evaluate_m01_at_timepoint(d0, 'M01_A', 23, ('A', 'B'), top2, m, full_bars)
        self.assertEqual(am_full['data_status'], 'KNOWN_EVALUABLE')
        self.assertEqual(am_full['decision_at'], '11:30')

        # 仅删除全部下午数据（保留上午 24 根）：上午状态必须完全不变，全天无信号口径则变为 MISSING_FIELD
        am_only_bars = {'A': {d0: _make_full48()[:24]}, 'B': {d0: _make_full48()[:24]}}
        am_after_del_pm = evaluate_m01_at_timepoint(d0, 'M01_A', 23, ('A', 'B'), top2, m, am_only_bars)
        self.assertEqual(am_full, am_after_del_pm)

        fullday_after_del_pm = evaluate_m01_at_timepoint(d0, 'M01_A_FULLDAY_NO_SIGNAL', 47, ('A', 'B'), top2, m, am_only_bars)
        self.assertEqual(fullday_after_del_pm['data_status'], 'MISSING_FIELD')
        self.assertEqual(fullday_after_del_pm['primary_reason'], 'POOL_MISSING_FULLDAY_5M')

        # 删除上午必需数据（仅保留 10 根）：11:30 时刻必须变为 MISSING_FIELD
        short_am_bars = {'A': {d0: _make_full48()[:24]}, 'B': {d0: _make_full48()[:10]}}
        am_missing = evaluate_m01_at_timepoint(d0, 'M01_A', 23, ('A', 'B'), top2, m, short_am_bars)
        self.assertEqual(am_missing['data_status'], 'MISSING_FIELD')
        self.assertEqual(am_missing['primary_reason'], 'POOL_MISSING_PREFIX_5M')

        # 同首根顺序不明
        res_ord = evaluate_m01_day_independent(
            d0, 'M01_A', ('A', 'B'), top2, m, full_bars, earliest_seal={'bar_idx': 0, 'sid': 'B'}, decision_bar_idx=0,
        )
        self.assertEqual(res_ord['data_status'], 'ORDER_UNKNOWN')
        self.assertEqual(res_ord['primary_reason'], 'FIRST_BAR_ORDER_UNKNOWN')

    def test_m11b_ex_ante_status_invariant_to_next_day_order_changes(self):
        """反例 2 验收：改变次日限价、成交或结算结果，信号日覆盖状态必须不变；无信号候选也能逐行判定。"""
        d0, d1 = '2025-05-06', '2025-05-07'
        b_ok = Bar(10.0, 10.5, 9.8, 10.2, 10000, 100000, 11.0, 9.0, True, 1.0)
        b_susp = Bar(10.0, 10.0, 10.0, 10.0, 0, 0, 11.0, 9.0, False, 1.0, suspended=True, status_reason='SUSPENDED')
        b_next_miss_lim = Bar(10.2, 10.8, 10.0, 10.5, 10000, 100000, None, None, False, 1.0, status_reason='MISSING_PRICE_LIMIT')

        m = Market([d0, d1], {'A': {d0: b_ok, d1: b_ok}, 'B': {d0: b_susp, d1: b_ok}})
        m.features[('E', d0)]['A'] = (1e8, 1e10, 0.3, 3.0, True)

        s1 = evaluate_m11b_candidate_ex_ante(d0, 'E', 'A', m)
        self.assertEqual(s1, ('KNOWN_EVALUABLE', 'OK', []))

        # 扰动次日 d1 为缺涨跌停价：信号日 d0 状态必须完全不变
        m_mut = copy.deepcopy(m)
        m_mut.bars['A'][d1] = b_next_miss_lim
        s2 = evaluate_m11b_candidate_ex_ante(d0, 'E', 'A', m_mut)
        self.assertEqual(s1, s2)

        # 无信号停牌候选与缺日线候选均能独立逐行分类
        self.assertEqual(evaluate_m11b_candidate_ex_ante(d0, 'E', 'B', m), ('KNOWN_NOT_APPLICABLE', 'SUSPENDED', []))
        self.assertEqual(evaluate_m11b_candidate_ex_ante(d0, 'E', 'MISSING_SID', m), ('MISSING_FIELD', 'MISSING_BAR', ['daily_bar']))

    def test_execution_and_settlement_from_ledgers_not_fixed_date(self):
        """反例 3 验收：覆盖持仓占用拒单、成交未退出、待到账红股、缺退出价格，禁止用固定日期推断结清。"""
        # 1) 正式账本持仓占用拒单（如 2020-04-30 SSE_600900）
        fake_base = {
            'trades': [('2020-04-28', '2020-05-06', 'SSE_600027', 100.0, 1.0, 'HOLD5', '2020-04-28', None, 1, 49)],
            'ledger': [
                ('2020-04-28', 'BUY', 'SSE_600027', 1, 10.0, 1000, 90000.0),
                ('2020-04-30', 'REJECT', 'SSE_600900', 'OCCUPIED', 1, 'CONFIRMED_REJECT'),
            ],
            'open_sid': None, 'pending_bonus_shares': 0, 'receivable_end': 0.0, 'pending_entitlements_count': 0,
        }
        idx_acct = index_formal_account_ledger(fake_base)
        self.assertEqual(idx_acct[('2020-04-30', 'SSE_600900', 1)], ('CONFIRMED_UNFILLABLE', 'NOT_APPLICABLE', 'OCCUPIED'))
        self.assertEqual(idx_acct[('2020-04-28', 'SSE_600027', 1)], ('FILLED', 'SETTLED', 'OK'))

        # 2) 成交未退出（即使发生在 2020 年，只要 open_sid 非空，仍标 RIGHT_CENSORED_END 而非 SETTLED）
        d0 = '2020-05-06'
        b_ok = Bar(10.0, 10.5, 9.8, 10.2, 10000, 100000, 11.0, 9.0, True, 1.0)
        m = Market([d0], {'A': {d0: b_ok}})
        sim_open = {
            'trades': [], 'rejects': {}, 'open_sid': 'A',
            'pending_bonus_shares': 0, 'receivable_end': 0.0, 'pending_entitlements_count': 0,
            'opportunity_fully_closed': False, 'ledger': [(d0, 'BUY', 'A', 1, 10.0, 1000, 90000.0)],
        }
        self.assertEqual(classify_standalone_sim(sim_open, m=m, last_day=d0)[:2], ('FILLED', 'RIGHT_CENSORED_END'))

        # 3) 待到账红股 -> KNOWN_MTM_UNSETTLED
        sim_bonus = {
            'trades': [(d0, '2020-05-12', 'A', 50.0, 0.5, 'HOLD5', d0, None, 1, 49)],
            'rejects': {}, 'open_sid': None,
            'pending_bonus_shares': 300, 'receivable_end': 0.0, 'pending_entitlements_count': 0,
            'opportunity_fully_closed': False, 'ledger': [],
        }
        self.assertEqual(classify_standalone_sim(sim_bonus)[:2], ('FILLED', 'KNOWN_MTM_UNSETTLED'))

        # 4) 缺退出价格（末日缺行情或退出受阻）-> OUTCOME_MISSING
        m_no_exit = Market([d0, '2020-05-07'], {'A': {d0: b_ok}})
        self.assertEqual(classify_standalone_sim(sim_open, m=m_no_exit, last_day='2020-05-07')[:2], ('FILLED', 'OUTCOME_MISSING'))

    def test_known_wave_hit_excludes_unknown_day_signals(self):
        """反例 4 验收：未知日单独触发不得计入已知命中；可评价时点触发才计入。"""
        days = [f'2025-05-{i:02d}' for i in range(1, 11)]
        b_ok = Bar(10.0, 10.5, 9.8, 10.2, 10000, 100000, 11.0, 9.0, True, 1.0)
        m = Market(days, {'A': dict.fromkeys(days, b_ok)})
        m.minute = {'A': {d: _make_full48() for d in days}}
        waves = [{'onset_date': days[0], 'band_end_date': days[2], 'band_duration_td': 3, 'in_window': True}]

        # 仅第 3 天（days[2]）可评价，信号仅出现在未知的第 1 天（days[0]）
        ops_unk_only = [Opp(days[0], 'A', ('A',), slot=1)]
        res_unk = audit_branch_recognition('TEST_UNK', ops_unk_only, days, {days[2]}, waves, days, m, placebo_draws=100)
        self.assertEqual(res_unk['counts']['independent_known_waves'], 1)
        self.assertEqual(res_unk['counts']['waves_hit_all_proxy'], 1)
        self.assertEqual(res_unk['counts']['waves_hit_known'], 0)
        self.assertEqual(res_unk['rates']['independent_known_wave_coverage'], 0.0)
        self.assertEqual(res_unk['rates']['all_wave_proxy_coverage'], 1.0)

        # 当信号发生在可评价的第 3 天（days[2]）时，才计入已知命中
        ops_known = [Opp(days[2], 'A', ('A',), slot=1)]
        res_known = audit_branch_recognition('TEST_KNOWN', ops_known, days, {days[2]}, waves, days, m, placebo_draws=100)
        self.assertEqual(res_known['counts']['waves_hit_known'], 1)
        self.assertEqual(res_known['rates']['independent_known_wave_coverage'], 1.0)

    def test_post_exec_5d_mae_and_exec_time_label(self):
        """反例 5 验收：测试买入前低点、买入后当日低点、后续缺行情，以及开盘执行时间标签（09:35 非 09:40）。"""
        self.assertEqual(_bar_end_time_label(0), '09:35')
        self.assertEqual(_bar_open_time_label(1), '09:35')
        self.assertEqual(_bar_open_time_label(24), '13:00')

        days = [f'2025-05-{i:02d}' for i in range(1, 8)]
        d_to_i = {d: i for i, d in enumerate(days)}
        b_flat = Bar(10.0, 10.0, 10.0, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0)

        # Case A: 买入前低点（bar 0 跌到 7.0），买入在 bar 1 开盘 10.0，买入后全程 >= 10.0 -> MAE 必须为 0.0%
        bars_pre_low = _make_full48(o=10.0, h=10.0, l=10.0, c=10.0)
        bars_pre_low[0] = ('09:35', 10.0, 10.0, 7.0, 10.0, 100, 1000)
        m_pre = Market(days, {'A': dict.fromkeys(days, b_flat)})
        m_pre.minute = {'A': {days[0]: bars_pre_low}}
        h_pre = _post_exec_horizons(m_pre, 'A', days[0], 1, days, d_to_i)
        self.assertEqual(h_pre['entry_exec_time'], '09:35')
        self.assertEqual(h_pre['max_adverse_excursion_5d_pct'], 0.0)
        self.assertEqual(h_pre['mae_5d_path_completeness'], 'COMPLETE')

        # Case B: 买入后当日低点（bar 1 开盘 10.0 买入，bar 2 跌至 8.0，后续 5 日最低均为 10.0）-> MAE 必须为 -20.0%
        bars_post_low = _make_full48(o=10.0, h=10.0, l=10.0, c=10.0)
        bars_post_low[2] = ('09:45', 10.0, 10.0, 8.0, 9.5, 100, 1000)
        m_post = Market(days, {'A': dict.fromkeys(days, b_flat)})
        m_post.minute = {'A': {days[0]: bars_post_low}}
        h_post = _post_exec_horizons(m_post, 'A', days[0], 1, days, d_to_i)
        self.assertEqual(h_post['max_adverse_excursion_5d_pct'], -20.0)
        self.assertEqual(h_post['mae_5d_path_completeness'], 'COMPLETE')

        # Case C: 后续缺行情（当日仅 5 根且最低 9.5，次日/第三日最低 9.0，第 4-6 日缺日线）-> MAE 为 -10.0% 且标 PARTIAL_VERIFIED_PATH
        b_9 = Bar(9.5, 9.8, 9.0, 9.5, 10000, 100000, 11.0, 9.0, True, 1.0)
        bars_short = _make_full48(o=10.0, h=10.0, l=9.5, c=9.8)[:5]
        m_miss = Market(days, {'A': {days[0]: b_flat, days[1]: b_9, days[2]: b_9}})
        m_miss.minute = {'A': {days[0]: bars_short}}
        h_miss = _post_exec_horizons(m_miss, 'A', days[0], 1, days, d_to_i)
        self.assertEqual(h_miss['max_adverse_excursion_5d_pct'], -10.0)
        self.assertEqual(h_miss['mae_5d_path_completeness'], 'PARTIAL_VERIFIED_PATH')
        self.assertEqual(h_miss['mae_5d_missing_summary']['missing_quote_days'], 3)
        self.assertEqual(h_miss['mae_5d_missing_summary']['same_day_missing_post_buy_bars'], 43)

        # Case D: 确定停牌 -> 仍为 COMPLETE（确认停牌不是数据缺失）
        b_susp = Bar(10.0, 10.0, 10.0, 10.0, 0, 0, 11.0, 9.0, False, 1.0, suspended=True, status_reason='SUSPENDED')
        m_susp = Market(days, {'A': {d: (b_susp if d == days[2] else b_flat) for d in days}})
        m_susp.minute = {'A': {days[0]: _make_full48(o=10.0, h=10.0, l=10.0, c=10.0)}}
        h_susp = _post_exec_horizons(m_susp, 'A', days[0], 1, days, d_to_i)
        self.assertEqual(h_susp['mae_5d_path_completeness'], 'COMPLETE')
        self.assertEqual(h_susp['mae_5d_missing_summary']['confirmed_non_trading_days'], 1)
        self.assertEqual(h_susp['mae_5d_missing_summary']['missing_quote_days'], 0)

        # Case E: 缺成交量（vol_missing=True）-> 必须为 PARTIAL_VERIFIED_PATH，不得归入非交易日
        b_vm = Bar(10.0, 10.2, 9.6, 10.0, 0, 0, 11.0, 9.0, True, 1.0, vol_missing=True, status_reason='MISSING_VOLUME')
        m_vm = Market(days, {'A': {d: (b_vm if d == days[2] else b_flat) for d in days}})
        m_vm.minute = {'A': {days[0]: _make_full48(o=10.0, h=10.0, l=10.0, c=10.0)}}
        h_vm = _post_exec_horizons(m_vm, 'A', days[0], 1, days, d_to_i)
        self.assertEqual(h_vm['mae_5d_path_completeness'], 'PARTIAL_VERIFIED_PATH')
        self.assertEqual(h_vm['mae_5d_missing_summary']['missing_volume_days'], 1)
        self.assertEqual(h_vm['mae_5d_missing_summary']['missing_quote_days'], 1)

        # Case F: 分钟记录数量齐全但存在无效最低价（v[3]=None / 0）-> 必须为 PARTIAL_VERIFIED_PATH
        bars_bad_low = _make_full48(o=10.0, h=10.0, l=10.0, c=10.0)
        bars_bad_low[3] = ('09:50', 10.0, 10.0, None, 10.0, 100, 1000)
        m_bad_low = Market(days, {'A': dict.fromkeys(days, b_flat)})
        m_bad_low.minute = {'A': {days[0]: bars_bad_low}}
        h_bad_low = _post_exec_horizons(m_bad_low, 'A', days[0], 1, days, d_to_i)
        self.assertEqual(h_bad_low['mae_5d_path_completeness'], 'PARTIAL_VERIFIED_PATH')
        self.assertEqual(h_bad_low['mae_5d_missing_summary']['same_day_invalid_post_buy_bars'], 1)

    def test_entitlement_attribution_via_real_simulate_engine(self):
        """复查反例 1 验收：真实结算引擎验证旧交易留股息/后续已结清、同股再次买入、红股延迟到账及不可定位标未知。"""
        days = [f'2025-05-{i:02d}' for i in range(1, 15)]
        b_ok = Bar(10.0, 10.5, 9.8, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0)
        b_stop = Bar(9.4, 9.6, 9.2, 9.4, 10000, 100000, 11.0, 9.0, True, 1.0)  # 触发 5% 止损平仓

        # 1) 旧交易 A（days[0] 买、登记日 days[0] 确权 0.1 元/股 -> 约 970 元应收股息，days[1] 止损卖出，days[3] 除权但付款日落窗外），
        #    随后 days[4] 买入 B 并在 days[5] 止损卖出完全结清
        bars_a = {d: (b_stop if d == days[1] else b_ok) for d in days}
        bars_b = {d: (b_stop if d == days[5] else b_ok) for d in days}
        m1 = Market(days, {'A': bars_a, 'B': bars_b})
        act_div = {'record_date': days[0], 'ex_date': days[3], 'pay_date': '2025-06-30', 'cash_per_share': 0.1}
        m1.actions[('A', days[3])] = [act_div]
        m1.actions_by_record[('A', days[0])] = [act_div]
        q1 = {days[0]: [(0, 'A', days[0])], days[4]: [(0, 'B', days[4])]}
        res1 = simulate(m1, days, q1, 'intraday', detail=True)
        self.assertGreater(res1['receivable_end'], 900.0)
        idx1 = index_formal_account_ledger(res1)
        self.assertEqual(idx1[(days[0], 'A', 0)], ('FILLED', 'KNOWN_MTM_UNSETTLED', 'UNPAID_DIVIDEND'))
        self.assertEqual(idx1[(days[4], 'B', 0)], ('FILLED', 'SETTLED', 'OK'))

        # 2) 同股 A 再次买入：第一笔留未付股息，第二笔干净结清
        bars_a2 = {d: (b_stop if d in (days[1], days[5]) else b_ok) for d in days}
        m2 = Market(days, {'A': bars_a2})
        m2.actions[('A', days[3])] = [act_div]
        m2.actions_by_record[('A', days[0])] = [act_div]
        q2 = {days[0]: [(0, 'A', days[0])], days[4]: [(0, 'A', days[4])]}
        res2 = simulate(m2, days, q2, 'intraday', detail=True)
        self.assertGreater(res2['receivable_end'], 900.0)
        idx2 = index_formal_account_ledger(res2)
        self.assertEqual(idx2[(days[0], 'A', 0)], ('FILLED', 'KNOWN_MTM_UNSETTLED', 'UNPAID_DIVIDEND'))
        self.assertEqual(idx2[(days[4], 'A', 0)], ('FILLED', 'SETTLED', 'OK'))

        # 3) 红股延迟到账（credit_date 在窗外）：第一笔 A 留待到账红股，后续 B 干净结清
        m3 = Market(days, {'A': dict(bars_a), 'B': dict(bars_b)})
        act_bonus = {'record_date': days[0], 'ex_date': days[2], 'shares_credit_date': '2025-06-30', 'bonus_ratio': 0.2}
        m3.actions[('A', days[2])] = [act_bonus]
        m3.actions_by_record[('A', days[0])] = [act_bonus]
        q3 = {days[0]: [(0, 'A', days[0])], days[4]: [(0, 'B', days[4])]}
        res3 = simulate(m3, days, q3, 'intraday', detail=True)
        self.assertGreater(res3['pending_bonus_shares'], 0)
        idx3 = index_formal_account_ledger(res3)
        self.assertEqual(idx3[(days[0], 'A', 0)], ('FILLED', 'KNOWN_MTM_UNSETTLED', 'PENDING_BONUS_SHARES'))
        self.assertEqual(idx3[(days[4], 'B', 0)], ('FILLED', 'SETTLED', 'OK'))

        # 4) 账本缺权益记录但期末有应收 -> 无法定位则标 OUTCOME_MISSING，绝不归到最后一笔
        broken_base = {
            'trades': [(days[0], days[1], 'A', 10.0, 0.1, 'NEXT_CLOSE', days[0], None, 0, 49)],
            'ledger': [(days[0], 'BUY', 'A', 0, 10.0, 1000, 90000.0)],
            'open_sid': None, 'pending_bonus_shares': 0, 'receivable_end': 500.0, 'pending_entitlements_count': 0,
        }
        idx4 = index_formal_account_ledger(broken_base)
        self.assertEqual(idx4[(days[0], 'A', 0)], ('FILLED', 'OUTCOME_MISSING', 'UNATTRIBUTED_PENDING_ENTITLEMENT'))

    def test_m11b_multi_account_separation_on_real_divergence_case(self):
        """复查反例 3 验收：2025-04-02 SZSE_000539 在季节账户成交、全年账户 OCCUPIED，必须显式分账且逐账户对平。"""
        e_sea = json.loads((DEFAULT_PHASE2_BATCH_A / 'E_intraday_season.json').read_bytes())['base']
        e_ann = json.loads((DEFAULT_PHASE2_BATCH_A / 'E_intraday_annual.json').read_bytes())['base']
        idx_sea = index_formal_account_ledger(e_sea)
        idx_ann = index_formal_account_ledger(e_ann)
        # 2025-04-02 信号对应次日 2025-04-03 开盘委托
        self.assertEqual(idx_sea[('2025-04-03', 'SZSE_000539', 0)][:2], ('FILLED', 'SETTLED'))
        self.assertEqual(idx_ann[('2025-04-03', 'SZSE_000539', 0)], ('CONFIRMED_UNFILLABLE', 'NOT_APPLICABLE', 'OCCUPIED'))

    def test_recognition_four_synthetic_cases_and_placebo_conservation(self):
        days = [f'2025-05-{i:02d}' for i in range(1, 21)]
        b_ok = Bar(10.0, 10.5, 9.8, 10.2, 10000, 100000, 11.0, 9.0, True, 1.0)
        m = Market(days, {'A': dict.fromkeys(days, b_ok)})
        m.minute = {'A': {d: _make_full48() for d in days}}
        waves = [{'onset_date': days[4], 'band_end_date': days[10], 'band_duration_td': 7, 'in_window': True}]

        r_zero = audit_branch_recognition('ZERO', [], days, set(days), waves, days, m, placebo_draws=200)
        self.assertEqual(r_zero['counts']['waves_hit_all'], 0)
        self.assertIsNone(r_zero['rates']['signal_day_precision_in_wave'])
        self.assertIsNone(r_zero['calendar_placebo']['hit_all_distribution'])

        ops_all = [Opp(d, 'A', ('A',), slot=1) for d in days]
        r_every = audit_branch_recognition('EVERYDAY', ops_all, days, set(days), waves, days, m, placebo_draws=200)
        self.assertEqual(r_every['counts']['waves_hit_all'], 1)
        self.assertEqual(r_every['calendar_placebo']['hit_all_distribution']['placebo_exceedance_rate'], 1.0)

        ops_last = [Opp(days[10], 'A', ('A',), slot=1)]
        r_last = audit_branch_recognition('LASTDAY', ops_last, days, set(days), waves, days, m, placebo_draws=200)
        self.assertEqual(r_last['wave_records'][0]['coverage_status'], 'LATE_TAIL_SIGNAL')
        self.assertEqual(r_last['wave_records'][0]['first_executable_bar_time'], '09:35')
        self.assertEqual(r_last['wave_records'][0]['remaining_wave_td_after_exec'], 0)

        r_unk = audit_branch_recognition('ALL_UNK', ops_last, days, set(), waves, days, m, placebo_draws=200)
        self.assertIsNone(r_unk['rates']['independent_known_wave_coverage'])
        self.assertEqual(r_unk['rates']['independent_known_wave_coverage_null_reason'], 'ZERO_INDEPENDENT_KNOWN_WAVES')

        p1 = annual_circular_shift_placebo(days, [days[0], days[1], days[10]], waves, days, n_draws=300, seed=42)
        p2 = annual_circular_shift_placebo(days, [days[0], days[1], days[10]], waves, days, n_draws=300, seed=42)
        self.assertEqual(p1, p2)
        self.assertTrue(p1['annual_counts_preserved'])


def verify_double_run(dir_a, dir_b):
    da, db = Path(dir_a).resolve(), Path(dir_b).resolve()
    core_json = ('baseline_receipt.json', 'question_registry.json', 'coverage_summary.json', 'recognition_audit.json')
    for name in core_json:
        ja = _strip_volatile(json.loads((da / name).read_bytes()))
        jb = _strip_volatile(json.loads((db / name).read_bytes()))
        if ja != jb:
            raise AssertionError(f'双跑核心产物语义不一致: {name}')
    if (da / 'coverage_rows.jsonl').read_bytes() != (db / 'coverage_rows.jsonl').read_bytes():
        raise AssertionError('双跑 coverage_rows.jsonl 字节不一致')
    print(f'PASS: double-run semantic+byte check ({da.name} vs {db.name})', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--double-run-a', type=Path, default=None)
    parser.add_argument('--double-run-b', type=Path, default=None)
    args = parser.parse_args()
    res = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(ResearchResetTests))
    if not res.wasSuccessful():
        sys.exit(1)
    if args.double_run_a and args.double_run_b:
        verify_double_run(args.double_run_a, args.double_run_b)
