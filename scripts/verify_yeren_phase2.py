"""R2 定向手算、§3-§7 及独立复核 P1/P2 边界反例、冻结基线与落盘物理前缀验收脚本。只写临时目录。"""
import argparse
import hashlib
import json
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from backtest.yeren_replay.phase2.account import simulate, verify_invariants
from backtest.yeren_replay.phase2.comparison import bh, paired_events, prepare, queue_for
from backtest.yeren_replay.phase2.daily_waves import labels, summarize
from backtest.yeren_replay.phase2.intraday import branch_day_observability, capture
from backtest.yeren_replay.phase2.manifest_io import verify_batch
from backtest.yeren_replay.phase2.market import Bar, Market, Opp, classify_bar_status, load_market, rows
from backtest.yeren_replay.phase2.run import STD, prefix


def fixture():
    days = ['2025-08-27', '2025-08-28', '2025-08-29', '2025-09-01', '2025-09-02']
    b = Bar(10, 11, 9, 10, 10000, 100000, 11, 9, True, 1)
    m = Market(days, {'A': dict.fromkeys(days, b), 'B': dict.fromkeys(days, b)})
    return m, {days[0]: [(0, 'A', days[0])]}


class Settlement(unittest.TestCase):
    """§4 止损与成交状态 + §5 独立登记日权益 + 独立复核 4 项 P1/P2 专项回归。"""

    def test_status_classification_separates_causes(self):
        self.assertEqual(classify_bar_status(True, {'tradestatus': 1}, {'limit_up': 11, 'limit_down': 9, 'is_st': False}, 100)[1], 'SUSPENDED')
        self.assertEqual(classify_bar_status(False, None, {'limit_up': 11, 'limit_down': 9, 'is_st': False}, 100)[1], 'NO_STATUS')
        self.assertEqual(classify_bar_status(False, {'tradestatus': 0}, {'limit_up': 11, 'limit_down': 9, 'is_st': False}, 100)[1], 'TRADESTATUS_NON1')
        self.assertEqual(classify_bar_status(False, {'tradestatus': 1}, {'limit_up': None, 'limit_down': None, 'is_st': None, 'no_limit': False}, 9606200)[1], 'MISSING_PRICE_LIMIT')
        self.assertEqual(classify_bar_status(False, {'tradestatus': 1}, {'limit_up': 11, 'limit_down': 9, 'is_st': False}, None)[1], 'MISSING_VOLUME')
        self.assertEqual(classify_bar_status(False, {'tradestatus': 1}, {'limit_up': 11, 'limit_down': 9, 'is_st': False}, 0)[1], 'ZERO_VOLUME')
        self.assertEqual(classify_bar_status(False, {'tradestatus': 1}, {'limit_up': None, 'limit_down': None, 'is_st': None, 'no_limit': True}, 100)[1], 'OK')

    def test_t1_and_touch_vs_confirmation(self):
        m, q = fixture()
        d = m.days
        a = simulate(m, d, q, 'intraday', detail=True)
        self.assertEqual((a['trades'][0][1], a['trades'][0][5]), (d[1], 'STOP_TOUCH'))
        self.assertIn('T1_BLOCK', [r[1] for r in a['ledger']])
        self.assertTrue(verify_invariants(a)['ok'])
        c = simulate(m, d, q, 'close_next', detail=True)
        self.assertEqual(c['n'], 0)
        self.assertEqual(c['open_sid'], 'A')
        self.assertIsNone(c['cash_pf'])
        self.assertTrue(verify_invariants(c)['ok'])

    def test_entry_day_close_breach_and_exact_5pct(self):
        m, q = fixture()
        d = m.days
        m.bars['A'][d[0]] = Bar(10, 10.2, 9.3, 9.4, 10000, 95000, 11, 9, True, 1)
        m.bars['A'][d[1]] = Bar(9.8, 10.1, 9.7, 9.9, 10000, 98000, 10.34, 8.46, True, 1)
        m.bars['A'][d[2]] = Bar(9.9, 10.0, 9.51, 9.9, 10000, 98000, 10.89, 8.91, True, 1)
        r_intra_d1 = simulate(m, d[:2], q, 'intraday', detail=True)
        self.assertEqual(r_intra_d1['n'], 0)
        self.assertEqual(r_intra_d1['open_sid'], 'A')
        r_intra_d2 = simulate(m, d[:3], q, 'intraday', detail=True)
        self.assertEqual(r_intra_d2['n'], 1)
        self.assertEqual((r_intra_d2['trades'][0][1], r_intra_d2['trades'][0][5]), (d[2], 'STOP_TOUCH'))
        r_close = simulate(m, d[:3], q, 'close_next', detail=True)
        self.assertEqual(r_close['n'], 1)
        self.assertEqual(r_close['trades'][0][1], d[1])
        self.assertEqual(r_close['trades'][0][5], 'PENDING_CLOSE_STOP')

    def test_consecutive_limit_down_unlock_and_hold20_overlap(self):
        m, q = fixture()
        d = m.days
        m.bars['A'][d[1]] = Bar(9, 9, 9, 9, 100, 900, 11, 9, True, 1)
        m.bars['A'][d[2]] = Bar(8.1, 8.5, 8.1, 8.1, 500, 4100, 9.9, 8.1, True, 1)
        m.bars['A'][d[3]] = Bar(8.0, 8.4, 7.9, 8.2, 5000, 40000, 8.91, 7.29, True, 1)
        q[d[3]] = [(0, 'B', d[2])]
        for mode in ('intraday', 'close_next'):
            if mode == 'close_next':
                m.bars['A'][d[0]] = Bar(10, 10.2, 9.4, 9.4, 10000, 95000, 11, 9, True, 1)
            r = simulate(m, d, q, mode, detail=True)
            t = r['trades'][0]
            self.assertEqual(t[1], d[3])
            self.assertEqual(r['rejects'].get('OCCUPIED'), 1)
            ex_q = [x for x in r['ledger'] if x[1] == 'EXIT_QUEUE']
            self.assertTrue(any(x[5] == 'LOCKED_LIMIT_DOWN' for x in ex_q))
            self.assertTrue(any(x[5] == 'UNLOCK_TIME_UNKNOWN' for x in ex_q))
            self.assertTrue(verify_invariants(r)['ok'])

    def test_hold20_overlap_and_untradeable_day20(self):
        days = [(date(2025, 1, 1) + timedelta(days=i)).isoformat() for i in range(25)]
        b_ok = Bar(10, 10.5, 9.8, 10.2, 10000, 100000, 11, 9, True, 1)
        bars = dict.fromkeys(days, b_ok)
        bars[days[20]] = Bar(10.0, 10.1, 9.4, 9.8, 10000, 98000, 11, 9, True, 1)
        m = Market(days, {'A': dict(bars)})
        r = simulate(m, days, {days[0]: [(0, 'A', days[0])]}, 'intraday', detail=True)
        self.assertEqual((r['trades'][0][1], r['trades'][0][5]), (days[20], 'STOP_TOUCH'))
        bars[days[20]] = Bar(10.0, 10.0, 10.0, 10.0, 0, 0, 11, 9, False, 1, suspended=True, status_reason='SUSPENDED')
        m2 = Market(days, {'A': dict(bars)})
        r2 = simulate(m2, days, {days[0]: [(0, 'A', days[0])]}, 'intraday', detail=True)
        self.assertEqual(r2['trades'][0][1], days[21])
        self.assertIn('HOLD20_DEFERRED', [x[1] for x in r2['ledger']])
        self.assertTrue(verify_invariants(r2)['ok'])

    def test_p1_record_date_entitlement_three_paths_9700_shares(self):
        """[P1-2 回归] 登记日持有 9,700 股（每股派 1 元）：提前卖出、卖出后买回不同数量、持有至付款三条路径均须实收 9,700 元。"""
        days = ['2025-08-25', '2025-08-26', '2025-08-27', '2025-08-28', '2025-08-29']
        # 100,000 * 0.98 // (100 * 10.01) * 100 = 9,700 股
        b_norm = Bar(10.0, 10.2, 9.8, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0)
        act = dict(record_date=days[0], ex_date=days[2], pay_date=days[4],
                   cash_per_share=1.0, bonus_ratio=0.0, split_ratio=0.0,
                   shares_credit_date=None, rights_ratio=0.0)

        # 路径 1：登记日 d0 持有 9,700 股 -> d1 止损卖出（除权日 d2 前已空仓）-> d4 付款日必须实收 9,700 元
        m1 = Market(days, {'A': dict.fromkeys(days, b_norm)})
        m1.bars['A'][days[1]] = Bar(9.4, 9.5, 9.3, 9.4, 10000, 94000, 11.0, 9.0, True, 1.0)
        m1.actions_by_record['A', days[0]] = [act]
        m1.actions['A', days[2]] = [act]
        r1 = simulate(m1, days, {days[0]: [(0, 'A', days[0])]}, 'intraday', detail=True)
        divs1 = [x for x in r1['ledger'] if x[1] == 'DIVIDEND']
        self.assertEqual(len(divs1), 1)
        self.assertEqual(divs1[0][3], 9700.0)
        self.assertEqual(r1['post_sell_dividend_total'], 9700.0)
        self.assertTrue(verify_invariants(r1)['ok'])

        # 路径 2：d0 持有 9,700 股 -> d1 卖出 -> d1 买回不同数量（价格 18 元，只能买 ~5,000 股）-> d4 仍按登记日 9,700 股实收 9,700 元
        m2 = Market(days, {'A': dict.fromkeys(days, b_norm)})
        m2.bars['A'][days[1]] = Bar(9.4, 9.5, 9.3, 9.4, 10000, 94000, 11.0, 9.0, True, 1.0)
        m2.bars['A'][days[2]] = Bar(18.0, 18.2, 17.8, 18.0, 10000, 180000, 20.0, 16.0, True, 1.0)
        m2.actions_by_record['A', days[0]] = [act]
        m2.actions['A', days[2]] = [act]
        # d2 开盘买回 A（5,000 股），d0 登记日确权仍按 9,700 股派 9,700 元
        r2 = simulate(m2, days, {days[0]: [(0, 'A', days[0])], days[2]: [(0, 'A', days[1])]}, 'close_next', detail=True)
        divs2 = [x for x in r2['ledger'] if x[1] == 'DIVIDEND']
        self.assertEqual(len(divs2), 1)
        self.assertEqual(divs2[0][3], 9700.0)
        self.assertTrue(verify_invariants(r2)['ok'])

        # 路径 3：d0 持有 9,700 股一直持有至 d4 付款日 -> 实收 9,700 元
        m3 = Market(days, {'A': dict.fromkeys(days, b_norm)})
        m3.actions_by_record['A', days[0]] = [act]
        m3.actions['A', days[2]] = [act]
        r3 = simulate(m3, days, {days[0]: [(0, 'A', days[0])]}, 'close_next', detail=True)
        divs3 = [x for x in r3['ledger'] if x[1] == 'DIVIDEND']
        self.assertEqual(len(divs3), 1)
        self.assertEqual(divs3[0][3], 9700.0)
        self.assertTrue(verify_invariants(r3)['ok'])

    def test_p1_unsettled_bonus_excluded_from_complete_pairs(self):
        """[P1-1 回归] 卖出原股但期末仍有待到账红股时，绝不可计入完整配对，须落入未结清 MTM 口径。"""
        m, _ = fixture()
        d = m.days
        # B 股在 d1 除权送 20% 红股且 shares_credit_date 缺失（9999），d1 原股止损卖出但红股未到账
        act_unsettled = dict(record_date=d[0], ex_date=d[1], pay_date=d[3],
                             cash_per_share=0.0, bonus_ratio=0.2, split_ratio=0.0,
                             shares_credit_date=None, rights_ratio=0.0)
        m.actions_by_record['B', d[0]] = [act_unsettled]
        m.actions['B', d[1]] = [act_unsettled]
        m.bars['B'][d[1]] = Bar(8.0, 8.2, 7.9, 8.1, 10000, 80000, 9.5, 7.5, True, 1.0)
        op = Opp(d[0], 'A', ('A', 'B'), slot=0)
        prep = prepare(m, [op])
        ev = paired_events(m, prep, 'intraday')
        # B 股未结清红股 -> 该机会不可进入完整 100 抽配对（n 必须为 0），但进入 all_order_attempts_mtm
        self.assertEqual(ev['n'], 0)
        self.assertEqual(ev['all_order_attempts_mtm']['n'], 1)
        self.assertIn('PENDING_BONUS_OR_DIVIDEND', ev['random_unclosed_reasons'])

    def test_p1_observability_catches_missing_seal_and_response_window(self):
        """[P1 回归] 覆盖 2020-05-06 SZSE_002893（缺分钟涨停）、2020-06-22 SZSE_000155（48根分钟但缺涨停价）及响应窗口。"""
        m, _ = fixture()
        d = m.days
        bars = {'B': {d[0]: [('09:35', 10, 10, 10, 10, 100, 1000)]}, 'A': {d[0]: []}}
        rec = {
            'trade_date': d[0],
            'top2_core': [{'sid': 'A'}],
            'earliest_seal': {'bar_idx': 2, 'bar_time': '09:45', 'sid': 'B'},
            'M01_A': {'decision': 'ABORT_NO_RESPONSE', 'target_sid': 'A'},
            'M01_B': {'decision': 'NOT_FAST_OPEN_SEAL'},
        }
        self.assertEqual(branch_day_observability(rec, 'M01_A', m, bars, ('A', 'B')), 'UNKNOWN_OBSERVABILITY')
        bars['A'][d[0]] = [('09:35', 10, 10, 10, 10, 100, 1000)] * 5
        bars['B'][d[0]] = [('09:35', 10, 10, 10, 10, 100, 1000)] * 48
        self.assertEqual(branch_day_observability(rec, 'M01_A', m, bars, ('A', 'B')), 'UNKNOWN_OBSERVABILITY')
        bars['A'][d[0]] = [('09:35', 10, 10, 10, 10, 100, 1000)] * 6
        self.assertEqual(branch_day_observability(rec, 'M01_A', m, bars, ('A', 'B')), 'KNOWN_OBSERVABLE')

        # 2020-05-06 SZSE_002893（收盘=涨停=11.94、vol>0、整日缺分钟线）-> 未知
        m.bars['SZSE_002893'] = {d[0]: Bar(11.0, 11.94, 10.9, 11.94, 50000, 580000, 11.94, 9.77, True, 1.0)}
        rec_empty = {
            'trade_date': d[0],
            'top2_core': [{'sid': 'A'}],
            'earliest_seal': None,
            'M01_A': {'decision': 'EMPTY_NO_LEADER'},
            'M01_B': {'decision': 'EMPTY_NO_LEADER'},
        }
        bars['A'][d[0]] = [('09:35', 10, 10, 10, 10, 100, 1000)] * 48
        self.assertEqual(branch_day_observability(rec_empty, 'M01_A', m, bars, ('A', 'SZSE_002893')), 'UNKNOWN_OBSERVABILITY')
        self.assertEqual(branch_day_observability(rec_empty, 'M01_B', m, bars, ('A', 'SZSE_002893')), 'UNKNOWN_OBSERVABILITY')

        # 2020-06-22 SZSE_000155（前收 4.70、全天一字 5.17、有 48 根分钟线、但涨停价缺失）-> 仍须标为未知
        m.bars['SZSE_000155'] = {
            d[0]: Bar(4.70, 4.70, 4.70, 4.70, 10000, 47000, 5.17, 4.23, True, 1.0),
            d[1]: Bar(5.17, 5.17, 5.17, 5.17, 20000, 103400, None, None, False, 1.0, is_st=None, no_limit=False, has_limit=False, status_reason='MISSING_PRICE_LIMIT'),
        }
        bars['SZSE_000155'] = {d[1]: [('09:35', 5.17, 5.17, 5.17, 5.17, 100, 517)] * 48}
        bars['A'][d[1]] = [('09:35', 10, 10, 10, 10, 100, 1000)] * 48
        rec_0622 = {
            'trade_date': d[1],
            'top2_core': [{'sid': 'A'}],
            'earliest_seal': None,
            'M01_A': {'decision': 'EMPTY_NO_LEADER'},
            'M01_B': {'decision': 'EMPTY_NO_LEADER'},
        }
        self.assertEqual(branch_day_observability(rec_0622, 'M01_A', m, bars, ('A', 'SZSE_000155'), prev_day=d[0]), 'UNKNOWN_OBSERVABILITY')

    def test_p1_prefix_catches_deleted_0935_signal_m07a_fill_and_bonus_snapshot(self):
        """[P1 回归] 覆盖：删除 09:35 信号必败、09:30-09:35 M07a 止盈(slot 0.5)入快照、待到账红股 1,940 股入净值。"""
        import copy as _copy
        from backtest.yeren_replay.phase2.intraday import _first_prefix_diff, _project_account_prefix
        m, _ = fixture()
        d = m.days
        m.minute = {
            'A': {
                d[0]: [('09:35', 10.0, 10.5, 9.9, 10.4, 1000, 10000), ('09:40', 10.4, 10.6, 10.3, 10.5, 1000, 10500)],
                d[1]: [('09:35', 10.2, 10.8, 10.1, 10.6, 1000, 10500), ('09:40', 10.6, 10.7, 10.5, 10.6, 1000, 10600)],
            },
            'B': {
                d[0]: [('09:35', 10.0, 10.1, 9.9, 10.0, 1000, 10000), ('09:40', 10.0, 10.2, 9.9, 10.1, 1000, 10100)],
                d[1]: [('09:35', 10.0, 10.1, 9.9, 10.0, 1000, 10000)],
            },
        }
        # 1) 删除 09:35 已确认、09:40 执行的 M01_B 信号必须失败
        op_b = Opp(d[0], 'A', ('A', 'B'), slot=1)
        cmap = {('M01_B', d[0], 1, 'A'): 0}
        p_full = _project_account_prefix(m, d[:1], {'M01_B': [op_b]}, cmap, d[0], 0, '09:35')
        self.assertEqual(len(p_full['M01_B']['confirmed_signals']), 1)
        self.assertEqual(len(p_full['M01_B']['pending_orders']), 1)
        p_deleted = _project_account_prefix(m, d[:1], {'M01_B': []}, {}, d[0], 0, '09:35')
        self.assertIsNotNone(_first_prefix_diff(p_full, p_deleted))

        # 2) M07a 在 d[1] 09:30-09:35 触及止盈价（slot=0.5）卖出：09:35 快照必须反映已卖出与最新现金
        op_m7 = Opp(d[0], 'A', ('A', 'B'), slot=0)
        p_m7 = _project_account_prefix(m, d[:2], {'M07a': [op_m7]}, {('M07a', d[0], 0, 'A'): 0}, d[1], 0, '09:35')
        snap_m7 = p_m7['M07a']['rule']['snapshot_at_cut']
        self.assertIsNone(snap_m7['pos_sid'])
        self.assertEqual(snap_m7['sellable_shares'], 0)
        self.assertGreater(snap_m7['cash'], 100000.0)
        self.assertTrue(any(ev[1] == 'SELL' and ev[0] == d[1] for ev in p_m7['M07a']['rule']['ledger']))

        # 3) 持有 9,700 股每 10 股送 2 股（待到账 1,940 股），截点价与收盘价均为 10 元 -> 截点净值必须含 1,940 股并与正式账一致
        m_bon = Market(d[:3], {'A': dict.fromkeys(d[:3], Bar(10.0, 10.0, 10.0, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0))})
        m_bon.minute = {'A': {d[0]: [('09:35', 10.0, 10.0, 10.0, 10.0, 1000, 10000)], d[1]: [('09:35', 10.0, 10.0, 10.0, 10.0, 1000, 10000)]}}
        act_b = dict(record_date=d[0], ex_date=d[1], pay_date=None, cash_per_share=0.0,
                     bonus_ratio=0.2, split_ratio=0.0, shares_credit_date=d[2], rights_ratio=0.0)
        m_bon.actions_by_record['A', d[0]] = [act_b]
        m_bon.actions['A', d[1]] = [act_b]
        res_bon = simulate(m_bon, d[:2], {d[0]: [(0, 'A', d[0])]}, 'close_next', detail=True, snapshot_cut=(d[1], 0, '09:35'))
        snap_b = res_bon['snapshot_at_cut']
        self.assertEqual(snap_b['sellable_shares'], 9700)
        self.assertEqual(snap_b['pending_bonus_shares'], 1940)
        # 截点价=收盘价=10元且无后续交易，截点净值必须与正式账户 d[1] 收盘净值逐分相等
        self.assertAlmostEqual(snap_b['mtm_equity'], res_bon['nav'][1][4], places=2)

        # 4) [P1 回归] 原股已卖、仅剩 1,940 股待到账红股且 09:35 缺分钟报价：只改当天收盘价 8 -> 9，09:35 快照必须逐分相等
        def run_orphan_close(close_px):
            m_o = Market(d[:4], {'A': dict.fromkeys(d[:4], Bar(10.0, 10.0, 10.0, 10.0, 10000, 100000, 11.0, 9.0, True, 1.0))})
            m_o.bars['A'][d[1]] = Bar(8.0, 8.2, 7.9, 8.1, 10000, 80000, 9.5, 7.5, True, 1.0)
            m_o.bars['A'][d[2]] = Bar(8.0, close_px, 8.0, close_px, 10000, 80000, 9.5, 7.5, True, 1.0)
            m_o.minute = {'A': {d[2]: []}}
            act_o = dict(record_date=d[0], ex_date=d[1], pay_date=None, cash_per_share=0.0,
                         bonus_ratio=0.2, split_ratio=0.0, shares_credit_date=d[3], rights_ratio=0.0)
            m_o.actions_by_record['A', d[0]] = [act_o]
            m_o.actions['A', d[1]] = [act_o]
            return simulate(m_o, d[:3], {d[0]: [(0, 'A', d[0])]}, 'intraday', detail=True, snapshot_cut=(d[2], 0, '09:35'))['snapshot_at_cut']
        snap_c8, snap_c9 = run_orphan_close(8.0), run_orphan_close(9.0)
        self.assertEqual(snap_c8['pending_bonus_shares'], 1940)
        self.assertEqual(snap_c8, snap_c9)

    def test_p1_afternoon_perturbation_does_not_flip_0935_observability(self):
        """[P1 回归] 模拟 2020-05-11 SSE_600163：缺涨停价，保留早盘 09:35 行情，仅扰动 14:50 高价与日线高价，09:35 可观察性必须不变。"""
        m, _ = fixture()
        d = m.days
        m.bars['SSE_600163'] = {
            d[0]: Bar(3.25, 3.28, 3.20, 3.25, 10000, 32500, 3.58, 2.93, True, 1.0),
            d[1]: Bar(3.26, 3.30, 3.24, 3.28, 10000, 32800, None, None, False, 1.0, is_st=None, no_limit=False, has_limit=False, status_reason='MISSING_PRICE_LIMIT'),
        }
        rec = {
            'trade_date': d[1],
            'top2_core': [{'sid': 'A'}],
            'earliest_seal': None,
            'M01_A': {'decision': 'EMPTY_NO_LEADER'},
            'M01_B': {'decision': 'EMPTY_NO_LEADER'},
        }
        bars_base = {
            'A': {d[1]: [('09:35', 10.0, 10.1, 9.9, 10.0, 100, 1000)] * 48},
            'SSE_600163': {d[1]: [('09:35', 3.26, 3.28, 3.25, 3.27, 100, 327), ('14:50', 3.27, 3.30, 3.26, 3.28, 100, 328)]},
        }
        st_before = branch_day_observability(rec, 'M01_B', m, bars_base, ('A', 'SSE_600163'), prev_day=d[0])
        self.assertEqual(st_before, 'KNOWN_OBSERVABLE')
        m.bars['SSE_600163'][d[1]] = m.bars['SSE_600163'][d[1]]._replace(h=3.59)
        bars_mut = {
            'A': bars_base['A'],
            'SSE_600163': {d[1]: [('09:35', 3.26, 3.28, 3.25, 3.27, 100, 327), ('14:50', 3.27, 3.59, 3.26, 3.28, 100, 328)]},
        }
        st_after = branch_day_observability(rec, 'M01_B', m, bars_mut, ('A', 'SSE_600163'), prev_day=d[0])
        self.assertEqual(st_after, st_before)

    def test_p1_missing_first_bar_invariant_to_daily_high_perturbation(self):
        """[P1 回归] 模拟 2020-04-10 SZSE_002893：缺首根分钟线且未停牌，日高由 10.48 改至涨停 11.46 时，09:35 标签均须为未知。"""
        m, _ = fixture()
        d = m.days
        m.bars['SZSE_002893'] = {d[0]: Bar(10.30, 10.48, 10.20, 10.40, 20000, 208000, 11.46, 9.38, True, 1.0)}
        bars = {'A': {d[0]: [('09:35', 10.0, 10.1, 9.9, 10.0, 100, 1000)] * 48}, 'SZSE_002893': {d[0]: []}}
        rec = {
            'trade_date': d[0],
            'top2_core': [{'sid': 'A'}],
            'earliest_seal': None,
            'M01_A': {'decision': 'EMPTY_NO_LEADER'},
            'M01_B': {'decision': 'EMPTY_NO_LEADER'},
        }
        st1 = branch_day_observability(rec, 'M01_B', m, bars, ('A', 'SZSE_002893'))
        self.assertEqual(st1, 'UNKNOWN_OBSERVABILITY')
        m.bars['SZSE_002893'][d[0]] = m.bars['SZSE_002893'][d[0]]._replace(h=11.46)
        st2 = branch_day_observability(rec, 'M01_B', m, bars, ('A', 'SZSE_002893'))
        self.assertEqual(st2, st1)

    def test_p2_orphan_bonus_uses_pre_ex_close_not_buy_price(self):
        """[P2 回归] 登记日买入价 10.01、登记日收 10.20，除权前一日可成交止损卖出原股且收盘分别为 10.80/11.04，送 20% 缺早盘报价时 1,940 股须按 9.00/9.20 元估值。"""
        days = ['2025-08-25', '2025-08-26', '2025-08-27', '2025-08-28']
        act = dict(record_date=days[0], ex_date=days[2], pay_date=None, cash_per_share=0.0,
                   bonus_ratio=0.2, split_ratio=0.0, shares_credit_date=days[3], rights_ratio=0.0)
        for pre_ex_close, expected_px, expected_val in ((10.80, 9.00, 17460.00), (11.04, 9.20, 17848.00)):
            m = Market(days, {'A': {
                days[0]: Bar(10.0, 10.30, 9.95, 10.20, 10000, 101500, 11.0, 9.0, True, 1.0),
                days[1]: Bar(9.40, 11.10, 9.35, pre_ex_close, 10000, 105000, 11.22, 9.18, True, 1.0),  # 9.40 > 跌停 9.18 且 <= 止损 9.51，除权前可成交卖出
                days[2]: Bar(expected_px, round(expected_px + 0.10, 2), round(expected_px - 0.10, 2), expected_px,
                             10000, 90000, round(expected_px * 1.10, 2), round(expected_px * 0.90, 2), True, 1.0),
                days[3]: Bar(expected_px, round(expected_px + 0.10, 2), round(expected_px - 0.10, 2), expected_px,
                             10000, 90000, round(expected_px * 1.10, 2), round(expected_px * 0.90, 2), True, 1.0),
            }})
            m.minute = {'A': {days[2]: []}}  # 除权日早盘 09:35 缺分钟报价
            m.actions_by_record['A', days[0]] = [act]
            m.actions['A', days[2]] = [act]
            res = simulate(m, days[:3], {days[0]: [(0, 'A', days[0])]}, 'intraday', detail=True, snapshot_cut=(days[2], 0, '09:35'))
            # 先断言原股已在除权日前成交卖出且未进入跌停排队，确保命中独立红股定价分支
            self.assertFalse(any(x[1] == 'EXIT_QUEUE' for x in res['ledger']))
            sells = [x for x in res['ledger'] if x[1] == 'SELL']
            self.assertEqual(len(sells), 1)
            self.assertLess(sells[0][0], days[2])
            self.assertEqual(sells[0][0], days[1])
            ex_rights = [x for x in res['ledger'] if x[1] == 'EX_RIGHT']
            self.assertEqual(len(ex_rights), 1)
            self.assertFalse(ex_rights[0][5])
            snap = res['snapshot_at_cut']
            self.assertIsNone(snap['pos_sid'])
            self.assertEqual(snap['sellable_shares'], 0)
            self.assertEqual(snap['pending_bonus_shares'], 1940)
            self.assertAlmostEqual(snap['holdings']['A']['mtm_price'], expected_px, places=4)
            self.assertAlmostEqual(snap['holdings']['A']['value'], expected_val, places=2)
            self.assertAlmostEqual(snap['mtm_equity'], res['nav'][2][4], places=2)
            self.assertTrue(verify_invariants(res)['ok'])

    def test_corporate_actions_remaining_timelines(self):
        """验证登记日后买不享权益、原股+到账红股分批卖出、多行动同日、配股不足与停牌享权益。"""
        m, q = fixture()
        d = m.days
        act1 = dict(record_date=d[0], ex_date=d[1], pay_date=d[3], cash_per_share=1.0,
                    bonus_ratio=0.0, split_ratio=0.0, shares_credit_date=None, rights_ratio=0.0)
        # 登记日后买（除权日买）不享权益
        m.actions_by_record['A', d[0]] = [act1]
        m.actions['A', d[1]] = [act1]
        r2 = simulate(m, d, {d[1]: [(0, 'A', d[0])]}, 'intraday', detail=True)
        self.assertEqual(r2['nav'][1][3], 0)
        self.assertTrue(verify_invariants(r2)['ok'])

        # 原股 + 待到账红股（d3 到账卖出）-> 全部结清时 opportunity_fully_closed=True
        m3, q3 = fixture()
        act3 = dict(record_date=d[0], ex_date=d[1], pay_date=d[3], cash_per_share=0.5,
                    bonus_ratio=0.1, split_ratio=0.0, shares_credit_date=d[3], rights_ratio=0.0)
        m3.actions_by_record['A', d[0]] = [act3]
        m3.actions['A', d[1]] = [act3]
        m3.bars['A'][d[1]] = Bar(8.0, 8.2, 7.9, 8.1, 10000, 80000, 9.5, 7.5, True, 1)
        r3 = simulate(m3, d, q3, 'intraday', detail=True)
        self.assertEqual(len(r3['trades']), 2)
        self.assertTrue(r3['opportunity_fully_closed'])
        self.assertTrue(verify_invariants(r3)['ok'])

        # 配股现金不足披露 + 截止日未到款
        m4, q4 = fixture()
        act4a = dict(record_date=d[0], ex_date=d[1], pay_date='2025-12-31', cash_per_share=0.5,
                     bonus_ratio=0.2, split_ratio=0.0, shares_credit_date=d[2], rights_ratio=0.0)
        act4b = dict(record_date=d[0], ex_date=d[1], pay_date=None, cash_per_share=0.0,
                     bonus_ratio=0.0, split_ratio=0.0, shares_credit_date=None, rights_ratio=0.3, rights_price=8.0)
        m4.actions_by_record['A', d[0]] = [act4a, act4b]
        m4.actions['A', d[1]] = [act4a, act4b]
        r4 = simulate(m4, d, q4, 'close_next', detail=True)
        self.assertFalse(r4['rights_disclosures'][0]['cash_sufficient'])
        self.assertGreater(r4['receivable_end'], 0)
        self.assertTrue(verify_invariants(r4)['ok'])

    def test_rejects_fees_missing_and_lots(self):
        m, q = fixture()
        d = m.days
        for cap, expected in [(100, 'CASH'), (2000, None)]:
            r = simulate(m, d, q, 'intraday', capital=cap, detail=True)
            if expected:
                self.assertIn(expected, r['rejects'])
            else:
                self.assertEqual(r['ledger'][0][6], 994.0)
        m.bars['A'][d[0]] = m.bars['A'][d[0]]._replace(ready=False, status_reason='MISSING_PRICE_LIMIT')
        self.assertIn('MISSING_PRICE_LIMIT', simulate(m, d, q, 'close_next')['rejects'])
        del m.bars['A'][d[0]]
        self.assertIn('MISSING_BAR', simulate(m, d, q, 'intraday')['rejects'])

    def test_causal_random_and_multiple_tests(self):
        m, _ = fixture()
        op = Opp(m.days[0], 'A', ('A', 'B'))
        q = prepare(m, [op])
        del m.bars['B'][m.days[1]]
        self.assertEqual(q, prepare(m, [op]))
        seed = next(i for i in range(100) if q[0][-1][i] == 'B')
        self.assertTrue(simulate(m, m.days, queue_for(q, seed), 'intraday')['rejects'])
        self.assertEqual(bh({'a': 0.01, 'b': None}), {'b': None, 'a': 0.02})

    def test_wave_overlap_zero_and_missing_years(self):
        ds = [(date(2020, 1, 1) + timedelta(days=i)).isoformat() for i in range(800)]
        idx = {d: i for i, d in enumerate(ds)}
        bench = {d: dict(open=100.0, close=100.0) for d in ds}
        price = 100.0
        sector = {}
        for i, d in enumerate(ds):
            if d.startswith('2022'):
                continue
            if i in (20, 80):
                price *= 1.12
            sector[d] = dict(open=price, close=price)
        eps, valid = labels(sector, ds, idx, bench, True)
        self.assertEqual(len(eps), 2)
        window = {d for d in ds if '01-01' <= d[5:] <= '06-30'}
        rep = summarize(ds, idx, sector, bench, window, eps, valid)
        by_yr = {r['year']: r for r in rep['annual']}
        self.assertEqual(by_yr[2020]['year_status'], 'OBSERVED_WITH_WAVES')
        self.assertEqual(by_yr[2021]['year_status'], 'OBSERVED_ZERO_WAVE')
        self.assertEqual(by_yr[2022]['year_status'], 'MISSING_OBSERVATION')

    def test_intraday_missing_bar_rejects_without_reselection(self):
        m, _ = fixture()
        d = m.days
        m.minute = {'A': {d[0]: [('09:35', 10, 10, 10, 10, 100, 1000)]}}
        q = {d[0]: [(1, 'A', d[0])]}
        r = simulate(m, d, q, 'M01')
        self.assertEqual(r['rejects'], {'MISSING_QUOTE_OR_MINUTE': 1})
        self.assertEqual(r['cash'], 100000)

    def test_manifest_verifier_error_modes(self):
        with tempfile.TemporaryDirectory() as t:
            bd = Path(t) / 'batch'
            bd.mkdir()
            f1 = bd / 'a.json'
            f1.write_text('{"x":1}', encoding='utf8')
            v_file = Path(t) / 'v1.py'
            v_file.write_text('# v1', encoding='utf8')
            v2_file = Path(t) / 'v2.py'
            v2_file.write_text('# v2', encoding='utf8')
            man = {
                'artifacts_sha256': {'a.json': hashlib.sha256(f1.read_bytes()).hexdigest()},
                'verifier_sha256': hashlib.sha256(v_file.read_bytes()).hexdigest(),
                'code_sha256': {},
            }
            (bd / 'manifest.json').write_text(json.dumps(man), encoding='utf8')
            self.assertTrue(verify_batch(bd, v_file)['artifacts_match'])
            self.assertEqual(verify_batch(bd, v2_file)['error_type'], 'VERIFIER_VERSION_DIFF')
            f1.write_text('{"x":2}', encoding='utf8')
            self.assertEqual(verify_batch(bd, v_file)['error_type'], 'CORRUPTED_ARTIFACT')
            f1.unlink()
            self.assertEqual(verify_batch(bd, v_file)['error_type'], 'MISSING_ARTIFACT')

    def test_invalid_input_and_occupied_output(self):
        from backtest.yeren_replay.phase2.run import main
        with tempfile.TemporaryDirectory() as t:
            p = Path(t) / 'invalid.json'
            p.write_text('{"fields":["date"],"rows":[]}')
            with self.assertRaises(ValueError):
                list(rows(p, ['close']))
            with patch.object(sys, 'argv', ['run', '--out', t]), self.assertRaises(FileExistsError):
                main()


def disk_prefix(std):
    full = load_market(std)
    for cut in ('2023-06-30', '2025-08-29'):
        with tempfile.TemporaryDirectory() as t:
            dest = Path(t)
            for src in map(Path, full.manifest):
                path = dest / src.relative_to(std)
                obj = json.loads(src.read_bytes())
                f = obj['fields']
                date_field = next(x for x in ('date', 'ex_date', 'suspend_date', 'effective_from') if x in f)
                n = f.index(date_field)
                obj['rows'] = [r for r in obj['rows'] if (r[n] or '') <= cut]
                if not obj['rows'] and 'adjustment_factors' in path.parts:
                    continue
                path.parent.mkdir(exist_ok=True, parents=True)
                path.write_text(json.dumps(obj, separators=(',', ':')), encoding='utf8')
            actual = load_market(dest)
            assert actual.days[-1] == cut
            assert prefix(full, cut) == prefix(actual, cut), cut
            print('PASS: disk prefix (annual + season)', cut, flush=True)


def sensitivity_families(batch):
    vrep = verify_batch(batch)
    if not vrep['artifacts_match']:
        raise ValueError(f"产物指纹核验失败: {vrep['error_type']} {vrep.get('missing_files')} {vrep.get('corrupted_files')}")
    main_p = json.loads((batch / 'family.json').read_bytes())['p']
    report = {'batch_verification': vrep}
    for endpoint in ('all_order_attempts_mtm', 'paired_closed_draws'):
        pv = {}
        for name in main_p:
            data = json.loads((batch / (name + '.json')).read_bytes())
            pv[name] = data['stats']['p'] if name == 'M04' else data['events'][endpoint]['p']
        report[endpoint] = dict(p=pv, q=bh(pv))
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--disk-prefix', action='store_true')
    parser.add_argument('--batch', type=Path, help='只读核对批次指纹、版本差异并复算两个探索检验族')
    args = parser.parse_args()
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(Settlement))
    if not result.wasSuccessful():
        sys.exit(1)
    if args.disk_prefix:
        disk_prefix(STD)
    if args.batch:
        print(json.dumps(sensitivity_families(args.batch), ensure_ascii=False, indent=2))
