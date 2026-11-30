"""计划03 电力季节行情（S7）边界、账户耦合、PIT子行业与A0/A1前缀不变性单元测试。"""

from __future__ import annotations

import pathlib
import sys
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s2_precondition_audit import compute_bench_regime_map, compute_causal_stock_features  # noqa: E402
from seasonal_research.s7_power_attribution_and_stats import (  # noqa: E402
    classify_power_verdict,
    compare_r2_against_controls,
)
from seasonal_research.s7_power_comparisons import (  # noqa: E402
    compare_horizons_two_calibers,
    evaluate_a1_account_increment,
)
from seasonal_research.s7_power_quota_engine import (  # noqa: E402
    pit_subindustry_at,
    run_power_prefix_invariance,
    select_and_execute_power_mode,
    summarize_power_cell,
)
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account  # noqa: E402


def _build_synth_env():
    """构造 45 个 2022 年 5-7 月交易日与 2 只电力股，支持触发 T2A_RS5Lead 多次信号。"""
    dates = []
    for m, dmax in ((4, 30), (5, 31), (6, 30), (7, 31)):
        for d in range(1, dmax + 1):
            if len(dates) >= 65:
                break
            if (m * 31 + d) % 7 not in (5, 6):
                dates.append(f"2022-{m:02d}-{d:02d}")
    open_idx = {d: i for i, d in enumerate(dates)}
    n = len(dates)

    def _stock(close_fn):
        closes = [close_fn(i) for i in range(n)]
        raw_bars = {
            dates[i]: {
                "open": closes[i], "high": closes[i] * 1.02, "low": closes[i] * 0.98,
                "close": closes[i], "volume": 2000.0, "amount": 2000.0 * closes[i],
            }
            for i in range(n)
        }
        pl_map = {
            dates[i]: {
                "is_st": 0, "limit_up": closes[i] * 1.1, "limit_down": closes[i] * 0.9, "no_limit": False,
            }
            for i in range(n)
        }
        hfq = {
            "meta": {"group_id": "E"}, "dates": dates, "date_to_idx": dict(open_idx),
            "open": list(closes), "high": [c * 1.02 for c in closes], "low": [c * 0.98 for c in closes],
            "close": closes, "volume": [2000.0] * n, "amount": [2000.0 * c for c in closes],
        }
        return raw_bars, pl_map, hfq

    rb1, pl1, hfq1 = _stock(lambda i: 10.0 + 0.05 * i)
    rb2, pl2, hfq2 = _stock(lambda i: 12.0 + 0.04 * i)
    bm_985 = {d: {"open": 1000.0, "close": 1000.0} for d in dates}
    bm_300 = {d: {"open": 1000.0, "close": 1000.0} for d in dates}
    # 在 i=25..60 让基准平稳，个股靠连续微涨触发 T2A_RS5Lead；再压低一段控制信号节奏
    # 用固定特征替换也可，直接让 i>=22 的 rs5 >= 0.03（在 i=21..25 跳涨）
    for i in range(25, n):
        # 5日涨幅控制在 3.5%~4.5%（<12%），close > ma20
        px1 = 10.0 * (1.008 ** (i - 20))
        hfq1["close"][i] = px1
        hfq1["open"][i] = px1
        rb1[dates[i]]["open"] = px1
        rb1[dates[i]]["close"] = px1
        pl1[dates[i]]["limit_up"] = px1 * 1.2
        pl1[dates[i]]["limit_down"] = px1 * 0.8

        px2 = 10.0 * (1.008 ** (i - 20))
        hfq2["close"][i] = px2
        hfq2["open"][i] = px2
        rb2[dates[i]]["open"] = px2
        rb2[dates[i]]["close"] = px2
        pl2[dates[i]]["limit_up"] = px2 * 1.2
        pl2[dates[i]]["limit_down"] = px2 * 0.8

    universe = {
        "open_dates": dates, "open_idx": open_idx, "holiday_anchors": {},
        "benchmarks": {"000985": bm_985, "000300": bm_300},
        "sec_meta": {
            "SSE_600001": {"exchange": "SSE", "code": "600001", "group_id": "E", "sw_l3": "火力发电", "delist_date": None},
            "SSE_600002": {"exchange": "SSE", "code": "600002", "group_id": "E", "sw_l3": "水力发电", "delist_date": None},
        },
        "raw_prices": {"SSE_600001": rb1, "SSE_600002": rb2},
        "ca_map": {"SSE_600001": {}, "SSE_600002": {}},
        "pit_intervals": {
            "SSE_600001": [("2010-01-01", "9999-12-31", "E")],
            "SSE_600002": [("2010-01-01", "9999-12-31", "E")],
        },
        "price_limits": {"SSE_600001": pl1, "SSE_600002": pl2},
        "susp_lookup": {},
        "stocks_hfq": {"SSE_600001": hfq1, "SSE_600002": hfq2},
    }
    pit_sub = {
        "SSE_600001": [("2015-01-01", "2022-05-15", "E", "公用事业-电力-热力服务"), ("2022-05-16", "9999-12-31", "E", "公用事业-电力-火力发电")],
        "SSE_600002": [("2010-01-01", "9999-12-31", "E", "公用事业-电力-水力发电")],
    }
    win_spec = {"name": "发电运营", "type": "calendar_months", "start_mmdd": "04-01", "end_mmdd": "08-31"}
    feat_map = {s: compute_causal_stock_features(st, bm_985) for s, st in universe["stocks_hfq"].items()}
    reg = compute_bench_regime_map(bm_985, dates)
    return universe, pit_sub, win_spec, feat_map, reg, dates


class TestPowerQuotaHold(unittest.TestCase):
    """验证 A0/A1 名额规则、拒单不重试、账户耦合拦截、公司行动重叠、PIT子行业与前缀不变性。"""

    def test_a1_round2_and_max_two_entries(self) -> None:
        uni, pit_sub, wspec, feat, reg, dates = _build_synth_env()
        res0 = select_and_execute_power_mode(wspec, uni, feat, reg, pit_sub, horizon=5, entry_mode="A0", cutoff_date=dates[-1], end_date=dates[-1])
        res1 = select_and_execute_power_mode(wspec, uni, feat, reg, pit_sub, horizon=5, entry_mode="A1", cutoff_date=dates[-1], end_date=dates[-1])

        t0 = [t for t in res0["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"]
        t1 = [t for t in res1["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"]
        self.assertEqual(len(t0), 1)
        self.assertEqual(len(t1), 2)
        self.assertEqual([t["round_no"] for t in t1], [1, 2])
        self.assertEqual(t1[1]["parent_trade_uid"], t1[0]["trade_uid"])
        self.assertGreater(t1[1]["signal_date"], t1[0]["actual_exit_date"])

    def test_a1_blocked_on_r1_reject_open_or_unverifiable_and_no_r3_retry(self) -> None:
        # 1. R1 入场被 ST 拒单 -> 不启动 R2
        uni, pit_sub, wspec, feat, reg, dates = _build_synth_env()
        r0 = select_and_execute_power_mode(wspec, uni, feat, reg, pit_sub, horizon=5, entry_mode="A0", cutoff_date=dates[-1], end_date=dates[-1])
        d1_entry = [t for t in r0["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"][0]["entry_date"]
        uni["price_limits"]["SSE_600001"][d1_entry]["is_st"] = 1
        r_st = select_and_execute_power_mode(wspec, uni, feat, reg, pit_sub, horizon=5, entry_mode="A1", cutoff_date=dates[-1], end_date=dates[-1])
        t_st = [t for t in r_st["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"]
        self.assertEqual(len(t_st), 1)
        self.assertEqual(t_st[0]["status"], "REJECT_ST_EXCLUDED")

        # 2. R1 退出日涨跌停未知 -> OPEN_UNVERIFIABLE_EXIT -> 不启动 R2
        uni2, pit_sub2, wspec2, feat2, reg2, dates2 = _build_synth_env()
        d1_exit = [t for t in r0["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"][0]["actual_exit_date"]
        del uni2["price_limits"]["SSE_600001"][d1_exit]
        r_unv = select_and_execute_power_mode(wspec2, uni2, feat2, reg2, pit_sub2, horizon=5, entry_mode="A1", cutoff_date=dates2[-1], end_date=dates2[-1])
        t_unv = [t for t in r_unv["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"]
        self.assertEqual(len(t_unv), 1)
        self.assertEqual(t_unv[0]["status"], "OPEN_UNVERIFIABLE_EXIT")

        # 3. R2 入场被拒后不得再找第3个日期替补
        uni3, pit_sub3, wspec3, feat3, reg3, dates3 = _build_synth_env()
        r1_ok = select_and_execute_power_mode(wspec3, uni3, feat3, reg3, pit_sub3, horizon=5, entry_mode="A1", cutoff_date=dates3[-1], end_date=dates3[-1])
        d2_entry = [t for t in r1_ok["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001" and t["round_no"] == 2][0]["entry_date"]
        uni3["price_limits"]["SSE_600001"][d2_entry]["is_st"] = 1
        r_noretry = select_and_execute_power_mode(wspec3, uni3, feat3, reg3, pit_sub3, horizon=5, entry_mode="A1", cutoff_date=dates3[-1], end_date=dates3[-1])
        t_nr = [t for t in r_noretry["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"]
        self.assertEqual(len(t_nr), 2)
        self.assertEqual(t_nr[1]["status"], "REJECT_ST_EXCLUDED")

    def test_a1_account_coupled_blocks_r2_if_r1_cash_rejected(self) -> None:
        uni, pit_sub, wspec, feat, reg, dates = _build_synth_env()
        res1 = select_and_execute_power_mode(wspec, uni, feat, reg, pit_sub, horizon=5, entry_mode="A1", cutoff_date=dates[-1], end_date=dates[-1])
        trds = res1["trades_by_tpl"]["T2A_RS5Lead"]
        # 初始资金仅 30,000：SSE_600001 先买走，同日 SSE_600002 R1 因资金不足被拒，故其 R2 在账户层也必须被拦截
        csum = summarize_power_cell(trds, uni, entry_mode="A1", initial_capital=30000.0, cutoff_date=dates[-1])
        rej_reasons = {(t["code"], t["round_no"]): t["account_reject_reason"] for t in csum["_replay_full"]["rejected_account_list"]}
        self.assertEqual(rej_reasons.get(("SSE_600002", 1)), "REJECT_INSUFFICIENT_CASH")
        self.assertEqual(rej_reasons.get(("SSE_600002", 2)), "REJECT_ROUND1_NOT_FILLED_IN_ACCOUNT")

    def test_a1_receivable_shares_overlap_blocks_r2(self) -> None:
        uni, pit_sub, wspec, feat, reg, dates = _build_synth_env()
        res1 = select_and_execute_power_mode(wspec, uni, feat, reg, pit_sub, horizon=5, entry_mode="A1", cutoff_date=dates[-1], end_date=dates[-1])
        t_s1 = [t for t in res1["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"]
        ex_i = uni["open_idx"][t_s1[0]["entry_date"]] + 2
        cred_i = uni["open_idx"][t_s1[1]["entry_date"]] + 3
        # 在 R1 持仓期内除权送股，且到账日落在 R2 入场日之后 -> R2 应因应收送转股重叠持仓被账户拦截
        uni["ca_map"]["SSE_600001"][dates[ex_i]] = [{
            "ex_date": dates[ex_i], "pay_date": dates[ex_i], "shares_credit_date": dates[cred_i],
            "cash_per_10": 0.0, "bonus_per_10": 5.0, "split_per_10": 0.0, "rights_ratio": 0.0, "rights_price": 0.0,
        }]
        res_ca = select_and_execute_power_mode(wspec, uni, feat, reg, pit_sub, horizon=5, entry_mode="A1", cutoff_date=dates[-1], end_date=dates[-1])
        rep = simulate_portfolio_account(
            [t for t in res_ca["trades_by_tpl"]["T2A_RS5Lead"] if t["code"] == "SSE_600001"],
            dates, initial_capital=300000.0, raw_prices=uni["raw_prices"],
            corp_actions_map=uni["ca_map"], cutoff_date=dates[-1], require_parent_accepted=True,
        )
        rej = {(t["code"], t["round_no"]): t["account_reject_reason"] for t in rep["rejected_account_list"]}
        self.assertEqual(rej.get(("SSE_600001", 2)), "OVERLAPPING_POSITION_SAME_STOCK")

    def test_pit_subindustry_no_snapshot_backfill(self) -> None:
        _, pit_sub, _, _, _, _ = _build_synth_env()
        # 2014 年无 PIT 记录时严禁回填 sec_meta["sw_l3"]="火力发电"
        self.assertEqual(pit_subindustry_at(pit_sub, "SSE_600001", "2014-06-01"), (None, "UNKNOWN_NO_PIT_RECORD"))
        self.assertEqual(pit_subindustry_at(pit_sub, "SSE_600001", "2022-05-10"), ("E", "公用事业-电力-热力服务"))
        self.assertEqual(pit_subindustry_at(pit_sub, "SSE_600001", "2022-05-16"), ("E", "公用事业-电力-火力发电"))

    def test_a0_a1_prefix_invariance_three_scenarios(self) -> None:
        uni, pit_sub, wspec, _, _, dates = _build_synth_env()
        # 截断在 R1 已完成平仓之后、末尾之前
        res = run_power_prefix_invariance(
            wspec, uni, {"holiday_anchors": {}}, ["SSE_600001", "SSE_600002"],
            pit_sub, compute_causal_stock_features, compute_bench_regime_map,
            horizon=5, cutoff_date=dates[42],
        )
        self.assertEqual(res["status"], "PASS", res)

    def test_verdict_fails_when_2x_cost_eats_edge(self) -> None:
        base_sum = {
            "filled_count": 100, "unverifiable_exit_count": 0,
            "mean_net_ret_pct": 0.5, "mean_excess_985_pp": 0.3,
            "portfolio": {"valuation_reliability": "RELIABLE", "cagr_pct": 1.2, "profit_factor": 1.1, "max_drawdown_pct": 15.0},
        }
        rob = {
            "subperiods": {
                "dev_2010_2017": {"filled_mean_ex_pp": 0.5},
                "stab_2018_2021": {"filled_mean_ex_pp": -0.2},
                "late_2022_2025": {"filled_mean_ex_pp": 0.6},
            },
            "filled_year_cluster_ci95_pp": [-0.2, 1.0],
            "filled_stock_cluster_ci95_pp": [-0.1, 0.8],
            "account_drop_top3_stocks": {"cagr_pct": 0.5},
            "account_drop_top3_years": {"cagr_pct": 0.4},
        }
        stress_neg = {"mean_excess_985_pp": -0.05, "portfolio": {"cagr_pct": 0.1}}
        self.assertEqual(classify_power_verdict(base_sum, rob, 0.5, stress_neg), "FAIL")
        stress_pos = {"mean_excess_985_pp": 0.15, "portfolio": {"cagr_pct": 0.3}}
        self.assertEqual(classify_power_verdict(base_sum, rob, 0.5, stress_pos), "WEAK_MARGIN")

    def test_compare_horizons_checks_signal_and_entry_dates(self) -> None:
        def _mk(uid, rno, sig, ent, yr, ret, ex):
            return {
                "trade_uid": uid, "round_no": rno, "signal_date": sig, "entry_date": ent,
                "year": yr, "status": "FILLED", "net_return_pct": ret, "excess_000985_pp": ex,
                "actual_held_trading_days": 5,
            }

        def _cell(trades):
            return {
                "trades": trades,
                "summary": {
                    "filled_count": len(trades), "account_closed_count": len(trades),
                    "account_mean_actual_held_days": 5.0,
                    "portfolio": {
                        "rejected_account_count": 0, "cagr_pct": 1.0, "max_drawdown_pct": 5.0,
                        "calmar": 0.2, "profit_factor": 1.2, "avg_capital_exposure_pct": 10.0,
                    },
                },
            }

        # 1. 日期一致 R1 + 日期一致 R2 + 日期不一致 R2
        c5 = _cell([
            _mk("S1|2020|T1A|R1", 1, "2020-05-05", "2020-05-06", 2020, 1.0, 0.5),
            _mk("S1|2020|T1A|R2", 2, "2020-06-01", "2020-06-02", 2020, 2.0, 1.0),
            _mk("S2|2020|T1A|R2", 2, "2020-05-20", "2020-05-21", 2020, 5.0, 4.0),
        ])
        c10 = _cell([
            _mk("S1|2020|T1A|R1", 1, "2020-05-05", "2020-05-06", 2020, 2.0, 1.5),
            _mk("S1|2020|T1A|R2", 2, "2020-06-01", "2020-06-02", 2020, 1.0, 0.2),
            _mk("S2|2020|T1A|R2", 2, "2020-06-10", "2020-06-11", 2020, 1.0, 0.0),
        ])
        c15 = _cell([
            _mk("S1|2020|T1A|R1", 1, "2020-05-05", "2020-05-06", 2020, 3.0, 2.5),
            _mk("S1|2020|T1A|R2", 2, "2020-06-01", "2020-06-02", 2020, 3.0, 2.2),
            _mk("S2|2020|T1A|R2", 2, "2020-06-20", "2020-06-21", 2020, 0.0, -1.0),
        ])
        empty = _cell([])
        res = compare_horizons_two_calibers({
            ("A0", 5, "T1A"): empty, ("A0", 10, "T1A"): empty, ("A0", 15, "T1A"): empty,
            ("A1", 5, "T1A"): c5, ("A1", 10, "T1A"): c10, ("A1", 15, "T1A"): c15,
        })
        # 无共同样本场景
        self.assertEqual(res["A0|T1A"]["common_entry_all"]["n"], 0)
        self.assertIsNone(res["A0|T1A"]["common_entry_all"]["h5_minus_h10"]["mean_diff_ex_pp"])
        # 日期一致纳入、日期不一致剔除
        a1 = res["A1|T1A"]
        self.assertEqual(a1["uid_overlap_count"], 3)
        self.assertEqual(a1["same_signal_and_entry_count"], 2)
        self.assertEqual(a1["excluded_date_mismatch_count"], 1)
        self.assertEqual(a1["excluded_r2_date_mismatch_count"], 1)
        self.assertEqual(a1["common_entry_r2_same_date"]["n"], 1)
        self.assertAlmostEqual(a1["common_entry_r2_same_date"]["h5_minus_h10"]["mean_diff_ex_pp"], 0.8)

    def test_a1_account_increment_and_unmatched_controls(self) -> None:
        # R2 自身盈利 (+5000)，但挤出 R1 (+15000)，故整体账户净增量为 -10000
        a0_acc = [
            {"code": "S1", "year": yr, "net_pnl": 3750.0}
            for yr in (2020, 2021, 2022, 2023)
        ]
        a1_acc = [
            {"code": "S2", "year": yr, "net_pnl": 1250.0, "round_no": 2}
            for yr in (2020, 2021, 2022, 2023)
        ]
        inc = evaluate_a1_account_increment(a0_acc, a1_acc, n_boot=200)
        self.assertEqual(inc["total_closed_pnl_diff"], -10000.0)
        self.assertEqual(inc["mean_yearly_pnl_diff"], -2500.0)
        self.assertEqual(inc["year_one_sided_p"], 1.0)

        # 无匹配对照样本不崩溃且显式标 None
        r2_trades = [
            {
                "code": "S1", "season_year": 2020, "year": 2020, "signal_date": "2020-07-01",
                "mkt_regime": "bull_short", "stock_state": "above_ma20",
                "status": "FILLED", "excess_000985_pp": 2.0,
            }
        ]
        ctrl = compare_r2_against_controls(r2_trades, [], [], [], lambda s, d: {"status": "REJECT_ST_EXCLUDED"})
        g01 = ctrl["vs_G01_same_stock_tpl_year_state"]
        self.assertEqual(g01["paired_count"], 0)
        self.assertEqual(g01["unmatched_count"], 1)
        self.assertIsNone(g01["mean_diff_pp"])
        self.assertEqual(g01["year_ci95_pp"], [None, None])
        self.assertIsNone(g01["year_one_sided_p"])


if __name__ == "__main__":
    unittest.main()
