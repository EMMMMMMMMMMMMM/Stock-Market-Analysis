"""计划03 电力季节行情：入场名额（A0/A1）与持有期（H=5/10/15）有限对照验证执行器。

用法：
  python scripts/research_seasonal_power_quota_hold.py
  python scripts/research_seasonal_power_quota_hold.py --dual-run-verify
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import statistics
import subprocess
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s0_protocol_and_data import build_frozen_protocol, load_calendar_and_holidays  # noqa: E402
from seasonal_research.s2_precondition_audit import (  # noqa: E402
    FROZEN_TEMPLATES,
    compute_bench_regime_map,
    compute_causal_stock_features,
)
from seasonal_research.s3_loader_v2 import load_v2_universe  # noqa: E402
from seasonal_research.s4_robustness_v2 import compute_bh_fdr  # noqa: E402
from seasonal_research.s6_episode_axis import build_direction_axis, load_sw_index  # noqa: E402
from seasonal_research.s7_power_attribution_and_stats import (  # noqa: E402
    _cluster_boot_ci,
    _is_filled,
    classify_power_verdict,
    compare_r2_against_controls,
    decompose_a1_vs_a0,
    evaluate_cell_robustness,
    summarize_by_pit_subindustry,
)
from seasonal_research.s7_power_comparisons import (  # noqa: E402
    compare_horizons_two_calibers,
    evaluate_a1_account_increment,
)
from seasonal_research.s7_power_quota_engine import (  # noqa: E402
    load_pit_subindustries,
    run_power_prefix_invariance,
    select_and_execute_power_mode,
    summarize_power_cell,
)
from seasonal_research.s7_power_report import render_power_report_md  # noqa: E402

CN_TZ = timezone(timedelta(hours=8))
DATASET_ID = "ds_20261128_v2"
CUTOFF_DATE = "2026-11-26"


def _sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_json(path: pathlib.Path, obj: Any) -> None:
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2, default=str), encoding="utf-8")


def _verify_a0_h10_baseline(mode_h_cells: dict[tuple[str, int, str], dict[str, Any]], rob_map: dict[tuple[str, int, str], dict[str, Any]], q_map: dict[str, float], stress_map: dict[tuple[str, int, str], dict[str, Any]]) -> dict[str, Any]:
    """核验 A0/H=10 与 plan03_s3_s5_20261128_v2 基线的逐项一致。"""
    base_path = REPO_ROOT / "backtest/output_rotation_research/plan03_s3_s5_20261128_v2/s3_s5_summary_v2.json"
    base_rows = {
        r["template"]: r
        for r in json.loads(base_path.read_text(encoding="utf-8"))["rows_48"]
        if r["direction"] == "E_power"
    }
    comp = {}
    for t in FROZEN_TEMPLATES:
        tid = t["template_id"]
        c = mode_h_cells[("A0", 10, tid)]["summary"]
        b = base_rows[tid]
        repro = {
            "triggers": c["total_triggers"],
            "filled": c["filled_count"],
            "mean_net_ret_pct": c["mean_net_ret_pct"],
            "mean_excess_985_pp": c["mean_excess_985_pp"],
            "port_cagr_pct": c["portfolio"]["cagr_pct"],
            "port_max_dd_pct": c["portfolio"]["max_drawdown_pct"],
            "verdict": b["verdict"],
            "power_verdict": classify_power_verdict(c, rob_map[("A0", 10, tid)], q_map.get(f"A0|10|{tid}", 1.0), stress_map[("A0", 10, tid)]["summary"]),
        }
        assert repro["triggers"] == b["triggers"], f"{tid} triggers mismatch: {repro['triggers']} != {b['triggers']}"
        assert repro["filled"] == b["filled"], f"{tid} filled mismatch: {repro['filled']} != {b['filled']}"
        assert abs(repro["mean_net_ret_pct"] - b["mean_net_ret_pct"]) < 1e-4
        assert abs(repro["mean_excess_985_pp"] - b["mean_excess_985_pp"]) < 1e-4
        assert abs(repro["port_cagr_pct"] - b["port_cagr_pct"]) < 1e-4
        assert abs(repro["port_max_dd_pct"] - b["port_max_dd_pct"]) < 1e-4
        comp[tid] = {"baseline": b, "reproduced": repro, "exact_match": True}
    return {"status": "ALIGNED_EXACT", "baseline_run_id": "plan03_s3_s5_20261128_v2", "templates": comp}


def execute_single_run(run_id: str, dual_run_status: dict[str, Any] | None = None) -> pathlib.Path:
    """运行全量 36 格对照验证并写入全新输出目录。"""
    readiness_fp = REPO_ROOT / "backtest/output_rotation_research/data_intake_20261128_v2/research_readiness.json"
    readiness = json.loads(readiness_fp.read_text(encoding="utf-8"))
    if not readiness.get("s3_s5_unlocked"):
        raise RuntimeError(f"数据核验门禁未解锁: {readiness}")

    out_dir = REPO_ROOT / "backtest/output_rotation_research" / run_id
    if out_dir.exists():
        raise FileExistsError(f"拒绝覆盖已有输出目录: {out_dir}")

    std_root = REPO_ROOT / f"backtest/data_seasonal_activation/{DATASET_ID}/standardized"
    cal = load_calendar_and_holidays()
    universe = load_v2_universe(std_root)
    pit_sub_map = load_pit_subindustries(std_root)
    primary_bm = universe["benchmarks"]["000985"]
    bench_regime = compute_bench_regime_map(primary_bm, universe["open_dates"])
    feat_map = {s: compute_causal_stock_features(st, primary_bm) for s, st in universe["stocks_hfq"].items()}
    base_proto = build_frozen_protocol(dataset_id=DATASET_ID, run_id=run_id)
    win_spec = base_proto["observation_windows"]["E_power"]
    sw_power = load_sw_index(std_root, "801160")
    ep_axis = build_direction_axis(
        "E_power", win_spec, universe, feat_map, primary_bm,
        universe["open_dates"], universe["open_idx"], cal["holiday_anchors"], sw_power, bench_regime,
    )

    code_ver = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, text=True).strip()
    input_hashes = {
        rel: _sha256(std_root / rel)
        for rel in (
            "pack_A/calendar.json", "pack_A/holidays.json", "pack_A/securities.json",
            "pack_A/index_daily/000985.json", "pack_A/index_daily/000300.json",
            "pack_B/industry_membership.json", "pack_B/corporate_actions.json",
            "pack_B/suspension_records.json", "pack_B/trading_rules.json",
        )
    }

    exec_cache: dict[tuple[str, str, int, float], dict[str, Any]] = {}
    mode_h_cells: dict[tuple[str, int, str], dict[str, Any]] = {}
    stress_cells: dict[tuple[str, int, str], dict[str, Any]] = {}
    mode_h_runs: dict[tuple[str, int], dict[str, Any]] = {}

    for h in (5, 10, 15):
        for mode in ("A0", "A1"):
            res = select_and_execute_power_mode(
                win_spec, universe, feat_map, bench_regime, pit_sub_map,
                horizon=h, entry_mode=mode, cost_mult=1.0, cutoff_date=CUTOFF_DATE, exec_cache=exec_cache,
            )
            res_2x = select_and_execute_power_mode(
                win_spec, universe, feat_map, bench_regime, pit_sub_map,
                horizon=h, entry_mode=mode, cost_mult=2.0, cutoff_date=CUTOFF_DATE, exec_cache=exec_cache,
            )
            mode_h_runs[(mode, h)] = res
            for t in FROZEN_TEMPLATES:
                tid = t["template_id"]
                trds = res["trades_by_tpl"][tid]
                trds_2x = res_2x["trades_by_tpl"][tid]
                mode_h_cells[(mode, h, tid)] = {
                    "trades": trds,
                    "summary": summarize_power_cell(trds, universe, mode, cutoff_date=CUTOFF_DATE),
                }
                stress_cells[(mode, h, tid)] = {
                    "trades": trds_2x,
                    "summary": summarize_power_cell(trds_2x, universe, mode, cutoff_date=CUTOFF_DATE),
                }

    # 稳健性、BH-FDR 与裁定
    rob_map: dict[tuple[str, int, str], dict[str, Any]] = {}
    p_items: list[tuple[str, float]] = []
    for (mode, h, tid), cell in mode_h_cells.items():
        rob = evaluate_cell_robustness(cell["trades"], cell["summary"], universe, mode)
        rob_map[(mode, h, tid)] = rob
        p_one = rob.get("filled_year_cluster_one_sided_p")
        if p_one is not None:
            p_items.append((f"{mode}|{h}|{tid}", p_one))
    q_map = compute_bh_fdr(p_items)

    baseline_recheck = _verify_a0_h10_baseline(mode_h_cells, rob_map, q_map, stress_cells)

    cells_36: list[dict[str, Any]] = []
    for t in FROZEN_TEMPLATES:
        tid = t["template_id"]
        for mode in ("A0", "A1"):
            for h in (5, 10, 15):
                csum = mode_h_cells[(mode, h, tid)]["summary"]
                ssum = stress_cells[(mode, h, tid)]["summary"]
                rob = rob_map[(mode, h, tid)]
                q_val = q_map.get(f"{mode}|{h}|{tid}", 1.0)
                verdict = classify_power_verdict(csum, rob, q_val, ssum)
                row = {k: v for k, v in csum.items() if k != "_replay_full"}
                row.update({
                    "template": tid, "entry_mode": mode, "horizon": h,
                    "fdr_q": q_val, "verdict": verdict,
                    "stress_2x": {
                        "mean_net_ret_pct": ssum["mean_net_ret_pct"],
                        "mean_excess_985_pp": ssum["mean_excess_985_pp"],
                        "cagr_pct": ssum["portfolio"]["cagr_pct"],
                        "max_drawdown_pct": ssum["portfolio"]["max_drawdown_pct"],
                        "profit_factor": ssum["portfolio"]["profit_factor"],
                    },
                    "robustness": rob,
                })
                cells_36.append(row)

    # A1 vs A0 四项拆解、真正账户配对增量 FDR（18 组）及 R2 匹配对照差值 FDR
    decomp_18: dict[str, Any] = {}
    r2_bench_p_items: list[tuple[str, float]] = []
    acct_delta_yr_p_items: list[tuple[str, float]] = []
    acct_delta_st_p_items: list[tuple[str, float]] = []
    ctrl_g01_p_items: list[tuple[str, float]] = []
    ctrl_g00_p_items: list[tuple[str, float]] = []
    ctrl_g10_p_items: list[tuple[str, float]] = []
    r2_controls: dict[str, Any] = {}
    for h in (5, 10, 15):
        a0_run = mode_h_runs[("A0", h)]
        for t in FROZEN_TEMPLATES:
            tid = t["template_id"]
            c0 = mode_h_cells[("A0", h, tid)]
            c1 = mode_h_cells[("A1", h, tid)]
            dec = decompose_a1_vs_a0(
                c0["trades"], c0["summary"], c1["trades"], c1["summary"], ep_axis, universe["stocks_hfq"],
            )
            r2_filled = [tr for tr in c1["trades"] if tr.get("round_no") == 2 and _is_filled(tr)]
            yr_ci = _cluster_boot_ci([(int(tr["year"]), float(tr["excess_000985_pp"])) for tr in r2_filled])
            st_ci = _cluster_boot_ci([(tr["code"], float(tr["excess_000985_pp"])) for tr in r2_filled])
            dec["r2_vs_bench_year_ci95_pp"] = [yr_ci[0], yr_ci[1]]
            dec["r2_vs_bench_stock_ci95_pp"] = [st_ci[0], st_ci[1]]
            dec["r2_vs_bench_year_one_sided_p"] = yr_ci[2]
            if yr_ci[2] is not None:
                r2_bench_p_items.append((f"{h}|{tid}", yr_ci[2]))

            acct_inc = evaluate_a1_account_increment(
                c0["summary"]["_replay_full"]["accepted_trades"],
                c1["summary"]["_replay_full"]["accepted_trades"],
            )
            dec["acct_delta_increment"] = acct_inc
            if acct_inc["year_one_sided_p"] is not None:
                acct_delta_yr_p_items.append((f"{h}|{tid}", acct_inc["year_one_sided_p"]))
            if acct_inc["stock_one_sided_p"] is not None:
                acct_delta_st_p_items.append((f"{h}|{tid}", acct_inc["stock_one_sided_p"]))
            decomp_18[f"{h}|{tid}"] = dec

            r2_all = [tr for tr in c1["trades"] if tr.get("round_no") == 2]
            rc = compare_r2_against_controls(
                r2_all, a0_run["g01_by_tpl"][tid], a0_run["g10_candidates"], a0_run["g00_candidates"], a0_run["exec_fn"],
            )
            r2_controls[f"{h}|{tid}"] = rc
            if rc["vs_G01_same_stock_tpl_year_state"]["year_one_sided_p"] is not None:
                ctrl_g01_p_items.append((f"{h}|{tid}", rc["vs_G01_same_stock_tpl_year_state"]["year_one_sided_p"]))
            if rc["vs_G00_same_stock_year_state"]["year_one_sided_p"] is not None:
                ctrl_g00_p_items.append((f"{h}|{tid}", rc["vs_G00_same_stock_year_state"]["year_one_sided_p"]))
            if rc["vs_G10_same_stock_season_state"]["year_one_sided_p"] is not None:
                ctrl_g10_p_items.append((f"{h}|{tid}", rc["vs_G10_same_stock_season_state"]["year_one_sided_p"]))

    r2_bench_q = compute_bh_fdr(r2_bench_p_items)
    acct_yr_q = compute_bh_fdr(acct_delta_yr_p_items)
    acct_st_q = compute_bh_fdr(acct_delta_st_p_items)
    g01_q = compute_bh_fdr(ctrl_g01_p_items)
    g00_q = compute_bh_fdr(ctrl_g00_p_items)
    g10_q = compute_bh_fdr(ctrl_g10_p_items)
    for k, dec in decomp_18.items():
        dec["r2_vs_bench_fdr_q"] = r2_bench_q.get(k)
        dec["acct_delta_year_fdr_q"] = acct_yr_q.get(k)
        dec["acct_delta_stock_fdr_q"] = acct_st_q.get(k)
    for k, rc in r2_controls.items():
        rc["vs_G01_same_stock_tpl_year_state"]["year_fdr_q"] = g01_q.get(k)
        rc["vs_G00_same_stock_year_state"]["year_fdr_q"] = g00_q.get(k)
        rc["vs_G10_same_stock_season_state"]["year_fdr_q"] = g10_q.get(k)

    # H=5/10/15 双口径对比
    h_comp = compare_horizons_two_calibers(mode_h_cells)

    # PIT 子行业分层
    pit_by_cell = {}
    agg_h10_trds = {"A0": [], "A1": []}
    agg_h10_uids = {"A0": set(), "A1": set()}
    for (mode, h, tid), cell in mode_h_cells.items():
        acc_uids = {tr["trade_uid"] for tr in cell["summary"]["_replay_full"]["accepted_trades"]}
        pit_by_cell[f"{mode}|{h}|{tid}"] = summarize_by_pit_subindustry(cell["trades"], acc_uids)
        if h == 10:
            agg_h10_trds[mode].extend(cell["trades"])
            agg_h10_uids[mode].update(acc_uids)
    agg_a0 = summarize_by_pit_subindustry(agg_h10_trds["A0"], agg_h10_uids["A0"])
    agg_a1 = summarize_by_pit_subindustry(agg_h10_trds["A1"], agg_h10_uids["A1"])
    r2_by_grp: dict[str, list[float]] = defaultdict(list)
    for tr in agg_h10_trds["A1"]:
        if tr.get("round_no") == 2 and _is_filled(tr):
            r2_by_grp[tr.get("subindustry_group") or "未知或非电力PIT"].append(float(tr["net_return_pct"]))
    agg_h10_by_group = {
        grp: {
            "A0": agg_a0["by_group"].get(grp, {}),
            "A1": agg_a1["by_group"].get(grp, {}),
            "A1_r2_only_mean_ret_pct": round(statistics.mean(r2_by_grp[grp]), 4) if r2_by_grp.get(grp) else None,
        }
        for grp in sorted(set(agg_a0["by_group"]) | set(agg_a1["by_group"]))
    }
    pit_sub = {"aggregate_h10_by_group": agg_h10_by_group, "by_cell": pit_by_cell}

    # 前缀重放（12 只电力股，包含 600744）
    all_e_stems = sorted(mode_h_runs[("A0", 10)]["cand_stems"])
    sample_stems = [s for s in all_e_stems[:11]]
    if "SSE_600744" in all_e_stems and "SSE_600744" not in sample_stems:
        sample_stems.append("SSE_600744")
    else:
        sample_stems = all_e_stems[:12]
    prefix_res = run_power_prefix_invariance(
        win_spec, universe, cal, sample_stems, pit_sub_map,
        compute_causal_stock_features, compute_bench_regime_map, horizon=10, cutoff_date="2020-06-30",
    )

    # 订单与账户账本（含单笔成交与账户拒单/成交明细）
    ledgers = {}
    for (mode, h, tid), cell in mode_h_cells.items():
        rf = cell["summary"]["_replay_full"]
        ledgers[f"{mode}|{h}|{tid}"] = {
            "accepted_trades": rf["accepted_trades"],
            "rejected_account_list": rf["rejected_account_list"],
            "rejected_execution_list": rf["rejected_execution_list"],
            "open_mtm_list": rf["open_mtm_list"],
        }

    protocol = {
        "run_id": run_id,
        "dataset_id": DATASET_ID,
        "cutoff_date": CUTOFF_DATE,
        "code_version": code_ver,
        "direction": "E_power",
        "templates": [t["template_id"] for t in FROZEN_TEMPLATES],
        "entry_modes": ["A0", "A1"],
        "horizons": [5, 10, 15],
        "primary_horizon": 10,
        "initial_capital": 300000.0,
        "notional_budget": 30000.0,
        "daily_sort_key": "(entry_date, code)",
        "slippage_bps": 10.0,
        "stress_cost_mult": 2.0,
        "generated_at": datetime.now(CN_TZ).isoformat(timespec="seconds"),
    }
    trial_registry = {
        "total_cells": len(cells_36),
        "family_cells": [f"{c['template']}|{c['entry_mode']}|H{c['horizon']}" for c in cells_36],
        "fdr_method": "Benjamini-Hochberg",
        "no_post_hoc_variants": True,
    }

    out_dir.mkdir(parents=True, exist_ok=False)
    _write_json(out_dir / "frozen_protocol.json", protocol)
    _write_json(out_dir / "frozen_inputs.json", {"dataset_id": DATASET_ID, "cutoff_date": CUTOFF_DATE, "sha256": input_hashes})
    _write_json(out_dir / "trial_registry.json", trial_registry)
    _write_json(out_dir / "baseline_recheck_a0_h10.json", baseline_recheck)
    _write_json(out_dir / "experiment_table_36.json", {"cells": cells_36})
    _write_json(out_dir / "a1_vs_a0_decomposition.json", decomp_18)
    _write_json(out_dir / "r2_control_comparison.json", r2_controls)
    _write_json(out_dir / "horizon_two_calibers.json", h_comp)
    _write_json(out_dir / "pit_subindustry_breakdown.json", pit_sub)
    _write_json(out_dir / "robustness_and_verdicts.json", {
        "summary": {
            "PASS": sum(1 for c in cells_36 if c["verdict"] == "PASS"),
            "WEAK_MARGIN": sum(1 for c in cells_36 if c["verdict"] == "WEAK_MARGIN"),
            "FAIL": sum(1 for c in cells_36 if c["verdict"] == "FAIL"),
        },
        "cells": [{k: c[k] for k in ("template", "entry_mode", "horizon", "fdr_q", "verdict", "robustness")} for c in cells_36],
    })
    _write_json(out_dir / "prefix_invariance_a0_a1.json", prefix_res)
    _write_json(out_dir / "orders_and_account_ledgers.json", ledgers)

    report_md = render_power_report_md(
        run_id, protocol, baseline_recheck, cells_36, decomp_18, r2_controls, h_comp, pit_sub, prefix_res, dual_run_status,
    )
    (out_dir / "报告_电力季节行情入场名额与持有期对照验证.md").write_text(report_md, encoding="utf-8")
    return out_dir


def verify_dual_directories(dir_a: pathlib.Path, dir_b: pathlib.Path) -> dict[str, Any]:
    """核对两个全新目录的所有业务 JSON（排除 run_id/generated_at）逐字段完全一致。"""
    def _strip_meta(obj: Any) -> Any:
        if isinstance(obj, dict):
            return {k: _strip_meta(v) for k, v in obj.items() if k not in ("run_id", "generated_at")}
        if isinstance(obj, list):
            return [_strip_meta(x) for x in obj]
        return obj

    json_names = sorted(p.name for p in dir_a.glob("*.json") if p.name != "dual_run_verification.json")
    mismatches = []
    for name in json_names:
        pa, pb = dir_a / name, dir_b / name
        if not pb.exists():
            mismatches.append({"file": name, "reason": "missing_in_dir_b"})
            continue
        oa = _strip_meta(json.loads(pa.read_text(encoding="utf-8")))
        ob = _strip_meta(json.loads(pb.read_text(encoding="utf-8")))
        if oa != ob:
            mismatches.append({"file": name, "reason": "content_diff"})

    res = {
        "status": "PASS" if not mismatches else "FAIL",
        "dir_a": str(dir_a),
        "dir_b": str(dir_b),
        "checked_json_files": len(json_names),
        "mismatches": mismatches,
    }
    for d in (dir_a, dir_b):
        _write_json(d / "dual_run_verification.json", res)
        # 同步更新报告第 8 节双跑核验状态行
        rp = d / "报告_电力季节行情入场名额与持有期对照验证.md"
        txt = rp.read_text(encoding="utf-8")
        txt = txt.replace(
            "**双新目录确定性复跑**：NOT_RUN",
            f"**双新目录确定性复跑**：{res['status']}（核对 {res['checked_json_files']} 份 JSON，差异 {len(res['mismatches'])}）",
        )
        rp.write_text(txt, encoding="utf-8")
    return res


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", default="plan03_power_quota_hold_20261129_v3")
    ap.add_argument("--dual-run-verify", action="store_true")
    ap.add_argument("--recheck-run-id", default="plan03_power_quota_hold_20261129_v3_recheck")
    args = ap.parse_args()

    out_a = execute_single_run(args.run_id)
    print("written", out_a, flush=True)
    if args.dual_run_verify:
        out_b = execute_single_run(args.recheck_run_id)
        res = verify_dual_directories(out_a, out_b)
        print("dual_run_verification", json.dumps(res, ensure_ascii=False), flush=True)
        if res["status"] != "PASS":
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
