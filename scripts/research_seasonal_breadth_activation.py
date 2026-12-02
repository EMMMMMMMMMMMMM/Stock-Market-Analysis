#!/usr/bin/env python3
"""视频方法提取与季节启动联合复验主入口（支持双次独立复跑与一致性比对）。"""

from __future__ import annotations

import argparse
import gc
import json
import pathlib
import statistics
import sys
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s13_daily_features import (  # noqa: E402
    build_compact_daily_table,
    build_direction_windows,
    compute_group_daily_features,
)
from seasonal_research.s13_lean_loader import load_lean_universe  # noqa: E402
from seasonal_research.s13_events_and_matching import (  # noqa: E402
    extract_direction_events,
    match_events_to_controls,
    score_episodes_and_pair_signals,
)
from seasonal_research.s13_execution_and_stats import (  # noqa: E402
    aggregate_overall_verdict,
    apply_bh_fdr,
    evaluate_paired_robustness,
    evaluate_wait_3d_paired_paths,
    simulate_basket_event,
    summarize_event_group,
)
from seasonal_research.s13_intraday_and_news import (  # noqa: E402
    run_pack_c_news_diagnostic,
    run_s12_timing_vs_selection,
)
from seasonal_research.s13_prefix_and_history import (  # noqa: E402
    build_s0_to_s12_ledger,
    merge_group_prefix_parts,
    run_real_prefix_invariance_low_mem,
    run_single_group_prefix_part,
)
from seasonal_research.s13_protocol_and_claims import (  # noqa: E402
    DIRECTIONS_SPEC,
    build_frozen_protocol,
    build_inputs_manifest,
    build_source_claims,
    sha256_path,
)
from seasonal_research.s13_report import render_master_report  # noqa: E402


CORE_COMPARE_FILES = (
    "protocol.json",
    "inputs_manifest.json",
    "source_claims.json",
    "daily_features.json",
    "matched_events.json",
    "yearly_onsets.json",
    "comparisons.json",
    "prefix_real.json",
    "acceptance_verdict.json",
)


def _write_json(path: pathlib.Path, obj: Any) -> None:
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2, sort_keys=False), encoding="utf-8")


def _eval_event_list(
    events: list[dict[str, Any]],
    universe: dict[str, Any],
    horizon_td: int,
    cost_mult: float,
    cutoff_date: str,
    trade_cache: dict[tuple[str, str, int, float], dict[str, Any]],
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for ev in events:
        sim = simulate_basket_event(
            event_date=ev["event_date"],
            members=ev["active_members"],
            universe=universe,
            horizon_td=horizon_td,
            cost_mult=cost_mult,
            notional_budget=10000.0,
            slippage_bps=10.0,
            cutoff_date=cutoff_date,
            trade_cache=trade_cache,
        )
        rec = dict(sim)
        rec["event_date"] = ev["event_date"]
        rec["calendar_year"] = int(ev["event_date"][:4])
        rec["season_year"] = int(ev.get("year", int(ev["event_date"][:4])))
        rec["B_ex_top3"] = ev.get("B_ex_top3")
        rec["first_hint_date"] = ev.get("first_hint_date")
        out.append(rec)
    return out


def execute_single_run(
    repo_root: pathlib.Path,
    std_root: pathlib.Path,
    minute_dir: pathlib.Path,
    out_dir: pathlib.Path,
    s12_baseline_dir: pathlib.Path,
    start_date: str,
    cutoff_date: str,
    run_id: str,
    repro_cmd: str,
    dual_run_summary: dict[str, Any] | None = None,
    stage: str = "all",
) -> dict[str, Any]:
    """执行 S13 独立研究（支持 stage=core/finalize 分批低内存运行，每批结束释放全部进程内存）。"""
    out_dir.mkdir(parents=True, exist_ok=True)

    # 第一步：读取收益前，先冻结 protocol.json、inputs_manifest.json 与 source_claims.json
    inputs_manifest = build_inputs_manifest(repo_root, std_root, minute_dir, start_date, cutoff_date)
    source_claims = build_source_claims(repo_root)
    protocol = build_frozen_protocol(run_id, inputs_manifest, start_date, cutoff_date)
    _write_json(out_dir / "inputs_manifest.json", inputs_manifest)
    _write_json(out_dir / "source_claims.json", source_claims)
    _write_json(out_dir / "protocol.json", protocol)

    # 第二步：加载标准化宇宙并计算 4 行业日线特征与 8+1 方向窗口
    print(f"[{run_id}] 1/6 低内存加载精简宇宙...", flush=True)
    universe = load_lean_universe(std_root)
    open_dates = universe["open_dates"]
    open_idx = universe["open_idx"]
    group_features: dict[str, dict[str, dict[str, Any]]] = {}
    for gid in ("E", "C", "R", "T"):
        group_features[gid] = compute_group_daily_features(
            universe, gid, start_date=start_date, cutoff_date=cutoff_date, warmup_start="2009-01-01"
        )
    windows = build_direction_windows(open_dates, open_idx, universe["holiday_anchors"], start_date, cutoff_date)
    daily_table = build_compact_daily_table(group_features, windows)
    _write_json(out_dir / "daily_features.json", daily_table)
    del daily_table
    gc.collect()
    print(f"[{run_id}] 2/6 日线特征完成，开始事件配对与短持模拟...", flush=True)

    # 第三步：提取各方向四格事件、匹配同月同状态对照、事后 S6 波段配对
    events_by_dir: dict[str, dict[str, Any]] = {}
    matched_by_dir: dict[str, dict[str, Any]] = {}
    for spec in DIRECTIONS_SPEC:
        did = spec["direction_id"]
        gid = spec["group_id"]
        ev_b = extract_direction_events(spec, windows[did], group_features[gid], open_dates, open_idx, min_spacing_td=5)
        events_by_dir[did] = ev_b
        matched_by_dir[did] = match_events_to_controls(ev_b["A3_AND_B"], ev_b["NEITHER_pool"], horizon_td=5)

    yearly_onsets = score_episodes_and_pair_signals(std_root, universe, group_features, windows, events_by_dir)

    # 第四步：执行短持收益模拟（主 H=5 1x/2x，描述性 H=1/3/10）与稳健性统计
    trade_cache: dict[tuple[str, str, int, float], dict[str, Any]] = {}
    eval_by_dir_cell: dict[tuple[str, str], list[dict[str, Any]]] = {}
    raw_paired_1x: dict[str, list[dict[str, Any]]] = {}
    raw_paired_2x: dict[str, list[dict[str, Any]]] = {}
    p_map_1x: dict[str, float | None] = {}
    p_map_2x: dict[str, float | None] = {}
    temp_dir_blocks: dict[str, dict[str, Any]] = {}
    gate_cfg = protocol["statistical_gates"]

    for spec in DIRECTIONS_SPEC:
        did = spec["direction_id"]
        is_ctrl_dir = spec.get("role") == "out_of_window_control"
        ev_b = events_by_dir[did]
        m_res = matched_by_dir[did]

        ev_a3b_1x = _eval_event_list(ev_b["A3_AND_B"], universe, 5, 1.0, cutoff_date, trade_cache)
        ev_a1b_1x = _eval_event_list(ev_b["A1_AND_B"], universe, 5, 1.0, cutoff_date, trade_cache)
        ev_a3o_1x = _eval_event_list(ev_b["A3_ONLY"], universe, 5, 1.0, cutoff_date, trade_cache)
        ev_bo_1x = _eval_event_list(ev_b["B_ONLY"], universe, 5, 1.0, cutoff_date, trade_cache)
        eval_by_dir_cell[(did, "A3_AND_B")] = ev_a3b_1x

        # 多持有期描述性（H=1/3/10）
        hz_desc: dict[str, float | None] = {}
        for h in (1, 3, 10):
            eh = _eval_event_list(ev_b["A3_AND_B"], universe, h, 1.0, cutoff_date, trade_cache)
            hz_desc[f"H{h}"] = summarize_event_group(eh)["mean_net_ret_pct"]

        # 配对 1x 与 2x
        p1_list: list[dict[str, Any]] = []
        p2_list: list[dict[str, Any]] = []
        ctrl_evals_1x: list[dict[str, Any]] = []
        for mp in m_res["matched_pairs"]:
            e1 = _eval_event_list([mp["event"]], universe, 5, 1.0, cutoff_date, trade_cache)[0]
            c1 = _eval_event_list([mp["control"]], universe, 5, 1.0, cutoff_date, trade_cache)[0]
            ctrl_evals_1x.append(c1)
            p1_list.append({
                "ev_eval": e1, "ctrl_eval": c1, "event_date": e1["event_date"],
                "calendar_year": e1["calendar_year"], "td_distance": mp["td_distance"],
            })
            e2 = _eval_event_list([mp["event"]], universe, 5, 2.0, cutoff_date, trade_cache)[0]
            c2 = _eval_event_list([mp["control"]], universe, 5, 2.0, cutoff_date, trade_cache)[0]
            p2_list.append({
                "ev_eval": e2, "ctrl_eval": c2, "event_date": e2["event_date"],
                "calendar_year": e2["calendar_year"], "td_distance": mp["td_distance"],
            })
        raw_paired_1x[did] = p1_list
        raw_paired_2x[did] = p2_list

        # 预评估获取事件簇 p 值用于 BH-FDR
        pre1 = evaluate_paired_robustness(p1_list, gate_cfg, q_value=None)
        pre2 = evaluate_paired_robustness(p2_list, gate_cfg, q_value=None)
        if not is_ctrl_dir:
            p_map_1x[did] = pre1.get("event_cluster_ci", {}).get("p_two_sided")
            p_map_2x[did] = pre2.get("event_cluster_ci", {}).get("p_two_sided")

        # B_ex_top3 广度诊断（检查是否仅由前 3 大成交股拉动）
        ex_true_rets = [e["net_ret_pct"] for e in ev_a3b_1x if e["outcome_status"] == "COMPLETE" and e["B_ex_top3"] is True]
        ex_false_rets = [e["net_ret_pct"] for e in ev_a3b_1x if e["outcome_status"] == "COMPLETE" and e["B_ex_top3"] is not True]

        sum_a3b = summarize_event_group(ev_a3b_1x)
        sum_a1b = summarize_event_group(ev_a1b_1x)
        group_diff_ref = (
            round(float(sum_a3b["mean_net_ret_pct"]) - float(sum_a1b["mean_net_ret_pct"]), 4)
            if sum_a3b["mean_net_ret_pct"] is not None and sum_a1b["mean_net_ret_pct"] is not None
            else None
        )
        win_dates_set = {d for wlist in windows[did].values() for d in wlist}
        wait_paired = evaluate_wait_3d_paired_paths(
            a1b_events=ev_b["A1_AND_B"], gmap=group_features[spec["group_id"]],
            window_dates_set=win_dates_set, open_dates=open_dates,
            universe=universe, cutoff_date=cutoff_date, trade_cache=trade_cache,
        )

        temp_dir_blocks[did] = {
            "direction_id": did,
            "direction_name": spec["name"],
            "is_out_of_window_control": is_ctrl_dir,
            "cells": {
                "A3_AND_B": sum_a3b,
                "A1_AND_B": sum_a1b,
                "A3_ONLY": summarize_event_group(ev_a3o_1x),
                "B_ONLY": summarize_event_group(ev_bo_1x),
                "NEITHER_MATCHED": summarize_event_group(ctrl_evals_1x),
            },
            "wait_3d_cost_pp": wait_paired["paired_wait_minus_imm_pp"],
            "wait_3d_group_mean_diff_pp": group_diff_ref,
            "wait_3d_paired_path": wait_paired,
            "horizons_descriptive": hz_desc,
            "b_ex_top3_diag": {
                "both_true_count": len(ex_true_rets),
                "both_true_mean_net_pct": round(statistics.mean(ex_true_rets), 4) if ex_true_rets else None,
                "top3_driven_only_count": len(ex_false_rets),
                "top3_driven_only_mean_net_pct": round(statistics.mean(ex_false_rets), 4) if ex_false_rets else None,
            },
            "origin_unknown_counts": {
                "A3_AND_B_origin_unknown": len(ev_b["A3_AND_B_origin_unknown"]),
                "A1_AND_B_origin_unknown": len(ev_b["A1_AND_B_origin_unknown"]),
            },
            "unmatched_a3b_count": m_res["unmatched_count"],
        }
        trade_cache.clear()
        gc.collect()

    # 计算 8 个季节主方向的 BH-FDR q 值并完成最终稳健性评估
    q_map_1x = apply_bh_fdr(p_map_1x)
    q_map_2x = apply_bh_fdr(p_map_2x)
    by_direction: dict[str, Any] = {}
    for spec in DIRECTIONS_SPEC:
        did = spec["direction_id"]
        blk = temp_dir_blocks[did]
        blk["paired_1x"] = evaluate_paired_robustness(raw_paired_1x[did], gate_cfg, q_value=q_map_1x.get(did))
        blk["paired_2x"] = evaluate_paired_robustness(raw_paired_2x[did], gate_cfg, q_value=q_map_2x.get(did))
        by_direction[did] = blk

    # 回填逐年表中的 5 日净收益与相对基准超额
    ev_ret_lookup: dict[tuple[str, str], tuple[float | None, float | None]] = {}
    for (did, cell), elist in eval_by_dir_cell.items():
        if cell == "A3_AND_B":
            for e in elist:
                ev_ret_lookup[(did, e["event_date"])] = (e["net_ret_pct"], e["excess_000985_pp"])
    for row in yearly_onsets["yearly_rows"]:
        cd = row.get("confirm_date")
        if cd:
            nr, ex = ev_ret_lookup.get((row["direction_id"], cd), (None, None))
            row["net_ret_5d_pct"] = nr
            row["excess_5d_pp"] = ex
        else:
            row["net_ret_5d_pct"] = None
            row["excess_5d_pp"] = None

    _write_json(out_dir / "yearly_onsets.json", yearly_onsets)

    # 精简 matched_events.json
    matched_compact = {
        did: {
            "matched_count": m_res["matched_count"],
            "unmatched_count": m_res["unmatched_count"],
            "pairs": [
                {
                    "event_date": mp["event"]["event_date"],
                    "first_hint_date": mp["event"].get("first_hint_date"),
                    "control_date": mp["control"]["event_date"],
                    "td_distance": mp["td_distance"],
                    "bm20_prev_sign": mp["event"]["bm20_prev_sign"],
                }
                for mp in m_res["matched_pairs"]
            ],
        }
        for did, m_res in matched_by_dir.items()
    }
    _write_json(out_dir / "matched_events.json", matched_compact)

    # 释放不再需要的大型中间对象以控制峰值内存
    power_daily_slim = {
        d: {"A1": r["A1"], "A3": r["A3"], "B": r["B"]}
        for d, r in group_features["E"].items()
    }
    del group_features, raw_paired_1x, raw_paired_2x, matched_by_dir, windows
    gc.collect()

    # 第五步：基于已复现验证的 S12 28 批事件执行择时/选股拆分、VWAP 与政策消息 PIT 诊断
    print(f"[{run_id}] 3/6 短持模拟完成，执行 S12 择时/选股拆分与 VWAP/消息诊断...", flush=True)
    intraday_res = run_s12_timing_vs_selection(
        s12_baseline_dir=s12_baseline_dir,
        minute_dir=minute_dir,
        universe=universe,
        power_daily_map=power_daily_slim,
        open_dates=open_dates,
        open_idx=open_idx,
        s12_start="2020-01-01",
        cutoff_date=cutoff_date,
    )
    news_res = run_pack_c_news_diagnostic(std_root, open_dates, open_idx, events_by_dir, eval_by_dir_cell)
    del events_by_dir, eval_by_dir_cell, power_daily_slim
    gc.collect()
    comparisons = {
        "by_direction": by_direction,
        "s12_timing_vs_selection": intraday_res,
        "pack_c_news_diagnostic": news_res,
    }
    _write_json(out_dir / "comparisons.json", comparisons)
    if stage == "core":
        print(f"[{run_id}] [core] 主计算阶段完成，退出释放内存。", flush=True)
        return {"out_dir": str(out_dir), "verdict": None, "hashes": {}}

    return _finalize_prefix_and_report(
        repo_root=repo_root, std_root=std_root, s12_baseline_dir=s12_baseline_dir,
        out_dir=out_dir, universe=universe, start_date=start_date, cutoff_date=cutoff_date,
        run_id=run_id, repro_cmd=repro_cmd, dual_run_summary=dual_run_summary,
        protocol=protocol, inputs_manifest=inputs_manifest, source_claims=source_claims,
        yearly_onsets=yearly_onsets, comparisons=comparisons, by_direction=by_direction,
        intraday_res=intraday_res, news_res=news_res,
    )


def _write_verdict_and_report_only(
    repo_root: pathlib.Path,
    s12_baseline_dir: pathlib.Path,
    out_dir: pathlib.Path,
    run_id: str,
    repro_cmd: str,
    dual_run_summary: dict[str, Any] | None,
    protocol: dict[str, Any],
    inputs_manifest: dict[str, Any],
    source_claims: dict[str, Any],
    yearly_onsets: dict[str, Any],
    comparisons: dict[str, Any],
    by_direction: dict[str, Any],
    intraday_res: dict[str, Any],
    news_res: dict[str, Any],
    prefix_res: dict[str, Any],
) -> dict[str, Any]:
    """轻量收尾：生成 S0-S12 台账、冻结门槛裁定、总报告与哈希清单（内存 < 30MB）。"""
    ledger = build_s0_to_s12_ledger(repo_root, s12_baseline_dir)
    _write_json(out_dir / "s0_s12_ledger.json", ledger)

    # 第七步：汇总冻结门槛裁定
    primary_dirs = [d for d in DIRECTIONS_SPEC if d.get("role") != "out_of_window_control"]
    verdict = aggregate_overall_verdict(primary_dirs, by_direction, intraday_res, prefix_res, run_id)
    _write_json(out_dir / "acceptance_verdict.json", verdict)

    # 第八步：渲染中文总报告并写入 hashes.json
    report_path = render_master_report(
        out_dir=out_dir,
        protocol=protocol,
        inputs_manifest=inputs_manifest,
        source_claims=source_claims,
        yearly_onsets=yearly_onsets,
        comparisons=comparisons,
        intraday_res=intraday_res,
        news_res=news_res,
        prefix_res=prefix_res,
        ledger=ledger,
        verdict=verdict,
        dual_run=dual_run_summary,
        repro_cmd=repro_cmd,
    )
    hashes = {fname: sha256_path(out_dir / fname) for fname in CORE_COMPARE_FILES}
    hashes[report_path.name] = sha256_path(report_path)
    _write_json(out_dir / "hashes.json", hashes)
    return {"out_dir": str(out_dir), "verdict": verdict, "hashes": hashes}


def _finalize_prefix_and_report(
    repo_root: pathlib.Path,
    std_root: pathlib.Path,
    s12_baseline_dir: pathlib.Path,
    out_dir: pathlib.Path,
    universe: dict[str, Any],
    start_date: str,
    cutoff_date: str,
    run_id: str,
    repro_cmd: str,
    dual_run_summary: dict[str, Any] | None,
    protocol: dict[str, Any],
    inputs_manifest: dict[str, Any],
    source_claims: dict[str, Any],
    yearly_onsets: dict[str, Any],
    comparisons: dict[str, Any],
    by_direction: dict[str, Any],
    intraday_res: dict[str, Any],
    news_res: dict[str, Any],
) -> dict[str, Any]:
    # 第六步：按单行业分批执行低内存真实多截点前缀核验 + S0-S12 历史台账
    if universe is not None:
        del universe
        gc.collect()
    print(f"[{run_id}] 4/6 分批低内存执行真实多截点前缀防穿越核验...", flush=True)
    prefix_res = run_real_prefix_invariance_low_mem(
        repo_root=repo_root,
        std_root=std_root,
        s12_baseline_dir=s12_baseline_dir,
        start_date=start_date,
        full_cutoff=cutoff_date,
    )
    _write_json(out_dir / "prefix_real.json", prefix_res)
    return _write_verdict_and_report_only(
        repo_root=repo_root, s12_baseline_dir=s12_baseline_dir, out_dir=out_dir,
        run_id=run_id, repro_cmd=repro_cmd, dual_run_summary=dual_run_summary,
        protocol=protocol, inputs_manifest=inputs_manifest, source_claims=source_claims,
        yearly_onsets=yearly_onsets, comparisons=comparisons, by_direction=by_direction,
        intraday_res=intraday_res, news_res=news_res, prefix_res=prefix_res,
    )


def _finalize_dual_compare(
    run1_dir: pathlib.Path, run2_dir: pathlib.Path, h1: dict[str, str], h2: dict[str, str], repro_cmd: str
) -> str:
    diffs = [fn for fn in CORE_COMPARE_FILES if h1.get(fn) != h2.get(fn)]
    dual_status = "PASS" if not diffs else "FAIL"
    dual_obj = {
        "status": dual_status,
        "run1_dir": str(run1_dir.relative_to(REPO_ROOT)),
        "run2_dir": str(run2_dir.relative_to(REPO_ROOT)),
        "compared_files_count": len(CORE_COMPARE_FILES),
        "diff_count": len(diffs),
        "diff_files": diffs,
    }
    _write_json(run1_dir / "dual_run_verification.json", dual_obj)
    _write_json(run2_dir / "dual_run_verification.json", dual_obj)
    for target_d in (run1_dir, run2_dir):
        cmp_j = json.loads((target_d / "comparisons.json").read_text(encoding="utf-8"))
        render_master_report(
            out_dir=target_d,
            protocol=json.loads((target_d / "protocol.json").read_text(encoding="utf-8")),
            inputs_manifest=json.loads((target_d / "inputs_manifest.json").read_text(encoding="utf-8")),
            source_claims=json.loads((target_d / "source_claims.json").read_text(encoding="utf-8")),
            yearly_onsets=json.loads((target_d / "yearly_onsets.json").read_text(encoding="utf-8")),
            comparisons=cmp_j, intraday_res=cmp_j["s12_timing_vs_selection"], news_res=cmp_j["pack_c_news_diagnostic"],
            prefix_res=json.loads((target_d / "prefix_real.json").read_text(encoding="utf-8")),
            ledger=json.loads((target_d / "s0_s12_ledger.json").read_text(encoding="utf-8")),
            verdict=json.loads((target_d / "acceptance_verdict.json").read_text(encoding="utf-8")),
            dual_run=dual_obj, repro_cmd=repro_cmd,
        )
    return dual_status


def main() -> int:
    parser = argparse.ArgumentParser(description="视频方法提取与季节启动联合复验")
    parser.add_argument("--std-root", default="backtest/data_seasonal_activation/ds_20261128_v2/standardized")
    parser.add_argument("--minute-dir", default="backtest/data_seasonal_activation/s12_minutes_v1")
    parser.add_argument("--s12-baseline-dir", default="backtest/output_rotation_research/plan03_pressure_absorption_20261201_baseline_r01")
    parser.add_argument("--out-base", default="backtest/output_rotation_research")
    parser.add_argument("--start-date", default="2010-01-01")
    parser.add_argument("--cutoff-date", default="2026-11-26")
    parser.add_argument("--run-id", default="seasonal_breadth_20261201_r01")
    parser.add_argument("--recheck-id", default="")
    parser.add_argument("--compare-against", default="")
    parser.add_argument("--protocol-run-id", default="")
    parser.add_argument("--stage", choices=("all", "core", "finalize", "prefix-group", "report"), default="all")
    parser.add_argument("--group", choices=("E", "C", "R", "T"), default="E")
    args = parser.parse_args()

    std_root = (REPO_ROOT / args.std_root).resolve()
    minute_dir = (REPO_ROOT / args.minute_dir).resolve()
    s12_baseline_dir = (REPO_ROOT / args.s12_baseline_dir).resolve()
    out_base = (REPO_ROOT / args.out_base).resolve()
    out_dir = out_base / args.run_id
    proto_run_id = args.protocol_run_id or args.run_id

    repro_cmd = (
        f"python3 scripts/research_seasonal_breadth_activation.py "
        f"--std-root {args.std_root} --minute-dir {args.minute_dir} "
        f"--start-date {args.start_date} --cutoff-date {args.cutoff_date} "
        f"--run-id {args.run_id}"
        + (f" --recheck-id {args.recheck_id}" if args.recheck_id else "")
    )

    if args.stage == "prefix-group":
        out_dir.mkdir(parents=True, exist_ok=True)
        part = run_single_group_prefix_part(
            repo_root=REPO_ROOT, std_root=std_root, s12_baseline_dir=s12_baseline_dir,
            gid=args.group, start_date=args.start_date, full_cutoff=args.cutoff_date,
        )
        _write_json(out_dir / f"_prefix_part_{args.group}.json", part)
        print(f"PREFIX_PART={args.group} | DONE", flush=True)
        return 0

    if args.stage == "report":
        parts = [json.loads((out_dir / f"_prefix_part_{g}.json").read_text(encoding="utf-8")) for g in ("E", "C", "R", "T")]
        prefix_res = merge_group_prefix_parts(parts)
        _write_json(out_dir / "prefix_real.json", prefix_res)
        for g in ("E", "C", "R", "T"):
            (out_dir / f"_prefix_part_{g}.json").unlink(missing_ok=True)
        cmp_j = json.loads((out_dir / "comparisons.json").read_text(encoding="utf-8"))
        res1 = _write_verdict_and_report_only(
            repo_root=REPO_ROOT, s12_baseline_dir=s12_baseline_dir, out_dir=out_dir,
            run_id=proto_run_id, repro_cmd=repro_cmd, dual_run_summary=None,
            protocol=json.loads((out_dir / "protocol.json").read_text(encoding="utf-8")),
            inputs_manifest=json.loads((out_dir / "inputs_manifest.json").read_text(encoding="utf-8")),
            source_claims=json.loads((out_dir / "source_claims.json").read_text(encoding="utf-8")),
            yearly_onsets=json.loads((out_dir / "yearly_onsets.json").read_text(encoding="utf-8")),
            comparisons=cmp_j, by_direction=cmp_j["by_direction"],
            intraday_res=cmp_j["s12_timing_vs_selection"], news_res=cmp_j["pack_c_news_diagnostic"],
            prefix_res=prefix_res,
        )
    else:
        res1 = execute_single_run(
            repo_root=REPO_ROOT,
            std_root=std_root,
            minute_dir=minute_dir,
            out_dir=out_dir,
            s12_baseline_dir=s12_baseline_dir,
            start_date=args.start_date,
            cutoff_date=args.cutoff_date,
            run_id=proto_run_id,
            repro_cmd=repro_cmd,
            stage=args.stage,
        )
    if args.stage == "core":
        print(f"STAGE=core | OUT_DIR={out_dir}")
        return 0

    dual_status = "SKIPPED"
    if args.compare_against:
        ref_dir = out_base / args.compare_against
        ref_hashes = json.loads((ref_dir / "hashes.json").read_text(encoding="utf-8"))
        dual_status = _finalize_dual_compare(ref_dir, out_dir, ref_hashes, res1["hashes"], repro_cmd)
    if args.recheck_id:
        recheck_dir = out_base / args.recheck_id
        res2 = execute_single_run(
            repo_root=REPO_ROOT, std_root=std_root, minute_dir=minute_dir, out_dir=recheck_dir,
            s12_baseline_dir=s12_baseline_dir, start_date=args.start_date, cutoff_date=args.cutoff_date,
            run_id=args.run_id, repro_cmd=repro_cmd,
        )
        dual_status = _finalize_dual_compare(out_dir, recheck_dir, res1["hashes"], res2["hashes"], repro_cmd)


    v = res1["verdict"]
    print(
        f"STATUS={v['overall_verdict']} | PASSED_DIRS={v['passed_directions_count']}/{v['tested_directions_count']} "
        f"| PREFIX={v['real_prefix_passed']} | PROCEED_ACCT={v['proceed_to_account_capacity']} | DUAL_RUN={dual_status}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
