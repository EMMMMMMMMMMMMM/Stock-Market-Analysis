"""计划03 行情—信号—账户贯通诊断主执行器（只读连接 S6/S8/S9，零新规则扫描，零旧目录覆盖）。"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import pathlib
import subprocess
import sys
from typing import Any

ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from seasonal_research.s3_loader_v2 import load_v2_universe  # noqa: E402
from seasonal_research.s8_joint_features import TRIGGERS  # noqa: E402
from seasonal_research.s10_pipeline_bottlenecks import (  # noqa: E402
    build_table_c_metrics,
    run_process_prefix_invariance,
    select_cases_600744_and_deterministic_others,
)
from seasonal_research.s10_pipeline_confirmation import (  # noqa: E402
    analyze_post_confirmation_residuals,
    apply_bh_fdr_to_process_tests,
    build_residual_csv_rows,
)
from seasonal_research.s10_pipeline_linking import link_episodes_signals_accounts  # noqa: E402
from seasonal_research.s10_pipeline_process import analyze_signal_process_comparisons  # noqa: E402
from seasonal_research.s10_pipeline_report import render_pipeline_diag_report  # noqa: E402

STD = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"
P6_DIR = ROOT / "backtest/output_rotation_research/plan03_capture_attribution_20261129_v2"
P8_DIR = ROOT / "backtest/output_rotation_research/plan03_joint_activation_20261129_v1"
P9_DIR = ROOT / "backtest/output_rotation_research/plan03_phase_exit_20261129_v2"
INTAKE_DIR = ROOT / "backtest/output_rotation_research/data_intake_20261128_v2"


def _sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_json(path: pathlib.Path, obj: Any) -> None:
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def _write_csv(path: pathlib.Path, rows: list[dict[str, Any]]) -> None:
    if not rows:
        path.write_text("", encoding="utf-8")
        return
    cols = list(rows[0].keys())
    with open(path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(rows)


def _git_head() -> str:
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    except Exception:
        return "UNKNOWN"


def _load_inputs() -> dict[str, Any]:
    readiness = json.loads((INTAKE_DIR / "research_readiness.json").read_text(encoding="utf-8"))
    assert readiness.get("s3_s5_unlocked"), "数据接收门禁未解锁"

    episodes_all = json.loads((P6_DIR / "episodes_E_power.json").read_text(encoding="utf-8"))
    s6_cov = json.loads((P6_DIR / "数据覆盖与补数单.json").read_text(encoding="utf-8"))
    s8_ev_obj = json.loads((P8_DIR / "events.json").read_text(encoding="utf-8"))
    s8_season = [e for e in s8_ev_obj["events"] if e["features"]["season"]]
    s8_results = json.loads((P8_DIR / "results.json").read_text(encoding="utf-8"))
    s8_ledgers = {
        f"{t}|{c}": json.loads((P8_DIR / f"{t}_{c}_ledger.json").read_text(encoding="utf-8"))
        for t in TRIGGERS
        for c in ("SEASON", "SEASON_WEEK", "SEASON_WEEK_LEADER")
    }
    s9_results = json.loads((P9_DIR / "results_6_cells.json").read_text(encoding="utf-8"))
    s9_ledgers = {
        k: json.loads((P9_DIR / f"{k.replace('|', '_')}_ledger.json").read_text(encoding="utf-8"))
        for k in s9_results
    }
    return {
        "readiness": readiness,
        "episodes_all": episodes_all,
        "s6_cov": s6_cov,
        "s8_censored": s8_ev_obj.get("censored", 0),
        "s8_season": s8_season,
        "s8_results": s8_results,
        "s8_ledgers": s8_ledgers,
        "s9_results": s9_results,
        "s9_ledgers": s9_ledgers,
    }


def _collect_hashes() -> dict[str, Any]:
    files = [
        P6_DIR / "episodes_E_power.json",
        P6_DIR / "summary.json",
        P8_DIR / "events.json",
        P8_DIR / "results.json",
        P9_DIR / "results_6_cells.json",
        P9_DIR / "protocol.json",
        INTAKE_DIR / "research_readiness.json",
        STD / "pack_A/calendar.json",
        STD / "pack_A/index_daily/000985.json",
        STD / "pack_B/industry_membership.json",
        ROOT / "scripts/research_seasonal_pipeline_diag.py",
        *sorted((ROOT / "scripts/seasonal_research").glob("s10_*.py")),
        ROOT / "scripts/seasonal_research/s8_joint_features.py",
    ]
    return {
        "git_head": _git_head(),
        "file_sha256": {str(fp.relative_to(ROOT)): _sha256(fp) for fp in files if fp.exists()},
    }


def run_single(run_id: str, universe: dict[str, Any] | None = None, inputs: dict[str, Any] | None = None, n_boot: int = 400, dual_run: dict[str, Any] | None = None) -> pathlib.Path:
    out = ROOT / "backtest/output_rotation_research" / run_id
    out.mkdir(exist_ok=False)

    u = universe if universe is not None else load_v2_universe(STD)
    inp = inputs if inputs is not None else _load_inputs()
    pit_eps = [e for e in inp["episodes_all"] if e.get("member_on_onset")]

    linking = link_episodes_signals_accounts(
        inp["episodes_all"], inp["s8_season"], inp["s8_ledgers"], inp["s9_ledgers"],
        u["open_dates"], u["open_idx"],
    )
    process = analyze_signal_process_comparisons(
        u, STD, inp["s8_season"], inp["s8_ledgers"], pit_eps,
        linking["no_any_s8_signal_episode_ids"], linking["no_macd_signal_episode_ids"],
        n_boot=n_boot,
    )
    process["bh_fdr_process_counts"] = apply_bh_fdr_to_process_tests(process["trigger_reports"])
    process["post_confirmation_residual"] = analyze_post_confirmation_residuals(
        u, inp["s8_season"], process["causal_store"], n_boot=n_boot,
    )
    residual_csv_rows = build_residual_csv_rows(process["post_confirmation_residual"])
    table_c = build_table_c_metrics(
        linking, process, inp["s8_season"], inp["s8_results"], inp["s8_ledgers"],
        inp["s9_results"], inp["s9_ledgers"], u,
    )
    cases = select_cases_600744_and_deterministic_others(
        inp["episodes_all"], inp["s8_season"], inp["s9_ledgers"], inp["s8_ledgers"],
        linking, process["causal_store"],
    )

    # 抽样 20 只活跃 PIT 电力股（含 SSE_600744）做三场景过程特征前缀不变性检查
    active_cnt = {}
    for ev in inp["s8_season"]:
        if ev["signal_date"] <= "2020-06-30":
            active_cnt[ev["code"]] = active_cnt.get(ev["code"], 0) + 1
    top_stems = [c for c, _ in sorted(active_cnt.items(), key=lambda kv: (-kv[1], kv[0]))]
    sample_stems = list(dict.fromkeys(["SSE_600744", "SSE_600011", "SSE_600979", "SZSE_000966"] + top_stems))[:20]
    prefix_res = run_process_prefix_invariance(u, STD, sample_stems, cutoff_date="2020-06-30")
    assert prefix_res["status"] == "PASS", prefix_res

    pl_gap = inp["s6_cov"]["pack_B"]["price_limits_gap"]
    gap_summary = {
        "rows": pl_gap["rows"],
        "is_st_null_pct": round(100.0 * pl_gap["is_st_null"] / pl_gap["rows"], 2),
        "limit_up_null_pct": round(100.0 * pl_gap["limit_up_null"] / pl_gap["rows"], 2),
        "limitations": inp["readiness"]["unverified_known_limitations"],
    }

    # 闭环对账摘要
    reconciliation = {
        "run_id": run_id,
        "scope": "PIT电力成分(E_power)，原季节窗口(04-01~08-31)，2010–2026已接触历史",
        "episode_reconciliation": {
            "episodes_total": linking["total_episodes_count"],
            "pit_member_episodes": linking["pit_episodes_count"],
            "non_pit_episodes": linking["non_pit_episodes_count"],
            "no_any_s8_signal_pit_episodes": len(linking["no_any_s8_signal_episode_ids"]),
            "no_macd_signal_pit_episodes": len(linking["no_macd_signal_episode_ids"]),
        },
        "signal_reconciliation": {
            "s8_in_season_total": len(inp["s8_season"]),
            "macd": sum(1 for e in inp["s8_season"] if e["trigger"] == "MACD"),
            "ma5_20": sum(1 for e in inp["s8_season"] if e["trigger"] == "MA5_20"),
            "kdj": sum(1 for e in inp["s8_season"] if e["trigger"] == "KDJ"),
            "s8_right_censored_all": inp["s8_censored"],
        },
        "s9_6_cells_reconciliation": {
            k: {
                "ledger_total_net_pnl": inp["s9_ledgers"][k]["total_net_pnl"],
                "results_total_net_pnl": inp["s9_results"][k]["summary"]["portfolio"]["total_net_pnl"],
                "accepted_trades": len(inp["s9_ledgers"][k]["accepted_trades"]),
                "dedup_reconcile_diff": linking["rule_summaries"][k]["account_dedup_reconciliation"]["reconcile_diff"],
            }
            for k in inp["s9_results"]
        },
        "gap_summary": gap_summary,
        "hashes": _collect_hashes(),
    }

    # 写出可复算 CSV 与 JSON
    _write_csv(out / "table_a_episode_signal_account_links.csv", linking["link_rows"])
    _write_csv(out / "table_a_episode_rule_matrix.csv", linking["episode_rule_matrix"])
    _write_csv(out / "table_b_process_comparison.csv", process["table_b_csv_rows"])
    _write_csv(out / "table_b_no_signal_episodes.csv", process["no_signal_episode_rows"])
    _write_csv(out / "table_b_post_confirmation_residual.csv", residual_csv_rows)
    _write_csv(
        out / "table_c_bottleneck_decision.csv",
        [{k: (json.dumps(v, ensure_ascii=False) if isinstance(v, dict) else v) for k, v in r.items()} for r in table_c["table_c_rows"]],
    )

    _write_json(out / "table_a_summary.json", {
        "pit_episodes_count": linking["pit_episodes_count"],
        "non_pit_episodes_count": linking["non_pit_episodes_count"],
        "no_any_s8_signal_episode_ids": linking["no_any_s8_signal_episode_ids"],
        "no_macd_signal_episode_ids": linking["no_macd_signal_episode_ids"],
        "rule_summaries": {k: {rk: rv for rk, rv in v.items() if rk not in ("sig_delay_vs_onset_td", "entry_delay_vs_band_start_td")} for k, v in linking["rule_summaries"].items()},
    })
    _write_json(out / "table_b_process_summary.json", {
        "trigger_reports": process["trigger_reports"],
        "unobservable_post_samples": process["unobservable_post_samples"],
        "no_signal_episodes_ex_post": process["no_signal_episodes_ex_post"],
        "bh_fdr_process_counts": process["bh_fdr_process_counts"],
        "post_confirmation_residual": process["post_confirmation_residual"],
    })
    _write_json(out / "table_c_bottleneck_summary.json", table_c)
    _write_json(out / "cases_600744_and_deterministic_examples.json", cases)
    _write_json(out / "prefix_check.json", prefix_res)
    _write_json(out / "reconciliation_and_hashes.json", reconciliation)

    md = render_pipeline_diag_report(run_id, linking, process, table_c, cases, gap_summary, prefix_res, dual_run=dual_run)
    (out / "报告_行情信号账户贯通诊断.md").write_text(md, encoding="utf-8")
    return out


def verify_dual_determinism(out1: pathlib.Path, out2: pathlib.Path) -> dict[str, Any]:
    """校验两次独立运行产物逐字段零漂移（run_id 外全量一致）。"""
    json_files = ("table_a_summary.json", "table_b_process_summary.json", "table_c_bottleneck_summary.json", "cases_600744_and_deterministic_examples.json", "prefix_check.json")
    csv_files = ("table_a_episode_signal_account_links.csv", "table_a_episode_rule_matrix.csv", "table_b_process_comparison.csv", "table_b_no_signal_episodes.csv", "table_b_post_confirmation_residual.csv", "table_c_bottleneck_decision.csv")
    diffs = []
    for name in json_files:
        if json.loads((out1 / name).read_text(encoding="utf-8")) != json.loads((out2 / name).read_text(encoding="utf-8")):
            diffs.append(name)
    for name in csv_files:
        if (out1 / name).read_bytes() != (out2 / name).read_bytes():
            diffs.append(name)
    return {"checked_files": list(json_files + csv_files), "diff_files": diffs, "status": "PASS" if not diffs else "FAIL"}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", default="plan03_pipeline_diag_20261129_v1")
    ap.add_argument("--recheck-id", default="plan03_pipeline_diag_20261129_v1_recheck")
    ap.add_argument("--n-boot", type=int, default=400)
    args = ap.parse_args()

    u = load_v2_universe(STD)
    inp = _load_inputs()
    out1 = run_single(args.run_id, universe=u, inputs=inp, n_boot=args.n_boot)
    dual = None
    if args.recheck_id:
        out2 = run_single(args.recheck_id, universe=u, inputs=inp, n_boot=args.n_boot)
        dual = verify_dual_determinism(out1, out2)
        _write_json(out1 / "dual_run_verification.json", dual)
        _write_json(out2 / "dual_run_verification.json", dual)
        assert dual["status"] == "PASS", dual
        # 从已写 JSON 重新渲染含双跑回执的中文报告（零重复计算）
        linking_j = json.loads((out1 / "table_a_summary.json").read_text(encoding="utf-8"))
        process_j = json.loads((out1 / "table_b_process_summary.json").read_text(encoding="utf-8"))
        table_c_j = json.loads((out1 / "table_c_bottleneck_summary.json").read_text(encoding="utf-8"))
        cases_j = json.loads((out1 / "cases_600744_and_deterministic_examples.json").read_text(encoding="utf-8"))
        prefix_res = json.loads((out1 / "prefix_check.json").read_text(encoding="utf-8"))
        gap_summary = json.loads((out1 / "reconciliation_and_hashes.json").read_text(encoding="utf-8"))["gap_summary"]
        md = render_pipeline_diag_report(args.run_id, linking_j, process_j, table_c_j, cases_j, gap_summary, prefix_res, dual_run=dual)
        (out1 / "报告_行情信号账户贯通诊断.md").write_text(md, encoding="utf-8")
    print(json.dumps({"out": str(out1), "dual": dual}, ensure_ascii=False))


if __name__ == "__main__":
    main()
