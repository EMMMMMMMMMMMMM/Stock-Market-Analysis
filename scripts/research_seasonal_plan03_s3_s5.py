"""计划03 S3～S5 执行、多口径敏感性与稳健性研究主控脚本（严格冻结 S2 模板，输出至新 run_id 目录）。"""

from __future__ import annotations

import json
import pathlib
import sys
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s0_protocol_and_data import build_frozen_protocol  # noqa: E402
from seasonal_research.s2_precondition_audit import (  # noqa: E402
    FROZEN_TEMPLATES,
    compute_bench_regime_map,
    compute_causal_stock_features,
)
from seasonal_research.s3_loader_v2 import load_v2_universe  # noqa: E402
from seasonal_research.s3_execution_v2 import (  # noqa: E402
    execute_signal_v2,
    pair_g11_with_controls_v2,
    select_v2_triggers_and_controls,
    summarize_trades_and_replay,
)
from seasonal_research.s4_robustness_v2 import (  # noqa: E402
    classify_verdict,
    compute_bh_fdr,
    evaluate_robustness_for_trades,
)


def _run_horizon_mode(
    obs_windows: dict[str, Any],
    universe: dict[str, Any],
    feat_map: dict[str, dict[str, Any]],
    bench_regime: dict[str, str | None],
    horizon: int = 10,
    mode: str = "pit",
    cost_mult: float = 1.0,
    exclude_st: bool = True,
    with_controls: bool = False,
) -> dict[str, dict[str, Any]]:
    """对全部 8 方向 × 6 冻结模板执行纯因果选样、B01～B06 撮合与回放（主口径附带四组同成本配对对照）。"""
    exec_cache: dict[tuple[str, str], dict[str, Any]] = {}

    def _exec_cached(stem: str, d: str) -> dict[str, Any]:
        key = (stem, d)
        if key not in exec_cache:
            exec_cache[key] = execute_signal_v2(
                stem, d, horizon, universe,
                notional_budget=30000.0, slippage_bps=10.0,
                cost_mult=cost_mult, exclude_st=exclude_st, cutoff_date="2026-11-26",
            )
        return exec_cache[key]

    results: dict[str, dict[str, Any]] = {}
    for wid, wspec in obs_windows.items():
        sel = select_v2_triggers_and_controls(wid, wspec, universe, feat_map, bench_regime, mode=mode)
        trig_map = sel["g11_selected"]
        g01_map = sel["g01_selected"]
        dir_res: dict[str, Any] = {}
        for tmpl in FROZEN_TEMPLATES:
            tid = tmpl["template_id"]
            trigs = trig_map.get(tid, [])
            trades = [_exec_cached(tr["stock"], tr["date"]) for tr in trigs]
            s3_sum = summarize_trades_and_replay(trades, universe)
            rob = evaluate_robustness_for_trades(trades, n_boot=400, seed=20261128)
            paired_ctrl = None
            if with_controls:
                g01_trigs = g01_map.get(tid, [])
                g01_pairs = [(tr, _exec_cached(tr["stock"], tr["date"])) for tr in g01_trigs]
                g11_pairs = list(zip(trigs, trades))
                paired_ctrl = pair_g11_with_controls_v2(
                    g11_pairs, g01_pairs, sel["g10_candidates"], sel["g00_candidates"], _exec_cached,
                )
            dir_res[tid] = {"s3": s3_sum, "s4": rob, "paired_controls": paired_ctrl, "_trades": trades}
        results[wid] = dir_res
    return results


def _render_report(
    run_id: str,
    dataset_id: str,
    rows_48: list[dict[str, Any]],
    sens_summary: list[dict[str, Any]],
    combined_port: dict[str, Any] | None,
) -> str:
    """渲染计划03 S3～S5 完整研究结论与执行报告（绝不美化失败项）。"""
    n_pass = sum(1 for r in rows_48 if r["verdict"] == "PASS")
    n_weak = sum(1 for r in rows_48 if r["verdict"] == "WEAK_MARGIN")
    n_fail = sum(1 for r in rows_48 if r["verdict"] == "FAIL")

    lines = [
        f"# 计划03 S3～S5 季节区间执行与稳健性研究报告（{run_id}）",
        "",
        "## 一、研究声明与口径边界",
        f"- 接入数据批次：`{dataset_id}`（独立接收核验 `data_intake_20261128_v2` 全部 P0 门禁 PASS 后解锁）。",
        "- **零参数重调**：严格冻结 S2 确定的 8 方向 × 6 模板（48 组）及短期持有期（主 10 日，敏感性 5/15 日），未做长周期埋伏，未做赛后调参，未改周线 B/S V4.1 权威逻辑，未启用 AgentFlow。",
        "- **样本与历史接触诚实声明**：2010～2025 与 2026-01～11-26 均属已接触历史，严禁称为全新未见样本外；本轮引入 541 股全池 + 申万 PIT 历史成分 + B01～B06 全套费税、ST、官方停牌、分板块涨跌停、派息到账日制度，旨在暴露前期仅快照、未含交易成本与退市成分的真实摩擦。",
        f"- 48 组冻结策略裁定分布：**PASS={n_pass}** | **WEAK_MARGIN={n_weak}** | **FAIL={n_fail}**。",
        "",
        "## 二、48 组（8 方向 × 6 模板）PIT 口径 H=10 主回测与稳健性总表",
        "",
        "| 方向 | 模板 | 触发/成交 | 未知ST/未知退出 | 胜率 | 超额胜率 | 净均益 | 净超额(985) | ΔG10/ΔG01(配对数) | 2x摩擦超额 | 95%簇CI | FDR q | 子期(Dev/Stab/Late/2026)超额 | 账户CAGR/MaxDD | 裁定 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for r in rows_48:
        sp = r["subperiods"]
        sp_txt = "/".join(
            f"{sp[k]['mean_excess_985_pp']:+.2f}" if (sp[k] and sp[k].get("mean_excess_985_pp") is not None) else "NA"
            for k in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025", "diag_2026")
        )
        ci = r["year_cluster_ci95_excess_pp"]
        ci_txt = f"[{ci[0]:+.2f},{ci[1]:+.2f}]" if ci[0] is not None else "NA"
        pc = r.get("paired_controls") or {}
        dg10 = f"{pc['mean_diff_vs_g10_pp']:+.2f}" if pc.get("mean_diff_vs_g10_pp") is not None else "NA"
        dg01 = f"{pc['mean_diff_vs_g01_pp']:+.2f}" if pc.get("mean_diff_vs_g01_pp") is not None else "NA"
        pair_txt = f"{dg10}/{dg01}({pc.get('paired_g10_count', 0)}/{pc.get('paired_g01_count', 0)})"
        lines.append(
            f"| {r['direction']} | {r['template']} | {r['triggers']}/{r['filled']} | "
            f"{r.get('unknown_st_entries', 0)}/{r.get('unverifiable_exits', 0)} | "
            f"{r['win_rate_pct']}% | {r['excess_win_rate_pct']}% | "
            f"{r['mean_net_ret_pct']:+.2f}% | {r['mean_excess_985_pp']:+.2f}pp | {pair_txt} | "
            f"{r['stress_2x_excess_pp']:+.2f}pp | {ci_txt} | {r['fdr_q']:.3f} | {sp_txt} | "
            f"{r['port_cagr_pct']}%/{r['port_max_dd_pct']}% | **{r['verdict']}** |"
        )

    lines.extend([
        "",
        "## 三、多口径敏感性对比（PIT vs 现行快照 vs 去退市快照 / H=5·10·15）",
        "",
        "| 方向 | 模板 | PIT(541)超额/成交 | 快照(541)超额 | 去退市快照超额 | H=5超额 | H=15超额 | 幸存者与行业偏差说明 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ])
    for s in sens_summary:
        diff_pit_snap = (
            f"{s['pit_h10_ex'] - s['snap541_h10_ex']:+.2f}pp"
            if (s["pit_h10_ex"] is not None and s["snap541_h10_ex"] is not None)
            else "NA"
        )
        lines.append(
            f"| {s['direction']} | {s['template']} | {s['pit_h10_ex']}pp({s['pit_h10_n']}) | "
            f"{s['snap541_h10_ex']}pp | {s['snap_act_h10_ex']}pp | "
            f"{s['pit_h5_ex']}pp | {s['pit_h15_ex']}pp | PIT-Snapshot={diff_pit_snap} |"
        )

    lines.extend(["", "## 四、S5 组合账户落地验证与前瞻建议"])
    if combined_port:
        p = combined_port["portfolio"]
        lines.extend([
            f"- 对全部 `PASS`/`WEAK_MARGIN` 组合成组合账户（初始资金 30 万、单票 3 万、T+1、无杠杆、含 B01 应收分红延迟到账）：",
            f"  - 成交笔数={combined_port['filled_count']} | 账户拒绝(重叠/缺钱)={p.get('rejected_account_count')} | 终值净值={p.get('final_nav')} | 累计收益={p.get('total_return_pct')}% | CAGR={p.get('cagr_pct')}% | 最大回撤={p.get('max_drawdown_pct')}% | Calmar={p.get('calmar')} | 笔胜率={p.get('win_rate_pct')}% | 日均资金暴露={p.get('avg_capital_exposure_pct')}%。",
        ])
    else:
        lines.append("- 未形成有效 PASS/WEAK_MARGIN 组合，禁止强行包装组合净值。")
    lines.extend([
        "- 仅对上述标为 `PASS` 的方向×模板进入后续纸面观测台账；所有 `FAIL` 组（含无超额或全费税/PIT 剥离后反转组）必须永久淘汰或隔离。",
        "- C01/C04 早期 `latest_only` 宏微观序列与 2010~2021 缺口历史预报继续严禁作为回测触发条件；后续仅在真实到时前向样本中观察 2025~2026 可追溯发布日序列的辅助价值。",
    ])
    return "\n".join(lines) + "\n"


def main() -> int:
    """运行 Plan 03 S3～S5 全流程并将报告与指标写入 plan03_s3_s5_20261128_v2。"""
    dataset_id = "ds_20261128_v2"
    run_id = "plan03_s3_s5_20261128_v2"
    readiness_fp = REPO_ROOT / "backtest/output_rotation_research/data_intake_20261128_v2/research_readiness.json"
    readiness = json.loads(readiness_fp.read_text(encoding="utf-8"))
    if not readiness.get("s3_s5_unlocked"):
        raise RuntimeError(f"P0 门禁未通过，禁止启动 S3～S5: {readiness}")

    std_root = REPO_ROOT / f"backtest/data_seasonal_activation/{dataset_id}/standardized"
    out_dir = REPO_ROOT / f"backtest/output_rotation_research/{run_id}"
    out_dir.mkdir(parents=True, exist_ok=True)

    universe = load_v2_universe(std_root)
    primary_bm = universe["benchmarks"]["000985"]
    bench_regime = compute_bench_regime_map(primary_bm, universe["open_dates"])
    feat_map = {stem: compute_causal_stock_features(st, primary_bm) for stem, st in universe["stocks_hfq"].items()}
    obs_windows = build_frozen_protocol(dataset_id=dataset_id, run_id=run_id)["observation_windows"]

    # 主口径：PIT (541) H=10 + 1x成本（含同成本 G00/G10/G01/G11 四组配对）；对照双倍成本 & 快照口径 & H=5/H=15
    res_pit_h10 = _run_horizon_mode(obs_windows, universe, feat_map, bench_regime, horizon=10, mode="pit", cost_mult=1.0, with_controls=True)
    res_pit_2x = _run_horizon_mode(obs_windows, universe, feat_map, bench_regime, horizon=10, mode="pit", cost_mult=2.0)
    res_snap541 = _run_horizon_mode(obs_windows, universe, feat_map, bench_regime, horizon=10, mode="snapshot_541", cost_mult=1.0)
    res_snap_act = _run_horizon_mode(obs_windows, universe, feat_map, bench_regime, horizon=10, mode="snapshot_active_only", cost_mult=1.0)
    res_pit_h5 = _run_horizon_mode(obs_windows, universe, feat_map, bench_regime, horizon=5, mode="pit", cost_mult=1.0)
    res_pit_h15 = _run_horizon_mode(obs_windows, universe, feat_map, bench_regime, horizon=15, mode="pit", cost_mult=1.0)

    # 汇总 48 组 FDR
    p_items = []
    for wid in obs_windows:
        for t in FROZEN_TEMPLATES:
            tid = t["template_id"]
            p = res_pit_h10[wid][tid]["s4"].get("year_cluster_one_sided_p")
            if p is not None:
                p_items.append((f"{wid}|{tid}", p))
    q_map = compute_bh_fdr(p_items)

    rows_48: list[dict[str, Any]] = []
    contrast_rows: list[dict[str, Any]] = []
    sens_summary: list[dict[str, Any]] = []
    pass_or_weak_trades: list[dict[str, Any]] = []

    for wid in obs_windows:
        for t in FROZEN_TEMPLATES:
            tid = t["template_id"]
            key = f"{wid}|{tid}"
            cell = res_pit_h10[wid][tid]
            s3, s4 = cell["s3"], cell["s4"]
            paired_ctrl = cell.get("paired_controls") or {}
            stress_ex = res_pit_2x[wid][tid]["s3"].get("mean_excess_985_pp")
            q_val = q_map.get(key)
            verdict = classify_verdict(s4, s3, q_val, stress_ex, paired_ctrl=paired_ctrl)
            port = s3["portfolio"]
            contrast_rows.append({"direction": wid, "template": tid, **paired_ctrl})
            rows_48.append({
                "direction": wid, "template": tid, "triggers": s3["total_triggers"], "filled": s3["filled_count"],
                "delayed_exits": s3["delayed_exit_count"], "unverifiable_exits": s3.get("unverifiable_exit_count", 0),
                "unknown_st_entries": s3["unknown_st_entry_count"],
                "rejected_breakdown": s3["rejected_breakdown"],
                "win_rate_pct": s3["win_rate_pct"] or 0.0, "excess_win_rate_pct": s3["excess_win_rate_pct"] or 0.0,
                "mean_net_ret_pct": s3["mean_net_ret_pct"] or 0.0, "mean_excess_985_pp": s3["mean_excess_985_pp"] or 0.0,
                "stress_2x_excess_pp": stress_ex or 0.0, "year_cluster_ci95_excess_pp": s4["year_cluster_ci95_excess_pp"],
                "fdr_q": q_val if q_val is not None else 1.0, "subperiods": s4["subperiods"],
                "port_cagr_pct": port.get("cagr_pct"), "port_max_dd_pct": port.get("max_drawdown_pct"),
                "paired_controls": paired_ctrl,
                "verdict": verdict,
            })
            if verdict in ("PASS", "WEAK_MARGIN"):
                pass_or_weak_trades.extend(cell["_trades"])
            if (s3["mean_excess_985_pp"] or 0.0) > 0 or verdict != "FAIL":
                sens_summary.append({
                    "direction": wid, "template": tid,
                    "pit_h10_n": s3["filled_count"], "pit_h10_ex": s3["mean_excess_985_pp"],
                    "snap541_h10_ex": res_snap541[wid][tid]["s3"]["mean_excess_985_pp"],
                    "snap_act_h10_ex": res_snap_act[wid][tid]["s3"]["mean_excess_985_pp"],
                    "pit_h5_ex": res_pit_h5[wid][tid]["s3"]["mean_excess_985_pp"],
                    "pit_h15_ex": res_pit_h15[wid][tid]["s3"]["mean_excess_985_pp"],
                })

    combined_port = summarize_trades_and_replay(pass_or_weak_trades, universe) if pass_or_weak_trades else None

    (out_dir / "contrast_groups_g00_g11.json").write_text(
        json.dumps({"run_id": run_id, "dataset_id": dataset_id, "cost_mult": 1.0, "contrast_rows": contrast_rows}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (out_dir / "s3_s5_summary_v2.json").write_text(
        json.dumps({"run_id": run_id, "dataset_id": dataset_id, "rows_48": rows_48, "sens_summary": sens_summary, "combined_portfolio": combined_port}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (out_dir / "计划03_S3至S5执行与稳健性报告.md").write_text(
        _render_report(run_id, dataset_id, rows_48, sens_summary, combined_port),
        encoding="utf-8",
    )
    print(json.dumps({"run_id": run_id, "pass": sum(1 for r in rows_48 if r["verdict"] == "PASS"), "weak": sum(1 for r in rows_48 if r["verdict"] == "WEAK_MARGIN"), "fail": sum(1 for r in rows_48 if r["verdict"] == "FAIL")}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
