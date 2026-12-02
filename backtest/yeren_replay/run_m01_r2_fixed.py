#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""M01 R2 账户结算修复主入口：修复 F01 资金倒流与 F02 跨窗净值/暴露漏记。"""

import argparse
import json
from pathlib import Path
import runpy
import sys

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backtest.yeren_replay.m01_r2.decisions import generate_decisions
from backtest.yeren_replay.m01_r2.diff_audit import build_diff_attribution
from backtest.yeren_replay.m01_r2.loader import load_core_tables, load_stock_caches, obj_sha256
from backtest.yeren_replay.m01_r2.manifest import build_freeze_manifest
from backtest.yeren_replay.m01_r2.settlement import simulate_orders_and_nav_r2


def _write_json(path: Path, obj) -> None:
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def _compute_original_branch_baselines(
    orig_script: Path,
    std_dir: Path,
    min_dir: Path,
    orig_replay_dir: Path,
    open_days: list[str],
    day_idx: dict[str, int],
    daily,
    plim,
    adj,
    mins,
):
    """只读调用冻结原脚本仿真函数，锁定 M01_A/M01_B/M01_AB 修复前订单/净值用于逐笔对账。"""
    mod = runpy.run_path(str(orig_script), run_name="r2_baseline_read")
    orig_logs = json.loads((orig_replay_dir / "decision_log.json").read_text(encoding="utf-8"))
    orig_by_branch = {}
    summary = {}
    for bk in ("M01_A", "M01_B", "M01_AB"):
        res = mod["simulate_orders_and_nav"](orig_logs, bk, "E_MODE", open_days, day_idx, daily, plim, adj, mins)
        orig_by_branch[bk] = res
        ords = res["orders"]
        revs = [
            (ords[i - 1], ords[i])
            for i in range(1, len(ords))
            if ords[i - 1]["exit_date"] == ords[i]["entry_date"] and ords[i - 1]["exit_time"] > ords[i]["entry_time"]
        ]
        nav_dates = {n["date"] for n in res["nav"]}
        miss_nav = [o for o in ords if o["exit_date"] not in nav_dates]
        summary[bk] = {
            "closed_trades": res["closed_trades"],
            "final_cum_ret_pct": res["final_cum_ret_pct"],
            "exposure_pct": res["exposure_pct"],
            "reversals": len(revs),
            "profitable_reversals": sum(1 for _, n in revs if n["net_pnl"] > 0),
            "missing_exit_nav": len(miss_nav),
        }
    return orig_logs, orig_by_branch, summary


def run_m01_r2(
    std_dir: Path,
    min_dir: Path,
    blind_dir: Path,
    out_dir: Path,
    orig_replay_dir: Path,
    cutoff_date: str | None = None,
    include_random: bool = True,
) -> dict:
    """执行 M01 R2 最小冻结清单生成、F01/F02 修复仿真与逐笔差异归因。"""
    if out_dir.exists():
        raise FileExistsError(f"拒绝覆盖已有输出目录，请指定全新目录: {out_dir}")
    out_dir.mkdir(parents=True, exist_ok=False)

    orig_script = ROOT / "backtest/yeren_replay/run_m01_power_5m_replay.py"
    open_days, day_idx, _, power_intervals, cap_map, core_files = load_core_tables(std_dir, cutoff_date=cutoff_date)
    all_sids = {s for s, _, _, _ in power_intervals}
    daily, plim, adj, mins, loaded_files = load_stock_caches(std_dir, min_dir, all_sids, cutoff_date=cutoff_date)

    dec_cutoff = min("2026-08-31", cutoff_date) if cutoff_date else "2026-08-31"
    nav_end = cutoff_date if cutoff_date else "2026-09-15"
    logs = generate_decisions(open_days, day_idx, power_intervals, cap_map, daily, plim, mins, cutoff_date=dec_cutoff)
    _write_json(out_dir / "decision_log.json", logs)

    orig_logs = None
    orig_by_branch = None
    decision_matches_baseline = None
    if cutoff_date is None and orig_replay_dir.is_dir():
        orig_logs, orig_by_branch, orig_summary = _compute_original_branch_baselines(
            orig_script, std_dir, min_dir, orig_replay_dir, open_days, day_idx, daily, plim, adj, mins
        )
        decision_matches_baseline = obj_sha256(logs) == obj_sha256(orig_logs)
        manifest = build_freeze_manifest(
            ROOT, core_files, loaded_files, blind_dir, orig_script, orig_replay_dir, orig_summary
        )
        _write_json(out_dir / "r2_freeze_manifest.json", manifest)

    results = {}
    diff_report = {}
    for bkey in ("M01_A", "M01_B", "M01_AB"):
        res_mode = simulate_orders_and_nav_r2(
            logs, bkey, "E_MODE", open_days, day_idx, daily, plim, adj, mins,
            cost_mult=1.0, end_date=nav_end, include_details=True,
        )
        res_2x = simulate_orders_and_nav_r2(
            logs, bkey, "E_MODE", open_days, day_idx, daily, plim, adj, mins,
            cost_mult=2.0, end_date=nav_end, include_details=False,
        )
        res_fix5 = simulate_orders_and_nav_r2(
            logs, bkey, "E_FIX5D", open_days, day_idx, daily, plim, adj, mins,
            cost_mult=1.0, end_date=nav_end, include_details=False,
        )

        rand_info = None
        if include_random:
            rand_avgs = []
            for sd in range(100):
                rr = simulate_orders_and_nav_r2(
                    logs, bkey, "E_MODE", open_days, day_idx, daily, plim, adj, mins,
                    cost_mult=1.0, random_ctrl=True, seed=20261202 + sd, end_date=nav_end, include_details=False,
                )
                rand_avgs.append(rr["avg_net_ret_pct"])
            rand_avgs.sort()
            rand_mean = round(sum(rand_avgs) / len(rand_avgs), 3)
            pct_rank = round(sum(1 for x in rand_avgs if x < res_mode["avg_net_ret_pct"]) / len(rand_avgs) * 100.0, 1)
            rand_info = {
                "mean_avg_ret_pct": rand_mean,
                "p50_pct": rand_avgs[50],
                "p95_pct": rand_avgs[95],
                "strategy_minus_random_pp": round(res_mode["avg_net_ret_pct"] - rand_mean, 3),
                "percentile_rank": pct_rank,
            }

        def split_stats(ords, lo, hi):
            sub = [o["net_ret_pct"] for o in ords if lo <= o["entry_date"] <= hi]
            return {
                "n": len(sub),
                "win_rate_pct": round(sum(1 for x in sub if x > 0) / len(sub) * 100.0, 1) if sub else 0.0,
                "avg_ret_pct": round(sum(sub) / len(sub), 3) if sub else 0.0,
            }

        results[bkey] = {
            "primary_E_MODE": {
                k: v for k, v in res_mode.items()
                if k not in ("orders", "rejections", "cash_ledger", "nav")
            },
            "split_dev_2020_2023": split_stats(res_mode["orders"], "2020-01-01", "2023-12-31"),
            "split_recheck_2024_2025": split_stats(res_mode["orders"], "2024-01-01", "2025-12-31"),
            "split_2026_ytd": split_stats(res_mode["orders"], "2026-01-01", "2026-12-31"),
            "stress_2x_cost": {
                "closed_trades": res_2x["closed_trades"],
                "final_cum_ret_pct": res_2x["final_cum_ret_pct"],
                "avg_net_ret_pct": res_2x["avg_net_ret_pct"],
                "pf_pct_sum": res_2x["profit_factor_pct_sum"],
                "pf_cash_pnl": res_2x["profit_factor_cash_pnl"],
            },
            "ablation_E_FIX5D": {
                "closed_trades": res_fix5["closed_trades"],
                "final_cum_ret_pct": res_fix5["final_cum_ret_pct"],
                "win_rate_pct": res_fix5["win_rate_pct"],
                "avg_net_ret_pct": res_fix5["avg_net_ret_pct"],
                "pf_pct_sum": res_fix5["profit_factor_pct_sum"],
                "pf_cash_pnl": res_fix5["profit_factor_cash_pnl"],
            },
            "random_100_ctrl_E_MODE": rand_info,
        }

        _write_json(out_dir / f"orders_{bkey}.json", res_mode["orders"])
        _write_json(out_dir / f"rejections_{bkey}.json", res_mode["rejections"])
        _write_json(out_dir / f"nav_{bkey}.json", res_mode["nav"])
        if bkey == "M01_AB":
            _write_json(out_dir / "cash_ledger_M01_AB.json", res_mode["cash_ledger"])

        if orig_by_branch is not None:
            orig_res = orig_by_branch[bkey]
            diff_report[bkey] = build_diff_attribution(bkey, orig_res["orders"], orig_res["nav"], res_mode)

    _write_json(out_dir / "comparisons.json", results)
    if diff_report:
        _write_json(out_dir / "diff_attribution.json", diff_report)

    summary_report = {
        "schema_version": "yeren_m01_r2_settlement_report_v1",
        "scope_note": "仅修复 F01（事件时序现金流）与 F02（全日历净值/暴露/勾稽）；F05-F07 口径与正式研究结论待后续 R2/R5 阶段补齐。",
        "cutoff_date": cutoff_date,
        "decision_log_matches_baseline": decision_matches_baseline,
        "branches": {
            bk: {
                "closed_trades": rv["primary_E_MODE"]["closed_trades"],
                "rejected_signals": rv["primary_E_MODE"]["rejected_signals"],
                "calendar_days": rv["primary_E_MODE"]["calendar_days"],
                "final_cum_ret_pct": rv["primary_E_MODE"]["final_cum_ret_pct"],
                "time_exposure_pct": rv["primary_E_MODE"]["time_exposure_pct"],
                "capital_weighted_exposure_pct": rv["primary_E_MODE"]["capital_weighted_exposure_pct"],
                "invariants": rv["primary_E_MODE"]["invariants"],
            }
            for bk, rv in results.items()
        },
        "diff_summary": {
            bk: {
                "orig_orders_count": d["orig_orders_count"],
                "fixed_orders_count": d["fixed_orders_count"],
                "reversals_audited": d["reversals_audited"],
                "reversal_disposition_counts": d["reversal_disposition_counts"],
                "offseason_exit_nav_audited": d["offseason_exit_nav_audited"],
                "all_offseason_dates_have_nav": all(c["fixed_exit_day_has_nav"] for c in d["offseason_cases"]),
                "offseason_statuses": [c["fixed_status"] for c in d["offseason_cases"]],
            }
            for bk, d in diff_report.items()
        },
    }
    _write_json(out_dir / "r2_m01_settlement_report.json", summary_report)
    return summary_report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--std",
        default=str(ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"),
    )
    parser.add_argument(
        "--min-dir",
        default=str(ROOT / "backtest/data_yeren_replay/task4_audit_20261202/s12_minutes_v1"),
    )
    parser.add_argument(
        "--blind-dir",
        default=str(ROOT / "backtest/yeren_replay/m01_blind_protocol_20261202"),
    )
    parser.add_argument(
        "--orig-replay-dir",
        default=str(ROOT / "backtest/output_yeren_replay/task4_audit_20261202/m01_original_a"),
    )
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--cutoff-date", default=None)
    parser.add_argument("--skip-random", action="store_true")
    args = parser.parse_args()

    report = run_m01_r2(
        std_dir=Path(args.std),
        min_dir=Path(args.min_dir),
        blind_dir=Path(args.blind_dir),
        out_dir=Path(args.out_dir),
        orig_replay_dir=Path(args.orig_replay_dir),
        cutoff_date=args.cutoff_date,
        include_random=not args.skip_random,
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
