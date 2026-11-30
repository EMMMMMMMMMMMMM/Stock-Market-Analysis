"""季节窗口内共同抛压后承接辨识研究：全场景单元测试（纯内存/临时目录，无持久化或网络副作用）。"""

from __future__ import annotations

import datetime
import json
import pathlib
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s12_pressure_data_audit import (  # noqa: E402
    EXPECTED_1M_OHLCV_GRID,
    EXPECTED_1M_SNAPSHOT_GRID,
    EXPECTED_5M_GRID,
    classify_capture_basis,
    is_complete_minute_day,
    normalize_minute_bar_record,
)
from seasonal_research.s12_pressure_events import (  # noqa: E402
    build_frozen_protocol,
    detect_events_and_score_candidates,
    freeze_protocol_file,
    resolve_sector_minute_series,
)
from seasonal_research.s12_pressure_gates import (  # noqa: E402
    run_gate1_information_test,
    run_pressure_prefix_invariance,
    verify_s11_settlement_anchor,
)
from seasonal_research.s12_pressure_portfolio import (  # noqa: E402
    run_gate2_full_accounts,
    run_gate3_capacity_scenarios,
    simulate_pressure_account,
)
from seasonal_research.s12_pressure_report import (  # noqa: E402
    verify_dual_directory_determinism,
    write_deterministic_json,
)


def _weekdays(start: datetime.date, count: int) -> list[str]:
    ds: list[str] = []
    cur = start
    while len(ds) < count:
        if cur.weekday() < 5:
            ds.append(cur.isoformat())
        cur += datetime.timedelta(days=1)
    return ds


def _make_env(codes: list[str], n_days: int = 160, start: datetime.date = datetime.date(2020, 3, 2)):
    ds = _weekdays(start, n_days)
    oi = {d: i for i, d in enumerate(ds)}
    stocks_hfq, raw_prices, price_limits, sec_meta, pit_intervals, ca_map, susp_lookup = {}, {}, {}, {}, {}, {}, {}
    for c in codes:
        stocks_hfq[c] = {
            "meta": {"group_id": "E", "exchange": "SSE", "code": c.split("_")[1]},
            "dates": list(ds), "date_to_idx": dict(oi),
            "open": [10.0] * n_days, "high": [10.5] * n_days, "low": [9.5] * n_days,
            "close": [10.0] * n_days, "volume": [1e6] * n_days, "amount": [5e7] * n_days,
        }
        raw_prices[c] = {
            d: {"open": 10.0, "high": 10.5, "low": 9.5, "close": 10.0, "volume": 1e6, "amount": 5e7}
            for d in ds
        }
        price_limits[c] = {
            d: {"is_st": 0, "limit_up": 11.0, "limit_down": 9.0, "no_limit": False}
            for d in ds
        }
        sec_meta[c] = {"exchange": "SSE", "code": c.split("_")[1], "group_id": "E", "list_date": "2010-01-01", "delist_date": None}
        pit_intervals[c] = [("2010-01-01", "9999-12-31", "E")]
        ca_map[c] = {}
        susp_lookup[c] = []
    sw_daily = {d: {"open": 1000.0, "close": 1000.0 + 0.5 * i} for i, d in enumerate(ds)}
    bm = {d: {"open": 1000.0, "close": 1000.0} for d in ds}
    uni = {
        "open_dates": ds, "open_idx": oi, "holiday_anchors": {},
        "benchmarks": {"000985": dict(bm), "000300": dict(bm)},
        "sec_meta": sec_meta, "raw_prices": raw_prices, "ca_map": ca_map,
        "pit_intervals": pit_intervals, "price_limits": price_limits,
        "susp_lookup": susp_lookup, "stocks_hfq": stocks_hfq,
    }
    return uni, sw_daily, ds


def _inject_event_day(
    uni, sw_m, st_m, d: str, peak_c: dict[str, float], trough_c: dict[str, float],
    c1430: dict[str, float], sec_1430: float = 995.0, c1030_override: dict[str, float] | None = None,
) -> None:
    sw_m[d] = [
        {"time": "09:35", "close": 1000.0},
        {"time": "10:00", "close": 1004.0},
        {"time": "10:30", "close": 988.0},
        {"time": "14:30", "close": sec_1430},
    ]
    for code in peak_c:
        v1030 = (c1030_override or trough_c)[code]
        st_m.setdefault(code, {})[d] = [
            {"time": "09:35", "close": 10.0, "volume": 1e5, "amount": 2e6},
            {"time": "10:00", "close": peak_c[code], "volume": 1e5, "amount": 2e6},
            {"time": "10:30", "close": v1030, "volume": 1e5, "amount": 2e6},
            {"time": "14:30", "close": c1430[code], "volume": 1e5, "amount": 2e6},
        ]


class TestSeasonalPressureAbsorption(unittest.TestCase):
    """覆盖正常事件、未恢复、冷却、缺报价、停牌、涨跌停、并列、除权、拒单留现金、尾仓、前缀不变性与双跑确定性。"""

    def test_minute_normalization_and_capture_basis(self) -> None:
        self.assertEqual(classify_capture_basis("2026-07-21", "2026-07-21T06:45:00Z"), "live_capture")
        self.assertEqual(classify_capture_basis("2026-07-21", "2026-07-21T07:10:00Z"), "historical_recovery")
        contract_5m_end = {
            "clock_semantics": "shanghai_interval_end", "granularity": 5,
            "volume_unit": "lots", "amount_unit": "CNY", "adjustment": "raw", "capture_basis": "live_capture",
        }
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "12:00", "close": 10.0}, contract_5m_end))
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "15:05", "close": 10.0}, contract_5m_end))
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "13:00", "close": 10.0}, contract_5m_end))
        b_auc = normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "09:30", "close": 10.0, "volume": 10}, contract_5m_end)
        self.assertTrue(b_auc["is_open_auction_point"])
        self.assertEqual(b_auc["volume_shares"], 1000.0)
        self.assertEqual(b_auc["frequency_minutes"], 5)
        self.assertEqual(b_auc["clock_semantics"], "shanghai_interval_end")

        # 缺失频率、不支持频率或不支持时钟语义必须拒绝
        no_freq = {"clock_semantics": "shanghai_interval_end", "volume_unit": "lots", "amount_unit": "CNY"}
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "09:35", "close": 10.0}, no_freq))
        bad_freq = {**no_freq, "granularity": 15}
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "09:35", "close": 10.0}, bad_freq))
        bad_sem = {"clock_semantics": "utc_interval_end", "granularity": 5}
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "09:35", "close": 10.0}, bad_sem))
        no_sem = {"granularity": 5}
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "09:35", "close": 10.0}, no_sem))
        hhmm_5m = {"clock_semantics": "shanghai_hhmm", "granularity": 5}
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "10:00", "close": 10.0}, hhmm_5m))

        # 区间开始时间统一转换为区间结束时间（5m 与 1m）
        contract_5m_start = {"clock_semantics": "shanghai_interval_start", "granularity": "5m", "volume_unit": "shares"}
        b_start_0930 = normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "09:30", "close": 10.0}, contract_5m_start)
        self.assertEqual(b_start_0930["time"], "09:35")
        self.assertFalse(b_start_0930["is_open_auction_point"])
        self.assertEqual(b_start_0930["clock_semantics"], "shanghai_interval_end")
        self.assertEqual(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "10:25", "close": 10.0}, contract_5m_start)["time"], "10:30")
        self.assertEqual(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "10:30", "close": 10.0}, contract_5m_start)["time"], "10:35")
        self.assertEqual(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "14:25", "close": 10.0}, contract_5m_start)["time"], "14:30")
        self.assertEqual(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "14:30", "close": 10.0}, contract_5m_start)["time"], "14:35")
        self.assertEqual(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "14:55", "close": 10.0}, contract_5m_start)["time"], "15:00")
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "11:30", "close": 10.0}, contract_5m_start))
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "15:00", "close": 10.0}, contract_5m_start))
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "12:55", "close": 10.0}, contract_5m_start))

        contract_1m_start = {"clock_semantics": "interval_start", "frequency": "1m", "volume_unit": "shares"}
        self.assertEqual(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "14:30", "close": 10.0}, contract_1m_start)["time"], "14:31")
        self.assertEqual(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "10:29", "close": 10.0}, contract_1m_start)["time"], "10:30")
        self.assertIsNone(normalize_minute_bar_record({"trade_date": "2026-07-21", "time": "11:30", "close": 10.0}, contract_1m_start))

        # 完整网格与残缺/重复时点单日校验
        full_5m = [{"time": t, "close": 10.0, "frequency_minutes": 5, "clock_semantics": "shanghai_interval_end"} for t in EXPECTED_5M_GRID]
        full_1m = [{"time": t, "close": 10.0, "frequency_minutes": 1, "clock_semantics": "shanghai_interval_end"} for t in EXPECTED_1M_OHLCV_GRID]
        full_snap = [{"time": t, "close": 10.0, "frequency_minutes": 1, "clock_semantics": "shanghai_hhmm"} for t in EXPECTED_1M_SNAPSHOT_GRID]
        self.assertTrue(is_complete_minute_day(full_5m))
        self.assertTrue(is_complete_minute_day(full_1m))
        self.assertTrue(is_complete_minute_day(full_snap))
        self.assertFalse(is_complete_minute_day(full_5m, frequency=1))
        self.assertFalse(is_complete_minute_day([b for b in full_5m if b["time"] != "10:00"]))
        self.assertFalse(is_complete_minute_day([b for b in full_5m if b["time"] != "14:30"]))
        self.assertFalse(is_complete_minute_day(full_5m + [full_5m[5]]))

    def test_unrecovered_event_retained_and_10d_cooldown(self) -> None:
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        uni, sw_daily, ds = _make_env(codes, n_days=150)
        proto = build_frozen_protocol()
        sw_m, st_m = {}, {}
        # d_ev1 (未恢复：10:30 确认，下午继续下跌至 975，必须保留登记)
        i1 = 40  # 2020-04-27
        d1, d_cool, d_after = ds[i1], ds[i1 + 5], ds[i1 + 11]
        p_map = {c: 10.02 for c in codes}
        t_map = {c: 9.85 for c in codes}
        r_map = {"SSE_600001": 9.90, "SSE_600002": 9.88, "SSE_600003": 9.70, "SSE_600004": 9.65}
        _inject_event_day(uni, sw_m, st_m, d1, p_map, t_map, r_map, sec_1430=975.0)
        _inject_event_day(uni, sw_m, st_m, d_cool, p_map, t_map, r_map, sec_1430=996.0)
        _inject_event_day(uni, sw_m, st_m, d_after, p_map, t_map, r_map, sec_1430=996.0)

        res = detect_events_and_score_candidates(uni, sw_daily, sw_m, st_m, proto)
        ev_dates = [e["event_date"] for e in res["events"]]
        self.assertEqual(ev_dates, [d1, d_after])
        self.assertFalse(res["events"][0]["afternoon_recovered"])
        self.assertTrue(res["events"][0]["registered_at_1030"])

    def test_missing_quotes_fixed_denominator_and_pit_ew_fallback(self) -> None:
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        uni, sw_daily, ds = _make_env(codes, n_days=140)
        proto = build_frozen_protocol()
        sw_m, st_m = {}, {}
        d_miss1030, d_miss1430, d_ew_ok, d_ew_fail = ds[40], ds[55], ds[70], ds[85]

        # 1. 10:30 仅2/4下跌，1只上涨，1只缺报价 -> 上下界跨 50% (0.50~0.75)，不得缩小分母触发
        _inject_event_day(
            uni, sw_m, st_m, d_miss1030,
            {"SSE_600001": 10.0, "SSE_600002": 10.0, "SSE_600003": 10.0, "SSE_600004": 10.0},
            {"SSE_600001": 9.8, "SSE_600002": 9.8, "SSE_600003": 10.2, "SSE_600004": 9.8},
            {"SSE_600001": 9.9, "SSE_600002": 9.9, "SSE_600003": 10.2, "SSE_600004": 9.9},
        )
        st_m["SSE_600004"][d_miss1030] = [{"time": "09:35", "close": 10.0}]  # 缺 10:30

        # 2. 10:30 3/4 下跌确认，但 2 只缺 14:30 且 1 只仅 09:35 陈旧点 -> 剩 K=1 < 2 归为 SINGLETON
        _inject_event_day(
            uni, sw_m, st_m, d_miss1430,
            {"SSE_600001": 10.0, "SSE_600002": 10.0, "SSE_600003": 10.0, "SSE_600004": 10.0},
            {"SSE_600001": 9.8, "SSE_600002": 9.8, "SSE_600003": 9.8, "SSE_600004": 10.1},
            {"SSE_600001": 9.95, "SSE_600002": 9.95, "SSE_600003": 9.95, "SSE_600004": 10.1},
        )
        st_m["SSE_600002"][d_miss1430] = st_m["SSE_600002"][d_miss1430][:3]  # 缺 14:30
        st_m["SSE_600003"][d_miss1430] = st_m["SSE_600003"][d_miss1430][:3]
        st_m["SSE_600004"][d_miss1430] = st_m["SSE_600004"][d_miss1430][:3]

        res = detect_events_and_score_candidates(uni, sw_daily, sw_m, st_m, proto)
        self.assertEqual([e["event_date"] for e in res["events"]], [d_miss1430])
        self.assertEqual(res["events"][0]["status"], "SINGLETON_OR_EMPTY_LT2")
        self.assertEqual(len(res["events"][0]["excluded"]), 3)
        self.assertTrue(any(x["status"] == "UNVERIFIABLE_MISSING_1030" for x in res["audit_log"]))

        # 3. SW801160 分钟缺失时，PIT 等权覆盖 3/4(75%<80%) 拒绝，4/4(100%>=80%) 启用
        for c in codes[:3]:
            st_m[c][d_ew_fail] = [{"time": "09:35", "close": 10.0}, {"time": "10:30", "close": 9.8}, {"time": "14:30", "close": 9.9}]
        st_m[codes[3]][d_ew_fail] = []
        src_fail, _, _ = resolve_sector_minute_series(d_ew_fail, codes, sw_m, st_m, uni["raw_prices"], proto)
        self.assertEqual(src_fail, "DATA_INSUFFICIENT")

        for c in codes:
            st_m[c][d_ew_ok] = [{"time": "09:35", "close": 10.0}, {"time": "10:30", "close": 9.8}, {"time": "14:30", "close": 9.9}]
        src_ok, ew_bars, _ = resolve_sector_minute_series(d_ew_ok, codes, sw_m, st_m, uni["raw_prices"], proto)
        self.assertEqual(src_ok, "FIXED_PIT_EW_MINUTE")
        self.assertEqual(len(ew_bars), 3)

    def test_tie_break_suspension_limit_up_down_cash_retention_and_ca(self) -> None:
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        uni, sw_daily, ds = _make_env(codes, n_days=140)
        proto = build_frozen_protocol()
        sw_m, st_m = {}, {}
        idx_ev = 50
        d_ev = ds[idx_ev]
        d1, d3, d5, d6, d7 = ds[idx_ev + 1], ds[idx_ev + 3], ds[idx_ev + 5], ds[idx_ev + 6], ds[idx_ev + 7]

        # 构造 600002 与 600001 完全并列得分且领先 600003/600004（600003/600004 3日涨幅更高以区分 D 组）
        _inject_event_day(
            uni, sw_m, st_m, d_ev,
            {"SSE_600001": 10.05, "SSE_600002": 10.05, "SSE_600003": 10.0, "SSE_600004": 10.0},
            {"SSE_600001": 9.98, "SSE_600002": 9.98, "SSE_600003": 9.80, "SSE_600004": 9.80},
            {"SSE_600001": 10.08, "SSE_600002": 10.08, "SSE_600003": 9.82, "SSE_600004": 9.82},
        )
        # 在 t-3 日设置 600003/600004 远低基价使 D 组选中 600003/600004，同时在 t-1 加入 600001 分红除权
        d_m3, d_m1 = ds[idx_ev - 3], ds[idx_ev - 1]
        for c in ("SSE_600003", "SSE_600004"):
            uni["stocks_hfq"][c]["close"][idx_ev - 3] = 8.0
            uni["raw_prices"][c][d_m3]["close"] = 8.0
        # 600001 在事件日 t 开盘除权（此前为 15.0 元 fac=1.0，t 日开盘除权落回 10.0 元 fac=1.5，故 hfq 连续为 15.0 元），验证 D 组正确剥离除权落差
        for i in range(idx_ev):
            uni["stocks_hfq"]["SSE_600001"]["open"][i] = 15.0
            uni["stocks_hfq"]["SSE_600001"]["close"][i] = 15.0
            uni["raw_prices"]["SSE_600001"][ds[i]]["open"] = 15.0
            uni["raw_prices"]["SSE_600001"][ds[i]]["close"] = 15.0
        for i in range(idx_ev, len(ds)):
            uni["stocks_hfq"]["SSE_600001"]["open"][i] *= 1.5
            uni["stocks_hfq"]["SSE_600001"]["close"][i] *= 1.5
        # 事件后持有期 D+2 除权送转（到账日在退出后 D+7，验证在途送转股延迟卖出及现金勾稽）
        d2 = ds[idx_ev + 2]
        uni["ca_map"]["SSE_600001"][d2] = [{
            "ex_date": d2, "pay_date": d6, "shares_credit_date": d7,
            "cash_per_10": 1.0, "bonus_per_10": 2.0, "split_per_10": 0.0,
            "rights_ratio": 0.0, "rights_price": 0.0,
        }]

        ev_res = detect_events_and_score_candidates(uni, sw_daily, sw_m, st_m, proto)
        ev = ev_res["events"][0]
        self.assertEqual(ev["group_C_codes"], ["SSE_600001", "SSE_600002"])  # 并列严格按代码升序
        self.assertEqual(ev["group_D_codes"], ["SSE_600003", "SSE_600004"])

        # D+1：设 600002 涨停开盘不可买入（验证留存现金绝不补位到 600003）；600001 在 D+5 跌停、D+6 停牌、D+7 收盘退出
        uni["raw_prices"]["SSE_600002"][d1]["open"] = 11.0
        uni["raw_prices"]["SSE_600001"][d5]["close"] = 9.0
        uni["raw_prices"]["SSE_600001"].pop(d6, None)
        uni["susp_lookup"]["SSE_600001"] = [{"suspend_date": d6, "suspend_end": d6, "official_reason": "临时停牌"}]
        uni["raw_prices"]["SSE_600001"][d7]["close"] = 10.8

        acc_c = simulate_pressure_account("C_ABSORPTION_HALF", uni, ev_res["events"], cutoff_date=ds[idx_ev + 15], include_daily_series=True)
        self.assertEqual(acc_c["closed_trades_count"], 1)  # 仅 600001 成交，600002 拒单留现金未补位
        self.assertEqual(acc_c["rejected_breakdown"].get("REJECT_LIMIT_UP_OPEN"), 1)
        self.assertEqual(acc_c["closed_trades"][0]["actual_exit_date"], d7)  # D+5 跌停+D+6 停牌顺延至 D+7
        self.assertLess(abs(acc_c["reconcile_diff"]), 1e-4)

        # 验证尾部截止未平仓（cutoff = d3，600001 尚在持有期）
        acc_tail = simulate_pressure_account("C_ABSORPTION_HALF", uni, ev_res["events"], cutoff_date=d3)
        self.assertEqual(acc_tail["open_positions_at_end"], 1)
        self.assertLess(abs(acc_tail["reconcile_diff"]), 1e-4)

    def test_synthetic_three_gates_prefix_invariance_dual_run_and_anchor(self) -> None:
        # 构造 5 年 × 24 次事件、12 只股票的大池（每次选中 6 只，rawN=144）：C 组持续跑赢 D/A/B，全链穿透 Gate 1 -> Gate 2 -> Gate 3
        codes = [f"SSE_6000{k:02d}" for k in range(1, 13)]
        uni, sw_daily, ds = _make_env(codes, n_days=1400, start=datetime.date(2020, 1, 2))
        proto = build_frozen_protocol()
        sw_m, st_m = {}, {}

        ev_indices = [
            i for i in range(60, len(ds) - 10, 15)
            if "04-01" <= ds[i][5:] <= "08-31"
        ][:24]
        self.assertGreaterEqual(len(ev_indices), 20)

        for e_k, idx in enumerate(ev_indices):
            d = ds[idx]
            peak = {c: 10.05 for c in codes}
            trough = {c: (9.98 if k < 6 else 9.75) for k, c in enumerate(codes)}
            c1430 = {c: (10.20 if k < 6 else 9.78) for k, c in enumerate(codes)}
            _inject_event_day(uni, sw_m, st_m, d, peak, trough, c1430)
            # 让前 6 只（被 C 选中）在 t-3 较高（不被 D 选中），而在 D+1..D+5 上涨 +3%~+5%（带个体微差避免 ICC=1）
            for k, c in enumerate(codes):
                if k >= 6:
                    uni["stocks_hfq"][c]["close"][idx - 3] = 8.5
                    uni["raw_prices"][c][ds[idx - 3]]["close"] = 8.5
                for h in range(1, 6):
                    dj = ds[idx + h]
                    px = (10.35 + 0.04 * ((k + e_k) % 4)) if k < 6 else (9.72 + 0.03 * ((k + e_k) % 3))
                    uni["stocks_hfq"][c]["close"][idx + h] = px
                    uni["raw_prices"][c][dj]["close"] = px
                    if h == 1:
                        uni["raw_prices"][c][dj]["open"] = 10.0

        ev_res = detect_events_and_score_candidates(uni, sw_daily, sw_m, st_m, proto, cutoff_date=ds[-1])
        g1 = run_gate1_information_test(uni, ev_res["events"], proto, cutoff_date=ds[-1], n_boot=200)
        self.assertTrue(g1["gate1_passed"], f"Gate1 未通过: {g1.get('gate1_checks')}")
        self.assertGreater(g1["rawN"], 0)
        self.assertGreater(g1["effectiveN_event_kish"], 0)

        g2 = run_gate2_full_accounts(uni, ev_res["events"], proto, cutoff_date=ds[-1])
        self.assertGreater(g2["main_accounts"]["C_ABSORPTION_HALF"]["total_net_pnl"], 0)
        self.assertLess(abs(g2["main_accounts"]["C_ABSORPTION_HALF"]["reconcile_diff"]), 1e-4)

        g3 = run_gate3_capacity_scenarios(g2["_c_trades_detail"], uni, st_m, proto)
        self.assertFalse(g3["order_book_available"])
        self.assertEqual(len(g3["scenarios"]), 3)

        # 三场景前缀不变性
        pref = run_pressure_prefix_invariance(uni, sw_daily, sw_m, st_m, proto, cutoff_date="2021-06-30", full_end=ds[-1])
        self.assertEqual(pref["status"], "PASS")

        # 双目录确定性与 protocol 落盘哈希一致性
        with tempfile.TemporaryDirectory() as td1, tempfile.TemporaryDirectory() as td2:
            p1, p2 = pathlib.Path(td1), pathlib.Path(td2)
            r1 = freeze_protocol_file(p1, proto)
            r2 = freeze_protocol_file(p2, proto)
            self.assertEqual(r1["file_sha256"], r2["file_sha256"])
            write_deterministic_json(p1 / "gate1.json", g1)
            write_deterministic_json(p2 / "gate1.json", g1)
            dual = verify_dual_directory_determinism(p1, p2, ["protocol.json", "gate1.json"])
            self.assertEqual(dual["status"], "PASS")

        # S11 结算锚点费用基础核验
        anc = verify_s11_settlement_anchor(REPO_ROOT, None)
        self.assertTrue(anc["b06_fee_matched"])


if __name__ == "__main__":
    unittest.main()
