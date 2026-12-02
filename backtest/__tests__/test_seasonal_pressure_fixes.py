"""季节窗口共同抛压承接研究：针对 8 项审查问题的定向单元测试（纯内存/临时目录，无真实库或网络副作用）。"""

from __future__ import annotations

import copy
import datetime
import json
import pathlib
import sqlite3
import sys
import tempfile
import unittest
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from research_seasonal_pressure_absorption import run_pressure_study_once  # noqa: E402
from seasonal_research.s12_pressure_data_audit import (  # noqa: E402
    EXPECTED_1M_OHLCV_GRID,
    EXPECTED_5M_GRID,
    TZ_SHANGHAI,
    is_complete_minute_day,
    load_and_audit_power_minutes,
)
from seasonal_research.s12_pressure_events import (  # noqa: E402
    build_frozen_protocol,
    detect_events_and_score_candidates,
    resolve_sector_minute_series,
)
from seasonal_research.s12_pressure_gates import (  # noqa: E402
    _eval_event_group_return,
    evaluate_gate1_checks,
    run_gate1_information_test,
)
from seasonal_research.s12_pressure_report import (  # noqa: E402
    build_acceptance_verdict,
    evaluate_gate2_acceptance,
    render_markdown_report,
    verify_gate2_artifacts_from_disk,
)


def _build_grid_items(
    grid: list[str] | tuple[str, ...],
    base_price: float,
    overrides: dict[str, float] | None = None,
    volume: float | None = 100.0,
    amount: float | None = None,
    extra_items: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """按完整分钟网格构造测试用分时序列，并允许覆盖峰谷与评分时点价格。"""
    ov = overrides or {}
    items: list[dict[str, Any]] = []
    for t in grid:
        px = ov.get(t, base_price)
        row: dict[str, Any] = {"time": t, "price": px}
        if volume is not None:
            row["volume"] = volume
        if amount is not None:
            row["amount"] = amount
        items.append(row)
    if extra_items:
        items.extend(extra_items)
    return items


def _weekdays(start: datetime.date, count: int) -> list[str]:
    ds: list[str] = []
    cur = start
    while len(ds) < count:
        if cur.weekday() < 5:
            ds.append(cur.isoformat())
        cur += datetime.timedelta(days=1)
    return ds


def _write_tbl(path: pathlib.Path, fields: list[str], rows: list[list[Any]], meta: dict[str, Any] | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    obj = {"meta": meta or {}, "fields": fields, "rows": rows}
    path.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")


def _build_synthetic_std_root(std_root: pathlib.Path, codes: list[str], ds: list[str], out_uni_mutator=None) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """在临时目录生成最小完整的 ds_20261128_v2 标准化数据集用于端到端入口验证。"""
    _write_tbl(std_root / "pack_A/calendar.json", ["date", "is_open"], [[d, 1] for d in ds])
    _write_tbl(std_root / "pack_A/holidays.json", ["holiday_name", "holiday_year", "closure_start", "closure_end", "reopen_date"], [])
    for bcode in ("000300", "000905", "000985"):
        _write_tbl(
            std_root / f"pack_A/index_daily/{bcode}.json",
            ["date", "open", "high", "low", "close", "volume", "amount"],
            [[d, 1000.0, 1010.0, 990.0, 1000.0, 1e8, 1e9] for d in ds],
        )
    sw_rows = [[d, 1000.0 + 0.5 * i, 1010.0 + 0.5 * i, 990.0 + 0.5 * i, 1000.0 + 0.5 * i, 1e7, 1e8] for i, d in enumerate(ds)]
    _write_tbl(
        std_root / "pack_A/index_daily/sw_l1/801160.json",
        ["date", "open", "high", "low", "close", "volume", "amount"],
        sw_rows,
        meta={"actual_start": ds[0], "actual_end": ds[-1]},
    )

    sec_rows, im_rows = [], []
    raw_by_s, pl_by_s = {}, {}
    for c in codes:
        ex, code6 = c.split("_")
        sec_rows.append([ex, code6, f"电力{code6}", "2010-01-01", None, "E"])
        im_rows.append([ex, code6, "2010-01-01", None, "E"])
        raw_by_s[c] = {d: [d, 10.0, 10.5, 9.5, 10.0, 1e6, 5e7] for d in ds}
        pl_by_s[c] = {d: [d, 0, 11.0, 9.0, False] for d in ds}

    if out_uni_mutator:
        out_uni_mutator(raw_by_s, pl_by_s)

    _write_tbl(std_root / "pack_A/securities.json", ["exchange", "code", "name", "list_date", "delist_date", "group_id"], sec_rows)
    _write_tbl(std_root / "pack_B/industry_membership.json", ["exchange", "code", "effective_from", "effective_to", "group_id"], im_rows)
    _write_tbl(std_root / "pack_B/corporate_actions.json", ["exchange", "code", "ex_date", "status", "action_type"], [])
    _write_tbl(std_root / "pack_B/suspension_records.json", ["exchange", "code", "suspend_date", "suspend_end", "is_suspended", "official_reason", "source_id"], [])
    _write_tbl(std_root / "pack_B/trading_rules.json", ["rule_id", "exchange", "effective_from", "effective_to", "rule_type", "rate", "unit"], [
        ["stamp_duty_2008", "SSE|SZSE", "2008-09-19", "2023-08-27", "证券交易印花税", 0.001, "成交金额比例(卖方单边)"],
        ["stamp_duty_2023", "SSE|SZSE|BSE", "2023-08-28", None, "证券交易印花税", 0.0005, "成交金额比例(卖方单边)"],
        ["transfer_fee_2015_2022", "SSE|SZSE", "2015-08-01", "2022-04-28", "过户费", 0.00002, "成交金额比例(双向)"],
        ["transfer_fee_2022", "SSE|SZSE|BSE", "2022-04-29", None, "过户费", 0.00001, "成交金额比例(双向)"],
    ])
    for c in codes:
        _write_tbl(std_root / f"pack_A/raw_daily/{c}.json", ["date", "open", "high", "low", "close", "volume", "amount"], [raw_by_s[c][d] for d in ds], meta={"source_id": "TEST"})
        _write_tbl(std_root / f"pack_A/adjustment_factors/{c}.json", ["date", "factor"], [[ds[0], 1.0]])
        _write_tbl(std_root / f"pack_B/st_daily/{c}.json", ["date", "is_st"], [[d, 0] for d in ds])
        _write_tbl(std_root / f"pack_B/price_limits/{c}.json", ["date", "is_st", "limit_up", "limit_down", "no_limit"], [pl_by_s[c][d] for d in ds])
    return raw_by_s, {r[0]: {"open": r[1], "close": r[4]} for r in sw_rows}


def _make_mem_env(codes: list[str], n_days: int = 120, start: datetime.date = datetime.date(2020, 3, 2)):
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
        raw_prices[c] = {d: {"open": 10.0, "high": 10.5, "low": 9.5, "close": 10.0, "volume": 1e6, "amount": 5e7} for d in ds}
        price_limits[c] = {d: {"is_st": 0, "limit_up": 11.0, "limit_down": 9.0, "no_limit": False} for d in ds}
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


class TestSeasonalPressureFixes(unittest.TestCase):
    """覆盖 8 项审查修复的边界与端到端验收测试。"""

    def test_item1_dynamic_minute_loading_and_four_readiness_cases(self) -> None:
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        ds = _weekdays(datetime.date(2020, 4, 1), 30)  # 全落 4-8 月窗口
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            std = root / "std"
            _build_synthetic_std_root(std, codes, ds)

            # 1) 无数据 & 虚假非空字典均应拦截
            inv0, gap0, _, _ = load_and_audit_power_minutes(
                root, std_root=std, start_date=ds[0], cutoff_date=ds[-1],
                supplied_sw_minutes={"2020-04-01": []}, supplied_stock_minutes={"SSE_600001": {}},
            )
            self.assertFalse(inv0["empirical_readiness"]["data_sufficient_for_empirical_backtest"])
            self.assertEqual(inv0["empirical_readiness"]["power_stock_minute_seasonal_coverage_pct"], 0.0)
            self.assertEqual(gap0["blocking_status"], "BLOCKED_INSUFFICIENT_MINUTE_DATA")

            # 2) 部分数据（仅 1/4 只股票=25% 完整分钟数据）必须拦截
            part_dir = root / "part_min"
            for d in ds:
                p = part_dir / "600001" / f"{d}.json"
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(json.dumps({
                    "code": "600001", "date": d, "source": "eastmoney-klt5", "granularity": 5,
                    "items": _build_grid_items(EXPECTED_5M_GRID, 10.0, {"10:30": 9.8, "14:30": 9.9}),
                }), encoding="utf-8")
            inv_part, gap_part, _, _ = load_and_audit_power_minutes(
                root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_minute_dirs=[part_dir],
            )
            self.assertFalse(inv_part["empirical_readiness"]["data_sufficient_for_empirical_backtest"])
            self.assertEqual(inv_part["empirical_readiness"]["power_stock_minute_seasonal_coverage_pct"], 25.0)
            self.assertEqual(gap_part["blocking_status"], "BLOCKED_PARTIAL_MINUTE_DATA")

            # 3) 仅个股完整分钟（SW801160 为 0%），启用等权板块回退自动通过 Gate 0 并运行事件引擎
            ew_dir = root / "ew_min"
            for idx, d in enumerate(ds):
                is_ev = (idx == 10)
                for k, c in enumerate(codes):
                    code6 = c.split("_")[1]
                    p = ew_dir / code6 / f"{d}.json"
                    p.parent.mkdir(parents=True, exist_ok=True)
                    c1030 = (9.80 if k < 3 else 10.05) if is_ev else 10.0
                    c1430 = (9.95 - 0.05 * k) if is_ev else 10.0
                    p.write_text(json.dumps({
                        "code": code6, "date": d, "source": "eastmoney-klt5", "granularity": 5,
                        "items": _build_grid_items(
                            EXPECTED_5M_GRID, 10.0,
                            {"10:00": 10.05, "10:30": c1030, "14:30": c1430},
                            extra_items=[{"time": "12:00", "price": 99.0, "volume": 100}],  # 午休点必须被标准化剔除
                        ),
                    }), encoding="utf-8")
            out_ew = root / "out_ew"
            res_ew = run_pressure_study_once(
                out_ew, repo_root=root, std_root=std, start_date=ds[0], cutoff_date=ds[-1],
                extra_minute_dirs=[ew_dir], n_boot=50,
            )
            er_ew = res_ew["inventory"]["empirical_readiness"]
            self.assertTrue(er_ew["data_sufficient_for_empirical_backtest"])
            self.assertEqual(er_ew["sw801160_minute_seasonal_coverage_pct"], 0.0)
            self.assertEqual(er_ew["pit_ew_eligible_coverage_pct"], 100.0)
            self.assertEqual(er_ew["sector_sequence_mode"], "FIXED_PIT_EW_MINUTE")
            self.assertEqual(res_ew["events_res"]["comparable_count"], 1)
            self.assertEqual(res_ew["events_res"]["events"][0]["sector_source"], "FIXED_PIT_EW_MINUTE")

            # 4) 完整数据（SW801160 完整 240 根 1m 从临时 SQLite 库加载 + 个股目录），自动放行并优先采用 SW801160_MINUTE
            dbp = root / "full_sw.db"
            conn = sqlite3.connect(dbp)
            conn.execute("CREATE TABLE md_instrument (instrument_id TEXT PRIMARY KEY, exchange TEXT, code TEXT)")
            conn.execute("CREATE TABLE md_source (source_id TEXT PRIMARY KEY, clock_semantics TEXT, granularity TEXT)")
            conn.execute(
                "CREATE TABLE md_minute_bar (instrument_id TEXT, trade_date TEXT, interval_end INTEGER, "
                "source_id TEXT, revision INTEGER, granularity_seconds INTEGER, open_u INTEGER, high_u INTEGER, low_u INTEGER, close_u INTEGER, "
                "volume_raw INTEGER, volume_unit TEXT, amount_u INTEGER)"
            )
            conn.execute("INSERT INTO md_instrument VALUES ('SW.801160', 'SW', '801160')")
            conn.execute("INSERT INTO md_source VALUES ('raw_eastmoney_1m', 'shanghai_interval_end', '1m')")
            sql_rows = []
            for idx, d in enumerate(ds):
                ov = {"10:00": 1005.0, "10:30": 988.0 if idx == 10 else 1002.0, "14:30": 996.0 if idx == 10 else 1003.0}
                for hhmm in EXPECTED_1M_OHLCV_GRID:
                    px = ov.get(hhmm, 1000.0 if hhmm <= "10:30" or idx != 10 else 995.0)
                    ts_ms = int(datetime.datetime.fromisoformat(f"{d}T{hhmm}:00+08:00").timestamp() * 1000)
                    pu = int(round(px * 10000))
                    sql_rows.append((d, ts_ms, pu, pu, pu, pu))
            conn.executemany(
                "INSERT INTO md_minute_bar VALUES ('SW.801160', ?, ?, 'raw_eastmoney_1m', 1, 60, ?, ?, ?, ?, 100, 'share', 10000000)",
                sql_rows,
            )
            conn.commit()
            conn.close()

            out_full = root / "out_full"
            res_full = run_pressure_study_once(
                out_full, repo_root=root, std_root=std, start_date=ds[0], cutoff_date=ds[-1],
                extra_minute_dirs=[ew_dir], extra_sqlite_paths=[dbp], n_boot=50,
            )
            er_full = res_full["inventory"]["empirical_readiness"]
            self.assertTrue(er_full["data_sufficient_for_empirical_backtest"])
            self.assertEqual(er_full["sw801160_minute_seasonal_coverage_pct"], 100.0)
            self.assertEqual(er_full["sector_sequence_mode"], "SW801160_MINUTE")
            self.assertEqual(res_full["events_res"]["events"][0]["sector_source"], "SW801160_MINUTE")

    def test_item2_morning_registration_invariant_to_afternoon_deletion_and_mutation(self) -> None:
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        uni, sw_daily, ds = _make_mem_env(codes, n_days=120)
        proto = build_frozen_protocol()
        d1, d_cool, d2 = ds[40], ds[45], ds[51]

        sw_m: dict[str, list[dict[str, Any]]] = {}
        st_m: dict[str, dict[str, list[dict[str, Any]]]] = {c: {} for c in codes}
        for d in (d1, d_cool, d2):
            sw_m[d] = [{"time": "09:35", "close": 1000.0}, {"time": "10:00", "close": 1004.0}, {"time": "10:30", "close": 988.0}, {"time": "14:30", "close": 995.0}]
            for k, c in enumerate(codes):
                st_m[c][d] = [{"time": "09:35", "close": 10.0}, {"time": "10:00", "close": 10.05}, {"time": "10:30", "close": 9.80}, {"time": "14:30", "close": 10.10 - 0.05 * k}]

        base = detect_events_and_score_candidates(uni, sw_daily, sw_m, st_m, proto)
        self.assertEqual([e["event_date"] for e in base["events"]], [d1, d2])

        # 删除 d1 全部下午数据（>10:30），上午事件 d1 仍必须登记并启动 10 日冷却，d_cool 仍被抑制
        sw_del = copy.deepcopy(sw_m)
        st_del = copy.deepcopy(st_m)
        sw_del[d1] = [b for b in sw_del[d1] if b["time"] <= "10:30"]
        for c in codes:
            st_del[c][d1] = [b for b in st_del[c][d1] if b["time"] <= "10:30"]
        res_del = detect_events_and_score_candidates(uni, sw_daily, sw_del, st_del, proto)
        self.assertEqual([e["event_date"] for e in res_del["events"]], [d1, d2])
        self.assertTrue(res_del["events"][0]["registered_at_1030"])
        self.assertEqual(res_del["events"][0]["status"], "SECTOR_1430_MISSING")
        self.assertEqual(res_del["events"][0]["morning_drawdown"], base["events"][0]["morning_drawdown"])
        self.assertEqual(res_del["events"][0]["breadth_1030"], base["events"][0]["breadth_1030"])

        # 篡改 d1 下午数据，上午登记事件、早盘回撤与广度必须逐字段一致
        sw_mut = copy.deepcopy(sw_m)
        sw_mut[d1][-1]["close"] = 1500.0
        res_mut = detect_events_and_score_candidates(uni, sw_daily, sw_mut, st_m, proto)
        self.assertEqual([e["event_date"] for e in res_mut["events"]], [d1, d2])
        self.assertEqual(res_mut["events"][0]["morning_drawdown"], base["events"][0]["morning_drawdown"])
        self.assertEqual(res_mut["events"][0]["breadth_1030"], base["events"][0]["breadth_1030"])

        # 等权板块模式下删除 d1 下午数据，10:30 登记与冷却同样保持不变
        base_ew = detect_events_and_score_candidates(uni, sw_daily, {}, st_m, proto)
        del_ew = detect_events_and_score_candidates(uni, sw_daily, {}, st_del, proto)
        self.assertEqual([e["event_date"] for e in base_ew["events"]], [d1, d2])
        self.assertEqual([e["event_date"] for e in del_ew["events"]], [d1, d2])
        self.assertEqual(del_ew["events"][0]["status"], "SECTOR_1430_MISSING")
        self.assertEqual(del_ew["events"][0]["breadth_1030"], base_ew["events"][0]["breadth_1030"])

    def test_item3_missing_daily_keeps_frozen_denominator_distinct_from_suspension(self) -> None:
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        uni, sw_daily, ds = _make_mem_env(codes, n_days=100)
        proto = build_frozen_protocol()
        d_ev = ds[40]
        sw_m = {d_ev: [{"time": "09:35", "close": 1000.0}, {"time": "10:00", "close": 1005.0}, {"time": "10:30", "close": 988.0}, {"time": "14:30", "close": 995.0}]}
        st_m = {
            c: {d_ev: [{"time": "09:35", "close": 10.0}, {"time": "10:00", "close": 10.02}, {"time": "10:30", "close": 9.80}, {"time": "14:30", "close": 9.95}]}
            for c in codes
        }
        # 复现场景：4 只成分中 2 只下跌，2 只缺当日日线（标记 S_MISSING_BAR_ONLY，非确认停牌）
        uni["raw_prices"]["SSE_600003"].pop(d_ev)
        uni["raw_prices"]["SSE_600004"].pop(d_ev)
        uni["susp_lookup"]["SSE_600003"] = [{"suspend_date": d_ev, "suspend_end": d_ev, "is_suspended": None, "source_id": "S_MISSING_BAR_ONLY"}]

        res = detect_events_and_score_candidates(uni, sw_daily, sw_m, st_m, proto)
        self.assertEqual(res["events"], [])
        self.assertTrue(any(x["status"] == "UNVERIFIABLE_MISSING_1030" and x["denom"] == 4 and x["missing_daily"] == 2 for x in res["audit_log"]))

        # 等权回退亦不得将 2 只缺日线当作 2/2=100% 覆盖
        src_ew, _, diag_ew = resolve_sector_minute_series(d_ev, codes, {}, st_m, uni["raw_prices"], proto, susp_lookup=uni["susp_lookup"])
        self.assertEqual(src_ew, "DATA_INSUFFICIENT")
        self.assertEqual(diag_ew["denominator"], 4)

        # 对照：若 1 只为确认停牌（is_suspended=1）、其余 2 跌 1 涨，分母冻结为 3（2/3>50%）可正常触发
        uni["raw_prices"]["SSE_600004"][d_ev] = {"open": 10.0, "high": 10.5, "low": 9.5, "close": 10.1, "volume": 1e6, "amount": 5e7}
        st_m["SSE_600004"][d_ev][2]["close"] = 10.10
        uni["susp_lookup"]["SSE_600003"] = [{"suspend_date": d_ev, "suspend_end": d_ev, "is_suspended": 1, "source_id": "S_BAOSTOCK"}]
        res_susp = detect_events_and_score_candidates(uni, sw_daily, sw_m, st_m, proto)
        self.assertEqual(len(res_susp["events"]), 1)
        self.assertEqual(res_susp["events"][0]["breadth_1030"]["denom"], 3)

    def test_item4_gate1_separates_closed_rejected_tail_open_and_unverifiable_exit(self) -> None:
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        uni, sw_daily, ds = _make_mem_env(codes, n_days=100)
        proto = build_frozen_protocol()
        d_ev = ds[40]
        sw_m = {d_ev: [{"time": "09:35", "close": 1000.0}, {"time": "10:00", "close": 1005.0}, {"time": "10:30", "close": 988.0}, {"time": "14:30", "close": 996.0}]}
        st_m = {
            c: {d_ev: [{"time": "09:35", "close": 10.0}, {"time": "10:00", "close": 10.05}, {"time": "10:30", "close": 9.80 if k < 3 else 10.05}, {"time": "14:30", "close": 10.20 - 0.05 * k}]}
            for k, c in enumerate(codes)
        }
        # 在 t-3 压低 600004 使 D 组固定选中 [SSE_600004, SSE_600001]，与 C 组 [SSE_600001, SSE_600002] 分离
        uni["stocks_hfq"]["SSE_600004"]["close"][37] = 8.0
        uni["raw_prices"]["SSE_600004"][ds[37]]["close"] = 8.0
        ev_res = detect_events_and_score_candidates(uni, sw_daily, sw_m, st_m, proto)
        self.assertEqual(ev_res["comparable_count"], 1)
        self.assertIn("SSE_600004", ev_res["events"][0]["group_D_codes"])
        self.assertNotIn("SSE_600004", ev_res["events"][0]["group_C_codes"])

        # 1) 正常闭环 + 真拒单（600002 涨停开盘拒单留现金，600001 正常闭环）
        uni_closed = copy.deepcopy(uni)
        uni_closed["raw_prices"]["SSE_600002"][ds[41]]["open"] = 11.0
        g1_ok = run_gate1_information_test(uni_closed, ev_res["events"], proto, cutoff_date=ds[60], n_boot=50)
        self.assertEqual(g1_ok["eventN"], 1)
        self.assertEqual(g1_ok["actual_exposure_means_pct"]["C_exp_pct"], 50.0)

        # 2) 尾部未完成持仓（cutoff=d+3，已买约 74,000 元但未到 D+5 平仓）绝不能填 0% 收益与 0% 暴露
        g1_tail = run_gate1_information_test(uni, ev_res["events"], proto, cutoff_date=ds[43], n_boot=50)
        self.assertEqual(g1_tail["eventN"], 0)
        self.assertEqual(g1_tail["tail_open_events_count"], 1)
        inc_c = g1_tail["incomplete_events"][0]["group_C"]
        self.assertEqual(inc_c["outcome_status"], "OPEN_TAIL_INCOMPLETE")
        self.assertGreater(inc_c["invested_cost_total"], 70000.0)
        self.assertEqual(inc_c["actual_exposure_pct"], 100.0)
        self.assertIsNone(inc_c["cash_inclusive_net_ret_pct"])

        # 3) 退出不可核验（删除 D 组选中股 600004 在 D+5 的涨跌停记录 -> OPEN_UNVERIFIABLE_EXIT）
        uni_unv = copy.deepcopy(uni)
        uni_unv["price_limits"]["SSE_600004"].pop(ds[45])
        g1_unv = run_gate1_information_test(uni_unv, ev_res["events"], proto, cutoff_date=ds[60], n_boot=50)
        self.assertEqual(g1_unv["eventN"], 0)  # A/B/C/D 保持同事件集合可比，不得仅剔除 D 或部分 B 种子
        self.assertEqual(g1_unv["unverifiable_exit_events_count"], 1)
        self.assertFalse(g1_unv["gate1_checks"]["no_unverifiable_exits"])
        inc_d = g1_unv["incomplete_events"][0]["group_D"]
        self.assertEqual(inc_d["outcome_status"], "OPEN_UNVERIFIABLE_EXIT")
        self.assertGreater(inc_d["invested_cost_total"], 70000.0)
        self.assertGreater(inc_d["actual_exposure_pct"], 0.0)
        self.assertIsNone(inc_d["cash_inclusive_net_ret_pct"])

    def test_item5_year_cluster_gate_blocks_when_crossing_zero_or_insufficient(self) -> None:
        proto = build_frozen_protocol()
        ev_ok = {"clusters_n": 24, "mean": 1.2, "ci95": [0.4, 2.0], "p_two_sided": 0.002}
        subs = {k: {"c_minus_d_pct": 1.0, "c_minus_a_pct": 1.0} for k in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025")}
        fdr_ok = {k: 0.01 for k in ("C_vs_D_event", "C_vs_A_event", "C_vs_B_event", "C_vs_D_year", "C_vs_A_year", "C_vs_B_year")}

        # 受控测试：事件簇全过，但年份簇区间跨 0 且 p=0.9 -> 必须 FAIL_STOP
        yr_bad = {"clusters_n": 5, "mean": 0.5, "ci95": [-0.6, 1.8], "p_two_sided": 0.9}
        yr_ok = {"clusters_n": 5, "mean": 1.0, "ci95": [0.3, 1.7], "p_two_sided": 0.01}
        fdr_bad = {**fdr_ok, "C_vs_D_year": 0.9}
        gates_b, passed_b, status_b = evaluate_gate1_checks(24, 150.0, ev_ok, ev_ok, ev_ok, yr_bad, yr_ok, yr_ok, 95.0, fdr_bad, subs, 0, proto)
        self.assertFalse(passed_b)
        self.assertFalse(gates_b["c_beats_d_year_cluster"])
        self.assertEqual(status_b, "GATE1_FAIL_STOP")

        # 年份簇 < 4 -> 必须判为证据不足且不通过
        yr_few = {"clusters_n": 3, "mean": 1.0, "ci95": [None, None], "p_two_sided": None}
        gates_f, passed_f, status_f = evaluate_gate1_checks(24, 150.0, ev_ok, ev_ok, ev_ok, yr_few, yr_few, yr_few, 95.0, fdr_ok, subs, 0, proto)
        self.assertFalse(passed_f)
        self.assertFalse(gates_f["enough_year_clusters"])
        self.assertEqual(status_f, "INSUFFICIENT_EVIDENCE")

        # 端到端构造：5 年 35 次事件，事件簇 CI>0 且样本充足，但后 2 年 C 负于 D 致年份簇 CI 跨 0 -> 必须拦截且禁入第二关
        codes = [f"SSE_6000{k:02d}" for k in range(1, 13)]
        ds_all = _weekdays(datetime.date(2020, 4, 1), 1500)
        season_ds = [d for d in ds_all if "04-01" <= d[5:] <= "08-31"]
        ev_indices = [i for i in range(10, len(season_ds) - 10, 15)][:35]

        def _mut_mixed(raw_by_s, _pl):
            for e_k, idx in enumerate(ev_indices):
                yr = int(season_ds[idx][:4])
                for k, c in enumerate(codes):
                    if k >= 6:
                        raw_by_s[c][season_ds[idx - 3]][4] = 8.5
                    for h in range(1, 6):
                        spread = 0.50 * (((k + e_k) % 4) - 1.5)
                        base_win = 10.40 + spread if yr <= 2022 else 10.25 + spread
                        base_lose = 9.75 + spread if yr <= 2022 else 10.45 + spread
                        raw_by_s[c][season_ds[idx + h]][4] = round(base_win if (k < 6) else base_lose, 4)
                        if h == 1:
                            raw_by_s[c][season_ds[idx + h]][1] = 10.0

        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            std = root / "std"
            _build_synthetic_std_root(std, codes, season_ds, out_uni_mutator=_mut_mixed)
            min_dir = root / "min"
            ev_set = {season_ds[i] for i in ev_indices}
            for d in season_ds:
                is_ev = d in ev_set
                p_sw = min_dir / "801160" / f"{d}.json"
                p_sw.parent.mkdir(parents=True, exist_ok=True)
                sw_ov = {"10:00": 1004.0, "10:30": 988.0 if is_ev else 1002.0, "14:30": 996.0 if is_ev else 1003.0}
                p_sw.write_text(json.dumps({
                    "code": "801160", "date": d, "source": "eastmoney-klt5", "granularity": 5,
                    "items": _build_grid_items(EXPECTED_5M_GRID, 1000.0 if is_ev else 1002.0, sw_ov, volume=None),
                }), encoding="utf-8")
                for k, c in enumerate(codes):
                    c6 = c.split("_")[1]
                    p_st = min_dir / c6 / f"{d}.json"
                    p_st.parent.mkdir(parents=True, exist_ok=True)
                    st_ov = {"10:00": 10.05, "10:30": (9.98 if k < 6 else 9.75) if is_ev else 10.0, "14:30": (10.20 if k < 6 else 9.78) if is_ev else 10.0}
                    p_st.write_text(json.dumps({
                        "code": c6, "date": d, "source": "eastmoney-klt5", "granularity": 5,
                        "items": _build_grid_items(EXPECTED_5M_GRID, 10.0, st_ov, volume=None),
                    }), encoding="utf-8")
            res = run_pressure_study_once(root / "out", repo_root=root, std_root=std, start_date=season_ds[0], cutoff_date=season_ds[-1], extra_minute_dirs=[min_dir], n_boot=120)
            self.assertTrue(res["gate1"]["gate1_checks"]["c_beats_d_positive"])
            self.assertFalse(res["gate1"]["gate1_checks"]["c_beats_d_year_cluster"])
            self.assertFalse(res["gate1"]["gate1_passed"])
            self.assertIsNone(res["gate2"])
            self.assertEqual(res["verdict"]["conclusion_state"], "FAIL_PROTOTYPE")

    def test_item6_and_item7_reconcile_zero_and_four_verdict_states(self) -> None:
        def _acc(rec_diff: Any, cagr: float = 5.0, rel: str = "RELIABLE") -> dict[str, Any]:
            return {"valuation_reliability": rel, "total_net_pnl": 10000.0, "profit_factor": 1.8, "cagr_pct": cagr, "reconcile_diff": rec_diff}

        def _g2(c_rec: Any) -> dict[str, Any]:
            return {
                "main_accounts": {"A_ALL_EW": _acc(0.0, 2.0), "B_RANDOM_HALF": _acc(0.0, 2.5), "C_ABSORPTION_HALF": _acc(c_rec, 6.0), "D_RET3D_HALF": _acc(0.0, 3.0)},
                "cost_2x_accounts": {"C_ABSORPTION_HALF": _acc(0.0, 3.0)},
                "b_100seeds_cagr_summary": {"c_percentile_in_b": 96.0},
                "c_concentration_sensitivity": {"drop_top3_stocks": _acc(0.0, 2.0), "drop_top3_years": _acc(0.0, 2.0)},
            }

        # Item 6: reconcile_diff == 0.0 与 1e-6 必须通过；None / 超差 / NaN 必须失败
        self.assertTrue(evaluate_gate2_acceptance(_g2(0.0)))
        self.assertTrue(evaluate_gate2_acceptance(_g2(1e-6)))
        self.assertFalse(evaluate_gate2_acceptance(_g2(None)))
        self.assertFalse(evaluate_gate2_acceptance(_g2(0.02)))
        self.assertFalse(evaluate_gate2_acceptance(_g2(float("nan"))))

        # Item 7: 4 种结论分支均不崩溃且不混淆“证据不足”与“明确失败”
        proto = build_frozen_protocol()
        inv_base = {
            "audited_range": {"start_date": "2010-01-01", "cutoff_date": "2026-11-26"},
            "power_universe_counts": {"union_e": 4, "pit_active_in_season": 4, "covered_minute_stocks": 4},
            "seasonal_trading_days_count": 30,
            "local_minute_sources": {"data_minutes": {}, "temp_untracked_minutes_20261117": {}, "market_local_pilot_db": {}},
            "daily_companion_coverage": {"raw_daily_coverage_pct": 100.0, "sw801160_actual_range": ["2020-01-01", "2020-12-31"], "sw801160_daily_rows": 200, "sw801160_missing_in_season_count": 0},
            "normalization_audit": {"timezone": "Asia/Shanghai (+08:00)", "minute_timestamp_semantics": {"eastmoney_klt1_and_tencent_m1": "end", "legacy_data_minutes_242pts": "hhmm"}, "lunch_break_handling": "ok", "call_auction_handling": "ok", "price_adjustment": "raw", "volume_and_amount_units": {"ds_20261128_v2_raw_daily": "ok", "live_1m_fetcher_contract": "ok"}},
            "empirical_readiness": {"data_sufficient_for_empirical_backtest": True, "power_stock_minute_seasonal_coverage_pct": 100.0, "sw801160_minute_seasonal_coverage_pct": 100.0, "effective_sector_minute_coverage_pct": 100.0, "sector_sequence_mode": "SW801160_MINUTE"},
        }
        gap = {"blocking_status": "READY", "summary": {"total_gap_items": 0, "sector_gap_items": 0, "stock_minute_gap_items": 0}}
        pref = {"status": "PASS", "scenarios": {}}
        anc = {"settlement_components_verified": True, "b06_fee_anchor_buy_10k_2024": 5.1, "b06_fee_anchor_sell_10k_2024": 10.1}

        # 1) 数据不足
        inv_no_data = copy.deepcopy(inv_base)
        inv_no_data["empirical_readiness"]["data_sufficient_for_empirical_backtest"] = False
        v1 = build_acceptance_verdict(inv_no_data, gap, {"gate1_status": "NOT_RUN_BLOCKED_AT_GATE0"}, None, None, pref, anc)
        self.assertEqual(v1["conclusion_state"], "DATA_INSUFFICIENT")
        self.assertNotIn("engineering_correct", v1["layers_strictly_separated"])

        # 2) 零可比事件（无 paired_comparisons 键）不触发 KeyError，且判 INSUFFICIENT_EVIDENCE
        g1_zero = {"gate1_status": "STOP_NO_COMPARABLE_EVENTS", "gate1_passed": False, "rawN": 0, "hitN": 0, "effectiveN_event_kish": 0.0, "effectiveN_year_kish": 0.0, "stockN": 0, "eventN": 0}
        v2 = build_acceptance_verdict(inv_base, gap, g1_zero, None, None, pref, anc)
        self.assertEqual(v2["conclusion_state"], "INSUFFICIENT_EVIDENCE")
        self.assertEqual(v2["bottleneck"], "INSUFFICIENT_EVIDENCE_GATE1")
        md2 = render_markdown_report(proto, inv_base, gap, {"comparable_count": 0}, g1_zero, None, None, pref, anc, v2)
        self.assertIn("INSUFFICIENT_EVIDENCE", md2)

        # 3) 样本充足但第一关明确失败 -> FAIL_PROTOTYPE
        g1_fail = {
            "gate1_status": "GATE1_FAIL_STOP", "gate1_passed": False, "rawN": 60, "hitN": 20,
            "effectiveN_event_kish": 120.0, "effectiveN_year_kish": 120.0, "stockN": 8, "eventN": 25, "year_clusters_n": 5,
            "group_means_pct": {"A_ret_pct": 0.1, "B_mean_ret_pct": 0.1, "C_ret_pct": -0.2, "D_ret_pct": 0.3},
            "paired_comparisons": {"C_minus_D_event": {"mean": -0.5, "ci95": [-1.0, 0.0]}, "C_minus_A_event": {"mean": -0.3, "ci95": [-0.8, 0.1]}, "C_minus_B_event": {"mean": -0.3, "ci95": [-0.8, 0.1]}, "C_minus_D_year_cluster": {"mean": -0.5, "ci95": [-1.2, 0.2], "p_two_sided": 0.6}, "C_minus_A_year_cluster": {"mean": -0.3, "ci95": [-1.0, 0.2], "p_two_sided": 0.5}, "c_percentile_in_b_100seeds": 15.0, "bh_fdr_q": {}},
            "component_associations": {},
        }
        v3 = build_acceptance_verdict(inv_base, gap, g1_fail, None, None, pref, anc)
        self.assertEqual(v3["conclusion_state"], "FAIL_PROTOTYPE")
        self.assertIn("FAIL_PROTOTYPE", render_markdown_report(proto, inv_base, gap, {"comparable_count": 25}, g1_fail, None, None, pref, anc, v3))

        # 4) 通过 -> PASS_HISTORICAL_PRESCREEN
        g1_pass = {**g1_fail, "gate1_status": "GATE1_PASS", "gate1_passed": True}
        v4 = build_acceptance_verdict(inv_base, gap, g1_pass, _g2(0.0), {"scenarios": [{"scenario_id": "base", "mean_fill_ratio_pct": 100, "mean_open_participation_pct": 5, "mean_estimated_impact_slippage_bps": 10, "mean_exit_extension_days": 0}]}, pref, anc)
        self.assertEqual(v4["conclusion_state"], "PASS_HISTORICAL_PRESCREEN")
        self.assertIn("PASS_HISTORICAL_PRESCREEN", render_markdown_report(proto, inv_base, gap, {"comparable_count": 25}, g1_pass, None, None, pref, anc, v4))

    def test_item8_full_gate2_ledgers_nav_and_100seeds_disk_recomputation(self) -> None:
        # 端到端构造临时 std_root + 分钟目录，穿透三关并验证从落盘 JSON 独立复算净收益、回撤与现金勾稽
        codes = [f"SSE_6000{k:02d}" for k in range(1, 13)]
        ds = _weekdays(datetime.date(2020, 4, 1), 1100)  # ~4.2年
        # 仅保留 4-8 月为测试日历以在轻量合成数据中达到 >=80% 分钟覆盖
        season_ds = [d for d in ds if "04-01" <= d[5:] <= "08-31"]
        ev_indices = [i for i in range(10, len(season_ds) - 10, 15)][:24]

        def _mutate_daily(raw_by_s, _pl_by_s):
            for e_k, idx in enumerate(ev_indices):
                for k, c in enumerate(codes):
                    if k >= 6:
                        raw_by_s[c][season_ds[idx - 3]][4] = 8.5
                    for h in range(1, 6):
                        px = (10.35 + 0.04 * ((k + e_k) % 4)) if k < 6 else (9.72 + 0.03 * ((k + e_k) % 3))
                        raw_by_s[c][season_ds[idx + h]][4] = px
                        if h == 1:
                            raw_by_s[c][season_ds[idx + h]][1] = 10.0

        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            std = root / "std"
            _build_synthetic_std_root(std, codes, season_ds, out_uni_mutator=_mutate_daily)
            min_dir = root / "minutes_all"
            ev_set = {season_ds[i] for i in ev_indices}
            for d in season_ds:
                is_ev = d in ev_set
                p_sw = min_dir / "801160" / f"{d}.json"
                p_sw.parent.mkdir(parents=True, exist_ok=True)
                sw_ov = {"10:00": 1004.0, "10:30": 988.0 if is_ev else 1002.0, "14:30": 996.0 if is_ev else 1003.0}
                p_sw.write_text(json.dumps({
                    "code": "801160", "date": d, "source": "eastmoney-klt5", "granularity": 5,
                    "items": _build_grid_items(EXPECTED_5M_GRID, 1000.0 if is_ev else 1002.0, sw_ov, volume=None),
                }), encoding="utf-8")
                for k, c in enumerate(codes):
                    code6 = c.split("_")[1]
                    p_st = min_dir / code6 / f"{d}.json"
                    p_st.parent.mkdir(parents=True, exist_ok=True)
                    trough = (9.98 if k < 6 else 9.75) if is_ev else 10.0
                    c1430 = (10.20 if k < 6 else 9.78) if is_ev else 10.0
                    p_st.write_text(json.dumps({
                        "code": code6, "date": d, "source": "eastmoney-klt5", "granularity": 5,
                        "items": _build_grid_items(
                            EXPECTED_5M_GRID, 10.0,
                            {"10:00": 10.05, "10:30": trough, "14:30": c1430},
                            volume=1e5, amount=2e6,
                        ),
                    }), encoding="utf-8")

            out_dir = root / "out"
            res = run_pressure_study_once(
                out_dir, repo_root=root, std_root=std, start_date=season_ds[0], cutoff_date=season_ds[-1],
                extra_minute_dirs=[min_dir], n_boot=120,
            )
            self.assertEqual(res["verdict"]["conclusion_state"], "PASS_HISTORICAL_PRESCREEN")
            recomp = verify_gate2_artifacts_from_disk(out_dir)
            self.assertEqual(recomp["status"], "PASS", recomp)
            self.assertEqual(recomp["b_seeds_count"], 100)

    def test_p1_incomplete_3pt_missing_peak_trough_and_duplicate_timestamps_blocked(self) -> None:
        """复现并拦截：仅3点/缺失中间峰谷/缺失评分点/频率不符/重复时点不得判为就绪或无事件。"""
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        ds = _weekdays(datetime.date(2020, 4, 1), 25)
        ev_d = ds[10]
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            std = root / "std"
            _build_synthetic_std_root(std, codes, ds)

            def _write_case(sub: str, sw_items_fn, st_items_fn, gran: int = 5) -> pathlib.Path:
                mdir = root / sub
                for d in ds:
                    is_ev = (d == ev_d)
                    p_sw = mdir / "801160" / f"{d}.json"
                    p_sw.parent.mkdir(parents=True, exist_ok=True)
                    p_sw.write_text(json.dumps({
                        "code": "801160", "date": d, "source": "eastmoney-klt5" if gran == 5 else "eastmoney-klt1",
                        "granularity": gran, "clock_semantics": "shanghai_interval_end",
                        "items": sw_items_fn(d, is_ev),
                    }), encoding="utf-8")
                    for k, c in enumerate(codes):
                        c6 = c.split("_")[1]
                        p_st = mdir / c6 / f"{d}.json"
                        p_st.parent.mkdir(parents=True, exist_ok=True)
                        p_st.write_text(json.dumps({
                            "code": c6, "date": d, "source": "eastmoney-klt5" if gran == 5 else "eastmoney-klt1",
                            "granularity": gran, "clock_semantics": "shanghai_interval_end",
                            "items": st_items_fn(d, is_ev, k),
                        }), encoding="utf-8")
                return mdir

            # 1) 完整 5m 序列含 1.96% 上午回撤（10.20 -> 10.00 = -1.9608%）：应 100% 就绪且检出事件
            full_dir = _write_case(
                "full_196",
                lambda _d, is_ev: _build_grid_items(EXPECTED_5M_GRID, 10.0, {"10:00": 10.20, "10:30": 10.00, "14:30": 10.05} if is_ev else None),
                lambda _d, is_ev, k: _build_grid_items(EXPECTED_5M_GRID, 10.0, {"10:00": 10.20, "10:30": 9.95 if k < 3 else 10.05, "14:30": 10.10 - 0.04 * k} if is_ev else None),
            )
            res_full = run_pressure_study_once(root / "out_full", repo_root=root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_minute_dirs=[full_dir], n_boot=30)
            self.assertTrue(res_full["inventory"]["empirical_readiness"]["data_sufficient_for_empirical_backtest"])
            self.assertEqual(res_full["inventory"]["empirical_readiness"]["sw801160_minute_seasonal_coverage_pct"], 100.0)
            self.assertEqual(res_full["events_res"]["comparable_count"], 1)
            self.assertAlmostEqual(res_full["events_res"]["events"][0]["morning_drawdown"]["max_drawdown"], 0.20 / 10.20, places=5)

            # 2) 仅保留 09:35, 10:30, 14:30 三点（删除 10:00 峰值致回撤消失）：必须识别为数据不足，不得判就绪或“没有事件”
            dir_3pt = _write_case(
                "only_3pt",
                lambda _d, is_ev: [{"time": "09:35", "price": 10.0}, {"time": "10:30", "price": 10.0}, {"time": "14:30", "price": 10.05 if is_ev else 10.0}],
                lambda _d, is_ev, k: [{"time": "09:35", "price": 10.0}, {"time": "10:30", "price": (9.95 if k < 3 else 10.05) if is_ev else 10.0}, {"time": "14:30", "price": (10.10 - 0.04 * k) if is_ev else 10.0}],
            )
            inv_3pt, gap_3pt, _, _ = load_and_audit_power_minutes(root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_minute_dirs=[dir_3pt])
            self.assertFalse(inv_3pt["empirical_readiness"]["data_sufficient_for_empirical_backtest"])
            self.assertEqual(inv_3pt["empirical_readiness"]["sw801160_minute_seasonal_coverage_pct"], 0.0)
            self.assertEqual(inv_3pt["empirical_readiness"]["power_stock_minute_seasonal_coverage_pct"], 0.0)
            self.assertEqual(gap_3pt["blocking_status"], "BLOCKED_PARTIAL_MINUTE_DATA")

            # 3) 单纯缺失中间峰谷 10:00（47/48 根）、或缺失 10:30 / 14:30 评分点、或重复时点（49 根含两个 10:00）：均须拦截
            dir_no_peak = _write_case(
                "no_peak",
                lambda _d, _ev: [b for b in _build_grid_items(EXPECTED_5M_GRID, 10.0) if b["time"] != "10:00"],
                lambda _d, _ev, _k: [b for b in _build_grid_items(EXPECTED_5M_GRID, 10.0) if b["time"] != "10:00"],
            )
            dir_no_1430 = _write_case(
                "no_1430",
                lambda _d, _ev: [b for b in _build_grid_items(EXPECTED_5M_GRID, 10.0) if b["time"] != "14:30"],
                lambda _d, _ev, _k: [b for b in _build_grid_items(EXPECTED_5M_GRID, 10.0) if b["time"] != "14:30"],
            )
            dir_dup = _write_case(
                "dup_1000",
                lambda _d, _ev: _build_grid_items(EXPECTED_5M_GRID, 10.0, extra_items=[{"time": "10:00", "price": 10.20}]),
                lambda _d, _ev, _k: _build_grid_items(EXPECTED_5M_GRID, 10.0, extra_items=[{"time": "10:00", "price": 10.20}]),
            )
            dir_freq_mismatch = _write_case(
                "freq_mismatch_1m_with_5m_bars",
                lambda _d, _ev: _build_grid_items(EXPECTED_5M_GRID, 10.0),
                lambda _d, _ev, _k: _build_grid_items(EXPECTED_5M_GRID, 10.0),
                gran=1,
            )
            for bad_dir in (dir_no_peak, dir_no_1430, dir_dup, dir_freq_mismatch):
                inv_b, _, _, _ = load_and_audit_power_minutes(root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_minute_dirs=[bad_dir])
                self.assertFalse(inv_b["empirical_readiness"]["data_sufficient_for_empirical_backtest"], bad_dir.name)
                self.assertEqual(inv_b["empirical_readiness"]["sw801160_minute_seasonal_coverage_pct"], 0.0, bad_dir.name)
                self.assertEqual(inv_b["empirical_readiness"]["power_stock_minute_seasonal_coverage_pct"], 0.0, bad_dir.name)

            # 4) 当 >80% 日完整、仅事件日 ev_d 残缺（只有 3 点）时，事件引擎必须记 DATA_INSUFFICIENT，不能判“无事件”
            mixed_dir = _write_case(
                "mixed_partial_ev",
                lambda d, _ev: [{"time": "09:35", "price": 10.0}, {"time": "10:30", "price": 10.0}, {"time": "14:30", "price": 10.0}] if d == ev_d else _build_grid_items(EXPECTED_5M_GRID, 10.0),
                lambda d, _ev, _k: [{"time": "09:35", "price": 10.0}, {"time": "10:30", "price": 10.0}, {"time": "14:30", "price": 10.0}] if d == ev_d else _build_grid_items(EXPECTED_5M_GRID, 10.0),
            )
            res_mix = run_pressure_study_once(root / "out_mix", repo_root=root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_minute_dirs=[mixed_dir], n_boot=30)
            self.assertTrue(res_mix["inventory"]["empirical_readiness"]["data_sufficient_for_empirical_backtest"])
            self.assertTrue(any(x["date"] == ev_d and x["status"] == "DATA_INSUFFICIENT" for x in res_mix["events_res"]["audit_log"]))

            # 5) 完整 1 分钟序列（240 根）应通过
            full_1m_dir = _write_case(
                "full_1m",
                lambda _d, is_ev: _build_grid_items(EXPECTED_1M_OHLCV_GRID, 10.0, {"10:00": 10.20, "10:30": 10.00, "14:30": 10.05} if is_ev else None),
                lambda _d, is_ev, k: _build_grid_items(EXPECTED_1M_OHLCV_GRID, 10.0, {"10:00": 10.20, "10:30": 9.95 if k < 3 else 10.05, "14:30": 10.10 - 0.04 * k} if is_ev else None),
                gran=1,
            )
            inv_1m, _, _, _ = load_and_audit_power_minutes(root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_minute_dirs=[full_1m_dir])
            self.assertTrue(inv_1m["empirical_readiness"]["data_sufficient_for_empirical_backtest"])
            self.assertEqual(inv_1m["empirical_readiness"]["sw801160_minute_seasonal_coverage_pct"], 100.0)
            self.assertFalse(is_complete_minute_day(_build_grid_items(EXPECTED_5M_GRID, 10.0), frequency=1))

    def test_p1_interval_start_conversion_boundary_and_contract_rejection(self) -> None:
        """测试区间开始时间统一转结束时间（14:30/10:30 边界隔离）及不支持语义/缺失频率拒绝。"""
        codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]
        ds = _weekdays(datetime.date(2020, 4, 1), 35)
        d_boundary_no_ev = ds[10]  # 10:30 interval_start (=10:35 end) 才暴跌，10:30 登记边界绝不能触发
        d_boundary_ev = ds[12]     # 10:25 interval_start (=10:30 end) 已完成回撤与广度，14:30 start (=14:35 end) 反转价绝不能入 14:30 评分
        starts_5m = [
            f"{(int(t[:2]) * 60 + int(t[3:5]) - 5) // 60:02d}:{(int(t[:2]) * 60 + int(t[3:5]) - 5) % 60:02d}"
            for t in EXPECTED_5M_GRID
        ]

        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            std = root / "std"
            _build_synthetic_std_root(std, codes, ds)

            # 1) 不支持语义或缺失频率在外接目录与 SQLite 中必须全部拒绝
            bad_dir = root / "bad_contract"
            for d in ds[:3]:
                for sub_name, extra in (
                    ("no_freq", {"clock_semantics": "shanghai_interval_start"}),
                    ("bad_sem", {"granularity": 5, "clock_semantics": "utc_interval_start"}),
                    ("unknown_src_no_sem", {"granularity": 5, "source": "vendor_unknown"}),
                ):
                    p = bad_dir / sub_name / "600001" / f"{d}.json"
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text(json.dumps({
                        "code": "600001", "date": d, **extra,
                        "items": _build_grid_items(starts_5m, 10.0),
                    }), encoding="utf-8")
            for sub_name in ("no_freq", "bad_sem", "unknown_src_no_sem"):
                inv_bad, gap_bad, _, _ = load_and_audit_power_minutes(
                    root, std_root=std, start_date=ds[0], cutoff_date=ds[-1],
                    extra_minute_dirs=[bad_dir / sub_name],
                )
                self.assertEqual(inv_bad["empirical_readiness"]["power_stock_minute_seasonal_coverage_pct"], 0.0, sub_name)
                self.assertEqual(gap_bad["blocking_status"], "BLOCKED_INSUFFICIENT_MINUTE_DATA", sub_name)

            # 2) 外接 interval_start 数据全链路：验证 10:30 边界不提前、14:30 start(=14:35 end) 价格不泄漏入 14:30 评分
            start_dir = root / "interval_start_5m"
            for d in ds:
                sw_ov: dict[str, float] = {}
                if d == d_boundary_no_ev:
                    # 09:55 start (10:00 end)=10.20，10:00~10:25 start (10:05~10:30 end)=10.15（回撤仅 0.49% < 1%）；仅 10:30 start (10:35 end) 跌至 9.70
                    sw_ov = {
                        **{t: 10.15 for t in starts_5m if "10:00" <= t <= "10:25"},
                        "09:55": 10.20,
                        "10:30": 9.70,
                    }
                elif d == d_boundary_ev:
                    # 09:55 start (10:00 end)=10.20, 10:25 start (10:30 end)=9.95 (-2.45%); 10:30 start (10:35 end)=10.30
                    # 14:25 start (14:30 end)=10.05; 14:30 start (14:35 end)=12.00（未来暴涨价）
                    sw_ov = {"09:55": 10.20, "10:25": 9.95, "10:30": 10.30, "14:25": 10.05, "14:30": 12.00}
                p_sw = start_dir / "801160" / f"{d}.json"
                p_sw.parent.mkdir(parents=True, exist_ok=True)
                p_sw.write_text(json.dumps({
                    "code": "801160", "date": d, "source": "vendor_start_5m",
                    "granularity": 5, "clock_semantics": "shanghai_interval_start",
                    "items": _build_grid_items(starts_5m, 10.0, sw_ov),
                }), encoding="utf-8")

                for k, c in enumerate(codes):
                    c6 = c.split("_")[1]
                    st_ov: dict[str, float] = {}
                    if d == d_boundary_no_ev:
                        # 10:25 start (10:30 end)=10.05（未跌），仅 10:30 start (10:35 end)=9.60（未来跌）
                        st_ov = {"10:25": 10.05, "10:30": 9.60}
                    elif d == d_boundary_ev:
                        # 10:25 start (10:30 end): 前3只下跌，第4只上涨；
                        # 14:25 start (14:30 end): 600001/600002 最强 (10.20, 10.15) > 600003/600004 (9.90, 9.85)
                        # 14:30 start (14:35 end): 故意颠倒排名！600001/600002=9.00, 600003/600004=12.00；若错用 14:30 start，C 组与分值将被篡改
                        c1025 = 9.90 if k < 3 else 10.05
                        c1425 = (10.20 - 0.05 * k) if k < 2 else (9.90 - 0.05 * (k - 2))
                        c1430_fut = 9.00 if k < 2 else 12.00
                        st_ov = {"09:55": 10.20, "10:25": c1025, "14:25": c1425, "14:30": c1430_fut}
                    p_st = start_dir / c6 / f"{d}.json"
                    p_st.parent.mkdir(parents=True, exist_ok=True)
                    p_st.write_text(json.dumps({
                        "code": c6, "date": d, "source": "vendor_start_5m",
                        "granularity": 5, "clock_semantics": "shanghai_interval_start",
                        "items": _build_grid_items(starts_5m, 10.0, st_ov, volume=100.0, amount=1000.0),
                    }), encoding="utf-8")

            inv_s, _, norm_sw_s, norm_stocks_s = load_and_audit_power_minutes(
                root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_minute_dirs=[start_dir],
            )
            self.assertTrue(inv_s["empirical_readiness"]["data_sufficient_for_empirical_backtest"])
            self.assertEqual(inv_s["empirical_readiness"]["sw801160_minute_seasonal_coverage_pct"], 100.0)
            # 确认 14:30 开始的 bar 已正确转为 14:35 且 clock_semantics 统一为 shanghai_interval_end
            ev_bars_sw = {b["time"]: b for b in norm_sw_s[d_boundary_ev]}
            self.assertEqual(ev_bars_sw["14:30"]["close"], 10.05)
            self.assertEqual(ev_bars_sw["14:35"]["close"], 12.00)
            self.assertEqual(ev_bars_sw["14:35"]["clock_semantics"], "shanghai_interval_end")
            self.assertEqual(ev_bars_sw["14:35"]["original_clock_semantics"], "shanghai_interval_start")

            res_s = run_pressure_study_once(
                root / "out_start", repo_root=root, std_root=std, start_date=ds[0], cutoff_date=ds[-1],
                extra_minute_dirs=[start_dir], n_boot=30,
            )
            evs = res_s["events_res"]["events"]
            # d_boundary_no_ev 绝不能登记；仅 d_boundary_ev 在 10:30 登记
            self.assertEqual([e["event_date"] for e in evs], [d_boundary_ev])
            ev = evs[0]
            self.assertEqual(ev["morning_drawdown"]["peak_time"], "10:00")
            self.assertEqual(ev["morning_drawdown"]["trough_time"], "10:30")
            # 14:30 评分必须选出 [600001, 600002]，完全不被 14:30 start (=14:35 end) 的颠倒价影响，且 volume_to_1430 只含 <=14:30 的 42 根
            self.assertEqual(ev["group_C_codes"], ["SSE_600001", "SSE_600002"])
            cand_600001 = next(c for c in ev["candidates"] if c["code"] == "SSE_600001")
            self.assertAlmostEqual(cand_600001["intraday_ret_to_1430"], 10.20 / 10.0 - 1.0, places=6)
            self.assertEqual(cand_600001["descriptive"]["volume_to_1430"], 420000.0)
            # 确认删除 14:25 start (=14:30 end) 后，14:30 start (=14:35 end) 不能伪装成 14:30
            self.assertFalse(is_complete_minute_day([b for b in norm_stocks_s["SSE_600001"][d_boundary_ev] if b["time"] != "14:30"]))

            # 3) SQLite 外接源同样拒绝缺失频率与不支持时钟语义，并支持 shanghai_interval_start 转换
            bad_db = root / "bad_sql.db"
            conn = sqlite3.connect(bad_db)
            conn.execute("CREATE TABLE md_instrument (instrument_id TEXT PRIMARY KEY, exchange TEXT, code TEXT)")
            conn.execute("CREATE TABLE md_source (source_id TEXT PRIMARY KEY, clock_semantics TEXT)")
            conn.execute(
                "CREATE TABLE md_minute_bar (instrument_id TEXT, trade_date TEXT, interval_end INTEGER, "
                "source_id TEXT, revision INTEGER, open_u INTEGER, high_u INTEGER, low_u INTEGER, close_u INTEGER, "
                "volume_raw INTEGER, volume_unit TEXT, amount_u INTEGER)"
            )
            conn.execute("INSERT INTO md_instrument VALUES ('SW.801160', 'SW', '801160')")
            conn.execute("INSERT INTO md_source VALUES ('bad_sem_src', 'utc_interval_start')")
            conn.execute("INSERT INTO md_source VALUES ('no_freq_src', 'shanghai_interval_start')")
            for hhmm in starts_5m:
                ts_ms = int(datetime.datetime.fromisoformat(f"{ds[0]}T{hhmm}:00+08:00").timestamp() * 1000)
                conn.execute("INSERT INTO md_minute_bar VALUES ('SW.801160', ?, ?, 'bad_sem_src', 1, 100000, 100000, 100000, 100000, 10, 'share', 100000)", (ds[0], ts_ms))
                conn.execute("INSERT INTO md_minute_bar VALUES ('SW.801160', ?, ?, 'no_freq_src', 1, 100000, 100000, 100000, 100000, 10, 'share', 100000)", (ds[1], ts_ms))
            conn.commit()
            conn.close()
            inv_bsql, _, norm_sw_bsql, _ = load_and_audit_power_minutes(root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_sqlite_paths=[bad_db])
            self.assertEqual(norm_sw_bsql, {})
            self.assertEqual(inv_bsql["empirical_readiness"]["sw801160_minute_seasonal_coverage_pct"], 0.0)

            good_sql = root / "good_start_sql.db"
            conn = sqlite3.connect(good_sql)
            conn.execute("CREATE TABLE md_instrument (instrument_id TEXT PRIMARY KEY, exchange TEXT, code TEXT)")
            conn.execute("CREATE TABLE md_source (source_id TEXT PRIMARY KEY, clock_semantics TEXT, granularity TEXT)")
            conn.execute(
                "CREATE TABLE md_minute_bar (instrument_id TEXT, trade_date TEXT, interval_end INTEGER, "
                "source_id TEXT, revision INTEGER, granularity_seconds INTEGER, open_u INTEGER, high_u INTEGER, low_u INTEGER, close_u INTEGER, "
                "volume_raw INTEGER, volume_unit TEXT, amount_u INTEGER)"
            )
            conn.execute("INSERT INTO md_instrument VALUES ('SW.801160', 'SW', '801160')")
            conn.execute("INSERT INTO md_source VALUES ('vendor_sql_start_5m', 'shanghai_interval_start', '5m')")
            sql_rows = []
            for d in ds:
                for hhmm in starts_5m:
                    px = 10.05 if hhmm == "14:25" else (12.00 if hhmm == "14:30" else 10.0)
                    ts_ms = int(datetime.datetime.fromisoformat(f"{d}T{hhmm}:00+08:00").timestamp() * 1000)
                    pu = int(round(px * 10000))
                    sql_rows.append((d, ts_ms, pu, pu, pu, pu))
            conn.executemany(
                "INSERT INTO md_minute_bar VALUES ('SW.801160', ?, ?, 'vendor_sql_start_5m', 1, 300, ?, ?, ?, ?, 10, 'share', 100000)",
                sql_rows,
            )
            conn.commit()
            conn.close()
            inv_gsql, _, norm_sw_gsql, _ = load_and_audit_power_minutes(root, std_root=std, start_date=ds[0], cutoff_date=ds[-1], extra_sqlite_paths=[good_sql])
            self.assertEqual(inv_gsql["empirical_readiness"]["sw801160_minute_seasonal_coverage_pct"], 100.0)
            gsql_bars = {b["time"]: b for b in norm_sw_gsql[ds[0]]}
            self.assertEqual(gsql_bars["14:30"]["close"], 10.05)
            self.assertEqual(gsql_bars["14:35"]["close"], 12.00)
            self.assertEqual(gsql_bars["14:35"]["clock_semantics"], "shanghai_interval_end")

    def test_gate2_b_random_per_event_seed_matches_gate1_and_invariant_to_drop_years(self) -> None:
        """验证第二关 B 组按 (seed, event_date) 独立播种：与第一关抽样一致，且 drop_years 不偏移后续年份选股。"""
        import random
        from seasonal_research.s12_pressure_portfolio import simulate_pressure_account
        ds = [
            "2020-05-06", "2020-05-07", "2020-05-08", "2020-05-11", "2020-05-12", "2020-05-13", "2020-05-14",
            "2021-05-06", "2021-05-07", "2021-05-10", "2021-05-11", "2021-05-12", "2021-05-13", "2021-05-14",
        ]
        codes = [f"SSE_60000{i}" for i in range(1, 7)]
        oi = {d: i for i, d in enumerate(ds)}
        raw_prices = {c: {d: {"open": 10.0, "high": 10.2, "low": 9.8, "close": 10.1, "volume": 1e6, "amount": 1e7} for d in ds} for c in codes}
        price_limits = {c: {d: {"is_st": 0, "limit_up": 11.0, "limit_down": 9.0, "no_limit": False} for d in ds} for c in codes}
        stocks_hfq = {
            c: {
                "meta": {"group_id": "E", "exchange": "SSE", "code": c.split("_")[1]},
                "dates": list(ds), "date_to_idx": dict(oi),
                "open": [10.0] * len(ds), "high": [10.2] * len(ds), "low": [9.8] * len(ds),
                "close": [10.1] * len(ds), "volume": [1e6] * len(ds), "amount": [1e7] * len(ds),
            }
            for c in codes
        }
        bm = {d: {"open": 1000.0, "close": 1000.0} for d in ds}
        uni = {
            "open_dates": ds, "open_idx": oi, "holiday_anchors": {},
            "benchmarks": {"000985": dict(bm), "000300": dict(bm)},
            "sec_meta": {c: {"exchange": "SSE", "code": c.split("_")[1], "group_id": "E", "list_date": "2010-01-01", "delist_date": None} for c in codes},
            "raw_prices": raw_prices, "ca_map": {c: {} for c in codes},
            "pit_intervals": {c: [("2010-01-01", "9999-12-31", "E")] for c in codes},
            "price_limits": price_limits, "susp_lookup": {c: [] for c in codes},
            "stocks_hfq": stocks_hfq,
        }
        events = [
            {"event_date": "2020-05-06", "year": 2020, "status": "COMPARABLE", "k_obs": 6, "k_sel": 3, "group_A_codes": list(codes), "group_C_codes": codes[:3], "group_D_codes": codes[:3]},
            {"event_date": "2021-05-06", "year": 2021, "status": "COMPARABLE", "k_obs": 6, "k_sel": 3, "group_A_codes": list(codes), "group_C_codes": codes[:3], "group_D_codes": codes[:3]},
        ]
        seed = 7
        full_acc = simulate_pressure_account("B_RANDOM_HALF", uni, events, seed=seed, cutoff_date="2021-05-14")
        drop_acc = simulate_pressure_account("B_RANDOM_HALF", uni, events, seed=seed, cutoff_date="2021-05-14", drop_years={2020})
        picked_2021_full = sorted(t["code"] for t in full_acc["closed_trades"] if t["signal_date"] == "2021-05-06")
        picked_2021_drop = sorted(t["code"] for t in drop_acc["closed_trades"] if t["signal_date"] == "2021-05-06")
        expected_gate1 = sorted(random.Random(seed * 1000003 + 20210506).sample(sorted(codes), 3))
        self.assertEqual(picked_2021_full, expected_gate1)
        self.assertEqual(picked_2021_drop, expected_gate1)


if __name__ == "__main__":
    unittest.main()
