"""季节窗口内共同抛压后承接辨识研究：独立主执行入口（含协议冻结、动态盘点、三关执行、账本落盘与双目录确定性验证）。"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import pathlib
import sys
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s0_protocol_and_data import load_compact_table  # noqa: E402
from seasonal_research.s12_pressure_data_audit import load_and_audit_power_minutes  # noqa: E402
from seasonal_research.s12_pressure_events import (  # noqa: E402
    build_frozen_protocol,
    detect_events_and_score_candidates,
    freeze_protocol_file,
)
from seasonal_research.s12_pressure_gates import (  # noqa: E402
    run_gate1_information_test,
    run_pressure_prefix_invariance,
    verify_s11_settlement_anchor,
)
from seasonal_research.s12_pressure_portfolio import (  # noqa: E402
    run_gate2_full_accounts,
    run_gate3_capacity_scenarios,
)
from seasonal_research.s12_pressure_report import (  # noqa: E402
    build_acceptance_verdict,
    render_markdown_report,
    verify_dual_directory_determinism,
    write_deterministic_json,
)
from seasonal_research.s3_loader_v2 import load_v2_universe  # noqa: E402

GATE2_LEDGER_FILES = {
    "A_ALL_EW": "gate2_ledger_A_ALL_EW.json",
    "B_RANDOM_HALF_seed0": "gate2_ledger_B_RANDOM_HALF_seed0.json",
    "C_ABSORPTION_HALF": "gate2_ledger_C_ABSORPTION_HALF.json",
    "D_RET3D_HALF": "gate2_ledger_D_RET3D_HALF.json",
}

CORE_OUTPUT_FILES = [
    "protocol.json",
    "data_inventory.json",
    "data_gap_manifest.json",
    "events_manifest.json",
    "gate1_comparison.json",
    "gate2_account_summary.json",
    "gate2_ledger_A_ALL_EW.json",
    "gate2_ledger_B_RANDOM_HALF_seed0.json",
    "gate2_ledger_C_ABSORPTION_HALF.json",
    "gate2_ledger_D_RET3D_HALF.json",
    "gate2_daily_nav.json",
    "gate2_b_100seeds_results.json",
    "gate3_capacity_scenarios.json",
    "prefix_invariance.json",
    "anchor_verification.json",
    "acceptance_verdict.json",
    "报告_共同抛压承接辨识研究.md",
]


def _build_synthetic_prefix_fixture() -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any]]:
    """构造用于日内+日线三场景前缀不变性验证的纯内存确定性测试环境。"""
    ds: list[str] = []
    cur = datetime.date(2020, 3, 2)
    while len(ds) < 150:
        if cur.weekday() < 5:
            ds.append(cur.isoformat())
        cur += datetime.timedelta(days=1)
    oi = {d: i for i, d in enumerate(ds)}
    codes = ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]

    stocks_hfq, raw_prices, price_limits, sec_meta, pit_intervals, ca_map, susp_lookup = {}, {}, {}, {}, {}, {}, {}
    for idx_c, c in enumerate(codes):
        stocks_hfq[c] = {
            "meta": {"group_id": "E", "exchange": "SSE", "code": c.split("_")[1]},
            "dates": list(ds), "date_to_idx": dict(oi),
            "open": [10.0] * len(ds), "high": [10.5] * len(ds), "low": [9.5] * len(ds),
            "close": [10.0 + 0.01 * idx_c] * len(ds), "volume": [1e6] * len(ds), "amount": [1e7] * len(ds),
        }
        raw_prices[c] = {
            d: {"open": 10.0, "high": 10.5, "low": 9.5, "close": 10.0 + 0.01 * idx_c, "volume": 1e6, "amount": 1e7}
            for d in ds
        }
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

    sw_m: dict[str, list[dict[str, Any]]] = {}
    st_m: dict[str, dict[str, list[dict[str, Any]]]] = {c: {} for c in codes}
    for d in ds:
        if d[5:] in ("05-12", "07-15"):
            sw_m[d] = [
                {"time": "09:35", "close": 1000.0},
                {"time": "10:00", "close": 1005.0},
                {"time": "10:30", "close": 988.0},
                {"time": "14:30", "close": 996.0},
            ]
            for idx_c, c in enumerate(codes):
                st_m[c][d] = [
                    {"time": "09:35", "close": 10.0, "volume": 1e5, "amount": 1e6},
                    {"time": "10:00", "close": 10.05 - 0.02 * idx_c, "volume": 1e5, "amount": 1e6},
                    {"time": "10:30", "close": 9.95 - 0.05 * idx_c, "volume": 1e5, "amount": 1e6},
                    {"time": "14:30", "close": 10.10 - 0.06 * idx_c, "volume": 1e5, "amount": 1e6},
                ]
    return uni, sw_daily, sw_m, st_m


def run_pressure_study_once(
    out_dir: pathlib.Path,
    repo_root: pathlib.Path = REPO_ROOT,
    sw_minute_map: dict[str, list[dict[str, Any]]] | None = None,
    stock_minute_map: dict[str, dict[str, list[dict[str, Any]]]] | None = None,
    neon_note: str = "",
    std_root: pathlib.Path | None = None,
    start_date: str = "2010-01-01",
    cutoff_date: str = "2026-11-26",
    extra_minute_dirs: list[pathlib.Path] | None = None,
    extra_sqlite_paths: list[pathlib.Path] | None = None,
    min_coverage_pct: float = 80.0,
    n_boot: int = 500,
) -> dict[str, Any]:
    """执行单目录全流程研究：冻结协议 -> 真实加载与动态盘点 -> 严格门控三关 -> 全量账本落盘。"""
    std = std_root or (repo_root / "backtest/data_seasonal_activation/ds_20261128_v2/standardized")
    proto = build_frozen_protocol(start_date=start_date, cutoff_date=cutoff_date)
    proto_receipt = freeze_protocol_file(out_dir, proto)

    inventory, gap_manifest, norm_sw, norm_stocks = load_and_audit_power_minutes(
        repo_root,
        std_root=std,
        start_date=start_date,
        cutoff_date=cutoff_date,
        extra_minute_dirs=extra_minute_dirs,
        extra_sqlite_paths=extra_sqlite_paths,
        supplied_sw_minutes=sw_minute_map,
        supplied_stock_minutes=stock_minute_map,
        min_coverage_pct=min_coverage_pct,
    )
    universe = load_v2_universe(std)

    anchor_res = verify_s11_settlement_anchor(repo_root, universe)
    syn_u, syn_swd, syn_swm, syn_stm = _build_synthetic_prefix_fixture()
    prefix_res = run_pressure_prefix_invariance(syn_u, syn_swd, syn_swm, syn_stm, proto, cutoff_date="2020-06-30", full_end="2020-09-30")

    events_res: dict[str, Any] = {
        "events": [], "comparable_count": 0, "singleton_count": 0, "unscorable_count": 0,
        "status": gap_manifest["blocking_status"],
    }
    gate1: dict[str, Any] = {
        "gate1_status": "NOT_RUN_BLOCKED_AT_GATE0",
        "gate1_passed": False,
        "rawN": 0, "hitN": 0, "effectiveN_event_kish": 0.0, "effectiveN_year_kish": 0.0,
        "stockN": 0, "eventN": 0, "year_clusters_n": 0,
    }
    gate2: dict[str, Any] | None = None
    gate3: dict[str, Any] | None = None

    if inventory["empirical_readiness"]["data_sufficient_for_empirical_backtest"]:
        _, sw_f, sw_r = load_compact_table(std / "pack_A/index_daily/sw_l1/801160.json")
        sw_daily = {dict(zip(sw_f, r))["date"]: {"open": float(dict(zip(sw_f, r))["open"]), "close": float(dict(zip(sw_f, r))["close"])} for r in sw_r}
        events_res = detect_events_and_score_candidates(
            universe, sw_daily, norm_sw, norm_stocks, proto,
            start_date=start_date, cutoff_date=cutoff_date,
        )
        gate1 = run_gate1_information_test(universe, events_res["events"], proto, cutoff_date=cutoff_date, n_boot=n_boot)
        if gate1.get("gate1_passed"):
            gate2 = run_gate2_full_accounts(universe, events_res["events"], proto, cutoff_date=cutoff_date)
            c_pnl = gate2["main_accounts"]["C_ABSORPTION_HALF"].get("total_net_pnl")
            if c_pnl is not None and c_pnl > 0:
                gate3 = run_gate3_capacity_scenarios(gate2["_c_trades_detail"], universe, norm_stocks, proto)

    verdict = build_acceptance_verdict(inventory, gap_manifest, gate1, gate2, gate3, prefix_res, anchor_res, dual_run_status="PENDING")

    file_hashes: dict[str, str] = {"protocol.json": proto_receipt["file_sha256"]}
    file_hashes["data_inventory.json"] = write_deterministic_json(out_dir / "data_inventory.json", inventory)
    file_hashes["data_gap_manifest.json"] = write_deterministic_json(out_dir / "data_gap_manifest.json", gap_manifest)
    file_hashes["events_manifest.json"] = write_deterministic_json(out_dir / "events_manifest.json", events_res)
    file_hashes["gate1_comparison.json"] = write_deterministic_json(out_dir / "gate1_comparison.json", gate1)
    file_hashes["gate2_account_summary.json"] = write_deterministic_json(
        out_dir / "gate2_account_summary.json",
        ({k: v for k, v in gate2.items() if not k.startswith("_")} if gate2 else {"status": "NOT_RUN_BLOCKED"}),
    )

    for mode_key, fname in GATE2_LEDGER_FILES.items():
        payload = gate2["_ledgers"][mode_key] if gate2 else {"status": "NOT_RUN_BLOCKED", "mode": mode_key}
        file_hashes[fname] = write_deterministic_json(out_dir / fname, payload)
    file_hashes["gate2_daily_nav.json"] = write_deterministic_json(
        out_dir / "gate2_daily_nav.json",
        gate2["_daily_navs"] if gate2 else {"status": "NOT_RUN_BLOCKED"},
    )
    file_hashes["gate2_b_100seeds_results.json"] = write_deterministic_json(
        out_dir / "gate2_b_100seeds_results.json",
        gate2["_b_100seeds_detail"] if gate2 else {"status": "NOT_RUN_BLOCKED"},
    )

    file_hashes["gate3_capacity_scenarios.json"] = write_deterministic_json(
        out_dir / "gate3_capacity_scenarios.json",
        gate3 or {"status": "NOT_RUN_BLOCKED"},
    )
    file_hashes["prefix_invariance.json"] = write_deterministic_json(out_dir / "prefix_invariance.json", prefix_res)
    file_hashes["anchor_verification.json"] = write_deterministic_json(out_dir / "anchor_verification.json", anchor_res)
    file_hashes["acceptance_verdict.json"] = write_deterministic_json(out_dir / "acceptance_verdict.json", verdict)

    md_text = render_markdown_report(proto, inventory, gap_manifest, events_res, gate1, gate2, gate3, prefix_res, anchor_res, verdict, neon_note=neon_note)
    md_path = out_dir / "报告_共同抛压承接辨识研究.md"
    md_bytes = md_text.encode("utf-8")
    md_path.write_bytes(md_bytes)
    file_hashes["报告_共同抛压承接辨识研究.md"] = hashlib.sha256(md_bytes).hexdigest()
    write_deterministic_json(out_dir / "hashes.json", file_hashes)

    return {
        "out_dir": str(out_dir),
        "verdict": verdict,
        "inventory": inventory,
        "events_res": events_res,
        "gate1": gate1,
        "gate2": gate2,
        "files": sorted(file_hashes.keys()),
        "_context": (proto, inventory, gap_manifest, events_res, gate1, gate2, gate3, prefix_res, anchor_res, file_hashes),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="季节窗口内共同抛压后承接辨识研究入口")
    parser.add_argument(
        "--out-dir",
        default="backtest/output_rotation_research/plan03_pressure_absorption_20261130_v1",
        help="主输出目录（仓库相对路径）",
    )
    parser.add_argument(
        "--recheck-dir",
        default="backtest/output_rotation_research/plan03_pressure_absorption_20261130_v1_recheck",
        help="双目录确定性复跑输出目录",
    )
    parser.add_argument("--minute-dir", action="append", default=[], help="外接分钟 JSON 目录（可多次指定）")
    parser.add_argument("--minute-db", action="append", default=[], help="外接 SQLite 分钟库（只读，可多次指定）")
    parser.add_argument("--start-date", default="2010-01-01", help="研究起始日期")
    parser.add_argument("--cutoff-date", default="2026-11-26", help="研究截止日期")
    args = parser.parse_args()

    neon_note = "只读核查主库 falling-credit-72731912：md_minute_bar 仅在 2026-11-06/09/20/23（4-8月外）覆盖214试点股，其中电力成分仅 SH.600900 长江电力于 2026-11-23 单日有240根 historical_recovery 1m K线；md_price_point 电力为0；SW801160 分钟为0行。"

    extra_dirs = [pathlib.Path(p) if pathlib.Path(p).is_absolute() else (REPO_ROOT / p) for p in args.minute_dir]
    extra_dbs = [pathlib.Path(p) if pathlib.Path(p).is_absolute() else (REPO_ROOT / p) for p in args.minute_db]

    d1 = REPO_ROOT / args.out_dir
    d2 = REPO_ROOT / args.recheck_dir
    r1 = run_pressure_study_once(
        d1, REPO_ROOT, neon_note=neon_note,
        start_date=args.start_date, cutoff_date=args.cutoff_date,
        extra_minute_dirs=extra_dirs, extra_sqlite_paths=extra_dbs,
    )
    r2 = run_pressure_study_once(
        d2, REPO_ROOT, neon_note=neon_note,
        start_date=args.start_date, cutoff_date=args.cutoff_date,
        extra_minute_dirs=extra_dirs, extra_sqlite_paths=extra_dbs,
    )

    dual = verify_dual_directory_determinism(d1, d2, CORE_OUTPUT_FILES)

    for res, out_d in ((r1, d1), (r2, d2)):
        proto, inv, gap, evs, g1, g2, g3, pref, anc, fhashes = res["_context"]
        v_obj = build_acceptance_verdict(inv, gap, g1, g2, g3, pref, anc, dual_run_status=dual["status"])
        fhashes["acceptance_verdict.json"] = write_deterministic_json(out_d / "acceptance_verdict.json", v_obj)
        md_bytes = render_markdown_report(proto, inv, gap, evs, g1, g2, g3, pref, anc, v_obj, neon_note=neon_note).encode("utf-8")
        (out_d / "报告_共同抛压承接辨识研究.md").write_bytes(md_bytes)
        fhashes["报告_共同抛压承接辨识研究.md"] = hashlib.sha256(md_bytes).hexdigest()
        write_deterministic_json(out_d / "hashes.json", fhashes)

    dual_after = verify_dual_directory_determinism(d1, d2, CORE_OUTPUT_FILES + ["hashes.json"])
    write_deterministic_json(d1 / "dual_run_verification.json", dual_after)
    write_deterministic_json(d2 / "dual_run_verification.json", dual_after)
    print(f"STATUS={r1['verdict']['conclusion_state']} | BOTTLENECK={r1['verdict']['bottleneck']} | PREFIX={r1['verdict']['gates']['prefix_invariance_passed']} | ANCHOR={r1['verdict']['gates']['settlement_anchor_verified']} | DUAL_RUN={dual_after['status']}")
    if dual_after["status"] != "PASS":
        raise SystemExit(1)


if __name__ == "__main__":
    main()
