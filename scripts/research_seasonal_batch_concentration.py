"""计划03：季节内同批候选早期相对强弱排序与分批集中对照主执行器（绝不覆盖既有产物）。"""

from __future__ import annotations

import argparse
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
from seasonal_research.s6_episode_axis import load_sw_index  # noqa: E402
from seasonal_research.s8_joint_features import build_joint_features  # noqa: E402
from seasonal_research.s11_batch_portfolio_engine import (  # noqa: E402
    DEFAULT_CUTOFF,
    MODES,
    simulate_batch_portfolio,
)
from seasonal_research.s11_batch_portfolio_helpers import (  # noqa: E402
    extract_triggers_by_sig,
    run_batch_prefix_invariance,
    summarize_compact_account,
)
from seasonal_research.s11_batch_rank_study import (  # noqa: E402
    analyze_step1_rank_predictability,
    collect_macd_batches,
)
from seasonal_research.s11_batch_report import (  # noqa: E402
    evaluate_acceptance_verdict,
    render_batch_report,
    summarize_b_distribution,
)

STD = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"
INTAKE_DIR = ROOT / "backtest/output_rotation_research/data_intake_20261128_v2"


def _write_json(path: pathlib.Path, obj: Any) -> None:
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def _git_head() -> str:
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    except Exception:
        return "UNKNOWN"


def _pick_sample_stems(triggers_by_sig: dict[str, list[str]], limit: int = 20) -> list[str]:
    cnt: dict[str, int] = {}
    for sd, codes in triggers_by_sig.items():
        if sd <= "2020-06-30":
            for c in codes:
                cnt[c] = cnt.get(c, 0) + 1
    ordered = [c for c, _ in sorted(cnt.items(), key=lambda kv: (-kv[1], kv[0]))]
    must = [c for c in ("SSE_600744", "SSE_600011", "SSE_600979", "SZSE_000966") if c in cnt]
    return list(dict.fromkeys(must + ordered))[:limit]


def _compute_drop_robustness(
    mode: str,
    base_res: dict[str, Any],
    universe: dict[str, Any],
    triggers_by_sig: dict[str, list[str]],
    sw801160: dict[str, dict[str, Any]],
    cutoff: str,
) -> dict[str, Any]:
    """剔除账本盈利 Top1/Top3 股票与 Top1/Top3 年份后独立重放账户，检验集中度依赖。"""
    pnl_s: dict[str, float] = {}
    pnl_y: dict[int, float] = {}
    for t in base_res["closed_trades"]:
        pnl_s[t["code"]] = pnl_s.get(t["code"], 0.0) + float(t["net_pnl"])
        pnl_y[int(t["year"])] = pnl_y.get(int(t["year"]), 0.0) + float(t["net_pnl"])
    top_s = [k for k, _ in sorted(pnl_s.items(), key=lambda kv: (-kv[1], kv[0]))]
    top_y = [k for k, _ in sorted(pnl_y.items(), key=lambda kv: (-kv[1], kv[0]))]

    def _run_drop(ds=None, dy=None):
        r = simulate_batch_portfolio(
            mode, universe, triggers_by_sig, sw801160,
            seed=0, cutoff_date=cutoff, drop_stocks=set(ds or []), drop_years=set(dy or []),
        )
        assert r["reconcile_diff"] is not None and abs(r["reconcile_diff"]) < 0.02, (mode, r["reconcile_diff"])
        return {
            "dropped_stocks": sorted(ds or []),
            "dropped_years": sorted(dy or []),
            "closed_trades": r["closed_trades_count"],
            "total_net_pnl": r["total_net_pnl"],
            "cagr_pct": r["cagr_pct"],
            "max_drawdown_pct": r["max_drawdown_pct"],
            "calmar": r["calmar"],
        }

    return {
        "drop_top1_stock": _run_drop(ds=top_s[:1]),
        "drop_top3_stocks": _run_drop(ds=top_s[:3]),
        "drop_top1_year": _run_drop(dy=top_y[:1]),
        "drop_top3_years": _run_drop(dy=top_y[:3]),
    }


def run_single(
    run_id: str,
    n_boot: int = 500,
    n_b_seeds: int = 100,
    cutoff: str = DEFAULT_CUTOFF,
    dual_run: dict[str, Any] | None = None,
) -> pathlib.Path:
    out = ROOT / "backtest/output_rotation_research" / run_id
    out.mkdir(exist_ok=False)

    ready = json.loads((INTAKE_DIR / "research_readiness.json").read_text(encoding="utf-8"))
    assert ready.get("s3_s5_unlocked"), "数据接收门禁未解锁"

    u = load_v2_universe(STD)
    sw801160 = load_sw_index(STD, "801160")
    feats = build_joint_features(u)

    # 第一步：准备与辨识检验
    collected = collect_macd_batches(u, feats, sw801160, cutoff_date=cutoff)
    step1 = analyze_step1_rank_predictability(collected, n_boot=n_boot)

    # 第二步：A~D 四组组合回放 + 100 种子 B + 2x 成本 + 头部剔除 + 禁当日卖款复用
    triggers_by_sig = extract_triggers_by_sig(feats, cutoff_date=cutoff)
    accounts_full: dict[str, dict[str, Any]] = {}
    accounts_compact: dict[str, dict[str, Any]] = {}
    stress_2x: dict[str, dict[str, Any]] = {}
    no_recycle: dict[str, dict[str, Any]] = {}
    robust_all: dict[str, dict[str, Any]] = {}

    for mk in MODES:
        res = simulate_batch_portfolio(mk, u, triggers_by_sig, sw801160, seed=0, cost_mult=1.0, cutoff_date=cutoff)
        assert res["reconcile_diff"] is not None and abs(res["reconcile_diff"]) < 0.02, (mk, res["reconcile_diff"])
        accounts_full[mk] = res
        accounts_compact[mk] = summarize_compact_account(res)

        r2x = simulate_batch_portfolio(mk, u, triggers_by_sig, sw801160, seed=0, cost_mult=2.0, cutoff_date=cutoff)
        assert r2x["reconcile_diff"] is not None and abs(r2x["reconcile_diff"]) < 0.02, (mk, "2x", r2x["reconcile_diff"])
        stress_2x[mk] = summarize_compact_account(r2x)

        rnr = simulate_batch_portfolio(mk, u, triggers_by_sig, sw801160, seed=0, cost_mult=1.0, cutoff_date=cutoff, allow_same_day_sell_recycle=False)
        assert rnr["reconcile_diff"] is not None and abs(rnr["reconcile_diff"]) < 0.02, (mk, "nr", rnr["reconcile_diff"])
        no_recycle[mk] = summarize_compact_account(rnr)

        robust_all[mk] = _compute_drop_robustness(mk, res, u, triggers_by_sig, sw801160, cutoff)

    b_seeds_runs = []
    for sd_idx in range(n_b_seeds):
        rb = simulate_batch_portfolio("B_RANDOM_CONC", u, triggers_by_sig, sw801160, seed=sd_idx, cost_mult=1.0, cutoff_date=cutoff)
        assert rb["reconcile_diff"] is not None and abs(rb["reconcile_diff"]) < 0.02, (sd_idx, rb["reconcile_diff"])
        b_seeds_runs.append(summarize_compact_account(rb))

    b_dist = summarize_b_distribution(b_seeds_runs, accounts_compact["C_RANK_CONC"])
    verdict = evaluate_acceptance_verdict(step1, accounts_compact, b_dist, stress_2x, robust_all["C_RANK_CONC"])

    sample_stems = _pick_sample_stems(triggers_by_sig, limit=20)
    prefix_res = run_batch_prefix_invariance(
        u, sw801160, sample_stems, simulate_batch_portfolio, cutoff_date="2020-06-30", full_end=cutoff,
    )
    assert prefix_res["status"] == "PASS", prefix_res

    for mk in MODES:
        lbl = "B_RANDOM_CONC_seed0" if mk == "B_RANDOM_CONC" else mk
        _write_json(out / f"{lbl}_ledger.json", accounts_full[mk])

    _write_json(out / "step1_rank_study.json", step1)
    _write_json(out / "accounts_summary.json", {
        "accounts": accounts_compact,
        "stress_2x": stress_2x,
        "no_same_day_recycle": no_recycle,
        "robustness_drop_top": robust_all,
    })
    _write_json(out / "b_100seeds_distribution.json", {"summary": b_dist, "seeds": b_seeds_runs})
    _write_json(out / "verdict.json", verdict)
    _write_json(out / "prefix_check.json", prefix_res)

    hashes = {
        "git_head": _git_head(),
        "file_sha256": {
            str(fp.relative_to(ROOT)): hashlib.sha256(fp.read_bytes()).hexdigest()
            for fp in [
                ROOT / "scripts/research_seasonal_batch_concentration.py",
                *sorted((ROOT / "scripts/seasonal_research").glob("s11_*.py")),
                ROOT / "scripts/seasonal_research/s8_joint_features.py",
                ROOT / "scripts/seasonal_research/s3_execution_v2.py",
            ]
        },
    }
    _write_json(out / "hashes.json", hashes)

    md = render_batch_report(
        run_id, step1, accounts_compact, b_dist, stress_2x, robust_all, no_recycle, verdict, prefix_res, dual_run=dual_run,
    )
    (out / "报告_同批早期强弱排序与分批集中对照.md").write_text(md, encoding="utf-8")
    return out


def verify_dual_determinism(out1: pathlib.Path, out2: pathlib.Path) -> dict[str, Any]:
    """校验两次独立运行核心产物 JSON 零差异。"""
    files = ("step1_rank_study.json", "accounts_summary.json", "b_100seeds_distribution.json", "verdict.json", "prefix_check.json")
    diffs = [
        name for name in files
        if json.loads((out1 / name).read_text(encoding="utf-8")) != json.loads((out2 / name).read_text(encoding="utf-8"))
    ]
    return {"checked_files": list(files), "diff_files": diffs, "status": "PASS" if not diffs else "FAIL"}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", default="plan03_batch_concentration_20261129_v1")
    ap.add_argument("--recheck-id", default="plan03_batch_concentration_20261129_v1_recheck")
    ap.add_argument("--n-boot", type=int, default=500)
    ap.add_argument("--n-b-seeds", type=int, default=100)
    args = ap.parse_args()

    out1 = run_single(args.run_id, n_boot=args.n_boot, n_b_seeds=args.n_b_seeds)
    if args.recheck_id:
        out2 = run_single(args.recheck_id, n_boot=args.n_boot, n_b_seeds=args.n_b_seeds)
        dual = verify_dual_determinism(out1, out2)
        _write_json(out1 / "dual_run_verification.json", dual)
        _write_json(out2 / "dual_run_verification.json", dual)
        assert dual["status"] == "PASS", dual
        acct = json.loads((out1 / "accounts_summary.json").read_text(encoding="utf-8"))
        md = render_batch_report(
            args.run_id,
            json.loads((out1 / "step1_rank_study.json").read_text(encoding="utf-8")),
            acct["accounts"],
            json.loads((out1 / "b_100seeds_distribution.json").read_text(encoding="utf-8"))["summary"],
            acct["stress_2x"],
            acct["robustness_drop_top"],
            acct["no_same_day_recycle"],
            json.loads((out1 / "verdict.json").read_text(encoding="utf-8")),
            json.loads((out1 / "prefix_check.json").read_text(encoding="utf-8")),
            dual_run=dual,
        )
        (out1 / "报告_同批早期强弱排序与分批集中对照.md").write_text(md, encoding="utf-8")


if __name__ == "__main__":
    main()
