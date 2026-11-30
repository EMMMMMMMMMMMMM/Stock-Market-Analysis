"""计划03 行情—信号—账户贯通诊断单元测试（纯内存合成数据，无数据库/网络/调度副作用）。"""

from __future__ import annotations

import copy
import math
import pathlib
import sys
import tempfile
import unittest
from datetime import date, timedelta

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s3_execution_v2 import execute_signal_v2  # noqa: E402
from seasonal_research.s10_pipeline_bottlenecks import select_cases_600744_and_deterministic_others  # noqa: E402
from seasonal_research.s10_pipeline_confirmation import (  # noqa: E402
    analyze_post_confirmation_residuals,
    apply_bh_fdr_to_process_tests,
)
from seasonal_research.s10_pipeline_linking import (  # noqa: E402
    evaluate_signal_episode_geometry,
    link_episodes_signals_accounts,
)
from seasonal_research.s10_pipeline_process import (  # noqa: E402
    _fast_two_sample_cluster_diff,
    _snapshot_offsets_for_event,
    _summarize_bucket_process,
    build_causal_process_feature_store,
)
from seasonal_research.s10_pipeline_report import _build_direction_evidence_assessment  # noqa: E402
from seasonal_research.s9_phase_exit_comparisons import _two_sample_cluster_diff  # noqa: E402


def _weekdays(start: date, count: int) -> list[str]:
    ds = []
    cur = start
    while len(ds) < count:
        if cur.weekday() < 5:
            ds.append(cur.isoformat())
        cur += timedelta(days=1)
    return ds


def _empty_s8_ledgers(macd_accepted=None, macd_rej_exec=None, macd_rej_acct=None) -> dict:
    def _led(acc=None, rex=None, rac=None):
        acc = acc or []
        return {
            "accepted_trades": acc,
            "rejected_execution_list": rex or [],
            "rejected_account_list": rac or [],
            "total_net_pnl": round(sum(t["net_pnl"] for t in acc), 2),
        }

    out = {}
    for t in ("MACD", "MA5_20", "KDJ"):
        for c in ("SEASON", "SEASON_WEEK", "SEASON_WEEK_LEADER"):
            if t == "MACD" and c == "SEASON":
                out[f"{t}|{c}"] = _led(macd_accepted, macd_rej_exec, macd_rej_acct)
            else:
                out[f"{t}|{c}"] = _led()
    return out


def _empty_s9_ledgers(b0_acc=None, b0_rex=None, b0_rac=None, b1_acc=None, r0_acc=None, r0_rex=None, r0_rac=None) -> dict:
    def _led(acc=None, rex=None, rac=None):
        acc = acc or []
        return {
            "accepted_trades": acc,
            "rejected_execution_list": rex or [],
            "rejected_account_list": rac or [],
            "total_net_pnl": round(sum(t["net_pnl"] for t in acc), 2),
        }

    return {
        "B_MACD_SEASON|E0": _led(b0_acc, b0_rex, b0_rac),
        "B_MACD_SEASON|E1": _led(b1_acc),
        "R_REPAIR|E0": _led(r0_acc, r0_rex, r0_rac),
        "R_REPAIR|E1": _led(),
        "T_CONTINUATION|E0": _led(),
        "T_CONTINUATION|E1": _led(),
    }


class TestPipelineLinkingBoundaries(unittest.TestCase):
    """验证表A：多信号、跨多波段去重、开盘退出时点与未知状态归因。"""

    def test_open_exit_endpoint_geometry_on_band_start_and_peak(self) -> None:
        ds = _weekdays(date(2022, 5, 2), 20)
        oi = {d: i for i, d in enumerate(ds)}
        ep = {
            "episode_id": "SSE_600001|2022-05-05",
            "stock": "SSE_600001",
            "onset_date": ds[3],       # May 5
            "band_start_date": ds[4],  # May 6
            "band_peak_date": ds[8],   # May 12
            "band_end_date": ds[12],   # May 18
        }
        sig = {"signal_date": ds[0], "entry_date": ds[1]}

        # 1. E1 在 band_start_date 开盘退出 -> 实质零重叠，不得计入参与
        g_open_bs = evaluate_signal_episode_geometry(
            ep, sig, {"status": "FILLED", "entry_date": ds[1], "actual_exit_date": ds[4], "exit_phase": "OPEN"}, ds, oi
        )
        self.assertTrue(g_open_bs["open_exit_on_band_start"])
        self.assertFalse(g_open_bs["hold_overlaps_band"])
        self.assertEqual(g_open_bs["link_type"], "PRE_ONSET_OPEN_EXIT_AT_BAND_START")

        # 2. E0 在 band_start_date 收盘退出 -> 参与且退出早于峰值
        g_close_bs = evaluate_signal_episode_geometry(
            ep, sig, {"status": "FILLED", "entry_date": ds[1], "actual_exit_date": ds[4], "exit_phase": "CLOSE"}, ds, oi
        )
        self.assertFalse(g_close_bs["open_exit_on_band_start"])
        self.assertTrue(g_close_bs["hold_overlaps_band"])
        self.assertTrue(g_close_bs["exited_before_peak"])

        # 3. E1 在 band_peak_date 开盘退出 -> 参与但早于峰值收盘
        g_open_pk = evaluate_signal_episode_geometry(
            ep, sig, {"status": "FILLED", "entry_date": ds[1], "actual_exit_date": ds[8], "exit_phase": "OPEN"}, ds, oi
        )
        self.assertTrue(g_open_pk["hold_overlaps_band"])
        self.assertTrue(g_open_pk["exited_before_peak"])
        self.assertFalse(g_open_pk["covered_peak"])

        # 4. E0 在 band_peak_date 收盘退出 -> 覆盖峰值
        g_close_pk = evaluate_signal_episode_geometry(
            ep, sig, {"status": "FILLED", "entry_date": ds[1], "actual_exit_date": ds[8], "exit_phase": "CLOSE"}, ds, oi
        )
        self.assertTrue(g_close_pk["covered_peak"])
        self.assertFalse(g_close_pk["exited_before_peak"])

    def test_multi_signal_and_multi_episode_no_double_counting(self) -> None:
        ds = _weekdays(date(2022, 5, 2), 35)
        oi = {d: i for i, d in enumerate(ds)}
        ep1 = {
            "episode_id": f"SSE_600001|{ds[2]}", "stock": "SSE_600001", "year": 2022,
            "onset_date": ds[2], "band_start_date": ds[3], "band_peak_date": ds[7], "band_end_date": ds[10],
            "band_ret_to_peak": 0.12, "member_on_onset": True,
        }
        ep2 = {
            "episode_id": f"SSE_600001|{ds[12]}", "stock": "SSE_600001", "year": 2022,
            "onset_date": ds[12], "band_start_date": ds[13], "band_peak_date": ds[18], "band_end_date": ds[22],
            "band_ret_to_peak": 0.15, "member_on_onset": True,
        }
        # ep1 内有 2 个信号（S1 资金被拒，S2 跨 ep1 与 ep2 并盈利 +1200 元）
        ev1 = {
            "trade_uid": f"SSE_600001|{ds[3]}|MACD", "code": "SSE_600001", "trigger": "MACD",
            "signal_date": ds[3], "entry_date": ds[4], "actual_exit_date": ds[8],
            "status": "FILLED", "net_pnl": -500.0, "net_return_pct": -2.0, "excess_000985_pp": -2.5,
            "features": {"stage": "BELOW_MA20", "week_up": False},
        }
        ev2 = {
            "trade_uid": f"SSE_600001|{ds[8]}|MACD", "code": "SSE_600001", "trigger": "MACD",
            "signal_date": ds[8], "entry_date": ds[9], "actual_exit_date": ds[15], "exit_phase": "OPEN",
            "status": "FILLED", "net_pnl": 1200.0, "net_return_pct": 6.0, "excess_000985_pp": 5.0,
            "features": {"stage": "ABOVE_NOT_EXTENDED", "week_up": True},
        }
        # 段外另有一笔亏单 -300 元
        ev_out = {
            "trade_uid": f"SSE_600001|{ds[28]}|MACD", "code": "SSE_600001", "trigger": "MACD",
            "signal_date": ds[28], "entry_date": ds[29], "actual_exit_date": ds[32],
            "status": "FILLED", "net_pnl": -300.0, "net_return_pct": -1.5, "excess_000985_pp": -1.8,
            "features": {"stage": "BELOW_MA20", "week_up": False},
        }
        s8_evs = [ev1, ev2, ev_out]
        s8_leds = _empty_s8_ledgers(
            macd_accepted=[ev2, ev_out],
            macd_rej_acct=[{**ev1, "account_reject_reason": "REJECT_INSUFFICIENT_CASH"}],
        )
        s9_leds = _empty_s9_ledgers(
            b0_acc=[ev2, ev_out],
            b0_rac=[{**ev1, "account_reject_reason": "REJECT_INSUFFICIENT_CASH"}],
        )
        res = link_episodes_signals_accounts([ep1, ep2], s8_evs, s8_leds, s9_leds, ds, oi)
        sm = res["rule_summaries"]["B_MACD_SEASON|E0"]

        # 两个波段均参与并盈利，但跨波段成交 ev2(+1200) 在账户去重汇总中绝不能重复计数！
        self.assertEqual(sm["outcome_counts"]["PARTICIPATED_PROFIT"], 2)
        self.assertEqual(sm["multi_signal_episodes"], 1)
        self.assertEqual(sm["multi_episode_accepted_trades"], 1)
        dedup = sm["account_dedup_reconciliation"]
        self.assertEqual(dedup["in_pit_episodes_trades"], 1)
        self.assertEqual(dedup["outside_all_episodes_trades"], 1)
        self.assertEqual(dedup["pnl_in_pit_episodes"], 1200.0)
        self.assertEqual(dedup["pnl_outside_all_episodes"], -300.0)
        self.assertEqual(dedup["reconcile_diff"], 0.0)

        # 连接明细表中保留 ev1 与 ev2 全部记录，且只有 ep1 标为 is_primary_episode_for_trade=True
        b0_links = [r for r in res["link_rows"] if r["rule_id"] == "B_MACD_SEASON|E0"]
        ev2_links = sorted([r for r in b0_links if r["trade_uid"] == ev2["trade_uid"]], key=lambda x: x["episode_id"])
        self.assertEqual(len(ev2_links), 2)
        self.assertEqual([r["is_primary_episode_for_trade"] for r in ev2_links], [True, False])

    def test_unknown_status_and_filter_priority(self) -> None:
        ds = _weekdays(date(2022, 6, 1), 20)
        oi = {d: i for i, d in enumerate(ds)}
        ep_unk = {
            "episode_id": f"SSE_600001|{ds[2]}", "stock": "SSE_600001", "year": 2022,
            "onset_date": ds[2], "band_start_date": ds[3], "band_peak_date": ds[7], "band_end_date": ds[10],
            "band_ret_to_peak": 0.10, "member_on_onset": True,
        }
        ep_filt = {
            "episode_id": f"SSE_600002|{ds[2]}", "stock": "SSE_600002", "year": 2022,
            "onset_date": ds[2], "band_start_date": ds[3], "band_peak_date": ds[7], "band_end_date": ds[10],
            "band_ret_to_peak": 0.10, "member_on_onset": True,
        }
        ev_unk = {
            "trade_uid": f"SSE_600001|{ds[3]}|MACD", "code": "SSE_600001", "trigger": "MACD",
            "signal_date": ds[3], "entry_date": ds[4], "status": "REJECT_UNVERIFIABLE_LIMIT_STATUS",
            "features": {"stage": "BELOW_MA20", "week_up": False},
        }
        ev_filt = {
            "trade_uid": f"SSE_600002|{ds[3]}|MACD", "code": "SSE_600002", "trigger": "MACD",
            "signal_date": ds[3], "entry_date": ds[4], "status": "FILLED",
            "net_pnl": 100.0, "net_return_pct": 1.0, "excess_000985_pp": 0.5,
            "features": {"stage": "ABOVE_NOT_EXTENDED", "week_up": True},
        }
        s8_leds = _empty_s8_ledgers(macd_accepted=[ev_filt], macd_rej_exec=[ev_unk])
        s9_leds = _empty_s9_ledgers(b0_acc=[ev_filt], b0_rex=[ev_unk], r0_rex=[ev_unk])
        res = link_episodes_signals_accounts([ep_unk, ep_filt], [ev_unk, ev_filt], s8_leds, s9_leds, ds, oi)
        r0_sm = res["rule_summaries"]["R_REPAIR|E0"]
        self.assertEqual(r0_sm["outcome_counts"]["DATA_INSUFFICIENT_UNKNOWN"], 1)
        self.assertEqual(r0_sm["outcome_counts"]["NOT_PARTICIPATED"], 1)
        self.assertEqual(r0_sm["primary_reason_counts"]["DATA_INSUFFICIENT_UNKNOWN"], 1)
        self.assertEqual(r0_sm["primary_reason_counts"]["FILTERED_OUT_BY_RULE"], 1)


class TestProcessFeaturesAndInvariance(unittest.TestCase):
    """验证表B：缺失不填零、T+1/+3确认标示及未来数据变更不影响事前特征。"""

    def _build_universe(self, drop_dates=None):
        ds = _weekdays(date(2020, 1, 2), 140)
        oi = {d: i for i, d in enumerate(ds)}
        drop_dates = set(drop_dates or [])
        s_dates = [d for d in ds if d not in drop_dates]
        closes = [10.0 + 0.03 * i + 0.6 * math.sin(i / 5.0) for i in range(len(ds))]
        st_idx = [i for i, d in enumerate(ds) if d not in drop_dates]
        st_c = [closes[i] for i in st_idx]
        st = {
            "meta": {"group_id": "E"},
            "dates": s_dates,
            "date_to_idx": {d: j for j, d in enumerate(s_dates)},
            "open": list(st_c),
            "high": [c * 1.02 for c in st_c],
            "low": [c * 0.98 for c in st_c],
            "close": st_c,
            "volume": [1000.0 + 10.0 * j for j in range(len(st_c))],
            "amount": [10000.0] * len(st_c),
        }
        bm = {d: {"open": 1000.0 + i, "close": 1000.0 + i} for i, d in enumerate(ds)}
        return {
            "open_dates": ds,
            "open_idx": oi,
            "benchmarks": {"000985": bm, "000300": bm},
            "pit_intervals": {"SSE_600001": [("2010-01-01", "9999-12-31", "E")]},
            "stocks_hfq": {"SSE_600001": st},
        }, ds

    def test_missing_bar_not_zero_filled_and_future_mutation_invariance(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            std_root = pathlib.Path(td)
            u_base, ds = self._build_universe()
            sig_d = ds[95]
            d_t_minus_5 = ds[90]
            d_t_plus_3 = ds[98]

            # 1. 缺 T-5 与 T+3 报价 -> 必须标 unobservable 且不为 0.0
            u_miss, _ = self._build_universe(drop_dates={d_t_minus_5, d_t_plus_3})
            store_miss = build_causal_process_feature_store(u_miss, std_root)["by_stock_date"]
            snaps, _ = _snapshot_offsets_for_event("SSE_600001", sig_d, store_miss, u_miss["open_dates"], u_miss["open_idx"])
            self.assertIsNone(snaps[-5])
            self.assertIsNone(snaps[3])
            self.assertIsNotNone(snaps[0])
            # 前 140 日约 28 周（<26 周阶段），确认早期 week_up 为 None 而非 False
            self.assertIsNone(store_miss["SSE_600001"][ds[10]]["week_up"])

            proc_sum = _summarize_bucket_process([{"snaps": snaps}])
            self.assertEqual(proc_sum["offsets"]["-5"]["unobservable_missing_bar_n"], 1)
            self.assertEqual(proc_sum["offsets"]["3"]["unobservable_missing_bar_n"], 1)
            self.assertTrue(proc_sum["offsets"]["3"]["is_post_signal_confirmation"])
            self.assertFalse(proc_sum["offsets"]["0"]["is_post_signal_confirmation"])

            # 2. 未来改价与硬截断不影响 T-10/-5/-1/T 全部事前特征
            store_full = build_causal_process_feature_store(u_base, std_root)["by_stock_date"]
            snap_full, _ = _snapshot_offsets_for_event("SSE_600001", sig_d, store_full, u_base["open_dates"], u_base["open_idx"])

            u_mut = copy.deepcopy(u_base)
            st_m = u_mut["stocks_hfq"]["SSE_600001"]
            for i, d in enumerate(st_m["dates"]):
                if d > sig_d:
                    st_m["close"][i] *= 4.0
                    st_m["volume"][i] *= 9.0
                    u_mut["benchmarks"]["000985"][d]["close"] *= 2.0
            store_mut = build_causal_process_feature_store(u_mut, std_root)["by_stock_date"]
            snap_mut, _ = _snapshot_offsets_for_event("SSE_600001", sig_d, store_mut, u_mut["open_dates"], u_mut["open_idx"])

            u_cut = copy.deepcopy(u_base)
            st_c = u_cut["stocks_hfq"]["SSE_600001"]
            n_keep = st_c["date_to_idx"][sig_d] + 1
            for k in ("dates", "open", "high", "low", "close", "volume", "amount"):
                st_c[k] = st_c[k][:n_keep]
            st_c["date_to_idx"] = {d: j for j, d in enumerate(st_c["dates"])}
            store_cut = build_causal_process_feature_store(u_cut, std_root)["by_stock_date"]
            snap_cut, _ = _snapshot_offsets_for_event("SSE_600001", sig_d, store_cut, u_cut["open_dates"], u_cut["open_idx"])

            for off in (-10, -5, -1, 0):
                self.assertEqual(snap_full[off], snap_mut[off])
                self.assertEqual(snap_full[off], snap_cut[off])

    def test_fast_cluster_diff_matches_reference(self) -> None:
        pos = [(y, float(y - 2015 + i * 0.3)) for y in range(2015, 2023) for i in range(4)]
        neg = [(y, float(y - 2016 - i * 0.2)) for y in range(2015, 2023) for i in range(3)]
        ref = _two_sample_cluster_diff(pos, neg, n_boot=200, seed=20261129)
        fast = _fast_two_sample_cluster_diff(pos, neg, n_boot=200, seed=20261129)
        self.assertEqual(ref, fast)

    def test_case_selection_distinguishes_non_macd_and_s9_reject_statuses(self) -> None:
        ds = _weekdays(date(2026, 4, 15), 25)
        oi = {d: i for i, d in enumerate(ds)}
        ep_hy = {
            "episode_id": f"SSE_600744|{ds[1]}", "stock": "SSE_600744", "year": 2026,
            "onset_date": ds[1], "band_start_date": ds[2], "band_peak_date": ds[7], "band_end_date": ds[12],
            "band_duration_td": 11, "band_to_peak_td": 6, "band_ret_to_peak": 0.25, "member_on_onset": True,
        }
        ep_ot = {
            "episode_id": f"SSE_600001|{ds[1]}", "stock": "SSE_600001", "year": 2026,
            "onset_date": ds[1], "band_start_date": ds[2], "band_peak_date": ds[7], "band_end_date": ds[12],
            "band_duration_td": 11, "band_to_peak_td": 6, "band_ret_to_peak": 0.22, "member_on_onset": True,
        }
        ev_hy_kdj = {
            "trade_uid": f"SSE_600744|{ds[2]}|KDJ", "code": "SSE_600744", "year": 2026, "trigger": "KDJ",
            "signal_date": ds[2], "entry_date": ds[3], "actual_exit_date": ds[8], "status": "FILLED",
            "net_pnl": 500.0, "net_return_pct": 5.0, "excess_000985_pp": 4.0,
            "features": {"stage": "BELOW_MA20", "week_up": True},
        }
        ev_hy_macd = {
            "trade_uid": f"SSE_600744|{ds[4]}|MACD", "code": "SSE_600744", "year": 2026, "trigger": "MACD",
            "signal_date": ds[4], "entry_date": ds[5], "actual_exit_date": ds[10], "status": "FILLED",
            "net_pnl": 800.0, "net_return_pct": 8.0, "excess_000985_pp": 6.0,
            "features": {"stage": "ABOVE_NOT_EXTENDED", "week_up": True},
        }
        ev_ot_macd = {
            "trade_uid": f"SSE_600001|{ds[4]}|MACD", "code": "SSE_600001", "year": 2026, "trigger": "MACD",
            "signal_date": ds[4], "entry_date": ds[5], "actual_exit_date": ds[10], "status": "FILLED",
            "net_pnl": 900.0, "net_return_pct": 9.0, "excess_000985_pp": 7.0,
            "features": {"stage": "BELOW_MA20", "week_up": False},
        }
        s8_evs = [ev_hy_kdj, ev_hy_macd, ev_ot_macd]
        s8_leds = _empty_s8_ledgers(
            macd_accepted=[ev_ot_macd],
            macd_rej_acct=[{**ev_hy_macd, "account_reject_reason": "REJECT_INSUFFICIENT_CASH"}],
        )
        s8_leds["KDJ|SEASON"]["accepted_trades"] = [ev_hy_kdj]
        s8_leds["KDJ|SEASON"]["total_net_pnl"] = 500.0
        s9_leds = _empty_s9_ledgers(
            b0_acc=[ev_ot_macd],
            b0_rac=[{**ev_hy_macd, "account_reject_reason": "REJECT_INSUFFICIENT_CASH"}],
            b1_acc=[],
        )
        s9_leds["T_CONTINUATION|E0"]["accepted_trades"] = [ev_hy_macd]
        s9_leds["T_CONTINUATION|E0"]["total_net_pnl"] = 800.0
        linking = link_episodes_signals_accounts([ep_hy, ep_ot], s8_evs, s8_leds, s9_leds, ds, oi)
        cases = select_cases_600744_and_deterministic_others([ep_hy, ep_ot], s8_evs, s9_leds, s8_leds, linking, {})
        hy_by_trig = {s["trigger"]: s for s in cases["sse_600744_2026"]["signals_2026_season"]}
        self.assertEqual(hy_by_trig["KDJ"]["s9_B_E0"], "NOT_MACD_S9")
        self.assertEqual(hy_by_trig["KDJ"]["s9_B_E1"], "NOT_MACD_S9")
        self.assertEqual(hy_by_trig["KDJ"]["s8_season_status"], "ACCEPTED")
        self.assertEqual(hy_by_trig["MACD"]["s9_B_E0"], "REJECT_INSUFFICIENT_CASH")
        self.assertEqual(hy_by_trig["MACD"]["s9_R_E1"], "FILTERED_OUT_BY_RULE")
        self.assertEqual(hy_by_trig["MACD"]["s9_T_E0"], "ACCEPTED")
        for bucket in ("success_top2_account_pnl_B_E0", "counter_weak_repair_top2"):
            for item in cases["other_stocks_deterministic_cases"][bucket]:
                self.assertNotEqual(item["code"], "SSE_600744")

    def test_early_jump_then_flat_counterexample_h10_win_residual_loss(self) -> None:
        """强制反例：T+1~T+3 先涨、T+4~T+10 横盘，原 H10 盈利但 T+4 开盘入场剩余收益必为负。"""
        with tempfile.TemporaryDirectory() as td:
            std_root = pathlib.Path(td)
            u, ds = self._build_universe()
            sig_i = 95
            sig_d = ds[sig_i]
            st = u["stocks_hfq"]["SSE_600001"]
            # 构造 T 及以前稳定在 10.0；T+1..T+3 连续上涨至 11.20（+12%）；T+4..T+15 严格横盘在 11.20
            for idx in range(sig_i - 20, len(ds)):
                if idx <= sig_i:
                    px = 10.0
                elif idx == sig_i + 1:
                    px = 10.4
                elif idx == sig_i + 2:
                    px = 10.8
                else:
                    px = 11.2
                st["open"][idx] = st["close"][idx] = px
                st["high"][idx] = round(px * 1.01, 4)
                st["low"][idx] = round(px * 0.99, 4)
                u["benchmarks"]["000985"][ds[idx]] = {"open": 1000.0, "close": 1000.0}
                u["benchmarks"]["000300"][ds[idx]] = {"open": 1000.0, "close": 1000.0}
            u["raw_prices"] = {
                "SSE_600001": {
                    d: {"open": st["open"][i], "high": st["high"][i], "low": st["low"][i], "close": st["close"][i]}
                    for i, d in enumerate(ds)
                }
            }
            u["price_limits"] = {
                "SSE_600001": {
                    d: {"is_st": 0, "limit_up": round(st["close"][i] * 1.1, 2), "limit_down": round(st["close"][i] * 0.9, 2), "no_limit": False}
                    for i, d in enumerate(ds)
                }
            }
            u["sec_meta"] = {"SSE_600001": {"exchange": "SSE", "group_id": "E"}}
            u["susp_lookup"] = {"SSE_600001": []}
            u["ca_map"] = {"SSE_600001": {}}

            # 原 H10（T+1开→T+10收）确实因前3日上涨而大幅盈利
            tr_h10 = execute_signal_v2("SSE_600001", sig_d, 10, u, cutoff_date=ds[-1])
            self.assertEqual(tr_h10["status"], "FILLED")
            self.assertGreater(tr_h10["net_return_pct"], 5.0)

            ev = {
                **tr_h10,
                "trade_uid": f"SSE_600001|{sig_d}|MACD",
                "trigger": "MACD",
                "year": 2020,
                "features": {"stage": "ABOVE_NOT_EXTENDED", "week_up": True, "season": True},
            }
            c_store = build_causal_process_feature_store(u, std_root)["by_stock_date"]
            # 验证 T+3 观察日确实已出现正偏离（+12%上涨已反映到均线偏离）
            self.assertGreater(c_store["SSE_600001"][ds[sig_i + 3]]["dist_ma20_pct"], 5.0)

            post_res = analyze_post_confirmation_residuals(u, [ev], c_store, n_boot=50, cutoff_date=ds[-1])
            t3_cell = post_res["cells"]["MACD|T3_TO_T10"]
            # T+4 开盘入场至 T+10 横盘扣费必净亏，H10 赢家延后拆解必须归入 res_loss_or_flat_n
            self.assertEqual(t3_cell["all_filled_summary"]["n"], 1)
            self.assertLess(t3_cell["all_filled_summary"]["mean_net_ret_pct"], 0.0)
            self.assertEqual(t3_cell["h10_winners_residual_decomposition"]["res_still_win_n"], 0)
            self.assertEqual(t3_cell["h10_winners_residual_decomposition"]["res_loss_or_flat_n"], 1)
            self.assertGreater(t3_cell["matched_h10_decomposition"]["pre_confirm_hfq_ret_mean_pct"], 5.0)
            self.assertNotEqual(post_res["confirmation_verdict"]["verdict"], "启动后确认有剩余收益支持")

    def test_p2_ranking_not_falsified_and_bh_fdr_applied(self) -> None:
        """验证 P2 排序边界表述不混为已证伪，且过程检验 BH-FDR 正确写入 q 值。"""
        base_cell = {
            "year_p_two": 0.02, "stock_p_two": 0.04, "diff_mean": 1.0,
        }
        trig_rep = {}
        for trig in ("MACD", "MA5_20", "KDJ"):
            trig_rep[trig] = {}
            for tk in ("tests_exec_win_vs_loss", "tests_label_qual_vs_nonqual", "tests_acct_win_vs_loss"):
                trig_rep[trig][tk] = {
                    off: {
                        fld: dict(base_cell)
                        for fld in ("dist_ma20_pct", "dif_pct", "macd_hist_pct", "volume_ratio", "rs5_pp", "breadth_chg5_pp", "mkt_dist_ma20_pct")
                    }
                    for off in ("-10", "-5", "-1", "0", "1", "3")
                }
        apply_bh_fdr_to_process_tests(trig_rep)
        q0 = trig_rep["MACD"]["tests_exec_win_vs_loss"]["0"]["dist_ma20_pct"]["year_q_bh"]
        self.assertIsNotNone(q0)
        self.assertGreaterEqual(q0, 0.02)

        stub_rule = {
            "account_total_net_pnl": 0.0,
            "acct_rej_cash_n": 2050,
            "primary_reason_counts": {"REJECT_INSUFFICIENT_CASH": 975},
        }
        table_c = {
            "by_rule": {
                k: dict(stub_rule)
                for k in ("B_MACD_SEASON|E0", "B_MACD_SEASON|E1", "R_REPAIR|E0", "R_REPAIR|E1", "T_CONTINUATION|E0", "T_CONTINUATION|E1")
            }
        }
        proc = {
            "trigger_reports": trig_rep,
            "post_confirmation_residual": {
                "confirmation_verdict": {"verdict": "仅为路径描述", "reason": "test", "supported_cells": []},
                "cells": {
                    "MACD|T1_TO_T10": {
                        "res_win_vs_loss_feature_div": {
                            "rs5_pp": {"diff_mean": -0.65, "year_q_bh": 0.0, "stock_q_bh": 0.0},
                        }
                    }
                },
            },
        }
        linking = {"no_macd_signal_episode_ids": [], "no_any_s8_signal_episode_ids": []}
        assess = _build_direction_evidence_assessment(table_c, proc, linking)
        self.assertEqual(assess["res_div_bh_pos_hits"], 0)
        self.assertEqual(assess["res_div_bh_neg_hits"], 1)
        rank_row = [x for x in assess["direction_matrix"] if "排序" in x["direction"]][0]
        self.assertIn("尚未独立验证", rank_row["status"])
        self.assertIn("无法排除", rank_row["status"])
        self.assertNotIn("已被证伪", assess["summary"])


if __name__ == "__main__":
    unittest.main()
