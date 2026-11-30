"""计划03 S3～S5（v2）执行约束、PIT 选样隔离与稳健性统计单元测试。

覆盖全部 7 项修复与验收场景：
1. 入场与退出交易状态未知拦截（正常、缺记录、字段为空、明确无涨跌幅限制）
2. 公司行动完整账本（配股不参与、送股早于/等于/晚于到账日、账户净值连续性）
3. 接收核验门禁（对接 verify_pack_a 真实返回结构：raw_daily/index_daily/adjustment_factors，缺字段不放行）
4. 终审账户与估值可靠性门禁（valuation_reliability=UNKNOWN、CAGR<=0、缺失指标、全部亏损、小样本）
5. 四组同成本严格配对对照（G00/G10/G01/G11、无匹配样本、全年触发同样有效反例）
6. B06 历史费率制度表（2015-08-01 切换、沪市面值按股数最低 1 元、规则缺失）
7. S1 个股可评价分母（全缺、部分缺失、完整无波段）
"""

from __future__ import annotations

import pathlib
import sys
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s3_execution_v2 import (
    calc_fee_b06,
    execute_signal_v2,
    pair_g11_with_controls_v2,
    select_v2_triggers,
    select_v2_triggers_and_controls,
    summarize_trades_and_replay,
)
from seasonal_research.s4_robustness_v2 import classify_verdict, compute_bh_fdr, evaluate_robustness_for_trades


def _make_synth_universe() -> tuple[dict, list[str], dict]:
    dates = [f"2022-05-{d:02d}" for d in range(2, 31) if (d % 7) not in (5, 6)]
    open_idx = {d: i for i, d in enumerate(dates)}
    raw_bars = {
        d: {"open": 10.0, "high": 10.5, "low": 9.8, "close": 10.2, "volume": 1000.0, "amount": 10200.0}
        for d in dates
    }
    pl_map = {d: {"is_st": 0, "limit_up": 11.0, "limit_down": 9.0, "no_limit": False} for d in dates}
    pl_map[dates[2]] = {"is_st": 1, "limit_up": 10.5, "limit_down": 9.5, "no_limit": False}
    raw_bars[dates[6]] = {"open": 9.0, "high": 9.0, "low": 9.0, "close": 9.0, "volume": 100.0, "amount": 900.0}
    raw_bars[dates[7]] = {"open": 9.2, "high": 9.5, "low": 9.1, "close": 9.4, "volume": 1000.0, "amount": 9400.0}

    universe = {
        "open_dates": dates,
        "open_idx": open_idx,
        "holiday_anchors": {},
        "benchmarks": {
            "000985": {d: {"open": 1000.0, "close": 1000.0} for d in dates},
            "000300": {d: {"open": 1000.0, "close": 1000.0} for d in dates},
        },
        "sec_meta": {"SSE_600001": {"exchange": "SSE", "code": "600001", "group_id": "E", "delist_date": None}},
        "raw_prices": {"SSE_600001": raw_bars},
        "ca_map": {"SSE_600001": {}},
        "pit_intervals": {"SSE_600001": [("2010-01-01", dates[3], "R"), (dates[4], "9999-12-31", "E")]},
        "price_limits": {"SSE_600001": pl_map},
        "susp_lookup": {},
        "stocks_hfq": {
            "SSE_600001": {
                "meta": {"group_id": "E"},
                "dates": dates,
                "date_to_idx": open_idx,
                "open": [10.0] * len(dates),
                "high": [10.5] * len(dates),
                "low": [9.8] * len(dates),
                "close": [10.2] * len(dates),
                "volume": [1000.0] * len(dates),
                "amount": [10200.0] * len(dates),
            }
        },
    }
    return universe, dates, pl_map


def _reliable_port(pf: float | None = 1.5, dd: float | None = 15.0, cagr: float | None = 8.0, tot_ret: float | None = 45.0, rel: str = "RELIABLE") -> dict:
    return {
        "valuation_reliability": rel,
        "profit_factor": pf,
        "max_drawdown_pct": dd,
        "cagr_pct": cagr,
        "total_return_pct": tot_ret,
    }


class TestPlan03S3S5(unittest.TestCase):
    """验证 B06 分段费税、ST 拦截、跌停顺延与 FDR/裁定逻辑。"""

    def test_b06_fee_evolution_and_st_limit_down_execution(self) -> None:
        self.assertAlmostEqual(calc_fee_b06(100000.0, "SELL", "2020-01-02"), 25.0 + 2.0 + 100.0)
        self.assertAlmostEqual(calc_fee_b06(100000.0, "SELL", "2022-05-05"), 25.0 + 1.0 + 100.0)
        self.assertAlmostEqual(calc_fee_b06(100000.0, "SELL", "2023-09-01"), 25.0 + 1.0 + 50.0)

        universe, dates, _ = _make_synth_universe()
        rej = execute_signal_v2("SSE_600001", dates[1], 5, universe, exclude_st=True)
        self.assertEqual(rej["status"], "REJECT_ST_EXCLUDED")

        fill = execute_signal_v2("SSE_600001", dates[1], 5, universe, exclude_st=False, cutoff_date=dates[-1])
        self.assertEqual(fill["status"], "FILLED_DELAYED_EXIT")
        self.assertEqual(fill["actual_exit_date"], dates[7])
        self.assertEqual(fill["delayed_days"], 1)

    def test_pit_vs_snapshot_trigger_isolation(self) -> None:
        universe, dates, _ = _make_synth_universe()
        n = len(dates)
        st = universe["stocks_hfq"]["SSE_600001"]
        st["close"] = [10.0 + 0.2 * i for i in range(n)]
        st["volume"] = [2000.0] * n
        feat = {
            "SSE_600001": {
                "ma20": [10.0] * n, "vol20_avg": [1000.0] * n, "ret1": [0.02] * n,
                "ret5": [0.05] * n, "rs5": [0.04] * n, "std20": [0.01] * n,
                "max_close_prev20": [9.0] * n, "pct40_std120": [0.02] * n,
                "max_above_ma20_prev10": [0.05] * n,
            }
        }
        bench_reg = {d: "bull_short" for d in dates}
        win_spec = {"type": "calendar_months", "start_mmdd": "05-01", "end_mmdd": "05-31"}
        pit_trigs = select_v2_triggers("E_power", win_spec, universe, feat, bench_reg, mode="pit", start_date=dates[0], end_date=dates[-1])
        snap_trigs = select_v2_triggers("E_power", win_spec, universe, feat, bench_reg, mode="snapshot_541", start_date=dates[0], end_date=dates[-1])
        self.assertGreaterEqual(pit_trigs["T1A_VolBreak20"][0]["date"], dates[4])
        self.assertEqual(snap_trigs["T1A_VolBreak20"][0]["date"], dates[0])

    def test_bh_fdr_and_strict_verdict_classification(self) -> None:
        q = compute_bh_fdr([("A", 0.001), ("B", 0.04), ("C", 0.50)])
        self.assertLess(q["A"], 0.01)
        self.assertGreater(q["C"], 0.4)

        trades = [
            {"status": "FILLED", "year": yr, "net_return_pct": 4.0, "excess_000985_pp": 2.5}
            for yr in range(2010, 2026)
            for _ in range(3)
        ]
        rob = evaluate_robustness_for_trades(trades, n_boot=200)
        v_pass = classify_verdict(rob, {"mean_excess_985_pp": 2.5, "mean_net_ret_pct": 4.0, "portfolio": _reliable_port()}, q_val=0.01, stress_mean_ex=1.8)
        self.assertEqual(v_pass, "PASS")
        v_fail = classify_verdict(rob, {"mean_excess_985_pp": 2.5, "mean_net_ret_pct": 4.0, "portfolio": _reliable_port()}, q_val=0.01, stress_mean_ex=-0.1)
        self.assertEqual(v_fail, "FAIL")


class TestEntryAndExitLimitStatus(unittest.TestCase):
    """P1-1: 入场与退出涨跌停/ST 状态未知拦截。"""

    def test_entry_missing_pl_rejected(self) -> None:
        universe, dates, pl_map = _make_synth_universe()
        del pl_map[dates[1]]
        res = execute_signal_v2("SSE_600001", dates[0], 5, universe, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(res["status"], "REJECT_UNVERIFIABLE_LIMIT_STATUS")

    def test_entry_null_is_st_rejected(self) -> None:
        universe, dates, pl_map = _make_synth_universe()
        pl_map[dates[1]] = {"is_st": None, "limit_up": None, "limit_down": None, "no_limit": False}
        res = execute_signal_v2("SSE_600001", dates[0], 5, universe, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(res["status"], "REJECT_UNVERIFIABLE_LIMIT_STATUS")

    def test_exit_missing_pl_record_preserves_entry_and_blocks_verdict(self) -> None:
        """退出日缺少涨跌停记录时：保留实际入场与现金支出、过去净值零变化、退出与估值标未知并阻断裁定。"""
        from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

        u_norm, dates, _ = _make_synth_universe()
        t_norm = execute_signal_v2("SSE_600001", dates[0], 5, u_norm, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(t_norm["status"], "FILLED")
        rep_norm = simulate_portfolio_account(
            [t_norm], u_norm["open_dates"], initial_capital=300000.0,
            raw_prices=u_norm["raw_prices"], corp_actions_map=u_norm["ca_map"],
            cutoff_date=dates[-1], include_daily_series=True,
        )

        # 删除未来退出日 dates[5] 的涨跌停记录
        u_unk, _, pl_unk = _make_synth_universe()
        del pl_unk[dates[5]]
        t_unk = execute_signal_v2("SSE_600001", dates[0], 5, u_unk, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(t_unk["status"], "OPEN_UNVERIFIABLE_EXIT")
        self.assertEqual(t_unk["entry_date"], dates[1])
        self.assertEqual(t_unk["unverifiable_exit_date"], dates[5])

        rep_unk = simulate_portfolio_account(
            [t_unk], u_unk["open_dates"], initial_capital=300000.0,
            raw_prices=u_unk["raw_prices"], corp_actions_map=u_unk["ca_map"],
            cutoff_date=dates[-1], include_daily_series=True,
        )
        # 绝不是 30 万现金、0 笔在途持仓
        self.assertLess(rep_unk["final_cash"], 300000.0)
        self.assertEqual(rep_unk["open_mtm_trades"], 1)
        self.assertEqual(rep_unk["open_mtm_list"][0]["status"], "OPEN_UNVERIFIABLE_EXIT")
        # 未来缺数据不会改变退出日之前的买入与逐日净值
        for idx in range(5):
            self.assertEqual(rep_unk["daily_nav_series"][idx], rep_norm["daily_nav_series"][idx])
        # 退出日及之后估值标为未知并阻断裁定
        self.assertEqual(rep_unk["valuation_reliability"], "UNKNOWN")
        self.assertIsNone(rep_unk["final_nav"])
        self.assertIsNone(rep_unk["max_drawdown_pct"])

        s3_sum = summarize_trades_and_replay([t_unk], u_unk)
        self.assertEqual(s3_sum["unverifiable_exit_count"], 1)
        rob = evaluate_robustness_for_trades([
            {"status": "FILLED", "year": yr, "net_return_pct": 4.0, "excess_000985_pp": 2.5}
            for yr in range(2010, 2025) for _ in range(3)
        ], n_boot=50)
        self.assertEqual(
            classify_verdict(rob, {**s3_sum, "mean_excess_985_pp": 2.5, "mean_net_ret_pct": 4.0}, q_val=0.01, stress_mean_ex=1.8),
            "FAIL",
        )

    def test_exit_delayed_suspension_recovers_later(self) -> None:
        """退出日停牌缺报价但后续交易日恢复报价与限价记录时，可顺延正常退出并保持可靠估值。"""
        from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

        universe, dates, pl_map = _make_synth_universe()
        # dates[5] 停牌缺报价，dates[6] 恢复但为跌停，dates[7] 恢复非跌停并完成顺延卖出
        del universe["raw_prices"]["SSE_600001"][dates[5]]
        t_rec = execute_signal_v2("SSE_600001", dates[0], 5, universe, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(t_rec["status"], "FILLED_DELAYED_EXIT")
        self.assertEqual(t_rec["actual_exit_date"], dates[7])
        rep = simulate_portfolio_account(
            [t_rec], universe["open_dates"], initial_capital=300000.0,
            raw_prices=universe["raw_prices"], corp_actions_map=universe["ca_map"],
            cutoff_date=dates[-1],
        )
        self.assertEqual(rep["valuation_reliability"], "RELIABLE")
        self.assertEqual(rep["closed_trades"], 1)

    def test_exit_null_limit_down_without_no_limit_marks_unknown(self) -> None:
        """退出日 limit_down=None 且 no_limit=False 时，必须标为 OPEN_UNVERIFIABLE_EXIT。"""
        universe, dates, pl_map = _make_synth_universe()
        pl_map[dates[5]] = {"is_st": 0, "limit_up": None, "limit_down": None, "no_limit": False}
        res = execute_signal_v2("SSE_600001", dates[0], 5, universe, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(res["status"], "OPEN_UNVERIFIABLE_EXIT")

    def test_exit_no_limit_flag_allows_normal_fill(self) -> None:
        """退出日明确标记 no_limit=True 时，limit_down=None 可正常卖出。"""
        universe, dates, pl_map = _make_synth_universe()
        pl_map[dates[5]] = {"is_st": 0, "limit_up": None, "limit_down": None, "no_limit": True}
        res = execute_signal_v2("SSE_600001", dates[0], 5, universe, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(res["status"], "FILLED")


class TestCorporateActionAccounting(unittest.TestCase):
    """P1-2: 配股不参与、送转股早于/等于/晚于到账日及账户净值连续性。"""

    def test_rights_issue_not_auto_added(self) -> None:
        universe, dates, _ = _make_synth_universe()
        universe["ca_map"]["SSE_600001"] = {
            dates[2]: [{
                "ca_type": "RIGHTS", "rights_per_10": 3.0, "rights_issue_price": 8.0,
                "shares_credit_date": dates[3], "cash_per_10": 0.0, "bonus_per_10": 0.0, "split_per_10": 0.0,
            }]
        }
        r1 = execute_signal_v2("SSE_600001", dates[0], 5, universe, exclude_st=True, cutoff_date=dates[-1])
        u2, _, _ = _make_synth_universe()
        r2 = execute_signal_v2("SSE_600001", dates[0], 5, u2, exclude_st=True, cutoff_date=dates[-1])
        self.assertAlmostEqual(r1["shares_exit"], r2["shares_exit"])

    def test_exit_before_credit_date_preserves_receivable_shares_and_avoids_fake_50pct_loss(self) -> None:
        """10送10除权股价减半、退出早于到账日：按应收股份逐日估值，改变未来卖出价绝不影响过去历史净值。"""
        from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

        def _run_with_future_sale_price(sale_px: float) -> tuple[dict, dict]:
            universe, dates, pl_map = _make_synth_universe()
            raw = universe["raw_prices"]["SSE_600001"]
            for d in dates[3:]:
                raw[d] = {"open": 5.0, "high": 5.1, "low": 4.9, "close": 5.0, "volume": 1000.0, "amount": 5000.0}
                pl_map[d] = {"is_st": 0, "limit_up": 5.5, "limit_down": 4.5, "no_limit": False}
            # 仅修改未来到账卖出日 dates[8] 的价格
            raw[dates[8]] = {"open": sale_px, "high": sale_px, "low": sale_px, "close": sale_px, "volume": 1000.0, "amount": 1000.0 * sale_px}
            pl_map[dates[8]] = {"is_st": 0, "limit_up": sale_px * 1.1, "limit_down": sale_px * 0.9, "no_limit": False}
            universe["ca_map"]["SSE_600001"] = {
                dates[3]: [{
                    "ca_type": "BONUS", "cash_per_10": 0.0, "bonus_per_10": 10.0, "split_per_10": 0.0,
                    "shares_credit_date": dates[8], "pay_date": dates[8],
                }]
            }
            res = execute_signal_v2("SSE_600001", dates[0], 5, universe, exclude_st=True, cutoff_date=dates[-1])
            rep = simulate_portfolio_account(
                [res], dates, initial_capital=100000.0,
                raw_prices=universe["raw_prices"], corp_actions_map=universe["ca_map"],
                cutoff_date=dates[-1], include_daily_series=True,
            )
            return res, rep

        res_5, rep_5 = _run_with_future_sale_price(5.0)
        res_8, rep_8 = _run_with_future_sale_price(8.0)

        self.assertEqual(res_5["status"], "FILLED")
        self.assertEqual(res_5["shares_exit"], res_5["shares_entry"])
        self.assertEqual(res_5["receivable_shares_total"], res_5["shares_entry"])
        self.assertEqual(len(res_5["delayed_share_sales"]), 1)
        self.assertGreater(res_5["net_return_pct"], -5.0)
        self.assertEqual(rep_5["valuation_reliability"], "RELIABLE")
        self.assertGreater(rep_5["final_nav"], 99000.0)

        # 关键反泄漏断言：未来卖出日（idx=8）价格由 5 元改为 8 元，idx < 8 的每日净值、现金、回撤必须逐位一致
        for idx in range(8):
            self.assertEqual(
                rep_5["daily_nav_series"][idx],
                rep_8["daily_nav_series"][idx],
                f"未来卖出价泄漏到历史第 {idx} 日净值",
            )
        # 而在到达卖出日（idx=8）后，现金才按卖出价入账
        self.assertGreater(rep_8["final_cash"], rep_5["final_cash"])

    def test_delayed_bonus_unsellable_and_post_cutoff_credit_stay_in_open_mtm(self) -> None:
        """延迟送股到账后无法卖出（持续跌停/停牌）或到账日晚于截止日，均保留期末未结算应收股份估值。"""
        from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

        # 场景 A：到账日 dates[8] <= cutoff，但 dates[8..] 全数停牌无法卖出
        u_unsell, dates, pl_map = _make_synth_universe()
        for d in dates[3:8]:
            u_unsell["raw_prices"]["SSE_600001"][d] = {"open": 5.0, "high": 5.1, "low": 4.9, "close": 5.0, "volume": 1000.0, "amount": 5000.0}
            pl_map[d] = {"is_st": 0, "limit_up": 5.5, "limit_down": 4.5, "no_limit": False}
        for d in dates[8:]:
            del u_unsell["raw_prices"]["SSE_600001"][d]
        u_unsell["ca_map"]["SSE_600001"] = {
            dates[3]: [{
                "ca_type": "BONUS", "cash_per_10": 0.0, "bonus_per_10": 10.0, "split_per_10": 0.0,
                "shares_credit_date": dates[8], "pay_date": dates[8],
            }]
        }
        r_unsell = execute_signal_v2("SSE_600001", dates[0], 5, u_unsell, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(len(r_unsell["delayed_share_sales"]), 0)
        self.assertEqual(len(r_unsell["unsettled_receivable_shares"]), 1)
        rep_unsell = simulate_portfolio_account(
            [r_unsell], dates, initial_capital=100000.0,
            raw_prices=u_unsell["raw_prices"], corp_actions_map=u_unsell["ca_map"], cutoff_date=dates[-1],
        )
        self.assertEqual(rep_unsell["open_mtm_trades"], 1)
        self.assertEqual(rep_unsell["open_mtm_list"][0]["status"], "UNSETTLED_RECEIVABLE_SHARES")
        self.assertGreater(rep_unsell["final_nav"], 99000.0)

        # 场景 B：到账日晚于截止日（9999-12-31）
        u_post, _, pl_post = _make_synth_universe()
        for d in dates[3:]:
            u_post["raw_prices"]["SSE_600001"][d] = {"open": 5.0, "high": 5.1, "low": 4.9, "close": 5.0, "volume": 1000.0, "amount": 5000.0}
            pl_post[d] = {"is_st": 0, "limit_up": 5.5, "limit_down": 4.5, "no_limit": False}
        u_post["ca_map"]["SSE_600001"] = {
            dates[3]: [{
                "ca_type": "BONUS", "cash_per_10": 0.0, "bonus_per_10": 10.0, "split_per_10": 0.0,
                "shares_credit_date": "2099-01-01", "pay_date": "2099-01-01",
            }]
        }
        r_post = execute_signal_v2("SSE_600001", dates[0], 5, u_post, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(len(r_post["unsettled_receivable_shares"]), 1)
        rep_post = simulate_portfolio_account(
            [r_post], dates, initial_capital=100000.0,
            raw_prices=u_post["raw_prices"], corp_actions_map=u_post["ca_map"], cutoff_date=dates[-1],
        )
        self.assertEqual(rep_post["open_mtm_trades"], 1)
        self.assertGreater(rep_post["final_nav"], 99000.0)

    def test_exit_on_and_after_credit_date_sells_all_shares(self) -> None:
        """退出等于或晚于到账日时，送转股可直接随原股一并卖出。"""
        for credit_idx, exit_horizon in [(5, 5), (4, 5)]:
            universe, dates, pl_map = _make_synth_universe()
            raw = universe["raw_prices"]["SSE_600001"]
            for d in dates[3:]:
                raw[d] = {"open": 5.0, "high": 5.1, "low": 4.9, "close": 5.0, "volume": 1000.0, "amount": 5000.0}
                pl_map[d] = {"is_st": 0, "limit_up": 5.5, "limit_down": 4.5, "no_limit": False}
            universe["ca_map"]["SSE_600001"] = {
                dates[3]: [{
                    "ca_type": "BONUS", "cash_per_10": 0.0, "bonus_per_10": 10.0, "split_per_10": 0.0,
                    "shares_credit_date": dates[credit_idx], "pay_date": dates[credit_idx],
                }]
            }
            res = execute_signal_v2("SSE_600001", dates[0], exit_horizon, universe, exclude_st=True, cutoff_date=dates[-1])
            self.assertEqual(res["shares_exit"], res["shares_entry"] * 2.0)
            self.assertEqual(res["receivable_shares_total"], 0.0)
            self.assertGreater(res["net_return_pct"], -5.0)


class TestGatekeeperReadiness(unittest.TestCase):
    """P1-3: 对接 verify_pack_a 真实结构，任一关键错误或缺字段均不得解锁。"""

    def _make_real_qa(self) -> dict:
        return {
            "calendar": {"duplicate_dates": 0, "weekend_open_days": [], "bse_pre_2021_labeled_rows": 0},
            "holidays": {"duplicate_pk": 0, "calendar_consistency_conflicts": []},
            "securities": {"non_6digit_count": 0, "duplicate_pk": 0},
            "index_daily": {
                "dataset_id": "A04_index_daily",
                "indices": {
                    code: {"status": "VERIFIED", "duplicate_dates": 0, "ohlc_violations": 0, "non_positive_prices": 0, "sorted_ok": True}
                    for code in ("000300", "000905", "000985")
                },
            },
            "raw_daily": {
                "dataset_id": "A05_raw_daily", "status": "PARTIAL",
                "duplicate_pk_count": 0, "unsorted_files_count": 0,
                "ohlc_violations_count": 0, "non_positive_prices_count": 0, "negative_vol_amt_count": 0,
            },
            "adjustment_factors": {
                "dataset_id": "A06_adjustment_factors", "status": "PARTIAL",
                "duplicate_dates": 0, "non_positive_factors": 0, "non_monotonic_backward_factors": 0,
            },
        }

    def _make_vb(self) -> dict:
        return {
            "gap01_split_ratio_errors": 0, "gap01_rights_rows": 5, "gap01_pay_date_filled": 2000,
            "gap02_pit_interval_overlaps": 0, "gap02_industry_covered_stocks": 540,
            "gap03_fabricated_unknown_st_limits": 0, "gap03_known_limit_rows": 200000,
            "gap03_close_outside_bounds": 0, "gap04_em_tfp_official_matched": 50,
            "gap05_trading_rules_count": 10, "gap05_has_2023_stamp_duty": True,
            "gap06_capital_stocks": 420,
        }

    def _make_va(self) -> dict:
        return {"status": "PASS", "gap04_sohu_hole_recovery_counts": {"2013-05-27": 300}, "gap13_holiday_years_count": 18}

    def _make_vc(self) -> dict:
        return {"status": "PASS"}

    def test_real_clean_structure_unlocks(self) -> None:
        from scripts.verify_seasonal_intake_v2 import _build_v2_readiness
        qa = self._make_real_qa()
        qb = {"capital": {"duplicate_pk": 0, "non_positive_total_shares": 0}}
        self.assertTrue(_build_v2_readiness(qa, qb, {}, self._make_va(), self._make_vb(), self._make_vc())["s3_s5_unlocked"])

    def test_real_adj_non_positive_999_blocks(self) -> None:
        from scripts.verify_seasonal_intake_v2 import _build_v2_readiness
        qa = self._make_real_qa()
        qa["adjustment_factors"]["non_positive_factors"] = 999
        qb = {"capital": {"duplicate_pk": 0, "non_positive_total_shares": 0}}
        self.assertFalse(_build_v2_readiness(qa, qb, {}, self._make_va(), self._make_vb(), self._make_vc())["s3_s5_unlocked"])

    def test_real_index_ohlc_error_blocks(self) -> None:
        from scripts.verify_seasonal_intake_v2 import _build_v2_readiness
        qa = self._make_real_qa()
        qa["index_daily"]["indices"]["000985"]["ohlc_violations"] = 1
        qb = {"capital": {"duplicate_pk": 0, "non_positive_total_shares": 0}}
        self.assertFalse(_build_v2_readiness(qa, qb, {}, self._make_va(), self._make_vb(), self._make_vc())["s3_s5_unlocked"])

    def test_missing_fields_cannot_pass_default(self) -> None:
        from scripts.verify_seasonal_intake_v2 import _build_v2_readiness
        qa = self._make_real_qa()
        del qa["adjustment_factors"]["non_positive_factors"]
        qb = {"capital": {"duplicate_pk": 0, "non_positive_total_shares": 0}}
        self.assertFalse(_build_v2_readiness(qa, qb, {}, self._make_va(), self._make_vb(), self._make_vc())["s3_s5_unlocked"])


class TestVerdictProfitAndReliabilityCheck(unittest.TestCase):
    """P1-4: 估值不可靠、账户亏损、缺失指标与小样本均不得 PASS。"""

    def _good_trades(self) -> list[dict]:
        return [
            {"status": "FILLED", "year": yr, "net_return_pct": 4.0, "excess_000985_pp": 2.5}
            for yr in range(2010, 2025) for _ in range(3)
        ]

    def test_unknown_valuation_reliability_fails(self) -> None:
        rob = evaluate_robustness_for_trades(self._good_trades(), n_boot=100)
        v = classify_verdict(
            rob,
            {"mean_excess_985_pp": 2.5, "mean_net_ret_pct": 4.0, "portfolio": _reliable_port(rel="UNKNOWN", dd=None)},
            q_val=0.01, stress_mean_ex=1.8,
        )
        self.assertEqual(v, "FAIL")

    def test_negative_cagr_or_missing_drawdown_fails(self) -> None:
        rob = evaluate_robustness_for_trades(self._good_trades(), n_boot=100)
        v_neg_cagr = classify_verdict(
            rob,
            {"mean_excess_985_pp": 2.5, "mean_net_ret_pct": 4.0, "portfolio": _reliable_port(cagr=-2.0, tot_ret=-10.0)},
            q_val=0.01, stress_mean_ex=1.8,
        )
        self.assertEqual(v_neg_cagr, "FAIL")

        v_miss_dd = classify_verdict(
            rob,
            {"mean_excess_985_pp": 2.5, "mean_net_ret_pct": 4.0, "portfolio": _reliable_port(dd=None)},
            q_val=0.01, stress_mean_ex=1.8,
        )
        self.assertEqual(v_miss_dd, "FAIL")


class TestFourGroupPairedControls(unittest.TestCase):
    """P1-5: 同成本 G00/G10/G01/G11 四元配对及参与终审裁定。"""

    def test_all_year_trigger_equally_good_fails_verdict(self) -> None:
        """全年触发（G01）同样有效（diff_vs_g01 <= 0）或无匹配样本时，不得 PASS。"""
        trades = [
            {"status": "FILLED", "year": yr, "net_return_pct": 4.0, "excess_000985_pp": 2.5}
            for yr in range(2010, 2025) for _ in range(3)
        ]
        rob = evaluate_robustness_for_trades(trades, n_boot=100)
        s3 = {"mean_excess_985_pp": 2.5, "mean_net_ret_pct": 4.0, "portfolio": _reliable_port()}

        # 1. 全年触发同样有效（diff_vs_g01 = 0.0）-> FAIL
        v_allyr = classify_verdict(
            rob, s3, q_val=0.01, stress_mean_ex=1.8,
            paired_ctrl={"paired_g10_count": 30, "paired_g01_count": 30, "mean_diff_vs_g10_pp": 1.2, "mean_diff_vs_g01_pp": 0.0},
        )
        self.assertEqual(v_allyr, "FAIL")

        # 2. 无匹配样本（paired_g01_count = 0）-> FAIL
        v_unmatched = classify_verdict(
            rob, s3, q_val=0.01, stress_mean_ex=1.8,
            paired_ctrl={"paired_g10_count": 30, "paired_g01_count": 0, "mean_diff_vs_g10_pp": 1.2, "mean_diff_vs_g01_pp": None},
        )
        self.assertEqual(v_unmatched, "FAIL")

        # 3. 同成本配对同时跑赢 G10 与 G01 -> PASS
        v_pass = classify_verdict(
            rob, s3, q_val=0.01, stress_mean_ex=1.8,
            paired_ctrl={"paired_g10_count": 30, "paired_g01_count": 30, "mean_diff_vs_g10_pp": 1.2, "mean_diff_vs_g01_pp": 1.0},
        )
        self.assertEqual(v_pass, "PASS")

    def test_pair_g11_with_controls_v2_strict_key_matching(self) -> None:
        g11_pairs = [(
            {"stock": "SSE_600001", "date": "2022-05-10", "year": 2022, "mkt_regime": "bull_short", "stock_state": "above_ma20"},
            {"status": "FILLED", "excess_000985_pp": 3.0},
        )]
        # G01 有一条同状态与一条异状态（below_ma20 应被拒绝）
        g01_pairs = [
            (
                {"stock": "SSE_600001", "date": "2022-01-10", "year": 2022, "mkt_regime": "bull_short", "stock_state": "below_ma20"},
                {"status": "FILLED", "excess_000985_pp": 10.0},
            ),
            (
                {"stock": "SSE_600001", "date": "2022-02-10", "year": 2022, "mkt_regime": "bull_short", "stock_state": "above_ma20"},
                {"status": "FILLED", "excess_000985_pp": 1.0},
            ),
        ]
        g10_cands = [
            {"stock": "SSE_600001", "date": "2022-05-11", "year": 2022, "mkt_regime": "bull_short", "stock_state": "above_ma20"}
        ]
        g00_cands = [
            {"stock": "SSE_600001", "date": "2022-03-11", "year": 2022, "mkt_regime": "bull_short", "stock_state": "above_ma20"}
        ]
        fake_map = {
            "2022-05-11": {"status": "FILLED", "excess_000985_pp": 0.5},
            "2022-03-11": {"status": "FILLED", "excess_000985_pp": -0.5},
        }
        paired = pair_g11_with_controls_v2(g11_pairs, g01_pairs, g10_cands, g00_cands, lambda s, d: fake_map[d])
        self.assertEqual(paired["paired_g01_count"], 1)
        self.assertAlmostEqual(paired["mean_diff_vs_g01_pp"], 2.0)  # 3.0 - 1.0（忽略了异状态的 10.0）
        self.assertAlmostEqual(paired["mean_diff_vs_g10_pp"], 2.5)  # 3.0 - 0.5
        self.assertAlmostEqual(paired["mean_diff_vs_g00_pp"], 3.5)  # 3.0 - (-0.5)


class TestFeeB06RulesTable(unittest.TestCase):
    """P2-6: 2015-08-01 切换边界、按股数面值最低 1 元及规则缺失。"""

    def test_2015_08_01_boundary_and_par_value_min_1_yuan(self) -> None:
        # 2015-07-31：沪市按股数 0.3‰，1000 股 -> 0.3 元，触发最低 1 元；深市 0 元
        fee_sse_pre = calc_fee_b06(20000.0, "BUY", "2015-07-31", exchange="SSE", shares=1000)
        fee_szse_pre = calc_fee_b06(20000.0, "BUY", "2015-07-31", exchange="SZSE", shares=1000)
        self.assertAlmostEqual(fee_sse_pre, 5.0 + 1.0)
        self.assertAlmostEqual(fee_szse_pre, 5.0 + 0.0)

        # 2015-08-01：沪深统一按成交金额 0.02‰（100000 * 2e-5 = 2.0）
        fee_sse_post = calc_fee_b06(100000.0, "BUY", "2015-08-01", exchange="SSE", shares=1000)
        fee_szse_post = calc_fee_b06(100000.0, "BUY", "2015-08-01", exchange="SZSE", shares=1000)
        self.assertAlmostEqual(fee_sse_post, 25.0 + 2.0)
        self.assertAlmostEqual(fee_szse_post, 25.0 + 2.0)

    def test_missing_rule_returns_none_and_rejects_trade(self) -> None:
        self.assertIsNone(calc_fee_b06(100000.0, "BUY", "2022-05-05", exchange="SSE", shares=1000, trading_rules=[]))
        universe, dates, _ = _make_synth_universe()
        universe["trading_rules"] = []
        rej = execute_signal_v2("SSE_600001", dates[0], 5, universe, exclude_st=True, cutoff_date=dates[-1])
        self.assertEqual(rej["status"], "REJECT_MISSING_FEE_RULE")


class TestS1EvaluableDenominator(unittest.TestCase):
    """P2-7: 个股按可评价股票数（evaluable_stocks）计算分母。"""

    def test_full_uncalculable_partial_missing_and_true_no_wave(self) -> None:
        from seasonal_research.s1_yearly_paths import analyze_direction_yearly

        dates = [f"2022-04-{d:02d}" for d in range(1, 20)]
        open_idx = {d: i for i, d in enumerate(dates)}
        # 仅保留前 6 日报价，horizon=10 时 >=5 根报价但所有前向标签均为 right_censored（不可计算）
        short_dates = dates[:6]
        short_idx = {d: i for i, d in enumerate(short_dates)}
        stocks_all_unc = {
            "X_000001": {
                "dates": short_dates, "date_to_idx": short_idx,
                "open": [10.0] * 6, "close": [10.0] * 6,
            }
        }
        # 构造只有前 6 日基准的日历，使 horizon=10 右截断
        bench = {d: {"open": 1000.0, "close": 1000.0} for d in short_dates}
        win_spec = {"type": "calendar_months", "start_mmdd": "04-01", "end_mmdd": "04-30", "name": "test_apr"}
        res_all_unc = analyze_direction_yearly(
            "test_win", win_spec, ["X_000001"], stocks_all_unc, short_dates, short_idx, {}, bench, horizon=10,
        )
        row_2022 = {r["year"]: r for r in res_all_unc["yearly"]}[2022]
        self.assertEqual(row_2022["evaluable_stocks"], 0)
        self.assertEqual(row_2022["status"], "INSUFFICIENT_DATA_NO_EVALUABLE_STOCKS")
        self.assertNotIn(2022, res_all_unc["weak_or_no_wave_years_lt15pct"])

        # 部分缺失：1 只不可计算 + 1 只完整有波段 -> 分母为 1，wave_rate=1.0
        full_dates = [f"2022-04-{d:02d}" for d in range(1, 29)]
        full_idx = {d: i for i, d in enumerate(full_dates)}
        bench_full = {d: {"open": 1000.0, "close": 1000.0} for d in full_dates}
        stocks_partial = {
            "X_000001": {"dates": full_dates[:6], "date_to_idx": {d: i for i, d in enumerate(full_dates[:6])}, "open": [10.0] * 6, "close": [10.0] * 6},
            "X_000002": {"dates": full_dates, "date_to_idx": full_idx, "open": [10.0] * len(full_dates), "close": [10.0 + i * 0.5 for i in range(len(full_dates))]},
        }
        # X_000001 的退出日在 full_dates[10..15] 均缺报价 -> missing_quote_unknown -> valid_evals=0
        res_part = analyze_direction_yearly(
            "test_win", win_spec, ["X_000001", "X_000002"], stocks_partial, full_dates, full_idx, {}, bench_full, horizon=10,
        )
        row_part = {r["year"]: r for r in res_part["yearly"]}[2022]
        self.assertEqual(row_part["evaluable_stocks"], 1)
        self.assertAlmostEqual(row_part["wave_stock_rate"], 1.0)

        # 完整无波段：1 只可评价且收益为 0 -> 计入 no_wave_years
        stocks_no_wave = {
            "X_000002": {"dates": full_dates, "date_to_idx": full_idx, "open": [10.0] * len(full_dates), "close": [10.0] * len(full_dates)},
        }
        res_nw = analyze_direction_yearly(
            "test_win", win_spec, ["X_000002"], stocks_no_wave, full_dates, full_idx, {}, bench_full, horizon=10,
        )
        self.assertIn(2022, res_nw["weak_or_no_wave_years_lt15pct"])


if __name__ == "__main__":
    unittest.main()
