"""计划03（S0–S2 v2 返修版）核心单元测试：覆盖 P1-1~P2-5 全部正常、异常与边界场景。"""

import pathlib
import sys
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s1_yearly_paths import (
    _cluster_qualifying_days,
    compute_forward_label,
    get_window_dates_for_year,
)
from seasonal_research.s2_precondition_audit import (
    _estimate_cluster_stats,
    _year_cluster_bootstrap_ci,
    verify_prefix_invariance,
)


class TestSeasonalPlan03V2(unittest.TestCase):
    """覆盖市场日历端点（连续/窗中缺/次日缺/退出日缺/末端不足）、事件簇、簇统计与三场景全字段前缀不变性。"""

    def _make_calendar(self):
        od = [f"2026-11-{d:02d}" for d in range(1, 16)]
        oi = {d: i for i, d in enumerate(od)}
        bm = {d: {"open": 100.0, "close": 101.0} for d in od}
        return od, oi, bm

    def test_p1_1_continuous_quotes_normal(self):
        """P1-1 正常场景：连续报价按市场日历准确取 t+1 开盘至 t+3 收盘。"""
        od, oi, bm = self._make_calendar()
        st = {
            "dates": od[:6],
            "date_to_idx": {d: i for i, d in enumerate(od[:6])},
            "open": [10.0, 10.0, 10.2, 10.5, 11.0, 11.2],
            "close": [10.0, 10.1, 10.4, 11.0, 11.5, 11.8],
        }
        lbl = compute_forward_label(st, od[0], 3, od, oi, bm, 0.05, 0.02)
        self.assertEqual(lbl["status"], "valid")
        self.assertEqual(lbl["entry_date"], od[1])
        self.assertEqual(lbl["exit_date"], od[3])
        self.assertAlmostEqual(lbl["ret"], 0.10, places=6)
        self.assertTrue(lbl["qualifies"])

    def test_p1_1_missing_quote_in_middle_uses_exact_calendar_exit(self):
        """P1-1 关键边界：窗口中间停牌缺报价时，进入与退出日仍在市场日历第1/第3日，严禁顺延到下一根报价。"""
        od, oi, bm = self._make_calendar()
        # 缺少 od[2]，但 od[1] 与 od[3] 存在；od[4] 暴涨 50% 不应被误取
        present = [od[0], od[1], od[3], od[4]]
        st = {
            "dates": present,
            "date_to_idx": {d: i for i, d in enumerate(present)},
            "open": [10.0, 10.0, 10.1, 15.0],
            "close": [10.0, 10.0, 10.03, 15.0],
        }
        lbl = compute_forward_label(st, od[0], 3, od, oi, bm, 0.05, 0.02)
        self.assertEqual(lbl["status"], "valid")
        self.assertEqual(lbl["exit_date"], od[3])
        self.assertAlmostEqual(lbl["ret"], 0.003, places=6)
        self.assertFalse(lbl["qualifies"])

    def test_p1_1_missing_entry_or_exit_quote_marks_unknown(self):
        """P1-1 异常场景：次日(t+1)缺报价或退出日(t+H)缺报价必须标 missing_quote_unknown，不可顺延。"""
        od, oi, bm = self._make_calendar()
        # 缺进入日 od[1]
        st_no_in = {
            "dates": [od[0], od[2], od[3], od[4]],
            "date_to_idx": {d: i for i, d in enumerate([od[0], od[2], od[3], od[4]])},
            "open": [10.0, 10.0, 11.0, 12.0],
            "close": [10.0, 10.5, 11.5, 12.5],
        }
        lbl_in = compute_forward_label(st_no_in, od[0], 3, od, oi, bm)
        self.assertEqual(lbl_in["status"], "missing_quote_unknown")
        self.assertEqual(lbl_in["missing_endpoint"], "entry")
        self.assertTrue(lbl_in["missing_quote_unknown"])
        self.assertFalse(lbl_in["qualifies"])

        # 缺退出日 od[3]
        st_no_out = {
            "dates": [od[0], od[1], od[2], od[4]],
            "date_to_idx": {d: i for i, d in enumerate([od[0], od[1], od[2], od[4]])},
            "open": [10.0, 10.0, 10.5, 13.0],
            "close": [10.0, 10.2, 10.8, 13.5],
        }
        lbl_out = compute_forward_label(st_no_out, od[0], 3, od, oi, bm)
        self.assertEqual(lbl_out["status"], "missing_quote_unknown")
        self.assertEqual(lbl_out["missing_endpoint"], "exit")
        self.assertTrue(lbl_out["missing_quote_unknown"])

    def test_p1_1_trailing_calendar_marks_right_censored(self):
        """P1-1 边界场景：市场日历末端不足 H 日必须标 right_censored。"""
        od, oi, bm = self._make_calendar()
        st = {
            "dates": od,
            "date_to_idx": {d: i for i, d in enumerate(od)},
            "open": [10.0] * len(od),
            "close": [11.0] * len(od),
        }
        lbl = compute_forward_label(st, od[-2], 3, od, oi, bm)
        self.assertEqual(lbl["status"], "right_censored")
        self.assertTrue(lbl["right_censored"])

    def test_event_clustering_and_pre_holiday_cross_year(self):
        """正常与边界场景：重叠合格日归并及春节前40交易日跨年窗口。"""
        qual = [
            {"date": "2020-05-06", "win_pos": 5, "ret": 0.06, "excess": 0.03},
            {"date": "2020-05-08", "win_pos": 7, "ret": 0.09, "excess": 0.05},
            {"date": "2020-06-15", "win_pos": 30, "ret": 0.07, "excess": 0.04},
        ]
        cls = _cluster_qualifying_days(qual, horizon=10)
        self.assertEqual(len(cls), 2)
        self.assertEqual(cls[0]["member_dates"], ["2020-05-06", "2020-05-08"])

        open_dates = [f"2023-12-{d:02d}" for d in range(1, 26)] + [f"2024-01-{d:02d}" for d in range(2, 26)]
        anchors = {"春节": {2024: {"last_td_idx": 45}}}
        w = get_window_dates_for_year({"type": "pre_holiday", "holiday": "春节", "lookback_td": 40}, 2024, open_dates, anchors)
        self.assertEqual(len(w), 40)
        self.assertTrue(w[0].startswith("2023-12-"))

    def test_p2_4_cluster_icc_and_bootstrap_ci_loyo(self):
        """P2-4 统计透明性测试：验证年度 ICC、Kish 折算与年度簇 Bootstrap/LOYO 稳健性输出。"""
        recs = []
        for y in range(2015, 2025):
            for s in range(5):
                recs.append({"stock": f"S{s}", "year": y, "excess": 0.02 + (0.005 if y % 2 == 0 else -0.002), "diff_ex": 0.015})
        cs = _estimate_cluster_stats(recs, "excess")
        self.assertEqual(cs["rawN"], 50)
        self.assertEqual(cs["yearN"], 10)
        self.assertIsNotNone(cs["icc_year_est"])
        self.assertGreater(cs["kish_effective_n_est"], 0)

        bt = _year_cluster_bootstrap_ci(recs, "diff_ex", n_boot=200)
        self.assertTrue(bt["loyo_all_pos"])
        self.assertAlmostEqual(bt["mean_diff_pp"], 1.5, places=2)

    def test_v3_formal_selection_invariant_when_future_exit_bar_deleted(self):
        """v3 P1 反例测试：正式选样先固定首次触发日期，删除未来退出报价仅标未知，绝不释放名额改选次日。"""
        from seasonal_research.s2_precondition_audit import (
            compute_bench_regime_map,
            compute_causal_stock_features,
            run_s2_audit_for_direction,
            select_causal_triggers_for_direction,
        )
        dates = [f"2020-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}" for i in range(180)]
        oi = {d: i for i, d in enumerate(dates)}
        closes = [10.0] * 180
        vols = [100000.0] * 180
        # 在季节窗（04-01~08-31）连续两天触发 T1A_VolBreak20：idx=110 与 idx=111
        closes[110], vols[110] = 10.5, 250000.0
        closes[111], vols[111] = 10.8, 260000.0
        st_full = {
            "meta": {"code": "600011"}, "dates": dates, "date_to_idx": dict(oi),
            "open": list(closes), "close": list(closes), "volume": list(vols),
        }
        # 删除 idx=110 的退出日（idx=120），仅影响未来标签
        keep = [i for i in range(180) if i != 120]
        kd = [dates[i] for i in keep]
        st_del = {
            "meta": {"code": "600011"}, "dates": kd, "date_to_idx": {d: j for j, d in enumerate(kd)},
            "open": [closes[i] for i in keep], "close": [closes[i] for i in keep], "volume": [vols[i] for i in keep],
        }
        bm = {d: {"open": 3000.0, "close": 3000.0 + i * 0.5} for i, d in enumerate(dates)}
        win_spec = {"name": "发电运营", "type": "calendar_months", "start_mmdd": "04-01", "end_mmdd": "08-31"}
        bm_reg = compute_bench_regime_map(bm, dates)

        s_full = select_causal_triggers_for_direction(
            win_spec, ["SSE_600011"], {"SSE_600011": st_full},
            {"SSE_600011": compute_causal_stock_features(st_full, bm)}, dates, {}, bm_reg,
        )
        s_del = select_causal_triggers_for_direction(
            win_spec, ["SSE_600011"], {"SSE_600011": st_del},
            {"SSE_600011": compute_causal_stock_features(st_del, bm)}, dates, {}, bm_reg,
        )
        d_full = [r["date"] for r in s_full["g11_selected"]["T1A_VolBreak20"]]
        d_del = [r["date"] for r in s_del["g11_selected"]["T1A_VolBreak20"]]
        self.assertEqual(d_full, [dates[110]])
        self.assertEqual(d_del, [dates[110]])

        # 进一步确认 run_s2_audit_for_direction 对删行后的唯一选样标为 missing_quote_unknown，不替补 idx=111
        res_del = run_s2_audit_for_direction(
            "E_power", win_spec, ["SSE_600011"], {"SSE_600011": st_del},
            {"SSE_600011": compute_causal_stock_features(st_del, bm)}, dates, oi, {}, bm, bm_reg, {}, set(), horizon=10,
        )
        t1a = [t for t in res_del["templates"] if t["template_id"] == "T1A_VolBreak20"][0]
        self.assertEqual(t1a["G11_selected_total"], 1)
        self.assertEqual(t1a["G11_label_missing_quote_unknown"], 1)
        self.assertEqual(t1a["G11_summary"]["rawN"], 0)

    def test_v3_g01_strict_stock_state_matching_rejects_cross_state(self):
        """v3 P2 反例测试：G01 配对严格校验 stock_state，同状态成功、异状态拒绝、无匹配记未匹配。"""
        from seasonal_research.s2_precondition_audit import pair_g11_with_controls
        g11 = [
            {"stock": "SSE_600011", "year": 2014, "date": "2014-05-19", "mkt_regime": "bull_short", "stock_state": "above_ma20", "excess": 0.05},
            {"stock": "SSE_600011", "year": 2015, "date": "2015-05-10", "mkt_regime": "bull_short", "stock_state": "above_ma20", "excess": 0.04},
            {"stock": "SSE_600011", "year": 2016, "date": "2016-05-10", "mkt_regime": "bull_short", "stock_state": "below_ma20", "excess": 0.03},
        ]
        g01 = [
            # 2014 仅异状态 below_ma20 -> 必须拒绝匹配
            {"stock": "SSE_600011", "year": 2014, "date": "2014-01-10", "mkt_regime": "bull_short", "stock_state": "below_ma20", "excess": 0.01},
            # 2015 同状态 above_ma20 -> 必须匹配成功
            {"stock": "SSE_600011", "year": 2015, "date": "2015-01-10", "mkt_regime": "bull_short", "stock_state": "above_ma20", "excess": 0.02},
            # 2016 无 G01 -> 必须记未匹配
        ]
        pm = pair_g11_with_controls(g11, g01, {}, {})
        self.assertEqual(len(pm["paired_g01"]), 1)
        self.assertEqual(pm["unmatched_g01"], 2)
        self.assertEqual(pm["paired_g01"][0]["year"], 2015)
        self.assertAlmostEqual(pm["paired_g01"][0]["diff_ex"], 0.02, places=6)

    def test_p2_5_three_scenario_full_prefix_invariance(self):
        """v3 核心反泄漏测试：直接调用正式选样函数，在未来改价、未来删行、截止日硬截断下 0 差异。"""
        dates = [f"2020-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}" for i in range(200)]
        st = {
            "meta": {"code": "600744"},
            "dates": dates,
            "date_to_idx": {d: i for i, d in enumerate(dates)},
            "open": [10.0 + i * 0.05 for i in range(200)],
            "close": [10.1 + i * 0.05 + (0.3 if i % 7 == 0 else 0.0) for i in range(200)],
            "volume": [100000.0 * (2.0 if i % 11 == 0 else 1.0) for i in range(200)],
        }
        bm = {d: {"open": 3000.0 + i, "close": 3005.0 + i} for i, d in enumerate(dates)}
        win_spec = {"name": "发电运营", "type": "calendar_months", "start_mmdd": "04-01", "end_mmdd": "08-31"}
        res = verify_prefix_invariance(["SSE_600744"], {"SSE_600744": st}, bm, dates, win_spec, {}, cutoff_date=dates[150])
        self.assertEqual(res["status"], "PASS")
        self.assertTrue(res["uses_formal_selection_function"])
        for cname in ["future_price_vol_mutated", "future_bars_deleted", "hard_truncated_at_cutoff"]:
            self.assertEqual(res["scenarios"][cname]["status"], "PASS")
            self.assertEqual(res["scenarios"][cname]["feature_field_mismatches"], 0)
            self.assertEqual(res["scenarios"][cname]["formal_g11_selection_mismatches"], 0)
            self.assertEqual(res["scenarios"][cname]["formal_g01_selection_mismatches"], 0)


if __name__ == "__main__":
    unittest.main()
