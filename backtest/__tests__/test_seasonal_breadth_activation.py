"""视频方法提取与季节启动联合复验定向单元测试（纯内存合成，无网络/无数据库写入）。"""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s13_daily_features import (  # noqa: E402
    _eval_breadth_bounds,
    _top3_capacity_proxies,
    build_direction_windows,
    compute_group_daily_features,
    get_pit_members_at,
)
from seasonal_research.s13_events_and_matching import (  # noqa: E402
    extract_direction_events,
    match_events_to_controls,
)
from seasonal_research.s13_execution_and_stats import (  # noqa: E402
    apply_bh_fdr,
    simulate_basket_event,
)
from seasonal_research.s13_intraday_and_news import _next_open_date_after, run_pack_c_news_diagnostic  # noqa: E402
from seasonal_research.s13_prefix_and_history import _mutate_universe_after_cutoff  # noqa: E402
from seasonal_research.s13_protocol_and_claims import DIRECTIONS_SPEC  # noqa: E402


def _make_synthetic_dates(n: int = 80) -> list[str]:
    """生成连续虚拟交易日（覆盖跨年与春季）。"""
    out: list[str] = []
    cur = dt.date(2019, 12, 2)
    while len(out) < n:
        if cur.weekday() < 5:
            out.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


def _load_real_trading_rules() -> list[dict]:
    p = REPO_ROOT / "backtest" / "data_seasonal_activation" / "ds_20261128_v2" / "standardized" / "pack_B" / "trading_rules.json"
    raw = json.loads(p.read_text(encoding="utf-8"))
    fields = raw["fields"]
    return [dict(zip(fields, r)) for r in raw["rows"]]


def _make_synthetic_universe(dates: list[str]) -> dict:
    open_idx = {d: i for i, d in enumerate(dates)}
    bm = {d: {"open": 1000.0 + i * 0.5, "close": 1000.0 + i * 0.5, "amount": 1_000_000.0} for i, d in enumerate(dates)}
    codes = ["600001", "600002", "600003", "600004", "600005"]
    raw_prices = {}
    hfq_bars_map = {}
    price_limits = {}
    for ci, c in enumerate(codes):
        raw_prices[c] = {}
        hfq_bars_map[c] = {}
        price_limits[c] = {}
        for i, d in enumerate(dates):
            px = 10.0 + i * 0.02 + ci * 0.1
            pre_c = px - 0.02 if i > 0 else px
            raw_prices[c][d] = {
                "open": px,
                "high": px * 1.02,
                "low": px * 0.98,
                "close": px,
                "pre_close": pre_c,
                "volume": 10000.0 * (ci + 1),
                "amount": 100000.0 * (ci + 1),
            }
            hfq_bars_map[c][d] = {"open": px, "close": px}
            price_limits[c][d] = {
                "is_st": False,
                "no_limit": False,
                "limit_up": round(pre_c * 1.10, 2),
                "limit_down": round(pre_c * 0.90, 2),
            }

    # 600005 仅在 dates[30] 起加入 PIT 成分（三元组 (effective_from, effective_to, group_id)）
    pit_intervals = {
        "600001": [(dates[0], "2099-12-31", "E")],
        "600002": [(dates[0], "2099-12-31", "E")],
        "600003": [(dates[0], "2099-12-31", "E")],
        "600004": [(dates[0], "2099-12-31", "E")],
        "600005": [(dates[30], "2099-12-31", "E")],
    }
    return {
        "open_dates": dates,
        "open_idx": open_idx,
        "holiday_anchors": {"春节": {2020: {"last_td_idx": 25}}, "劳动节": {}, "国庆节": {}},
        "benchmarks": {"000300": bm, "000905": bm, "000985": bm},
        "pit_intervals": pit_intervals,
        "sec_meta": {
            c: {"group_id": "E", "list_date": dates[0], "delist_date": None, "exchange": "SSE", "board": "主板"}
            for c in codes
        },
        "raw_prices": raw_prices,
        "hfq_bars_map": hfq_bars_map,
        "price_limits": price_limits,
        "susp_lookup": {},
        "ca_map": {},
        "trading_rules": _load_real_trading_rules(),
    }


class TestSeasonalBreadthActivation(unittest.TestCase):
    def test_exact_50_percent_and_missing_bounds(self) -> None:
        """恰好 50% 必须判 False；缺失值保留分母并按上下界判 UNKNOWN(None)。"""
        hfq = {
            "A": {"d0": {"close": 10.0}, "d1": {"close": 11.0}},
            "B": {"d0": {"close": 10.0}, "d1": {"close": 11.0}},
            "C": {"d0": {"close": 10.0}, "d1": {"close": 9.0}},
            "D": {"d0": {"close": 10.0}, "d1": {"close": 9.0}},
        }
        res_50 = _eval_breadth_bounds(["A", "B", "C", "D"], "d1", "d0", 0.0, hfq)
        self.assertIs(res_50["status"], False)

        hfq_miss = dict(hfq)
        hfq_miss["D"] = {"d0": {"close": 10.0}}
        res_unk = _eval_breadth_bounds(["A", "B", "C", "D"], "d1", "d0", 0.0, hfq_miss)
        self.assertIsNone(res_unk["status"])

    def test_pit_membership_and_top3_strictly_prior(self) -> None:
        """历史成分变化严格按 PIT 生效，且前 3 大成交股严格使用 t-20..t-1。"""
        dates = _make_synthetic_dates(50)
        u = _make_synthetic_universe(dates)
        self.assertNotIn("600005", get_pit_members_at(u, "E", dates[29]))
        self.assertIn("600005", get_pit_members_at(u, "E", dates[30]))

        # 在 dates[40] 当天把 600001 成交额调成极大，不应影响事前 top3（600005/600004/600003）
        u["raw_prices"]["600001"][dates[40]]["amount"] = 999_999_999.0
        top3 = _top3_capacity_proxies(get_pit_members_at(u, "E", dates[40]), 40, dates, u["raw_prices"])
        self.assertEqual(set(top3), {"600005", "600004", "600003"})

    def test_suspension_and_missing_amount_distinction(self) -> None:
        """已确认停牌(suspend_date/suspend_end)仅在区间内计 0 成交额，不污染后续交易日；S_MISSING_BAR_ONLY 与缺成交额判 A1=None。"""
        dates = _make_synthetic_dates(35)
        u = _make_synthetic_universe(dates)
        u["susp_lookup"]["600001"] = [{
            "suspend_date": dates[25],
            "suspend_end": dates[25],
            "is_suspended": 1,
            "source_id": "S_BAOSTOCK",
        }]
        u["raw_prices"]["600001"].pop(dates[25])
        u["raw_prices"]["600002"][dates[26]]["amount"] = None
        u["susp_lookup"]["600003"] = [{
            "suspend_date": dates[27],
            "suspend_end": dates[27],
            "is_suspended": 0,
            "source_id": "S_MISSING_BAR_ONLY",
        }]
        u["raw_prices"]["600003"].pop(dates[27])

        feats = compute_group_daily_features(u, "E", start_date=dates[20], cutoff_date=dates[-1], warmup_start=dates[0])
        self.assertIsNotNone(feats[dates[25]]["A1"])
        self.assertNotIn("600001", feats[dates[25]]["active_members"])
        self.assertIn("600001", feats[dates[28]]["active_members"])
        self.assertIsNone(feats[dates[26]]["A1"])
        self.assertIsNone(feats[dates[27]]["A1"])

    def test_cross_year_holiday_window(self) -> None:
        """春节前 40 个交易日能够正确跨年覆盖上年 12 月。"""
        dates = _make_synthetic_dates(60)
        u = _make_synthetic_universe(dates)
        windows = build_direction_windows(dates, u["open_idx"], u["holiday_anchors"], dates[0], dates[-1])
        r_spring_2020 = windows["R_spring"].get(2020, [])
        self.assertTrue(any(d.startswith("2019-12") for d in r_spring_2020))
        self.assertEqual(r_spring_2020[-1], dates[25])

    def test_second_round_same_year_and_spacing(self) -> None:
        """同年满足 >=5 个交易日间隔允许触发第二轮，不足 5 日的被合并抑制。"""
        dates = _make_synthetic_dates(60)
        spec = [s for s in DIRECTIONS_SPEC if s["direction_id"] == "E_power"][0]
        gmap = {}
        for i, d in enumerate(dates):
            is_sig = i in (10, 11, 14, 20)
            gmap[d] = {
                "date": d,
                "A1": is_sig,
                "A3": is_sig,
                "B": is_sig,
                "B_ex_top3": is_sig,
                "B_wins": 2 if is_sig else 0,
                "B_denom": 2,
                "cell": "A3_AND_B" if is_sig else "NEITHER",
                "bm20_prev_sign": 1,
                "active_members": ["600001", "600002"],
            }
        ev = extract_direction_events(spec, {2020: dates[5:35]}, gmap, dates, {d: i for i, d in enumerate(dates)}, min_spacing_td=5)
        self.assertEqual([e["event_date"] for e in ev["A3_AND_B"]], [dates[10], dates[20]])

    def test_reject_keeps_cash_and_cutoff_tail_open(self) -> None:
        """涨停/停牌拒单保留现金不补仓；截止日未平仓标为 TAIL_OPEN 不计入闭环均值。"""
        dates = _make_synthetic_dates(40)
        u = _make_synthetic_universe(dates)
        lu = u["price_limits"]["600001"][dates[21]]["limit_up"]
        u["raw_prices"]["600001"][dates[21]]["open"] = lu
        u["raw_prices"]["600001"][dates[21]]["high"] = lu
        u["raw_prices"]["600001"][dates[21]]["low"] = lu
        u["raw_prices"]["600001"][dates[21]]["close"] = lu

        sim = simulate_basket_event(dates[20], ["600001", "600002"], u, 5, 1.0, 10000.0, 10.0, dates[-1], {})
        self.assertEqual(sim["outcome_status"], "COMPLETE")
        self.assertEqual(sim["rejected_n"], 1)
        self.assertEqual(sim["filled_n"], 1)
        self.assertAlmostEqual(sim["filled_stock_exposure_pct"], 50.0, places=1)

        sim_tail = simulate_basket_event(dates[-3], ["600002"], u, 5, 1.0, 10000.0, 10.0, dates[-1], {})
        self.assertEqual(sim_tail["outcome_status"], "OPEN_TAIL_INCOMPLETE")
        self.assertIsNone(sim_tail["net_ret_pct"])

    def test_synthetic_prefix_invariance(self) -> None:
        """合成数据截断/篡改/部分删除未来后，截点之前特征完全一致。"""
        dates = _make_synthetic_dates(50)
        u = _make_synthetic_universe(dates)
        cut = dates[35]
        f_base = compute_group_daily_features(u, "E", start_date=dates[20], cutoff_date=cut, warmup_start=dates[0])
        for mode in ("TRUNCATE_FUTURE", "MUTATE_FUTURE", "DELETE_FUTURE_PARTIAL"):
            u_mut = _mutate_universe_after_cutoff(u, cut, mode)
            f_mut = compute_group_daily_features(u_mut, "E", start_date=dates[20], cutoff_date=cut, warmup_start=dates[0])
            for d in f_base:
                self.assertEqual(f_base[d]["A1"], f_mut[d]["A1"])
                self.assertEqual(f_base[d]["A3"], f_mut[d]["A3"])
                self.assertEqual(f_base[d]["B"], f_mut[d]["B"])

    def test_pack_c_date_only_pit_alignment(self) -> None:
        """仅含日期的政策消息必须严格映射至发布日之后的下一个交易日。"""
        dates = ["2024-05-06", "2024-05-07", "2024-05-08", "2024-05-10"]
        self.assertEqual(_next_open_date_after("2024-05-06", dates), "2024-05-07")
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td) / "pack_C"
            p.mkdir(parents=True)
            (p / "C05_events.json").write_text(
                json.dumps({
                    "fields": ["published_date", "time_precision", "affected_groups", "title"],
                    "rows": [
                        ["2024-05-06", "date", "E", "电力政策测试"],
                        ["2024-05-10", "date", "C", "煤炭覆盖边界测试"],
                    ],
                }),
                encoding="utf-8",
            )
            res = run_pack_c_news_diagnostic(
                pathlib.Path(td),
                dates,
                {d: i for i, d in enumerate(dates)},
                {"E_power": {"A3_AND_B": [{"event_date": "2024-05-06"}, {"event_date": "2024-05-07"}]}},
                {("E_power", "A3_AND_B"): []},
            )
            counts = res["by_direction"]["E_power"]["counts"]
            self.assertEqual(counts["HAS_PUBLISHED_NEWS"], 1)
            self.assertEqual(counts["NO_EVENT_IN_COVERAGE"], 1)

    def test_bh_fdr_and_control_matching_no_overlap(self) -> None:
        """BH-FDR 单调有效，且对照日期不能与任何事件前瞻 5 日窗口重叠。"""
        q = apply_bh_fdr({"d1": 0.01, "d2": 0.04, "d3": 0.50})
        self.assertAlmostEqual(q["d1"], 0.03, places=4)
        self.assertAlmostEqual(q["d2"], 0.06, places=4)
        evs = [{"direction_id": "E_power", "window_year": 2020, "event_date": "2020-04-10", "event_idx": 10, "calendar_year": 2020, "month": 4, "bm20_prev_sign": 1}]
        pool = [
            {"direction_id": "E_power", "window_year": 2020, "event_date": "2020-04-12", "event_idx": 12, "calendar_year": 2020, "month": 4, "bm20_prev_sign": 1},
            {"direction_id": "E_power", "window_year": 2020, "event_date": "2020-04-20", "event_idx": 20, "calendar_year": 2020, "month": 4, "bm20_prev_sign": 1},
        ]
        m = match_events_to_controls(evs, pool, horizon_td=5)
        self.assertEqual(m["matched_count"], 1)
        self.assertEqual(m["matched_pairs"][0]["control"]["event_date"], "2020-04-20")

    def test_overall_verdict_all_insufficient_sample(self) -> None:
        """P1-2 验收：当 8 个季节主方向均为 INSUFFICIENT_SAMPLE 时，总表必须列齐 8 项、判 INSUFFICIENT_EVIDENCE 且关闭账户验证。"""
        from seasonal_research.s13_execution_and_stats import aggregate_overall_verdict

        primary_dirs = [d for d in DIRECTIONS_SPEC if d.get("role") != "out_of_window_control"]
        self.assertEqual(len(primary_dirs), 8)
        by_dir = {
            d["direction_id"]: {
                "direction_name": d["name"],
                "paired_1x": {"verdict": "INSUFFICIENT_SAMPLE"},
                "wait_3d_paired_path": {"paired_wait_minus_imm_pp": -0.1, "unconfirmed_cash_diag": {"cash_filter_net_effect_pp": 0.2}},
            }
            for d in primary_dirs
        }
        intraday_res = {"baseline_all_28": {"C_minus_B_mean_pp": 0.0632, "c_percentile_in_b_100seeds": 76.0, "C_minus_B_p": 0.5, "C_minus_D_mean_pp": 0.1}}
        v = aggregate_overall_verdict(primary_dirs, by_dir, intraday_res, {"overall_real_prefix_passed": True}, "test_run")
        self.assertEqual(v["overall_verdict"], "INSUFFICIENT_EVIDENCE")
        self.assertEqual(len(v["insufficient_evidence_directions"]), 8)
        self.assertEqual(len(v["insufficient_sample_directions"]), 8)
        self.assertEqual(v["passed_directions_count"], 0)
        self.assertFalse(v["proceed_to_account_capacity"])
        self.assertIn("近三日涨幅前半组", v["summary_answers"]["s12_selection_increment"])

    def test_episode_unobservable_separated_from_missed(self) -> None:
        """P1-1 验收：波段匹配窗内可观察天数为 0 时归类为“无法评价（输入不足）”，不计入漏判分母。"""
        from seasonal_research.s13_events_and_matching import score_episodes_and_pair_signals

        dates = _make_synthetic_dates(60)
        u = _make_synthetic_universe(dates)
        for i in range(10, 26):
            for c in u["hfq_bars_map"]:
                px = 10.0 * (1.02 ** (i - 9))
                u["hfq_bars_map"][c][dates[i]] = {"open": px, "close": px}
        gmap_unk = {
            d: {"cell": "UNKNOWN", "active_members": ["600001", "600002"], "A1": None, "A3": None, "B": None}
            for d in dates
        }
        windows = {s["direction_id"]: ({2020: dates[5:40]} if s["direction_id"] == "E_power" else {}) for s in DIRECTIONS_SPEC}
        evs = {s["direction_id"]: {"A3_AND_B": []} for s in DIRECTIONS_SPEC}
        with tempfile.TemporaryDirectory() as td:
            res = score_episodes_and_pair_signals(pathlib.Path(td), u, {"E": gmap_unk, "C": {}, "R": {}, "T": {}}, windows, evs)
        s = res["summary_by_dir"]["E_power"]
        self.assertGreater(s["total_episodes"], 0)
        self.assertEqual(s["evaluable_episodes"], 0)
        self.assertEqual(s["missed_episodes"], 0)
        self.assertEqual(s["unobservable_episodes"], s["total_episodes"])
        self.assertIsNone(s["miss_rate_evaluable_pct"])
        self.assertTrue(any(r["classification"] == "无法评价（输入不足）" for r in res["yearly_rows"] if r["direction_id"] == "E_power"))

    def test_wait_3d_paired_path_same_origin(self) -> None:
        """P1-3 验收：按每一次首日提示为起点，未确认批次保留现金(0%)，正确区分避损与延迟确认差值。"""
        from seasonal_research.s13_execution_and_stats import evaluate_wait_3d_paired_paths

        dates = _make_synthetic_dates(45)
        u = _make_synthetic_universe(dates)
        for i in range(11, 17):
            px = 10.0 - (i - 10) * 0.5
            u["raw_prices"]["600001"][dates[i]].update({"open": px, "high": px, "low": px, "close": px})
            u["price_limits"]["600001"][dates[i]].update({"limit_up": px * 1.2, "limit_down": px * 0.8})
        gmap = {
            d: {"cell": "A3_AND_B" if idx == 24 else "A1_AND_B", "active_members": ["600001"]}
            for idx, d in enumerate(dates)
        }
        a1b_evs = [
            {"event_date": dates[10], "event_idx": 10, "active_members": ["600001"]},
            {"event_date": dates[22], "event_idx": 22, "active_members": ["600001"]},
        ]
        res = evaluate_wait_3d_paired_paths(a1b_evs, gmap, set(dates), dates, u, dates[-1], {})
        self.assertEqual(res["hint_n"], 2)
        self.assertEqual(res["unconfirmed_cash_n"], 1)
        self.assertEqual(res["confirmed_delayed_n"], 1)
        self.assertEqual(res["unconfirmed_cash_diag"]["avoided_loss_n"], 1)
        self.assertGreater(res["unconfirmed_cash_diag"]["cash_filter_net_effect_pp"], 0.0)
        self.assertEqual(res["rows"][0]["wait_path_ret_pct"], 0.0)
        self.assertEqual(res["rows"][1]["wait_td"], 2)


if __name__ == "__main__":
    unittest.main()
