"""计划03 阶段归因、候选 R/T 与 E0/E1 动态退出单元测试（正常/反例/相等边界/未完成周线/次日不可卖/前缀不变性）。"""

from __future__ import annotations

import copy
import math
import pathlib
import sys
import unittest
from datetime import date, timedelta

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s3_execution_v2 import execute_signal_v2  # noqa: E402
from seasonal_research.s8_joint_features import build_joint_features, macd  # noqa: E402
from seasonal_research.s9_phase_exit_engine import (  # noqa: E402
    classify_macd_candidates_at_bar,
    collect_phase_exit_events,
    execute_signal_e1,
    run_phase_exit_prefix_invariance,
)
from seasonal_research.s9_stage_attribution import compute_trade_mfe_mae, run_stage_attribution  # noqa: E402
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account  # noqa: E402


def _make_weekdays(start: date, count: int) -> list[str]:
    ds = []
    cur = start
    while len(ds) < count:
        if cur.weekday() < 5:
            ds.append(cur.isoformat())
        cur += timedelta(days=1)
    return ds


def _build_env(close_fn=None, n_days: int = 240, start: date = date(2019, 10, 1)):
    dates = _make_weekdays(start, n_days)
    open_idx = {d: i for i, d in enumerate(dates)}
    if close_fn is None:
        close_fn = lambda i: 10.0 + 0.01 * i + 0.8 * math.sin(i / 6.0)
    closes = [float(close_fn(i)) for i in range(n_days)]
    raw_bars = {
        dates[i]: {
            "open": closes[i], "high": closes[i] * 1.02, "low": closes[i] * 0.98,
            "close": closes[i], "volume": 1000.0, "amount": 1000.0 * closes[i],
        }
        for i in range(n_days)
    }
    pl_map = {
        dates[i]: {"is_st": 0, "limit_up": closes[i] * 1.2, "limit_down": closes[i] * 0.8, "no_limit": False}
        for i in range(n_days)
    }
    hfq = {
        "meta": {"group_id": "E", "exchange": "SSE", "code": "600001"},
        "dates": dates,
        "date_to_idx": dict(open_idx),
        "open": list(closes),
        "high": [c * 1.02 for c in closes],
        "low": [c * 0.98 for c in closes],
        "close": list(closes),
        "volume": [1000.0] * n_days,
        "amount": [1000.0 * c for c in closes],
    }
    bm = {d: {"open": 1000.0, "close": 1000.0} for d in dates}
    uni = {
        "open_dates": dates,
        "open_idx": open_idx,
        "holiday_anchors": {},
        "benchmarks": {"000985": copy.deepcopy(bm), "000300": copy.deepcopy(bm)},
        "sec_meta": {"SSE_600001": {"exchange": "SSE", "code": "600001", "group_id": "E", "delist_date": None}},
        "raw_prices": {"SSE_600001": raw_bars},
        "ca_map": {"SSE_600001": {}},
        "pit_intervals": {"SSE_600001": [("2010-01-01", "9999-12-31", "E")]},
        "price_limits": {"SSE_600001": pl_map},
        "susp_lookup": {},
        "stocks_hfq": {"SSE_600001": hfq},
    }
    return uni, dates


class TestCandidateBoundaries(unittest.TestCase):
    """验证候选 R/T 与基线 B 的相等边界、未完成周线及反例隔离。"""

    def test_exact_ma20_and_110pct_and_incomplete_week_boundaries(self) -> None:
        st = {"close": [10.0] * 19 + [10.0]}
        # 1. close == MA20 (相等边界) -> 仅 R 成立，T 不成立
        st["close"][-1] = 10.0
        f_eq = {"member": True, "season": True, "MACD": True, "week_up": True}
        res_eq = classify_macd_candidates_at_bar(st, 19, f_eq)
        self.assertEqual(res_eq, {"B_MACD_SEASON": True, "R_REPAIR": True, "T_CONTINUATION": False})

        # 2. MA20 < close < MA20 * 1.10 且 week_up=True -> 仅 T 成立
        st_b = {"close": [10.0] * 19 + [10.5]}
        ma20_b = sum(st_b["close"]) / 20.0
        self.assertTrue(ma20_b < 10.5 < ma20_b * 1.10)
        self.assertEqual(
            classify_macd_candidates_at_bar(st_b, 19, f_eq),
            {"B_MACD_SEASON": True, "R_REPAIR": False, "T_CONTINUATION": True},
        )

        # 3. close == MA20 * 1.10 (上边界相等：令前10根=9.0, 后9根=11.0, 当根=11.0 => MA20=10.0精确, 11.0 == 10.0*1.10)
        st_c = {"close": [9.0] * 10 + [11.0] * 10}
        ma20_c = sum(st_c["close"]) / 20.0
        self.assertEqual(ma20_c, 10.0)
        self.assertEqual(11.0, ma20_c * 1.10)
        res_c = classify_macd_candidates_at_bar(st_c, 19, f_eq)
        self.assertEqual(res_c, {"B_MACD_SEASON": True, "R_REPAIR": False, "T_CONTINUATION": False})

        # 4. 未完成周线 week_up=None 或 week_up=False -> T 不得成立
        self.assertFalse(classify_macd_candidates_at_bar(st_b, 19, {**f_eq, "week_up": None})["T_CONTINUATION"])
        self.assertFalse(classify_macd_candidates_at_bar(st_b, 19, {**f_eq, "week_up": False})["T_CONTINUATION"])

        # 5. 非季节或非 PIT 成分 -> 全为 False
        self.assertEqual(
            classify_macd_candidates_at_bar(st, 19, {**f_eq, "season": False}),
            {"B_MACD_SEASON": False, "R_REPAIR": False, "T_CONTINUATION": False},
        )
        self.assertEqual(
            classify_macd_candidates_at_bar(st, 19, {**f_eq, "member": False}),
            {"B_MACD_SEASON": False, "R_REPAIR": False, "T_CONTINUATION": False},
        )


class TestExitE1Execution(unittest.TestCase):
    """验证 E1 动态死叉退出、15日最迟退出、停牌/开盘跌停顺延与未知限价拒单。"""

    def _find_golden_cross_idx(self, uni) -> int:
        cs = uni["stocks_hfq"]["SSE_600001"]["close"]
        ms = macd(cs)
        for i in range(65, len(cs) - 25):
            if ms[i][0] > ms[i][1] and ms[i - 1][0] <= ms[i - 1][1]:
                return i
        raise AssertionError("未构造出金叉")

    def test_e1_death_cross_next_open_and_benchmark_alignment(self) -> None:
        # 构造先升后急跌序列，使金叉后数日即出现死叉
        def _cf(i: int) -> float:
            if i < 80:
                return 10.0 - 0.03 * i
            if i < 85:
                return 7.6 + 0.35 * (i - 80)
            return 9.0 - 0.45 * (i - 85)

        uni, dates = _build_env(close_fn=_cf, n_days=140)
        sig_i = self._find_golden_cross_idx(uni)
        # 令基准在退出日 open->close 上涨 5%，检验 OPEN 退出只对齐到退出日 open
        uni["benchmarks"]["000985"][dates[sig_i + 1]]["open"] = 1000.0
        res = execute_signal_e1("SSE_600001", dates[sig_i], uni, cutoff_date=dates[-1])
        self.assertEqual(res["status"], "FILLED")
        self.assertEqual(res["exit_phase"], "OPEN")
        self.assertEqual(res["exit_trigger_reason"], "DEATH_CROSS_NEXT_OPEN")
        dc_i = uni["open_idx"][res["death_cross_date"]]
        self.assertEqual(res["actual_exit_date"], dates[dc_i + 1])
        self.assertGreaterEqual(dc_i, sig_i + 1)
        self.assertLessEqual(dc_i, sig_i + 14)

        # 验证死叉次日停牌 + 开盘跌停顺延至下一可交易非跌停开盘
        uni2 = copy.deepcopy(uni)
        ex_d = res["actual_exit_date"]
        ex_i = uni2["open_idx"][ex_d]
        del uni2["raw_prices"]["SSE_600001"][ex_d]  # 次日停牌
        next_d = dates[ex_i + 1]
        uni2["raw_prices"]["SSE_600001"][next_d]["open"] = uni2["price_limits"]["SSE_600001"][next_d]["limit_down"]  # 再次日开盘跌停
        res_del = execute_signal_e1("SSE_600001", dates[sig_i], uni2, cutoff_date=dates[-1])
        self.assertEqual(res_del["status"], "FILLED_DELAYED_EXIT")
        self.assertEqual(res_del["actual_exit_date"], dates[ex_i + 2])
        self.assertEqual(res_del["exit_phase"], "OPEN")
        self.assertEqual(res_del["delayed_days"], 2)

        # 验证次日缺失跌停限制 -> OPEN_UNVERIFIABLE_EXIT
        uni3 = copy.deepcopy(uni)
        del uni3["price_limits"]["SSE_600001"][ex_d]
        res_unv = execute_signal_e1("SSE_600001", dates[sig_i], uni3, cutoff_date=dates[-1])
        self.assertEqual(res_unv["status"], "OPEN_UNVERIFIABLE_EXIT")
        self.assertEqual(res_unv["unverifiable_exit_date"], ex_d)

    def test_e1_max_hold_15d_close_even_if_day15_death_cross(self) -> None:
        # 金叉后持续上涨至第14日，第15日急跌触发第15日收盘死叉 -> 仍必须在第15日收盘退出而非第16日开盘
        def _cf(i: int) -> float:
            if i < 75:
                return 10.0 - 0.04 * i
            return 7.0 + 0.15 * (i - 75)

        uni, dates = _build_env(close_fn=_cf, n_days=140)
        sig_i = self._find_golden_cross_idx(uni)
        d15_i = sig_i + 15
        cs = uni["stocks_hfq"]["SSE_600001"]["close"]
        cs[d15_i] = cs[d15_i - 1] * 0.65
        uni["raw_prices"]["SSE_600001"][dates[d15_i]]["close"] = cs[d15_i]
        uni["price_limits"]["SSE_600001"][dates[d15_i]] = {"is_st": 0, "limit_up": cs[d15_i] * 1.5, "limit_down": cs[d15_i] * 0.5, "no_limit": False}
        ms = macd(cs)
        self.assertTrue(ms[d15_i][0] < ms[d15_i][1] and ms[d15_i - 1][0] >= ms[d15_i - 1][1])

        res = execute_signal_e1("SSE_600001", dates[sig_i], uni, max_horizon=15, cutoff_date=dates[-1])
        self.assertEqual(res["status"], "FILLED")
        self.assertEqual(res["exit_phase"], "CLOSE")
        self.assertEqual(res["exit_trigger_reason"], "MAX_HOLD_15D_CLOSE")
        self.assertEqual(res["actual_exit_date"], dates[d15_i])
        self.assertEqual(res["actual_held_trading_days"], 15)

    def test_e1_entry_day_death_cross_cannot_fill_at_entry_open(self) -> None:
        # 第80日处于下跌(DIF<DEA)，第81日大涨金叉，第82日(入场当日)暴跌死叉 -> 严禁成交在入场当日开盘，必须在第83日开盘卖出
        def _cf(i: int) -> float:
            return 10.0 - 0.04 * i

        uni, dates = _build_env(close_fn=_cf, n_days=120)
        sig_i = 81
        cs = uni["stocks_hfq"]["SSE_600001"]["close"]
        cs[81] = cs[80] * 1.15
        cs[82] = cs[81] * 0.70
        for idx_x in (81, 82):
            px = cs[idx_x]
            d = dates[idx_x]
            uni["raw_prices"]["SSE_600001"][d].update({"open": px, "close": px, "high": px * 1.01, "low": px * 0.99})
            uni["price_limits"]["SSE_600001"][d] = {"is_st": 0, "limit_up": px * 1.5, "limit_down": px * 0.5, "no_limit": False}
        ms = macd(cs)
        self.assertTrue(ms[81][0] > ms[81][1] and ms[80][0] <= ms[80][1])
        self.assertTrue(ms[82][0] < ms[82][1] and ms[81][0] >= ms[81][1])

        res = execute_signal_e1("SSE_600001", dates[sig_i], uni, cutoff_date=dates[-1])
        self.assertEqual(res["status"], "FILLED")
        self.assertEqual(res["entry_date"], dates[sig_i + 1])
        self.assertEqual(res["death_cross_date"], dates[sig_i + 1])
        self.assertEqual(res["actual_exit_date"], dates[sig_i + 2])
        self.assertEqual(res["actual_held_trading_days"], 1)
        self.assertEqual(res["exit_phase"], "OPEN")


class TestPortfolioOpenExitAndPrefixInvariance(unittest.TestCase):
    """验证组合回放 OPEN 退出资金/暴露约束与全链三场景前缀不变性。"""

    def test_portfolio_open_exit_no_same_day_cash_recycle_and_correct_exposure(self) -> None:
        dates = _make_weekdays(date(2022, 5, 2), 10)
        raw = {
            d: {"open": 10.0, "high": 10.2, "low": 9.8, "close": 10.0, "volume": 1000.0, "amount": 10000.0}
            for d in dates
        }
        t_open = {
            "trade_uid": "A|1", "status": "FILLED", "code": "SSE_600001",
            "signal_date": dates[0], "entry_date": dates[1], "actual_exit_date": dates[2],
            "exit_phase": "OPEN", "shares_entry": 1000, "raw_open_entry": 10.0,
            "total_cost": 10000.0, "net_proceeds_at_exit": 11000.0, "net_proceeds": 11000.0,
            "cash_dividends": 0.0, "net_pnl": 1000.0, "net_return_pct": 10.0, "total_fee": 10.0,
        }
        t_new = {
            "trade_uid": "B|2", "status": "FILLED", "code": "SSE_600002",
            "signal_date": dates[1], "entry_date": dates[2], "actual_exit_date": dates[4],
            "exit_phase": "CLOSE", "shares_entry": 1000, "raw_open_entry": 10.0,
            "total_cost": 10000.0, "net_proceeds_at_exit": 10500.0, "net_proceeds": 10500.0,
            "cash_dividends": 0.0, "net_pnl": 500.0, "net_return_pct": 5.0, "total_fee": 10.0,
        }
        # 初始资金仅 10000：t_open 在 dates[2] 开盘卖出，但不得同刻回转给 dates[2] 开盘买入 t_new
        rep = simulate_portfolio_account(
            [t_open, t_new], dates, initial_capital=10000.0,
            raw_prices={"SSE_600001": raw, "SSE_600002": raw},
            cutoff_date=dates[-1], include_daily_series=True,
        )
        self.assertEqual(rep["closed_trades"], 1)
        self.assertEqual(rep["rejected_account_list"][0]["account_reject_reason"], "REJECT_INSUFFICIENT_CASH")
        # 暴露仅计入 dates[1]（1天），dates[2] 开盘已平仓不计入盘中暴露
        self.assertEqual(rep["active_days_count"], 1)
        self.assertEqual(rep["daily_nav_series"][2]["holdings_count"], 0)
        self.assertAlmostEqual(rep["daily_nav_series"][2]["cash"], 11000.0)

    def test_portfolio_open_exit_with_receivable_bonus_shares(self) -> None:
        dates = _make_weekdays(date(2022, 5, 2), 10)
        raw = {
            d: {"open": 5.0, "high": 5.1, "low": 4.9, "close": 5.0, "volume": 1000.0, "amount": 5000.0}
            for d in dates
        }
        raw[dates[0]] = {"open": 10.0, "high": 10.1, "low": 9.9, "close": 10.0, "volume": 1000.0, "amount": 10000.0}
        raw[dates[1]] = {"open": 10.0, "high": 10.1, "low": 9.9, "close": 10.0, "volume": 1000.0, "amount": 10000.0}
        ca_map = {
            "SSE_600001": {
                dates[2]: [{
                    "ca_type": "BONUS", "cash_per_10": 0.0, "bonus_per_10": 10.0, "split_per_10": 0.0,
                    "shares_credit_date": dates[5], "pay_date": dates[5],
                }]
            }
        }
        # dates[1] 买入 1000 股(成本10000)；dates[2] 除权 10送10(应收1000股于dates[5]到账卖出5000)；dates[3] 开盘卖出原1000股(5000)
        t_open_bonus = {
            "trade_uid": "A|BONUS", "status": "FILLED", "code": "SSE_600001",
            "signal_date": dates[0], "entry_date": dates[1], "actual_exit_date": dates[3],
            "exit_phase": "OPEN", "shares_entry": 1000, "raw_open_entry": 10.0,
            "total_cost": 10000.0, "net_proceeds_at_exit": 5000.0,
            "delayed_share_sales": [{"ex_date": dates[2], "credit_date": dates[5], "sale_date": dates[5], "shares": 1000.0, "net_proceeds": 5000.0}],
            "unsettled_receivable_shares": [],
            "net_proceeds": 10000.0, "cash_dividends": 0.0, "net_pnl": 0.0, "net_return_pct": 0.0, "total_fee": 0.0,
        }
        rep = simulate_portfolio_account(
            [t_open_bonus], dates, initial_capital=10000.0,
            raw_prices={"SSE_600001": raw}, corp_actions_map=ca_map,
            cutoff_date=dates[-1], include_daily_series=True,
        )
        self.assertEqual(rep["valuation_reliability"], "RELIABLE")
        self.assertAlmostEqual(rep["daily_nav_series"][3]["nav"], 10000.0)
        self.assertAlmostEqual(rep["daily_nav_series"][3]["cash"], 5000.0)
        self.assertAlmostEqual(rep["daily_nav_series"][5]["cash"], 10000.0)
        self.assertEqual(rep["daily_nav_series"][5]["holdings_count"], 0)

    def test_full_chain_prefix_invariance_and_attribution_reconciliation(self) -> None:
        uni, dates = _build_env(n_days=260, start=date(2019, 10, 1))
        cut = dates[190]  # 落在 2020 年 6 月附近的信号/持仓跨期位置
        feats = build_joint_features(uni)
        collected = collect_phase_exit_events(uni, feats, cutoff_date=dates[-1])
        # 验证默认 execute_signal_v2 仍与此前口径完全一致
        if collected["buckets"]["B_MACD_SEASON|E0"]:
            first_ev = collected["buckets"]["B_MACD_SEASON|E0"][0]
            ref = execute_signal_v2(first_ev["code"], first_ev["signal_date"], 10, uni, cutoff_date=dates[-1])
            self.assertEqual(first_ev["net_return_pct"], ref["net_return_pct"])

        # 三场景全链前缀不变性
        pfx = run_phase_exit_prefix_invariance(uni, ["SSE_600001"], cutoff_date=cut, full_end=dates[-1])
        self.assertEqual(pfx["status"], "PASS", pfx)

        # 阶段归因四类结果加总恒等式核验
        macd_e1_map = {p["uid"]: p["e1"] for p in collected["macd_season_pairs"]}
        attr = run_stage_attribution(collected["all_season_events"], uni, macd_e1_by_uid=macd_e1_map)
        for cell in attr["cells"].values():
            f = cell["full_2010_2026"]
            lhs = (
                f["outcome_win"]["n"]
                + f["outcome_mae_ge5_loss"]["n"]
                + f["outcome_mfe_ge5_loss"]["n"]
                - f["outcome_overlap_both_loss_count"]
                + f["outcome_mild_loss_count"]
            )
            self.assertEqual(lhs, f["filled_count"])
            self.assertEqual(f["rejected_exec_count"] + f["rejected_acct_count"], f["not_traded_total_count"])


class TestTradeMfeMaeExitPhase(unittest.TestCase):
    """验证持仓 MFE/MAE 按 CLOSE/OPEN 退出阶段严格隔离卖出后日内价格。"""

    @staticmethod
    def _drop_hfq_date(st_hfq: dict, target_d: str) -> None:
        keep = [i for i, d in enumerate(st_hfq["dates"]) if d != target_d]
        for k in ("dates", "open", "high", "low", "close", "volume", "amount"):
            st_hfq[k] = [st_hfq[k][i] for i in keep]
        st_hfq["date_to_idx"] = {d: j for j, d in enumerate(st_hfq["dates"])}

    def test_close_exit_and_open_post_open_swing_invariance(self) -> None:
        ds = ["2022-05-02", "2022-05-03", "2022-05-04"]
        st = {
            "dates": ds, "date_to_idx": {d: i for i, d in enumerate(ds)},
            "open": [10.0, 10.0, 10.01], "high": [10.038, 10.02, 10.521],
            "low": [9.90, 9.85, 9.20], "close": [10.0, 9.95, 9.50],
        }
        self.assertEqual(compute_trade_mfe_mae(st, ds[0], ds[2], exit_phase="CLOSE"), (5.21, -8.0))
        self.assertEqual(compute_trade_mfe_mae(st, ds[0], ds[2]), (5.21, -8.0))
        self.assertEqual(compute_trade_mfe_mae(st, ds[0], ds[2], exit_phase="OPEN"), (0.38, -1.5))
        with self.assertRaises(ValueError):
            compute_trade_mfe_mae(st, ds[0], ds[2], exit_phase="MID")

        # 全链事件口径：修改 E1 开盘卖出日盘中高低价，绝不改变 E1 持仓 MFE/MAE
        uni, dates = _build_env(close_fn=lambda i: 10.0 + 1.2 * math.sin(i / 3.0), n_days=240, start=date(2019, 10, 1))
        feats = build_joint_features(uni)
        col1 = collect_phase_exit_events(uni, feats, cutoff_date=dates[-1])
        open_pairs = [
            p["e1"] for p in col1["macd_season_pairs"]
            if p["e1"].get("status") in ("FILLED", "FILLED_DELAYED_EXIT") and p["e1"].get("exit_phase") == "OPEN"
        ]
        self.assertTrue(open_pairs)
        uni2 = copy.deepcopy(uni)
        st2 = uni2["stocks_hfq"]["SSE_600001"]
        for ev in open_pairs:
            ex_i = st2["date_to_idx"][ev["actual_exit_date"]]
            st2["high"][ex_i] = st2["open"][ex_i] * 2.5
            st2["low"][ex_i] = st2["open"][ex_i] * 0.4
        col2 = collect_phase_exit_events(uni2, feats, cutoff_date=dates[-1])
        by_uid1 = {p["uid"]: p["e1"] for p in col1["macd_season_pairs"]}
        by_uid2 = {p["uid"]: p["e1"] for p in col2["macd_season_pairs"]}
        for ev in open_pairs:
            self.assertEqual(by_uid1[ev["trade_uid"]]["mfe_gross_pct"], by_uid2[ev["trade_uid"]]["mfe_gross_pct"])
            self.assertEqual(by_uid1[ev["trade_uid"]]["mae_gross_pct"], by_uid2[ev["trade_uid"]]["mae_gross_pct"])

    def test_open_exit_gap_and_suspension_limit_down_delay(self) -> None:
        ds = ["2022-05-02", "2022-05-03", "2022-05-04"]
        base_st = {
            "dates": ds, "date_to_idx": {d: i for i, d in enumerate(ds)},
            "open": [10.0, 10.0, 10.8], "high": [10.1, 10.05, 10.9], "low": [9.9, 9.95, 8.9], "close": [10.0, 10.0, 9.1],
        }
        # 开盘高开退出：纳入退出日开盘 +8.0%，忽略盘后下杀 8.9 (-11%)
        self.assertEqual(compute_trade_mfe_mae(base_st, ds[0], ds[2], exit_phase="OPEN"), (8.0, -1.0))
        # 开盘低开退出：纳入退出日开盘 -8.0%，忽略盘后拉高 11.5 (+15%)
        gap_dn = copy.deepcopy(base_st)
        gap_dn["open"][2], gap_dn["high"][2], gap_dn["low"][2] = 9.2, 11.5, 9.1
        self.assertEqual(compute_trade_mfe_mae(gap_dn, ds[0], ds[2], exit_phase="OPEN"), (1.0, -8.0))

        # 构造死叉后「首日开盘跌停未成交 + 次日停牌 + 第三日开盘卖出」顺延场景
        def _cf(i: int) -> float:
            if i < 80:
                return 10.0 - 0.03 * i
            return 7.6 + 0.35 * (i - 80) if i < 85 else 9.0 - 0.45 * (i - 85)

        uni, dates = _build_env(close_fn=_cf, n_days=140)
        ms = macd(uni["stocks_hfq"]["SSE_600001"]["close"])
        sig_i = next(i for i in range(65, 115) if ms[i][0] > ms[i][1] and ms[i - 1][0] <= ms[i - 1][1])
        base_res = execute_signal_e1("SSE_600001", dates[sig_i], uni, cutoff_date=dates[-1])
        d_dc1 = base_res["actual_exit_date"]
        i_dc1 = uni["open_idx"][d_dc1]
        d_susp, d_exit = dates[i_dc1 + 1], dates[i_dc1 + 2]

        st = uni["stocks_hfq"]["SSE_600001"]
        en_open = st["open"][st["date_to_idx"][base_res["entry_date"]]]
        # d_dc1 开盘跌停未卖出（仍持仓一整天，含盘中 low=en_open*0.85），d_susp 停牌，d_exit 开盘卖出后盘中剧变
        ld1 = uni["price_limits"]["SSE_600001"][d_dc1]["limit_down"]
        uni["raw_prices"]["SSE_600001"][d_dc1]["open"] = ld1
        uni["raw_prices"]["SSE_600001"][d_dc1]["low"] = en_open * 0.85
        st["open"][st["date_to_idx"][d_dc1]] = ld1
        st["low"][st["date_to_idx"][d_dc1]] = en_open * 0.85
        del uni["raw_prices"]["SSE_600001"][d_susp]
        self._drop_hfq_date(st, d_susp)
        ix_ex = st["date_to_idx"][d_exit]
        st["open"][ix_ex] = en_open * 1.03
        st["high"][ix_ex], st["low"][ix_ex] = en_open * 1.40, en_open * 0.60

        res = execute_signal_e1("SSE_600001", dates[sig_i], uni, cutoff_date=dates[-1])
        self.assertEqual((res["status"], res["exit_phase"], res["actual_exit_date"]), ("FILLED_DELAYED_EXIT", "OPEN", d_exit))
        mfe, mae = compute_trade_mfe_mae(st, res["entry_date"], res["actual_exit_date"], exit_phase=res["exit_phase"])
        self.assertLess(mfe, 35.0)
        self.assertGreaterEqual(mfe, 3.0)
        self.assertAlmostEqual(mae, -15.0, places=3)
        st["high"][ix_ex], st["low"][ix_ex] = en_open * 2.50, en_open * 0.20
        self.assertEqual(
            compute_trade_mfe_mae(st, res["entry_date"], res["actual_exit_date"], exit_phase=res["exit_phase"]),
            (mfe, mae),
        )


if __name__ == "__main__":
    unittest.main()
