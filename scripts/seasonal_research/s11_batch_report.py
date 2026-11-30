"""计划03 批次排序与分批集中对照报告渲染及验收裁定模块。"""

from __future__ import annotations

import statistics
from typing import Any


def _fmt(v: float | None, suffix: str = "", digits: int = 2, signed: bool = False) -> str:
    if v is None:
        return "—"
    return f"{v:{'+' if signed else ''}.{digits}f}{suffix}"


def _ci(ci: list[float | None] | None, digits: int = 2) -> str:
    if not ci or ci[0] is None or ci[1] is None:
        return "—"
    return f"[{ci[0]:+.{digits}f},{ci[1]:+.{digits}f}]"


def summarize_b_distribution(b_runs: list[dict[str, Any]], c_res: dict[str, Any]) -> dict[str, Any]:
    """汇总 B 组（100 随机种子）经验分布，并计算 C 组在 B 分布中的精确百分位。"""
    cagrs = sorted(r["cagr_pct"] for r in b_runs if r.get("cagr_pct") is not None)
    pnls = sorted(r["total_net_pnl"] for r in b_runs if r.get("total_net_pnl") is not None)
    dds = sorted(r["max_drawdown_pct"] for r in b_runs if r.get("max_drawdown_pct") is not None)
    calmars = sorted(r["calmar"] for r in b_runs if r.get("calmar") is not None)
    pfs = sorted(r["profit_factor"] for r in b_runs if r.get("profit_factor") is not None)

    def _pcts(arr: list[float]) -> dict[str, float | None]:
        if not arr:
            return {"n": 0, "mean": None, "p5": None, "p25": None, "p50": None, "p75": None, "p95": None}
        n = len(arr)
        return {
            "n": n,
            "mean": round(statistics.mean(arr), 4),
            "p5": round(arr[int(0.05 * (n - 1))], 4),
            "p25": round(arr[int(0.25 * (n - 1))], 4),
            "p50": round(arr[int(0.50 * (n - 1))], 4),
            "p75": round(arr[int(0.75 * (n - 1))], 4),
            "p95": round(arr[int(0.95 * (n - 1))], 4),
        }

    c_cagr = c_res.get("cagr_pct")
    c_pnl = c_res.get("total_net_pnl")
    c_calmar = c_res.get("calmar")
    rank_cagr = round(100.0 * sum(1 for v in cagrs if c_cagr is not None and v < c_cagr) / len(cagrs), 2) if cagrs else None
    rank_pnl = round(100.0 * sum(1 for v in pnls if c_pnl is not None and v < c_pnl) / len(pnls), 2) if pnls else None
    rank_calmar = round(100.0 * sum(1 for v in calmars if c_calmar is not None and v < c_calmar) / len(calmars), 2) if calmars else None

    return {
        "seeds_count": len(b_runs),
        "cagr_pct": _pcts(cagrs),
        "total_net_pnl": _pcts(pnls),
        "max_drawdown_pct": _pcts(dds),
        "calmar": _pcts(calmars),
        "profit_factor": _pcts(pfs),
        "c_percentile_in_b": {
            "cagr_pct": rank_cagr,
            "total_net_pnl": rank_pnl,
            "calmar": rank_calmar,
        },
    }


def evaluate_acceptance_verdict(
    step1: dict[str, Any],
    accounts: dict[str, Any],
    b_dist: dict[str, Any],
    stress_2x: dict[str, Any],
    robust_c: dict[str, Any],
) -> dict[str, Any]:
    """严格依据 §12.5 验收门槛自动裁定：任一关键门槛未达标即停止本原型。"""
    s1_pass = step1["step1_verdict"]["status"] == "PASS_RANK_PREDICTIVE"
    c_main = accounts["C_RANK_CONC"]
    a_main = accounts["A_BATCH_EW"]
    d_main = accounts["D_ELIM_NO_ADD"]
    c_2x = stress_2x["C_RANK_CONC"]

    c_pos = bool(
        c_main.get("valuation_reliability") == "RELIABLE"
        and (c_main.get("cagr_pct") or -999.0) > 0.0
        and (c_main.get("profit_factor") or 0.0) >= 1.0
    )
    c_beats_b = bool(
        b_dist["c_percentile_in_b"].get("cagr_pct") is not None
        and b_dist["c_percentile_in_b"]["cagr_pct"] >= 90.0
        and (c_main.get("cagr_pct") or -999.0) > (b_dist["cagr_pct"].get("p50") or 999.0)
    )
    c_beats_ad = bool(
        (c_main.get("cagr_pct") or -999.0) > (a_main.get("cagr_pct") or 999.0)
        and (c_main.get("cagr_pct") or -999.0) > (d_main.get("cagr_pct") or 999.0)
    )
    survives_2x = bool((c_2x.get("cagr_pct") or -999.0) > 0.0)
    survives_drop_top3 = bool(
        (robust_c["drop_top3_stocks"].get("cagr_pct") or -999.0) > 0.0
        and (robust_c["drop_top3_years"].get("cagr_pct") or -999.0) > 0.0
    )
    all_pass = bool(s1_pass and c_pos and c_beats_b and c_beats_ad and survives_2x and survives_drop_top3)

    reasons = []
    if not s1_pass:
        reasons.append("第一步第3日强弱排序对第4日开盘后收益无稳健正向辨识力")
    if not c_pos:
        reasons.append("C组（去弱留强）成本后账户净收益/CAGR未转正或PF<1")
    if not c_beats_b:
        reasons.append("C组未能显著跑赢同规则随机集中B组（未达90分位）")
    if not c_beats_ad:
        reasons.append("C组未能同时跑赢分批等权A组与只去弱D组")
    if not survives_2x:
        reasons.append("C组无法承受2倍交易成本压力")
    if not survives_drop_top3:
        reasons.append("C组在剔除Top3盈利股票或Top3盈利年份后无法维持正收益")

    return {
        "final_verdict": "PASS_PROTOTYPE" if all_pass else "STOP_PROTOTYPE_NO_OPTIMIZATION",
        "gates": {
            "step1_rank_predictive": s1_pass,
            "c_cost_adjusted_positive": c_pos,
            "c_beats_b_random_p90": c_beats_b,
            "c_beats_a_and_d": c_beats_ad,
            "c_survives_2x_cost": survives_2x,
            "c_survives_drop_top3": survives_drop_top3,
        },
        "failure_reasons": reasons,
    }


def render_batch_report(
    run_id: str,
    step1: dict[str, Any],
    accounts: dict[str, Any],
    b_dist: dict[str, Any],
    stress_2x: dict[str, Any],
    robust_all: dict[str, Any],
    no_recycle: dict[str, Any],
    verdict: dict[str, Any],
    prefix_res: dict[str, Any],
    dual_run: dict[str, Any] | None = None,
) -> str:
    """渲染《报告_同批早期强弱排序与分批集中对照.md》。"""
    bs = step1["batch_sufficiency"]
    s1_all = step1["batch_paired_slices"]["all_comparable_batches"]
    s1_ge4 = step1["batch_paired_slices"]["large_batches_k_ge_4"]
    s1_exw = step1["batch_paired_slices"]["excl_common_weakness"]
    s1_ew = step1["batch_paired_slices"]["pit_ew_sector_sensitivity"]
    top_s = step1["top_half_pool"]
    bot_s = step1["bottom_half_sym_pool"]
    rest_s = step1["bottom_rest_pool"]
    st_diff = step1["pool_top_minus_bot_sym_stock_cluster"]
    yr_diff = step1["pool_top_minus_bot_sym_year_cluster"]
    v_s1 = step1["step1_verdict"]

    lines = [
        f"# 电力季节同批候选：早期强弱排序与分批集中对照报告（{run_id}）",
        "",
        "## 0. 研究声明与最终裁定",
        "- **核心问题**：季节内同批候选的小仓位参与，能否通过早期相对强弱排序，将资金转向后续持续领先的股票，并覆盖试错与换仓成本？",
        "- **历史接触与隔离边界**：严格限定 `ds_20261128_v2` PIT 电力成分（4–8 月季节窗 `04-01~08-31`，截止 `2026-11-26`）。2010–2025 与 2026 均属已接触历史，**全部结论仅为历史探索，绝不称作样本外或生产采纳**；不修改周 K 生产体系、股票池、数据库或实盘配置，不追加额外天数/比例参数寻优。",
        f"- **第一步裁定（第 3 日强弱对第 4 日后表现预测力）**：**{v_s1['status']}**（批内配对均值差 `前半−后半` = `{_fmt(v_s1['batch_paired_delta_hold_gross_pct'], '%', 4, True)}`，超额 `000985` 差 = `{_fmt(v_s1['batch_paired_delta_hold_ex985_pp'], 'pp', 4, True)}`，年簇 95%CI `{_ci(v_s1['year_cluster_ci95_pp'], 3)}`，`年p={v_s1['year_cluster_p_two']}`，`股p={v_s1['stock_cluster_p_two']}`）。",
        f"- **最终验收裁定**：**{verdict['final_verdict']}**。"
        + (" 未达标原因：" + "；".join(verdict["failure_reasons"]) + "。按冻结协议**停止本原型，不追加指标寻优**。" if verdict["failure_reasons"] else ""),
        "",
        "---",
        "",
        "## 1. 第一步：准备与辨识检验",
        "",
        "### 1.1 候选批次充分性与执行缺口核查",
        f"- 季节内 PIT 电力 MACD 金叉总触发：`{bs['total_triggers']:,}` 笔（`{bs['total_signal_days']:,}` 个信号日）；B01～B06 可入场：`{bs['entry_ok_count']:,}` 笔（未知 ST/限价拦截 `{bs['entry_status_breakdown'].get('REJECT_UNVERIFIABLE_LIMIT_STATUS', 0):,}` 笔）。",
        f"- 可比批次（可入场且第 3 日收盘可观察 $K \\ge 2$）：**`{bs['comparable_batches_k_ge_2']}`** 批（其中 $K \\ge 4$ 大批次 **`{bs['large_batches_k_ge_4']}`** 批）；单票无可比对象 $K<2$ 共 `{bs['singleton_batches_k_lt_2']}` 批（保留现金不强行选股）；第 3 日停牌缺报价 `{bs['d3_unobservable_count']}` 笔。",
        f"- 共同走弱批次（全批 3 日收益 $\\le 0$ 或全批跑输 `SW801160`）：**`{bs['common_weak_batches']}`** / `{bs['comparable_batches_k_ge_2']}` 批（占比 `{round(100.0 * bs['common_weak_batches'] / max(bs['comparable_batches_k_ge_2'], 1), 1)}%`）。",
        f"- $K \\ge 2$ 批次内第 4 日开盘可交易状态分布：`{bs['d4_tradability_in_ge2_batches']}`。",
        "",
        "### 1.2 第 3 日强弱排序对第 4 日开盘之后收益的辨识力（严格消除同批共同行情相关性）",
        "",
        "| 分组 / 口径 | 样本数(批次/股/年) | 股票Kish有效样本 | 第4日涨停开盘数 | 持有延续(D4开→D10收)胜率% | 持有延续毛均益% | 相对000985超额pp | 可追加新仓扣费净均益% |",
        "|---|---:|---:|---:|---:|---:|---:|---:|",
        f"| 前半组（第3日相对电力板块领先） | {top_s['hold_valid_n']}({bs['comparable_batches_k_ge_2']}/{top_s['stockN']}/{top_s['yearN']}) | {top_s['effectiveN_stock_kish']} | {top_s['d4_limit_up_open_n']} | {_fmt(top_s['hold_win_rate_pct'],'%')} | {_fmt(top_s['hold_mean_gross_pct'],'%',4,True)} | {_fmt(top_s['hold_mean_ex985_pp'],'pp',4,True)} | {_fmt(top_s['add_mean_net_pct'],'%',4,True)} |",
        f"| 对称后半组（等量淘汰尾部） | {bot_s['hold_valid_n']}({bs['comparable_batches_k_ge_2']}/{bot_s['stockN']}/{bot_s['yearN']}) | {bot_s['effectiveN_stock_kish']} | {bot_s['d4_limit_up_open_n']} | {_fmt(bot_s['hold_win_rate_pct'],'%')} | {_fmt(bot_s['hold_mean_gross_pct'],'%',4,True)} | {_fmt(bot_s['hold_mean_ex985_pp'],'pp',4,True)} | {_fmt(bot_s['add_mean_net_pct'],'%',4,True)} |",
        f"| 全部被淘汰组（K−floor(K/2)） | {rest_s['hold_valid_n']}({bs['comparable_batches_k_ge_2']}/{rest_s['stockN']}/{rest_s['yearN']}) | {rest_s['effectiveN_stock_kish']} | {rest_s['d4_limit_up_open_n']} | {_fmt(rest_s['hold_win_rate_pct'],'%')} | {_fmt(rest_s['hold_mean_gross_pct'],'%',4,True)} | {_fmt(rest_s['hold_mean_ex985_pp'],'pp',4,True)} | {_fmt(rest_s['add_mean_net_pct'],'%',4,True)} |",
        "",
        f"- **个股簇与年份簇直接差值（前半−对称后半，D4开→D10收超额 000985）**：股票簇 `{_fmt(st_diff['mean_diff'],'pp',4,True)}`（95%CI `{_ci(st_diff['ci95'],3)}`，`p={st_diff['p_two_sided']}`）；年份簇 `{_fmt(yr_diff['mean_diff'],'pp',4,True)}`（95%CI `{_ci(yr_diff['ci95'],3)}`，`p={yr_diff['p_two_sided']}`）。",
        "",
        "| 批内配对检验切片（消除同批共同冲击） | 批次数(年数/Kish年) | 前半跑赢后半批占比% | 批内毛差%(前半−后半) | 批内超额差pp(000985) | 年簇95%CI[双侧p] | 批内追加净差% | 批内Spearman均值 | 最弱LOYO年(差pp) |",
        "|---|---:|---:|---:|---:|---|---:|---:|---|",
    ]
    slice_labels = [
        ("all_comparable_batches", "全部可比批次 (K≥2)"),
        ("large_batches_k_ge_4", "较大批次 (K≥4)"),
        ("excl_common_weakness", "剔除共同走弱批次"),
        ("common_weakness_only", "仅共同走弱批次"),
        ("sector_3d_positive", "同期SW801160>0批次"),
        ("sector_3d_non_positive", "同期SW801160≤0批次"),
        ("pit_ew_sector_sensitivity", "PIT电力等权基准排序对照"),
    ]
    for sk, slbl in slice_labels:
        sl = step1["batch_paired_slices"][sk]
        if not sl.get("batch_n"):
            continue
        yc = sl.get("year_cluster_delta_ex985", {})
        lines.append(
            f"| {slbl} | {sl['batch_n']}({sl['year_n']}/{sl['effectiveN_year_kish']}) | {_fmt(sl['top_win_rate_vs_bot_pct'],'%')} | "
            f"{_fmt(sl['mean_delta_hold_gross_pct'],'%',4,True)} | {_fmt(sl['mean_delta_hold_ex985_pp'],'pp',4,True)} | "
            f"{_ci(yc.get('ci95'),3)}[{yc.get('p_two_sided')}] | {_fmt(sl['mean_delta_add_net_pct'],'%',4,True)} | "
            f"{_fmt(sl['mean_spearman_rho'],'',4,True)} | {sl['worst_loyo_year']}({_fmt(sl['worst_loyo_delta_ex985_pp'],'pp',3,True)}) |"
        )

    lines += [
        "",
        "### 1.3 第一步跨子期与逐年稳定性（批内 `前半−后半` D4开→D10收）",
        "",
        "| 子期 | 批次数 | 前半胜率% | 批内毛差% | 批内超额差pp | 年簇95%CI |",
        "|---|---:|---:|---:|---:|---|",
    ]
    for spk in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025", "diag_2026"):
        sp = step1["subperiods"][spk]
        lines.append(
            f"| {spk} | {sp.get('batch_n',0)} | {_fmt(sp.get('top_win_rate_vs_bot_pct'),'%')} | "
            f"{_fmt(sp.get('mean_delta_hold_gross_pct'),'%',4,True)} | {_fmt(sp.get('mean_delta_hold_ex985_pp'),'pp',4,True)} | "
            f"{_ci(sp.get('year_cluster_delta_ex985',{}).get('ci95'),3)} |"
        )

    lines += ["", "<details><summary>展开 2010–2026 逐年批内对照表</summary>", "", "| 年份 | 批次数(共同走弱) | 前半D4→D10毛均% | 后半D4→D10毛均% | 批内毛差% | 批内超额差pp |", "|---|---:|---:|---:|---:|---:|"]
    for yr, yrow in sorted(step1["by_year"].items()):
        lines.append(
            f"| {yr} | {yrow['batch_n']}({yrow['common_weak_n']}) | {_fmt(yrow['mean_top_hold_pct'],'%',2,True)} | "
            f"{_fmt(yrow['mean_bot_hold_pct'],'%',2,True)} | {_fmt(yrow['mean_delta_gross_pct'],'%',3,True)} | {_fmt(yrow['mean_delta_ex985_pp'],'pp',3,True)} |"
        )
    lines += ["", "</details>", "", "---", "", "## 2. 第二步：A～D 四组账户组合回放与成本/暴露对照", "", "### 2.1 四组核心绩效、费用与资金暴露对照（初始资金 300,000 元，单股上限 30,000 元）", "", "| 对照组 | 闭环笔数(胜率%) | 成本后净盈亏(元) | CAGR% | MaxDD% | PF | Calmar | 总费用(元) | 总成交额(万元) | 平均资金暴露%(占NAV/占初资) | 闲置现金占比% | 持仓时间占比% | 2x成本CAGR% |", "|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|"]

    mode_names = {
        "A_BATCH_EW": "A：分批等权 (10k+10k)",
        "B_RANDOM_CONC": "B：随机集中 (seed=0代表)",
        "C_RANK_CONC": "C：去弱留强 (排序集中)",
        "D_ELIM_NO_ADD": "D：只去弱 (零追加)",
    }
    for mk in ("A_BATCH_EW", "B_RANDOM_CONC", "C_RANK_CONC", "D_ELIM_NO_ADD"):
        ac = accounts[mk]
        s2 = stress_2x[mk]
        lines.append(
            f"| {mode_names[mk]} | {ac['closed_trades_count']}({_fmt(ac['win_rate_pct'],'%')}) | "
            f"{ac['total_net_pnl']:+,.2f} | {_fmt(ac['cagr_pct'],'%',3,True)} | {_fmt(ac['max_drawdown_pct'],'%')} | "
            f"{_fmt(ac['profit_factor'],'',3)} | {_fmt(ac['calmar'],'',3)} | {ac['total_fees_paid']:,.2f} | "
            f"{ac['total_turnover']/10000.0:,.1f} | {_fmt(ac['avg_exposure_vs_nav_pct'],'%')} / {_fmt(ac['avg_capital_exposure_pct'],'%')} | "
            f"{_fmt(ac['avg_idle_cash_pct'],'%')} | {_fmt(ac['time_in_market_pct'],'%')} | {_fmt(s2['cagr_pct'],'%',3,True)} |"
        )

    lines += [
        "",
        "### 2.2 随机集中 B 组（100 个随机种子）分布与 C 组排序信息检验",
        f"- **B 组 100 种子 CAGR% 分布**：均值 `{_fmt(b_dist['cagr_pct']['mean'],'%',3,True)}`，P5=`{_fmt(b_dist['cagr_pct']['p5'],'%',3,True)}`，P25=`{_fmt(b_dist['cagr_pct']['p25'],'%',3,True)}`，中位(P50)=`{_fmt(b_dist['cagr_pct']['p50'],'%',3,True)}`，P75=`{_fmt(b_dist['cagr_pct']['p75'],'%',3,True)}`，P95=`{_fmt(b_dist['cagr_pct']['p95'],'%',3,True)}`。",
        f"- **B 组 100 种子总净盈亏(元)分布**：均值 `{b_dist['total_net_pnl']['mean']:+,.2f}`，P5=`{b_dist['total_net_pnl']['p5']:+,.2f}`，中位=`{b_dist['total_net_pnl']['p50']:+,.2f}`，P95=`{b_dist['total_net_pnl']['p95']:+,.2f}`。",
        f"- **C 组在 B 组 100 种子中的百分位**：CAGR 位于 **`{b_dist['c_percentile_in_b']['cagr_pct']}%`** 分位，总净盈亏位于 **`{b_dist['c_percentile_in_b']['total_net_pnl']}%`** 分位，Calmar 位于 **`{b_dist['c_percentile_in_b']['calmar']}%`** 分位。",
        "",
        "### 2.3 头部依赖剔除（去 Top1/Top3 股票与年份）及子期/结算敏感性",
        "",
        "| 对照组 | 原始CAGR% | 去Top1股CAGR% | 去Top3股CAGR% | 去Top1年CAGR% | 去Top3年CAGR% | 禁当日卖款复用CAGR%(净利元) | Top1盈利股(净利元) | Top1盈利年(净利元) |",
        "|---|---:|---:|---:|---:|---:|---|---:|---|",
    ]
    for mk in ("A_BATCH_EW", "B_RANDOM_CONC", "C_RANK_CONC", "D_ELIM_NO_ADD"):
        ac = accounts[mk]
        rb = robust_all[mk]
        nr = no_recycle[mk]
        t1s = ac["top_stocks"][0] if ac["top_stocks"] else {"code": "—", "net_pnl": 0.0}
        t1y = ac["top_years"][0] if ac["top_years"] else {"year": "—", "net_pnl": 0.0}
        lines.append(
            f"| {mode_names[mk]} | {_fmt(ac['cagr_pct'],'%',3,True)} | {_fmt(rb['drop_top1_stock']['cagr_pct'],'%',3,True)} | "
            f"{_fmt(rb['drop_top3_stocks']['cagr_pct'],'%',3,True)} | {_fmt(rb['drop_top1_year']['cagr_pct'],'%',3,True)} | "
            f"{_fmt(rb['drop_top3_years']['cagr_pct'],'%',3,True)} | {_fmt(nr['cagr_pct'],'%',3,True)}({nr['total_net_pnl']:+,.2f}) | "
            f"{t1s['code']}({t1s['net_pnl']:+,.0f}) | {t1y['year']}({t1y['net_pnl']:+,.0f}) |"
        )

    lines += [
        "",
        "### 2.4 试仓、淘汰、追加、退出与拒单完整明细统计",
        "",
        "| 对照组 | 账本勾稽差(元) | 入场拒单分布 | 第4日调仓动作分布 | 闭环退出分布 |",
        "|---|---:|---|---|---|",
    ]
    for mk in ("A_BATCH_EW", "B_RANDOM_CONC", "C_RANK_CONC", "D_ELIM_NO_ADD"):
        ac = accounts[mk]
        lines.append(
            f"| {mode_names[mk]} | {ac['reconcile_diff']} | `{ac['rejected_breakdown']}` | `{ac['rebalance_breakdown']}` | `{ac['exit_reason_breakdown']}` |"
        )

    lines += [
        "",
        "---",
        "",
        "## 3. 工程校验、前缀不变性与验收结论",
        f"- **三场景前缀不变性（截止日 `{prefix_res['cutoff_date']}`，{len(prefix_res['sample_stocks'])} 股，覆盖触发/D3排序/D4调仓/A～D逐日净值）**：**{prefix_res['status']}**（`{prefix_res['scenarios']}`）。",
    ]
    if dual_run:
        lines.append(f"- **双目录确定性复跑核验**：**{dual_run['status']}**（`diff_files={dual_run['diff_files']}`）。")
    lines += [
        f"- **最终验收六项闸门**：`{verdict['gates']}` → 总裁定：**{verdict['final_verdict']}**。",
    ]
    return "\n".join(lines) + "\n"
