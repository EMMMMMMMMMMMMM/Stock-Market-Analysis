"""计划03：阶段归因、候选 R/T 与 E0/E1 动态退出对照研究主入口（绝不覆盖 S6/S7/S8 产物）。"""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from seasonal_research.s3_loader_v2 import load_v2_universe  # noqa: E402
from seasonal_research.s7_power_attribution_and_stats import (  # noqa: E402
    classify_power_verdict,
    evaluate_cell_robustness,
)
from seasonal_research.s7_power_quota_engine import summarize_power_cell  # noqa: E402
from seasonal_research.s8_joint_features import build_joint_features  # noqa: E402
from seasonal_research.s9_phase_exit_comparisons import (  # noqa: E402
    compare_e1_vs_e0_for_candidate,
    compare_stage_vs_baseline,
    compute_registered_fdr_families,
    evaluate_nonseason_matched_controls,
)
from seasonal_research.s9_phase_exit_engine import (  # noqa: E402
    CANDIDATE_KEYS,
    EXIT_MODES,
    collect_nonseason_macd_controls,
    collect_phase_exit_events,
    run_phase_exit_prefix_invariance,
)
from seasonal_research.s9_phase_exit_report import render_phase_exit_report  # noqa: E402
from seasonal_research.s9_stage_attribution import run_stage_attribution  # noqa: E402

STD = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"
CUTOFF = "2026-11-26"


def _write_json(path: pathlib.Path, obj: object) -> None:
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def _git_head() -> str:
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    except Exception:
        return "UNKNOWN"


def _pick_prefix_sample_stocks(features: dict[str, list[dict]], pairs: list[dict], limit: int = 30) -> list[str]:
    """选取覆盖华银电力与多年度/公司行动/停牌场景的代表性 PIT 电力股，验证全链前缀不变性。"""
    active_counts = {}
    for p in pairs:
        c = p["e0"]["code"]
        if p["e0"]["signal_date"] <= "2020-06-30":
            active_counts[c] = active_counts.get(c, 0) + 1
    ordered = [c for c, _ in sorted(active_counts.items(), key=lambda kv: (-kv[1], kv[0]))]
    must = [c for c in ("SSE_600744", "SSE_600011", "SSE_600979", "SSE_603105", "SZSE_000966") if c in features]
    picked = list(dict.fromkeys(must + ordered))
    return picked[:limit]


def run_single(run_id: str, dual_run_status: dict | None = None, n_boot: int = 1000) -> pathlib.Path:
    out = ROOT / "backtest/output_rotation_research" / run_id
    out.mkdir(exist_ok=False)

    ready = json.loads((ROOT / "backtest/output_rotation_research/data_intake_20261128_v2/research_readiness.json").read_text(encoding="utf-8"))
    assert ready["s3_s5_unlocked"], "数据接收门禁未解锁"

    protocol = {
        "schema_version": "plan03_phase_exit_protocol_v1",
        "run_id": run_id,
        "dataset": "ds_20261128_v2",
        "cutoff": CUTOFF,
        "code_version": _git_head(),
        "candidates": {
            "B_MACD_SEASON": "4-8月季节内 & PIT电力成分 & 日线MACD(12/26/9) DIF上穿DEA",
            "R_REPAIR": "B_MACD_SEASON & 收盘价 <= MA20",
            "T_CONTINUATION": "B_MACD_SEASON & MA20 < 收盘价 < MA20*1.10 & 上一完整ISO周MACD处于DIF>DEA",
        },
        "exits": {
            "E0": "固定10交易日收盘退出（遇停牌/跌停收盘顺延）",
            "E1": "入场后第1~14日首次日线MACD死叉收盘确认->次交易日开盘卖出；否则最迟第15交易日收盘退出（遇停牌/开盘跌停/收盘跌停按真实约束顺延）",
        },
        "account": {"initial_capital": 300000.0, "budget": 30000.0, "slippage_bps": 10.0, "stress_cost_mult": 2.0},
        "historical_contact": "2010-2025与2026均属已接触历史，仅探索研究，不得称为全新样本外或生产采纳。",
    }
    _write_json(out / "protocol.json", protocol)

    u = load_v2_universe(STD)
    features = build_joint_features(u)
    collected = collect_phase_exit_events(u, features, cutoff_date=CUTOFF)
    all_season_events = collected["all_season_events"]
    macd_pairs = collected["macd_season_pairs"]

    # 1. 基线对拍：核对 B_MACD_SEASON|E0 与 S8 MACD|SEASON 逐项一致
    s8_res = json.loads((ROOT / "backtest/output_rotation_research/plan03_joint_activation_20261129_v1/results.json").read_text(encoding="utf-8"))["MACD|SEASON"]["summary"]

    cells_6: dict[str, dict] = {}
    accepted_by_cell: dict[str, list[dict]] = {}
    for ck in CANDIDATE_KEYS:
        for em in EXIT_MODES:
            key = f"{ck}|{em}"
            trds = collected["buckets"][key]
            trds_s = collected["stress_buckets"][key]
            sm = summarize_power_cell(trds, u, "A0", cutoff_date=CUTOFF)
            sm_s = summarize_power_cell(trds_s, u, "A0", cutoff_date=CUTOFF)
            rob = evaluate_cell_robustness(trds, sm, u, "A0", n_boot=n_boot)
            ledger = sm.pop("_replay_full")
            sm_s.pop("_replay_full")
            err = ledger["final_nav"] - ledger["initial_capital"] - sum(t["net_pnl"] for t in ledger["accepted_trades"])
            assert abs(err) < 0.02, (key, err)
            assert len(ledger["accepted_trades"]) == sm["account_closed_count"], (key, len(ledger["accepted_trades"]))
            accepted_by_cell[key] = ledger["accepted_trades"]
            cells_6[key] = {
                "summary": sm,
                "stress": sm_s,
                "robustness": rob,
                "ledger_nav_pnl_diff": round(err, 6),
            }
            _write_json(out / f"{key.replace('|', '_')}_ledger.json", ledger)

    b0_sm = cells_6["B_MACD_SEASON|E0"]["summary"]
    baseline_recheck = {
        "s8_filled": s8_res["filled_count"],
        "reproduced_filled": b0_sm["filled_count"],
        "s8_account_closed": s8_res["account_closed_count"],
        "reproduced_account_closed": b0_sm["account_closed_count"],
        "s8_cagr_pct": s8_res["portfolio"]["cagr_pct"],
        "reproduced_cagr_pct": b0_sm["portfolio"]["cagr_pct"],
        "status": "PASS" if (
            b0_sm["filled_count"] == s8_res["filled_count"]
            and b0_sm["account_closed_count"] == s8_res["account_closed_count"]
            and b0_sm["portfolio"]["cagr_pct"] == s8_res["portfolio"]["cagr_pct"]
            and b0_sm["portfolio"]["total_net_pnl"] == s8_res["portfolio"]["total_net_pnl"]
        ) else "FAIL",
    }
    assert baseline_recheck["status"] == "PASS", baseline_recheck

    # 2. 阶段归因（含 600744 与跨股）
    macd_e1_map = {p["uid"]: p["e1"] for p in macd_pairs}
    attribution = run_stage_attribution(all_season_events, u, macd_e1_by_uid=macd_e1_map)

    # 3. 退出配对比较（E1 - E0）与阶段相对基线比较（R/T vs B）
    exit_comps = {}
    for ck in CANDIDATE_KEYS:
        c0 = {**cells_6[f"{ck}|E0"], "accepted_trades": accepted_by_cell[f"{ck}|E0"]}
        c1 = {**cells_6[f"{ck}|E1"], "accepted_trades": accepted_by_cell[f"{ck}|E1"]}
        exit_comps[ck] = compare_e1_vs_e0_for_candidate(ck, macd_pairs, c0, c1, n_boot=n_boot)

    stage_comps = {}
    for em in EXIT_MODES:
        base_c = {**cells_6[f"B_MACD_SEASON|{em}"], "accepted_trades": accepted_by_cell[f"B_MACD_SEASON|{em}"]}
        for ck in ("R_REPAIR", "T_CONTINUATION"):
            cand_c = {**cells_6[f"{ck}|{em}"], "accepted_trades": accepted_by_cell[f"{ck}|{em}"]}
            stage_comps[f"{ck}|{em}"] = compare_stage_vs_baseline(ck, em, macd_pairs, cand_c, base_c, n_boot=n_boot)

    # 4. 预先登记检验族 BH-FDR 与机器裁定
    fdr_summary = compute_registered_fdr_families(cells_6, exit_comps, stage_comps)
    for k, c in cells_6.items():
        qa = fdr_summary["family_A_cells_vs_bench_m6"]["fdr_q"].get(k)
        qg = fdr_summary["global_all_13"].get(f"A:{k}")
        c["q_family_a"] = qa
        c["q_global"] = qg
        c["screen"] = classify_power_verdict(c["summary"], c["robustness"], qa, c["stress"])
    for ck, ec in exit_comps.items():
        ec["q_family_b"] = fdr_summary["family_B_e1_minus_e0_paired_m3"]["fdr_q"].get(f"{ck}|E1_vs_E0")
    for sk, sc in stage_comps.items():
        sc["q_family_c"] = fdr_summary["family_C_stage_kept_vs_excl_m4"]["fdr_q"].get(sk)

    # 5. 季节内外对照与真实全链前缀不变性
    nonseason_ctrls = evaluate_nonseason_matched_controls(macd_pairs, collect_nonseason_macd_controls(u, features, cutoff_date=CUTOFF), n_boot=n_boot)
    sample_stems = _pick_prefix_sample_stocks(features, macd_pairs, limit=30)
    prefix_res = run_phase_exit_prefix_invariance(u, sample_stems, cutoff_date="2020-06-30", full_end=CUTOFF)
    assert prefix_res["status"] == "PASS", prefix_res

    _write_json(out / "baseline_recheck.json", baseline_recheck)
    _write_json(out / "stage_attribution.json", attribution)
    _write_json(out / "results_6_cells.json", cells_6)
    _write_json(out / "exit_comparisons.json", exit_comps)
    _write_json(out / "stage_comparisons.json", stage_comps)
    _write_json(out / "nonseason_matched_controls.json", nonseason_ctrls)
    _write_json(out / "fdr_summary.json", fdr_summary)
    _write_json(out / "prefix_check.json", prefix_res)
    hashes = {
        str(fp.relative_to(ROOT)): hashlib.sha256(fp.read_bytes()).hexdigest()
        for fp in [
            ROOT / "scripts/research_seasonal_phase_exit.py",
            *sorted((ROOT / "scripts/seasonal_research").glob("s9_*.py")),
            ROOT / "scripts/seasonal_research/s8_joint_features.py",
            ROOT / "scripts/seasonal_research/s3_execution_v2.py",
            ROOT / "scripts/seasonality_v2/s3_portfolio_replay.py",
        ]
    }
    _write_json(out / "input_code_hashes.json", hashes)

    md = render_phase_exit_report(
        run_id, baseline_recheck, attribution, cells_6, exit_comps, stage_comps,
        nonseason_ctrls, fdr_summary, prefix_res, dual_run_status=dual_run_status,
    )
    (out / "报告_阶段归因与动态退出对照.md").write_text(md, encoding="utf-8")
    return out


def verify_dual_determinism(out1: pathlib.Path, out2: pathlib.Path) -> dict:
    """逐字节/结构比较双新目录的全部核心结果 JSON，确认确定性复跑零漂移。"""
    files = (
        "baseline_recheck.json", "stage_attribution.json", "results_6_cells.json",
        "exit_comparisons.json", "stage_comparisons.json", "nonseason_matched_controls.json",
        "fdr_summary.json", "prefix_check.json",
    )
    diffs = []
    for name in files:
        if json.loads((out1 / name).read_text(encoding="utf-8")) != json.loads((out2 / name).read_text(encoding="utf-8")):
            diffs.append(name)
    return {"checked_files": list(files), "diff_files": diffs, "status": "PASS" if not diffs else "FAIL"}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", default="plan03_phase_exit_20261129_v2")
    ap.add_argument("--recheck-id", default="plan03_phase_exit_20261129_v2_recheck")
    ap.add_argument("--n-boot", type=int, default=1000)
    args = ap.parse_args()

    out1 = run_single(args.run_id, n_boot=args.n_boot)
    dual = None
    if args.recheck_id:
        out2 = run_single(args.recheck_id, n_boot=args.n_boot)
        dual = verify_dual_determinism(out1, out2)
        _write_json(out1 / "dual_run_verification.json", dual)
        _write_json(out2 / "dual_run_verification.json", dual)
        assert dual["status"] == "PASS", dual
        # 用含双跑回执的状态重新渲染报告
        md = render_phase_exit_report(
            args.run_id,
            json.loads((out1 / "baseline_recheck.json").read_text(encoding="utf-8")),
            json.loads((out1 / "stage_attribution.json").read_text(encoding="utf-8")),
            json.loads((out1 / "results_6_cells.json").read_text(encoding="utf-8")),
            json.loads((out1 / "exit_comparisons.json").read_text(encoding="utf-8")),
            json.loads((out1 / "stage_comparisons.json").read_text(encoding="utf-8")),
            json.loads((out1 / "nonseason_matched_controls.json").read_text(encoding="utf-8")),
            json.loads((out1 / "fdr_summary.json").read_text(encoding="utf-8")),
            json.loads((out1 / "prefix_check.json").read_text(encoding="utf-8")),
            dual_run_status=dual,
        )
        (out1 / "报告_阶段归因与动态退出对照.md").write_text(md, encoding="utf-8")
    print(json.dumps({"out": str(out1), "dual": dual}, ensure_ascii=False))


if __name__ == "__main__":
    main()
