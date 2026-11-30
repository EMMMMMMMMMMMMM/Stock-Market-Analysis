"""季节窗口内共同抛压后承接辨识研究：机读验收裁定、磁盘账本复算、报告渲染与双目录确定性校验。"""

from __future__ import annotations

import hashlib
import json
import math
import pathlib
import statistics
from typing import Any


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _finite_num(val: Any) -> float | None:
    """严格区分 None/非有限值与数值 0，禁止用 or 回退把合法 0 替换成缺省值。"""
    if val is None or isinstance(val, bool):
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def write_deterministic_json(path: pathlib.Path, obj: Any) -> str:
    """确定性写入格式化 JSON 并返回文件 SHA256。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    path.write_bytes(raw)
    return _sha256_bytes(raw)


def verify_dual_directory_determinism(dir_a: pathlib.Path, dir_b: pathlib.Path, filenames: list[str]) -> dict[str, Any]:
    """核对两个独立输出目录的核心产物文件字节哈希完全一致。"""
    diff_files: list[str] = []
    hashes: dict[str, dict[str, str]] = {}
    for fn in filenames:
        pa, pb = dir_a / fn, dir_b / fn
        if not pa.exists() or not pb.exists():
            diff_files.append(fn)
            continue
        ha = _sha256_bytes(pa.read_bytes())
        hb = _sha256_bytes(pb.read_bytes())
        hashes[fn] = {"dir_a": ha, "dir_b": hb}
        if ha != hb:
            diff_files.append(fn)
    return {
        "dir_a": str(dir_a),
        "dir_b": str(dir_b),
        "checked_files_count": len(filenames),
        "diff_files": diff_files,
        "hashes": hashes,
        "status": "PASS" if not diff_files else "FAIL",
    }


def evaluate_gate2_acceptance(gate2: dict[str, Any] | None) -> bool:
    """严格评估第二关账户表现与现金勾稽：显式区分 None 与 0.0，0 及容差内通过，缺值或超差失败。"""
    if not gate2 or "main_accounts" not in gate2:
        return False
    mains = gate2["main_accounts"]
    c_acc = mains.get("C_ABSORPTION_HALF")
    a_acc = mains.get("A_ALL_EW")
    b_acc = mains.get("B_RANDOM_HALF")
    d_acc = mains.get("D_RET3D_HALF")
    c_2x = gate2.get("cost_2x_accounts", {}).get("C_ABSORPTION_HALF")
    d_s3 = gate2.get("c_concentration_sensitivity", {}).get("drop_top3_stocks")
    d_y3 = gate2.get("c_concentration_sensitivity", {}).get("drop_top3_years")
    if not all([c_acc, a_acc, b_acc, d_acc, c_2x, d_s3, d_y3]):
        return False

    for acc in (c_acc, a_acc, b_acc, d_acc, c_2x, d_s3, d_y3):
        if acc.get("valuation_reliability") != "RELIABLE":
            return False
        rec = _finite_num(acc.get("reconcile_diff"))
        if rec is None or abs(rec) >= 0.01:
            return False

    c_pnl = _finite_num(c_acc.get("total_net_pnl"))
    c_pf = _finite_num(c_acc.get("profit_factor"))
    c_cagr = _finite_num(c_acc.get("cagr_pct"))
    a_cagr = _finite_num(a_acc.get("cagr_pct"))
    d_cagr = _finite_num(d_acc.get("cagr_pct"))
    b_p = _finite_num(gate2.get("b_100seeds_cagr_summary", {}).get("c_percentile_in_b"))
    c2x_cagr = _finite_num(c_2x.get("cagr_pct"))
    ds3_cagr = _finite_num(d_s3.get("cagr_pct"))
    dy3_cagr = _finite_num(d_y3.get("cagr_pct"))

    if any(v is None for v in (c_pnl, c_pf, c_cagr, a_cagr, d_cagr, b_p, c2x_cagr, ds3_cagr, dy3_cagr)):
        return False
    return bool(
        c_pnl > 0.0
        and c_pf > 1.0
        and c_cagr > a_cagr
        and c_cagr > d_cagr
        and b_p >= 90.0
        and c2x_cagr > 0.0
        and ds3_cagr > 0.0
        and dy3_cagr > 0.0
    )


def verify_gate2_artifacts_from_disk(out_dir: pathlib.Path) -> dict[str, Any]:
    """独立从落盘的 A/B/C/D 账本、每日净值与 100 种子文件重算净收益、回撤与现金勾稽。"""
    summary = json.loads((out_dir / "gate2_account_summary.json").read_text(encoding="utf-8"))
    daily_navs = json.loads((out_dir / "gate2_daily_nav.json").read_text(encoding="utf-8"))
    b_seeds_obj = json.loads((out_dir / "gate2_b_100seeds_results.json").read_text(encoding="utf-8"))

    ledger_files = {
        "A_ALL_EW": "gate2_ledger_A_ALL_EW.json",
        "B_RANDOM_HALF": "gate2_ledger_B_RANDOM_HALF_seed0.json",
        "C_ABSORPTION_HALF": "gate2_ledger_C_ABSORPTION_HALF.json",
        "D_RET3D_HALF": "gate2_ledger_D_RET3D_HALF.json",
    }
    nav_keys = {
        "A_ALL_EW": "A_ALL_EW",
        "B_RANDOM_HALF": "B_RANDOM_HALF_seed0",
        "C_ABSORPTION_HALF": "C_ABSORPTION_HALF",
        "D_RET3D_HALF": "D_RET3D_HALF",
    }

    mismatches: list[str] = []
    recomputed: dict[str, Any] = {}
    for mode, fname in ledger_files.items():
        led = json.loads((out_dir / fname).read_text(encoding="utf-8"))
        acc_sum = summary["main_accounts"][mode]
        init_cap = float(led["initial_capital"])
        cash_end = float(led["cash_at_end"])
        rec_end = float(led["receivables_total_at_end"])
        open_pos = led.get("open_positions_detail") or []

        if any(p.get("valuation_unknown") for p in open_pos):
            mismatches.append(f"{mode}: valuation_unknown open position")
            continue

        open_mv = sum(float(p["owned_shares"]) * float(p["last_known_price"]) for p in open_pos)
        recomp_nav = cash_end + rec_end + open_mv
        recomp_net_pnl = recomp_nav - init_cap
        closed_pnl_sum = sum(float(t["net_pnl"]) for t in led.get("closed_trades", []))
        open_unrealized = sum(
            float(p["owned_shares"]) * float(p["last_known_price"]) + float(p["dividends_accrued"]) - float(p["cost_basis"])
            for p in open_pos
        )
        recomp_recon_diff = recomp_net_pnl - (closed_pnl_sum + open_unrealized)

        ds = led.get("daily_series", [])
        if ds != daily_navs.get(nav_keys[mode]):
            mismatches.append(f"{mode}: daily_series != gate2_daily_nav")
        peak = init_cap
        recomp_dd = 0.0
        for row in ds:
            nav_v = _finite_num(row.get("nav"))
            if nav_v is None:
                mismatches.append(f"{mode}: daily nav None on {row.get('date')}")
                continue
            row_sum = float(row["cash"]) + float(row["receivables"]) + float(row["market_value"])
            if abs(row_sum - nav_v) >= 0.01:
                mismatches.append(f"{mode}: daily cash+rec+mv != nav on {row.get('date')}")
            if nav_v > peak:
                peak = nav_v
            dd = (peak - nav_v) / peak if peak > 0 else 0.0
            if dd > recomp_dd:
                recomp_dd = dd
        recomp_dd_pct = round(100.0 * recomp_dd, 4)

        if abs(recomp_nav - float(acc_sum["final_nav"])) >= 0.01:
            mismatches.append(f"{mode}: final_nav mismatch")
        if abs(recomp_net_pnl - float(acc_sum["total_net_pnl"])) >= 0.01:
            mismatches.append(f"{mode}: total_net_pnl mismatch")
        if abs(recomp_recon_diff) >= 0.01:
            mismatches.append(f"{mode}: recomputed reconcile diff >= 0.01 ({recomp_recon_diff})")
        if abs(recomp_dd_pct - float(acc_sum["max_drawdown_pct"])) >= 0.01:
            mismatches.append(f"{mode}: max_drawdown_pct mismatch ({recomp_dd_pct} vs {acc_sum['max_drawdown_pct']})")

        recomputed[mode] = {
            "recomputed_final_nav": round(recomp_nav, 4),
            "recomputed_net_pnl": round(recomp_net_pnl, 4),
            "recomputed_max_drawdown_pct": recomp_dd_pct,
            "recomputed_reconcile_diff": round(recomp_recon_diff, 6),
        }

    seeds = b_seeds_obj.get("seeds") or []
    b_cagrs = [float(s["cagr_pct"]) for s in seeds if _finite_num(s.get("cagr_pct")) is not None]
    if not seeds or len(b_cagrs) != len(seeds):
        mismatches.append("b_100seeds: empty or missing cagr_pct")
    else:
        recomp_b_mean = round(statistics.mean(b_cagrs), 4)
        exp_b_mean = summary["b_100seeds_cagr_summary"].get("mean")
        if exp_b_mean is None or abs(recomp_b_mean - float(exp_b_mean)) >= 1e-4:
            mismatches.append(f"b_100seeds: mean mismatch ({recomp_b_mean} vs {exp_b_mean})")

    return {
        "status": "PASS" if not mismatches else "FAIL",
        "checked_modes": sorted(ledger_files.keys()),
        "b_seeds_count": len(seeds),
        "recomputed": recomputed,
        "mismatches": mismatches,
    }


def build_acceptance_verdict(
    inventory: dict[str, Any],
    gap_manifest: dict[str, Any],
    gate1: dict[str, Any],
    gate2: dict[str, Any] | None,
    gate3: dict[str, Any] | None,
    prefix_res: dict[str, Any],
    anchor_res: dict[str, Any],
    dual_run_status: str = "PENDING",
) -> dict[str, Any]:
    """生成机器可读的逐项验收结果，严格区分数据不足、样本/证据不足、明确失败、通过四种状态。"""
    er = inventory["empirical_readiness"]
    data_ok = bool(er["data_sufficient_for_empirical_backtest"])
    g1_status = str(gate1.get("gate1_status") or "NOT_RUN_BLOCKED_AT_GATE0")
    g1_pass = bool(gate1.get("gate1_passed")) if data_ok else False
    g2_pass = evaluate_gate2_acceptance(gate2) if (data_ok and g1_pass and gate2) else False
    eng_ok = bool(prefix_res.get("status") == "PASS" and anchor_res.get("settlement_components_verified"))

    if not data_ok:
        conclusion_state = "DATA_INSUFFICIENT"
        bottleneck = "DATA_INSUFFICIENT"
        action = "STOP_OR_BACKFILL_EXPLICIT_MINUTES"
        stk_cov = er.get("power_stock_minute_seasonal_coverage_pct", 0.0)
        sw_cov = er.get("sw801160_minute_seasonal_coverage_pct", 0.0)
        eff_cov = er.get("effective_sector_minute_coverage_pct", 0.0)
        ans1 = f"未验证（blocked at Gate 0）：目标 4–8 月季节窗口电力个股完整分钟覆盖率为 {stk_cov}%，SW801160 为 {sw_cov}%，有效板块覆盖 {eff_cov}%，尚不能检验承接辨识相对涨幅排序和随机选股的胜负。"
        ans2 = "无法测定（blocked at Gate 0）：分钟数据未达到完整门槛，未运行扣费净收益实证，未使用日线插值替代。"
        ans3 = f"当前直接卡在【数据】：电力个股分钟覆盖 {stk_cov}% / 有效板块分钟覆盖 {eff_cov}%（未达 >= {er.get('min_required_coverage_pct', 80.0)}% 门槛）。"
        ans4 = "按要求【补齐明确缺口数据后再启动实证】或【未经数据授权前停止该历史实证】；当前实现待独立验收，策略有效性尚未验证。"
    elif not g1_pass and g1_status in ("INSUFFICIENT_EVIDENCE", "STOP_NO_COMPARABLE_EVENTS", "STOP_NO_CLOSED_COMPARABLE_EVENTS", "NOT_RUN_BLOCKED_AT_GATE0"):
        conclusion_state = "INSUFFICIENT_EVIDENCE"
        bottleneck = "INSUFFICIENT_EVIDENCE_GATE1"
        action = "COLLECT_MORE_EVENTS_OR_DO_NOT_CONCLUDE"
        ev_n = gate1.get("eventN", 0)
        yr_n = gate1.get("year_clusters_n", 0)
        eff_ev = gate1.get("effectiveN_event_kish", 0.0)
        eff_yr = gate1.get("effectiveN_year_kish", 0.0)
        tail_n = gate1.get("tail_open_events_count", 0)
        unv_n = gate1.get("unverifiable_exit_events_count", 0)
        ans1 = (
            f"暂不能判断（证据不足，非原型无效）：已闭环可比事件 {ev_n} 批（年份簇 {yr_n} 年，Kish 有效样本 事件={eff_ev} / 年份={eff_yr}，"
            f"另剔除尾部未平仓 {tail_n} 批、退出不可核验 {unv_n} 批），未达到第一关样本或年份簇门槛，不能混淆“没证明”和“证明失败”。"
        )
        ans2 = "暂不能测定（样本/年份证据不足）：第一关未解锁，未进入第二关账户验证。"
        ans3 = f"当前卡在【样本/年份证据不足（Gate 1）】(`gate1_status={g1_status}`, `eventN={ev_n}`, `year_clusters={yr_n}`)。"
        ans4 = "当前既未证明有效、也未证明原型失败；需补充足够年份与事件样本后再行判定，在证据充足前不得用于实盘。"
    elif not g1_pass:
        conclusion_state = "FAIL_PROTOTYPE"
        bottleneck = "DISCRIMINATION_POWER_GATE1"
        action = "STOP_PROTOTYPE"
        pc = gate1.get("paired_comparisons") or {}
        cd = (pc.get("C_minus_D_event") or {}).get("mean")
        cb = (pc.get("C_minus_B_event") or {}).get("mean")
        cd_yr = (pc.get("C_minus_D_year_cluster") or {}).get("ci95")
        cd_yr_p = (pc.get("C_minus_D_year_cluster") or {}).get("p_two_sided")
        bp = pc.get("c_percentile_in_b_100seeds")
        ans1 = f"否：样本与年份证据充足，但第一关事件/年份簇配对检验明确未达标（C-D={cd}%, C-B均值={cb}%, B分位={bp}%, 年簇CI={cd_yr} p={cd_yr_p}），按停步规则不进入账户回放。"
        ans2 = "明确未通过第一关辨识检验，按停止条件终止原型。"
        ans3 = "当前卡在【辨识能力（Gate 1 明确失败）】。"
        ans4 = "本轮应【停止该原型】，不继续追加过滤条件或调参。"
    elif not g2_pass:
        conclusion_state = "FAIL_PROTOTYPE"
        bottleneck = "ACCOUNT_PERFORMANCE_GATE2"
        action = "STOP_PROTOTYPE"
        c_acc = gate2["main_accounts"]["C_ABSORPTION_HALF"]
        c2x = gate2["cost_2x_accounts"]["C_ABSORPTION_HALF"]
        ans1 = "第一关事件与年份双簇配对占优，但在第二关完整账户与对账/成本/集中度门槛下未能通过。"
        ans2 = (
            f"C 组账户估值={c_acc.get('valuation_reliability')}、CAGR={c_acc.get('cagr_pct')}%、"
            f"2 倍成本 CAGR={c2x.get('cagr_pct')}%、对账差={c_acc.get('reconcile_diff')}。"
        )
        ans3 = "当前卡在【账户表现或对账门槛（Gate 2 明确失败）】。"
        ans4 = "本轮应【停止该原型】，不继续追加规则。"
    else:
        conclusion_state = "PASS_HISTORICAL_PRESCREEN"
        bottleneck = "CAPACITY_SCENARIOS_GATE3"
        action = "ELIGIBLE_FOR_FORWARD_VALIDATION_ONLY"
        c_cagr = gate2["main_accounts"]["C_ABSORPTION_HALF"]["cagr_pct"]
        c2x_cagr = gate2["cost_2x_accounts"]["C_ABSORPTION_HALF"]["cagr_pct"]
        ans1 = "在当前已接触历史上通过 Gate 1（事件与年份双簇）与 Gate 2 账户初筛，C 组优于涨幅排序 D 与随机 B（历史探索结论，非独立样本外）。"
        ans2 = f"扣费后 C 组账户 CAGR={c_cagr}%（2x 成本 {c2x_cagr}%）。"
        ans3 = "主要受限于【容量边界（缺盘口深度）与历史接触属性】。"
        ans4 = "可按冻结协议【进入独立前向验证】，在积累足量真实前向事件前不得用于实盘。"

    return {
        "schema_version": "pressure_acceptance_verdict_v1",
        "conclusion_state": conclusion_state,
        "layers_strictly_separated": {
            "self_checks_passed": eng_ok,
            "implementation_acceptance_status": "PENDING_INDEPENDENT_ACCEPTANCE",
            "historical_prescreen_passed": bool(data_ok and g1_pass and g2_pass),
            "strategy_effectiveness_status": (
                "HISTORICAL_PRESCREEN_PASSED"
                if conclusion_state == "PASS_HISTORICAL_PRESCREEN"
                else ("PROTOTYPE_FAILED" if conclusion_state == "FAIL_PROTOTYPE" else "UNVERIFIED")
            ),
            "production_live_ready": False,
        },
        "gates": {
            "gate0_data_sufficient": data_ok,
            "gate1_information_valid": g1_pass if data_ok else None,
            "gate2_account_valid": g2_pass if (data_ok and g1_pass) else None,
            "gate3_capacity_evaluated": bool(gate3 is not None and gate3.get("scenarios")) if (data_ok and g1_pass and g2_pass) else None,
            "prefix_invariance_passed": prefix_res.get("status") == "PASS",
            "settlement_anchor_verified": bool(anchor_res.get("settlement_components_verified")),
            "dual_run_determinism_status": dual_run_status,
        },
        "bottleneck": bottleneck,
        "recommended_action": action,
        "plain_language_answers": {
            "q1_better_than_momentum_and_random": ans1,
            "q2_net_edge_after_cost": ans2,
            "q3_current_bottleneck": ans3,
            "q4_stop_backfill_or_forward": ans4,
        },
    }


def render_markdown_report(
    protocol: dict[str, Any],
    inventory: dict[str, Any],
    gap_manifest: dict[str, Any],
    events_res: dict[str, Any],
    gate1: dict[str, Any],
    gate2: dict[str, Any] | None,
    gate3: dict[str, Any] | None,
    prefix_res: dict[str, Any],
    anchor_res: dict[str, Any],
    verdict: dict[str, Any],
    neon_note: str = "",
) -> str:
    """生成包含大白话结论、动态覆盖/缺口、协议、全事件及验证结果的完整 Markdown 报告。"""
    ans = verdict["plain_language_answers"]
    dc = inventory["daily_companion_coverage"]
    er = inventory["empirical_readiness"]
    dm = inventory["local_minute_sources"]["data_minutes"]
    tm = inventory["local_minute_sources"]["temp_untracked_minutes_20261117"]
    db = inventory["local_minute_sources"]["market_local_pilot_db"]
    na = inventory["normalization_audit"]
    sep = verdict["layers_strictly_separated"]

    union_e = inventory["power_universe_counts"]["union_e"]
    stk_cov = er.get("power_stock_minute_seasonal_coverage_pct", 0.0)
    sw_cov = er.get("sw801160_minute_seasonal_coverage_pct", 0.0)
    sw_days = er.get("sw801160_minute_complete_days", 0)
    ew_cov = er.get("pit_ew_eligible_coverage_pct", 0.0)
    eff_cov = er.get("effective_sector_minute_coverage_pct", 0.0)

    lines: list[str] = [
        "# 季节窗口内共同抛压后的承接辨识研究报告",
        "",
        "## 0. 大白话核心回答与结论状态",
        f"- **结论状态**：`{verdict['conclusion_state']}`（瓶颈：`{verdict['bottleneck']}`）",
        f"- **1. 承接辨识是否比涨幅排序和随机选股更好？** {ans['q1_better_than_momentum_and_random']}",
        f"- **2. 扣除交易成本后，优势还剩多少？** {ans['q2_net_edge_after_cost']}",
        f"- **3. 目前卡在数据、辨识能力、账户表现还是容量？** {ans['q3_current_bottleneck']}",
        f"- **4. 本轮应停止、补齐明确数据，还是进入前向验证？** {ans['q4_stop_backfill_or_forward']}",
        "",
        "### 分层状态声明",
        f"- **工程自检与待验收状态**：`self_checks_passed={sep['self_checks_passed']}` / `implementation_acceptance_status={sep['implementation_acceptance_status']}`（三场景前缀不变性 `{prefix_res['status']}`、结算组件锚点一致 `{anchor_res['settlement_components_verified']}`、双目录确定性 `{verdict['gates']['dual_run_determinism_status']}`）。",
        f"- **策略有效性状态**：`{sep['strategy_effectiveness_status']}` / `historical_prescreen_passed={sep['historical_prescreen_passed']}`（全部已接触历史均属探索，绝不称作独立样本外）。",
        f"- **可用于实盘（Production Live Ready）**：`{sep['production_live_ready']}`（独立短线研究，不修改周 K B/S V4.1 与实盘配置）。",
        "",
        "---",
        "",
        "## 1. 数据盘点、口径规范与动态覆盖核查",
        "",
        "### 1.1 数据源盘点汇总表",
        "| 数据源 | 覆盖时间范围 | 标的与交易日规模 | 电力成分 / SW801160 覆盖 | 采集口径与状态 |",
        "|---|---|---|---|---|",
        f"| 本地 `data/minutes/` | `{dm.get('date_range')}` | {dm.get('stock_count')} 标的 / {dm.get('file_count')} 文件 / {dm.get('distinct_dates_count')} 日 | 电力重合 `{len(dm.get('power_overlap', []))}/{union_e}` / SW801160 `{dm.get('sw801160_present')}` | `{dm.get('capture_basis_breakdown')}` |",
        f"| 本地 `temp_untracked_minutes_20261117/` | `{tm.get('dates')}` | {len(tm.get('codes', []))} 标的 / {tm.get('file_count')} 文件 | 电力重合 `{len(tm.get('power_overlap', []))}/{union_e}` / SW801160 `{tm.get('sw801160_present')}` | 临时未跟踪分钟文件 |",
        f"| 本地 `market_local_pilot.db` | — | `md_minute_bar={db.get('md_minute_bar_rows')}` 行 / `md_price_point={db.get('md_price_point_rows')}` 行 | 电力重合 `{len(db.get('power_overlap', []))}/{union_e}` / SW801160 `{db.get('sw801160_present')}` | 本地试点库 |",
        f"| 电力日线及合并分钟覆盖 | `{inventory['audited_range']['start_date']}~{inventory['audited_range']['cutoff_date']}` (季节窗 {inventory['seasonal_trading_days_count']} 日) | PIT 有效 {inventory['power_universe_counts']['pit_active_in_season']} 股 / 有分钟 {inventory['power_universe_counts']['covered_minute_stocks']} 股 | `raw_daily` `{dc['raw_daily_coverage_pct']}%`；**个股完整分钟 `{stk_cov}%` (`{er.get('power_stock_minute_complete_days')}/{er.get('power_stock_minute_expected_days')}`)** | `{er.get('sector_sequence_mode')}` (`ready={er['data_sufficient_for_empirical_backtest']}`) |",
        f"| `801160` 板块日线与分钟 | `{dc['sw801160_actual_range'][0]}~{dc['sw801160_actual_range'][1]}` | 日线 {dc['sw801160_daily_rows']} 日 | **SW801160 分钟 `{sw_days}` 日 (`{sw_cov}%`)**；PIT等权 `{ew_cov}%`；有效板块 `{eff_cov}%` | `{gap_manifest['blocking_status']}` |",
    ]
    if neon_note:
        lines.append(f"- **云端 Neon 只读核查补充**：{neon_note}")

    lines.extend([
        "",
        "### 1.2 分钟时间语义、午休、集合竞价、价格复权与单位核查",
        f"- **时区**：`{na['timezone']}`",
        f"- **区间语义**：1m/5m K线为 `{na['minute_timestamp_semantics']['eastmoney_klt1_and_tencent_m1']}`；旧 `242` 点分时为 `{na['minute_timestamp_semantics']['legacy_data_minutes_242pts']}`。",
        f"- **午休与集合竞价**：{na['lunch_break_handling']}；{na['call_auction_handling']}",
        f"- **价格复权与单位**：{na['price_adjustment']}；{na['volume_and_amount_units']['ds_20261128_v2_raw_daily']}；{na['volume_and_amount_units']['live_1m_fetcher_contract']}",
        f"- **缺口清单摘要**：共 `{gap_manifest['summary']['total_gap_items']}` 项缺口（板块 `{gap_manifest['summary']['sector_gap_items']}` 项 + 电力个股 `{gap_manifest['summary']['stock_minute_gap_items']}` 项），逐项明细已落盘 `data_gap_manifest.json`。",
        "",
        "---",
        "",
        "## 2. 冻结协议与运行环境核验",
        f"- **协议版本与内容哈希**：`v{protocol['protocol_version']}` / `SHA256={protocol['protocol_content_sha256']}`",
        f"- **S11 结算锚点复用核验**：`settlement_components_verified={anchor_res['settlement_components_verified']}`（B06 买入=`{anchor_res['b06_fee_anchor_buy_10k_2024']}`，卖出=`{anchor_res['b06_fee_anchor_sell_10k_2024']}`）。",
        f"- **前缀不变性**：`{prefix_res['status']}`（{prefix_res['scenarios']}）。",
        "",
        "---",
        "",
        "## 3. 全事件与三关验证状态",
        f"- **实证运行状态**：`{verdict['conclusion_state']}` / `{verdict['bottleneck']}`（可比事件 `{events_res.get('comparable_count', 0)}` / LT2 `{events_res.get('singleton_count', 0)}` / 下午缺数据未评分 `{events_res.get('unscorable_count', 0)}`）。",
        f"- **第一关（信息辨识）**：状态 `{gate1.get('gate1_status')}`（`rawN={gate1.get('rawN')}`, `hitN={gate1.get('hitN')}`, `effectiveN_event={gate1.get('effectiveN_event_kish')}`, `effectiveN_year={gate1.get('effectiveN_year_kish')}`, `stockN={gate1.get('stockN')}`, `eventN={gate1.get('eventN')}`, `year_clusters={gate1.get('year_clusters_n', 0)}`）。",
        f"- **第二关（完整账户）**：`{'已运行' if gate2 else '未运行（前置门槛未通过或数据/证据不足）'}`",
        f"- **第三关（千万元容量）**：`{'已评估情景' if gate3 else '未运行（前置门槛未通过或数据/证据不足）'}`",
    ])
    if gate1.get("eventN", 0) > 0 and "paired_comparisons" in gate1:
        gm = gate1["group_means_pct"]
        pc = gate1["paired_comparisons"]
        ca = gate1["component_associations"]
        cd_ev = pc.get("C_minus_D_event") or {}
        ca_ev = pc.get("C_minus_A_event") or {}
        cb_ev = pc.get("C_minus_B_event") or {}
        cd_yr = pc.get("C_minus_D_year_cluster") or {}
        ca_yr = pc.get("C_minus_A_year_cluster") or {}
        lines.extend([
            "",
            "### 3.1 四组比较与事件/年份双簇置信区间",
            f"- 各组净收益均值（仅完全闭环事件，含入场前真拒单留现金）：A=`{gm['A_ret_pct']}%`, B均值=`{gm['B_mean_ret_pct']}%`, C=`{gm['C_ret_pct']}%`, D=`{gm['D_ret_pct']}%`",
            f"- 事件簇 95%CI：`C-D={cd_ev.get('mean')}%` {cd_ev.get('ci95')} (p={cd_ev.get('p_two_sided')}); `C-A={ca_ev.get('mean')}%` {ca_ev.get('ci95')}; `C-B={cb_ev.get('mean')}%` (B分位=`{pc.get('c_percentile_in_b_100seeds')}%`)",
            f"- 年份簇 95%CI：`C-D={cd_yr.get('mean')}%` {cd_yr.get('ci95')} (p={cd_yr.get('p_two_sided')}); `C-A={ca_yr.get('mean')}%` {ca_yr.get('ci95')} (p={ca_yr.get('p_two_sided')}); BH-FDR=`{pc.get('bh_fdr_q')}`",
            f"- 抗跌/恢复分项与未来收益关联：抗跌 Spearman=`{ca.get('resilience_a_pooled_spearman')}`（前后半差 `{ca.get('resilience_a_top_minus_bot_pct')}%`），恢复 Spearman=`{ca.get('recovery_b_pooled_spearman')}`（前后半差 `{ca.get('recovery_b_top_minus_bot_pct')}%`）",
        ])
    if gate2 and "main_accounts" in gate2:
        lines.extend(["", "### 3.2 第二关账户与成本压测"])
        for m, acc in gate2["main_accounts"].items():
            lines.append(
                f"- `{m}`：闭环 `{acc['closed_trades_count']}` 笔，尾仓 `{acc['open_positions_at_end']}` 笔，胜率 `{acc['win_rate_pct']}%`，"
                f"净利 `{acc['total_net_pnl']}` 元，CAGR `{acc['cagr_pct']}%`，MaxDD `{acc['max_drawdown_pct']}%`，对账差 `{acc['reconcile_diff']}`"
            )
    if gate3 and gate3.get("scenarios"):
        lines.extend(["", "### 3.3 第三关千万元容量情景（受限于无盘口深度）"])
        for sc in gate3["scenarios"]:
            lines.append(
                f"- `{sc['scenario_id']}`：均成交比例 `{sc['mean_fill_ratio_pct']}%`，开盘参与率 `{sc['mean_open_participation_pct']}%`，"
                f"估计冲击 `{sc['mean_estimated_impact_slippage_bps']}bps`，退出顺延均值 `{sc['mean_exit_extension_days']}` 日"
            )
    lines.extend([
        "",
        "---",
        "",
        "## 4. 冻结协议、代码模块、单元测试与可复跑命令",
        "- **独立研究代码**：`scripts/seasonal_research/s12_pressure_minute_loader.py`、`s12_pressure_data_audit.py`、`s12_pressure_events.py`、`s12_pressure_gates.py`、`s12_pressure_portfolio.py`、`s12_pressure_report.py` 与入口 `scripts/research_seasonal_pressure_absorption.py`。",
        "- **工程自检单测**：`backtest/__tests__/test_seasonal_pressure_absorption.py`、`backtest/__tests__/test_seasonal_pressure_fixes.py`。",
        "- **可复跑命令**：",
        "  - 定向单测：`python -m unittest discover -s backtest/__tests__ -p \"test_seasonal_pressure*.py\" -v`",
        "  - 完整实证与双目录确定性复跑：`python scripts/research_seasonal_pressure_absorption.py`",
        "- **机读输出清单**：`protocol.json`、`data_inventory.json`、`data_gap_manifest.json`、`events_manifest.json`、`gate1_comparison.json`、`gate2_account_summary.json`、`gate2_ledger_A_ALL_EW.json`、`gate2_ledger_B_RANDOM_HALF_seed0.json`、`gate2_ledger_C_ABSORPTION_HALF.json`、`gate2_ledger_D_RET3D_HALF.json`、`gate2_daily_nav.json`、`gate2_b_100seeds_results.json`、`gate3_capacity_scenarios.json`、`prefix_invariance.json`、`anchor_verification.json`、`acceptance_verdict.json`、`hashes.json`、`dual_run_verification.json`。",
    ])
    return "\n".join(lines) + "\n"
