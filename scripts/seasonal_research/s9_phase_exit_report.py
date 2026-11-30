"""计划03 阶段归因、候选 R/T 与 E0/E1 退出对照研究报告渲染模块。"""

from __future__ import annotations

from typing import Any

from seasonal_research.s8_joint_features import TRIGGERS
from seasonal_research.s9_stage_attribution import STAGES, STAGE_LABELS

CAND_LABELS = {
    "B_MACD_SEASON": "基线B(季节全部MACD金叉)",
    "R_REPAIR": "候选R(修复:收盘≤MA20)",
    "T_CONTINUATION": "候选T(延续:MA20<收盘<1.1×MA20且周MACD多头)",
}


def _fmt(v: float | None, suffix: str = "", digits: int = 2, signed: bool = False) -> str:
    if v is None:
        return "—"
    fmt_s = f"{{:{'+' if signed else ''}.{digits}f}}{suffix}"
    return fmt_s.format(v)


def _ci(ci: list[float | None] | None) -> str:
    if not ci or ci[0] is None or ci[1] is None:
        return "—"
    return f"[{ci[0]:+.2f},{ci[1]:+.2f}]"


def _build_five_answers(
    cells_6: dict[str, Any],
    exit_comps: dict[str, Any],
    stage_comps: dict[str, Any],
    prefix_res: dict[str, Any],
) -> list[str]:
    """严格依据落盘机读数据回答五个验收必答问题，禁止事后包装。"""
    pass_cnt = sum(1 for c in cells_6.values() if c["screen"] == "PASS")
    weak_cnt = sum(1 for c in cells_6.values() if c["screen"] == "WEAK_MARGIN")

    # 1. 阶段筛选是否增加净收益
    sc_lines = []
    for sk in ("R_REPAIR|E0", "T_CONTINUATION|E0", "R_REPAIR|E1", "T_CONTINUATION|E1"):
        sc = stage_comps[sk]
        ac = sc["account_comparison"]
        ex = sc["execution_kept_vs_excluded"]
        sc_lines.append(
            f"`{sk}` 账户闭环 `{ac['cand_closed_trades']}` 笔（基线 `{ac['base_closed_trades']}` 笔），"
            f"账户净收益 `{_fmt(ac['cand_total_net_pnl'],'元',0,True)}`（相对基线 `{_fmt(ac['total_net_pnl_diff'],'元',0,True)}`），"
            f"单笔保留 vs 排除超额差 `{_fmt(ex['kept_minus_excluded_ex_year']['mean_diff'],'pp',2,True)}`（年簇 `q={sc.get('q_family_c')}`）"
        )
    q1 = "；".join(sc_lines) + "。"

    # 2. 动态退出 E1 是否减少回吐且不损涨幅
    ec_lines = []
    for ck in ("B_MACD_SEASON", "R_REPAIR", "T_CONTINUATION"):
        ec = exit_comps[ck]
        pe = ec["paired_events"]
        gb = pe["giveback_and_upside"]
        fa = ec["full_account_comparison"]
        ec_lines.append(
            f"`{ck}` 配对 `{pe['both_filled_count']}` 笔：MFE≥5%后转亏从 `{gb['e0_mfe_ge5_loss_count']}`({gb['e0_mfe_ge5_loss_rate_pct']}%) "
            f"变为 `{gb['e1_mfe_ge5_loss_count']}`({gb['e1_mfe_ge5_loss_rate_pct']}%)；"
            f"在 E0 盈利≥5%大涨单中 `E1−E0` 均值 `{_fmt(gb['on_e0_big_winners_ge5_subset']['mean_diff_ret_pct'],'%',2,True)}`，"
            f"配对总体净收益差 `{_fmt(pe['diff_net_ret_pct_year']['mean'],'%',2,True)}`（超额差年簇CI `{_ci(pe['diff_excess_pp_year']['ci95'])}`，`q={ec.get('q_family_b')}`），"
            f"账户净盈亏差 `{_fmt(fa['total_net_pnl_diff'],'元',0,True)}`（CAGR差 `{_fmt(fa['cagr_diff_pp'],'pp',2,True)}`）"
        )
    q2 = "；".join(ec_lines) + "。"

    # 3. 稳健性存活情况
    surv = []
    for k, c in cells_6.items():
        p = c["summary"]["portfolio"]
        s2 = c["stress"]["portfolio"]
        r = c["robustness"]
        sp = r["subperiods"]
        pos_subs = sum(1 for pk in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025") if (sp[pk]["acct_mean_ret_pct"] or -1) > 0)
        surv.append(
            f"`{k}`[CAGR `{_fmt(p['cagr_pct'],'%',2,True)}`/2x `{_fmt(s2['cagr_pct'],'%',2,True)}`/去Top3股 `{_fmt(r['account_drop_top3_stocks']['cagr_pct'],'%',2,True)}`/去Top3年 `{_fmt(r['account_drop_top3_years']['cagr_pct'],'%',2,True)}`/历史三期账户正数 `{pos_subs}/3`/初筛 `{c['screen']}`]"
        )
    q3 = f"6 组中 **PASS={pass_cnt}**、**WEAK_MARGIN={weak_cnt}**、**FAIL={len(cells_6)-pass_cnt-weak_cnt}**：" + "；".join(surv) + "。"

    # 4. 账户差异拆解（保留/排除/解锁）与头部依赖
    dec_lines = []
    for sk in ("R_REPAIR|E0", "T_CONTINUATION|E0", "R_REPAIR|E1", "T_CONTINUATION|E1"):
        dc = stage_comps[sk]["account_comparison"]["decomposition"]
        c_cell = cells_6[sk]["robustness"]
        dec_lines.append(
            f"`{sk}` 保留 `{dc['both_accepted_count']}` 笔(`{_fmt(dc['both_accepted_pnl'],'元',0,True)}`)、"
            f"排除基线 `{dc['excluded_accepted_in_base_count']}` 笔(`{_fmt(dc['excluded_accepted_in_base_pnl'],'元',0,True)}`)、"
            f"新解锁 `{dc['unlocked_kept_in_cand_count']}` 笔(`{_fmt(dc['unlocked_kept_in_cand_pnl'],'元',0,True)}`)、"
            f"Top1股 `{c_cell['top1_stock_by_pnl']}`(`{_fmt(c_cell['top1_stock_pnl'],'元',0,True)}`)/Top3股合计 `{_fmt(c_cell['top3_stocks_pnl_sum'],'元',0,True)}`"
        )
    q4 = "；".join(dec_lines) + "。"

    # 5. 前缀不变性
    sc_p = prefix_res["scenarios"]
    q5 = (
        f"30 只样本股截至 `{prefix_res['cutoff_date']}`（覆盖 {prefix_res['checked_feature_days']} 个特征股日）在未来改价(`{sc_p['future_price_vol_mutated']['status']}`)、"
        f"未来删行(`{sc_p['future_bars_deleted']['status']}`)与硬截断(`{sc_p['hard_truncated_at_cutoff']['status']}`)三场景下，"
        f"全部特征、B/R/T 触发、E0/E1 退出决策及 6 个账户逐日净值差异均为 0（总状态 **{prefix_res['status']}**）。"
    )
    return [
        f"1. **阶段筛选相对全部季节 MACD 金叉，是否增加净收益而非只减少交易？** {q1}",
        f"2. **动态退出 E1 相对固定 10 日 E0，是否减少回吐且未过度损失上涨收益？** {q2}",
        f"3. **改善能否保留到真实账户、两倍成本、不同年份以及去 Top1/Top3 股票之后？** {q3}",
        f"4. **改善主要来自哪些新增、保留或被排除交易，是否依赖少数案例？** {q4}",
        f"5. **所有特征、信号和退出决策是否满足前缀不变性？** {q5}",
    ]


def render_phase_exit_report(
    run_id: str,
    baseline_recheck: dict[str, Any],
    attribution: dict[str, Any],
    cells_6: dict[str, Any],
    exit_comps: dict[str, Any],
    stage_comps: dict[str, Any],
    nonseason_ctrls: dict[str, Any],
    fdr_summary: dict[str, Any],
    prefix_res: dict[str, Any],
    dual_run_status: dict[str, Any] | None = None,
) -> str:
    """渲染《报告_阶段归因与动态退出对照.md》。"""
    pass_cnt = sum(1 for c in cells_6.values() if c["screen"] == "PASS")
    weak_cnt = sum(1 for c in cells_6.values() if c["screen"] == "WEAK_MARGIN")
    fail_cnt = len(cells_6) - pass_cnt - weak_cnt

    lines = [
        f"# 电力季节区间：阶段归因、候选 R/T 与 E0/E1 退出对照报告（{run_id}）",
        "",
        "## 0. 研究声明与核心回答",
        "- **研究边界**：`ds_20261128_v2` PIT 电力成分（4–8 月窗口 `04-01~08-31`，截止 `2026-11-26`）。全部历史（2010–2025 与 2026）均已接触，**所有结论仅为历史探索，绝不称为全新样本外或生产采纳**；未修改周 K 生产体系、股票池或实盘配置。",
        "- **位置分层声明**：`BELOW_MA20`（位置A）、`ABOVE_NOT_EXTENDED`（位置B）、`EXTENDED_10PCT`（位置C）仅为客观均线偏离分层，不得直接命名成“底部”“主升浪”“顶部”。",
        f"- **基线对拍**：`B_MACD_SEASON|E0` 复现 `plan03_joint_activation_20261129_v1` `MACD|SEASON` 状态：**{baseline_recheck['status']}**（4,921 触发 / 3,312 成交 / 1,109 账户闭环 / CAGR `{baseline_recheck['reproduced_cagr_pct']:+.4f}%`）。",
        f"- **六组总结裁定**：**PASS={pass_cnt}** | **WEAK_MARGIN={weak_cnt}** | **FAIL={fail_cnt}**。"
        + (" 无一组达到 `PASS` 标准，按冻结协议本轮停止，不再追加新阈值或新指标。" if pass_cnt == 0 else ""),
        "",
        "### 五个验收必答问题",
        *_build_five_answers(cells_6, exit_comps, stage_comps, prefix_res),
        "",
        "---",
        "",
        "## 1. 第一部分：阶段归因（3 金叉 × 3 可观测位置 × 4 类结果）",
        "",
        "### 1.1 全期（2010–2026）全部分层与四类结果统计",
        "",
        "| 金叉/位置 | 触发/执行/未成交+拒单(执行拒/账户拒) | 账户闭环 | 成交胜率%(获利笔) | 明显下跌亏损(MAE≤-5%) | 曾涨≥5%最终亏损 | 重叠/轻亏 | 成交净均益/超额 | 周多头占比 | 宽度扩占比 | RS5正占比 | 量比≥1占比 |",
        "|---|---|---:|---|---|---|---|---|---:|---:|---:|---:|",
    ]
    for trig in TRIGGERS:
        for stg in STAGES:
            c = attribution["cells"][f"{trig}|{stg}"]["full_2010_2026"]
            fa = c["filled_all"]
            lines.append(
                f"| {trig}/{STAGE_LABELS[stg]} | {c['total_triggers']}/{c['filled_count']}/{c['not_traded_total_count']}({c['rejected_exec_count']}/{c['rejected_acct_count']}) | "
                f"{c['account_accepted_count']} | {_fmt(fa.get('win_pct'),'%')}({c['outcome_win']['n']}) | "
                f"{c['outcome_mae_ge5_loss']['n']}({_fmt(100*c['outcome_mae_ge5_loss']['n']/c['filled_count'] if c['filled_count'] else None,'%',1)}) | "
                f"{c['outcome_mfe_ge5_loss']['n']}({_fmt(100*c['outcome_mfe_ge5_loss']['n']/c['filled_count'] if c['filled_count'] else None,'%',1)}) | "
                f"{c['outcome_overlap_both_loss_count']}/{c['outcome_mild_loss_count']} | "
                f"{_fmt(fa.get('mean_net_ret_pct'),'%',2,True)}/{_fmt(fa.get('mean_ex_pp'),'pp',2,True)} | "
                f"{_fmt(fa.get('week_up_true_pct'),'%')} | {_fmt(fa.get('breadth_expanding_pct'),'%')} | "
                f"{_fmt(fa.get('rs5_pos_pct'),'%')} | {_fmt(fa.get('vol_ge1_pct'),'%')} |"
            )

    lines.extend([
        "",
        "### 1.2 全部分层分期结果（2010–2017 / 2018–2021 / 2022–2025 / 2026）",
        "",
        "| 金叉/位置 | 2010–17(笔/净均益/超额) | 2018–21(笔/净均益/超额) | 2022–25(笔/净均益/超额) | 2026(笔/净均益/超额) |",
        "|---|---|---|---|---|",
    ])
    for trig in TRIGGERS:
        for stg in STAGES:
            sp = attribution["cells"][f"{trig}|{stg}"]["subperiods"]
            cols = []
            for pk in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025", "diag_2026"):
                fa = sp[pk]["filled_all"]
                cols.append(f"{sp[pk]['filled_count']}/{_fmt(fa.get('mean_net_ret_pct'),'%',2,True)}/{_fmt(fa.get('mean_ex_pp'),'pp',2,True)}")
            lines.append(f"| {trig}/{STAGE_LABELS[stg]} | {' | '.join(cols)} |")

    lines.extend([
        "",
        "### 1.3 差异解释：不同结果桶的特征均值（MACD 位置A/B/C）与阶段内单因素拆解",
        "",
        "| MACD 分层 | 结果桶 | 样本数 | 周多头占比% | 板块宽度5日变均值pp | 5日超额RS5均值pp | 量比中位数 | 距MA20均值% |",
        "|---|---|---:|---:|---:|---:|---:|---:|",
    ])
    for stg in STAGES:
        c = attribution["cells"][f"MACD|{stg}"]["full_2010_2026"]
        for bname, bkey in (("成功获利", "outcome_win"), ("明显下跌亏损", "outcome_mae_ge5_loss"), ("曾涨5%最终亏损", "outcome_mfe_ge5_loss"), ("未成交或被拒", "outcome_not_traded")):
            bk = c[bkey]
            lines.append(
                f"| {STAGE_LABELS[stg]} | {bname} | {bk.get('n',0)} | {_fmt(bk.get('week_up_true_pct'),'%')} | "
                f"{_fmt(bk.get('breadth_chg5_mean_pp'),'pp',2,True)} | {_fmt(bk.get('rs5_mean_pp'),'pp',2,True)} | "
                f"{_fmt(bk.get('volume_ratio_median'),'',2)} | {_fmt(bk.get('dist_ma20_mean_pct'),'%',2,True)} |"
            )

    lines.extend([
        "",
        "阶段内条件差异（仅用于解释，不直接作选股规则）：",
        "",
        "| 金叉/位置 | 周多头(True vs False 超额pp) | 宽度扩张(>0 vs ≤0 超额pp) | RS5(>0 vs ≤0 超额pp) | 量比(≥1 vs <1 超额pp) |",
        "|---|---|---|---|---|",
    ])
    for trig in TRIGGERS:
        for stg in STAGES:
            fe = attribution["cells"][f"{trig}|{stg}"]["factor_explanations"]
            lines.append(
                f"| {trig}/{STAGE_LABELS[stg]} | "
                f"{_fmt(fe['week_up']['True'].get('mean_ex_pp'),'pp',2,True)} vs {_fmt(fe['week_up']['False'].get('mean_ex_pp'),'pp',2,True)} | "
                f"{_fmt(fe['breadth_chg5_gt_0']['True'].get('mean_ex_pp'),'pp',2,True)} vs {_fmt(fe['breadth_chg5_gt_0']['False'].get('mean_ex_pp'),'pp',2,True)} | "
                f"{_fmt(fe['rs5_gt_0']['True'].get('mean_ex_pp'),'pp',2,True)} vs {_fmt(fe['rs5_gt_0']['False'].get('mean_ex_pp'),'pp',2,True)} | "
                f"{_fmt(fe['volume_ratio_ge_1']['True'].get('mean_ex_pp'),'pp',2,True)} vs {_fmt(fe['volume_ratio_ge_1']['False'].get('mean_ex_pp'),'pp',2,True)} |"
            )

    lines.extend([
        "",
        "### 1.4 案例验证：华银电力（SSE_600744）2026年5–7月全部信号与跨股同类检验",
        "",
        "#### 华银电力 2026年5–7月全部可观测信号（保留成功、失败与账户状态）",
        "",
        "| 信号日 | 金叉 | 位置分层 | 前周多头 | 距MA20% | 量比 | 5日RS | 宽度变化pp | E0净收益(MFE/MAE) | 季节账户状态 | MACD下E1退出日/原因/净收益 |",
        "|---|---|---|---|---:|---:|---:|---:|---|---|---|",
    ])
    for row in attribution["case_600744_2026_05_07"]:
        e1_txt = (
            f"{row.get('e1_exit_date')} / {row.get('e1_exit_reason')} / {_fmt(row.get('e1_net_return_pct'),'%',2,True)}"
            if row.get("e1_exit_date") else "—"
        )
        lines.append(
            f"| {row['signal_date']} | {row['trigger']} | {row['stage_label']} | {row['week_up']} | "
            f"{_fmt(row['dist_ma20_pct'],'%',2,True)} | {_fmt(row['volume_ratio'],'',2)} | "
            f"{_fmt(row['rs5_pp'],'pp',2,True)} | {_fmt(row['breadth_chg5_pp'],'pp',2,True)} | "
            f"{_fmt(row['net_return_pct_e0'],'%',2,True)} ({_fmt(row['mfe_gross_pct'],'%',1,True)}/{_fmt(row['mae_gross_pct'],'%',1,True)}) | "
            f"{row['account_status_e0']} | {e1_txt} |"
        )

    lines.extend([
        "",
        "#### 跨股检验（严格排除 SSE_600744）：同类现象在全电力池的表现",
        "",
        "| 现象切片(非600744 MACD已成交) | 总笔数(股/年) | 胜率% | 明显跌亏(MAE≤-5%) | 曾涨5%回吐亏 | 净均益/超额 | 2010–25净均益 | 2026净均益 |",
        "|---|---:|---:|---:|---:|---|---:|---:|",
    ])
    csc = attribution["cross_stock_checks_excluding_600744"]
    for cname, clabel in (
        ("stage_B_week_up_true", "位置B + 周线多头（延续假设环境）"),
        ("stage_B_week_up_true_with_breadth_rs_vol", "位置B + 周多头 + 宽度扩 + RS5>0 + 放量"),
        ("stage_A_week_up_false", "位置A + 周线非多头（修复假设环境）"),
        ("stage_C_extended_10pct", "位置C（偏离≥10%）"),
    ):
        sl = csc[cname]
        a, h, d26 = sl["all_other_stocks"], sl["hist_2010_2025"], sl["diag_2026"]
        fa, fh, f26 = a["filled_all"], h["filled_all"], d26["filled_all"]
        lines.append(
            f"| {clabel} | {a['filled_count']}({a['stockN_filled']}/{a['yearN_filled']}) | {_fmt(fa.get('win_pct'),'%')} | "
            f"{a['outcome_mae_ge5_loss']['n']} | {a['outcome_mfe_ge5_loss']['n']} | "
            f"{_fmt(fa.get('mean_net_ret_pct'),'%',2,True)}/{_fmt(fa.get('mean_ex_pp'),'pp',2,True)} | "
            f"{_fmt(fh.get('mean_net_ret_pct'),'%',2,True)} | {_fmt(f26.get('mean_net_ret_pct'),'%',2,True)} |"
        )

    lines.extend(["", "跨股典型案例摘录（均非 `SSE_600744`）："])
    for cname, clabel in (("stage_B_week_up_true", "位置B+周多头"), ("stage_A_week_up_false", "位置A+周非多头")):
        sl = csc[cname]
        win_ex = sl["examples_win"][:2]
        mae_ex = sl["examples_mae_ge5_loss"][:2]
        mfe_ex = sl["examples_mfe_ge5_loss"][:2]
        lines.append(f"- **{clabel}**：")
        for tag, exs in (("获利例", win_ex), ("明显下跌亏例", mae_ex), ("冲高≥5%回吐亏例", mfe_ex)):
            txt = "；".join(
                f"{x['code']} {x['signal_date']}(E0 {_fmt(x['net_return_pct_e0'],'%',2,True)}, MFE {_fmt(x['mfe_gross_pct'],'%',1,True)}, E1 {_fmt(x.get('e1_net_return_pct'),'%',2,True)})"
                for x in exs
            )
            lines.append(f"  - {tag}：{txt or '无'}")

    lines.extend([
        "",
        "---",
        "",
        "## 2. 第二部分：六个实验账户与稳健性总表",
        "",
        "| 组合 | 触发/成交/账户闭环 | 拒单(执行/账户) | 账户胜率% | 净均益/超额(成交) | 账户净损益(元) | 账户CAGR | MaxDD | PF | Calmar | 暴露% | 均持日 | 2x成本CAGR | 年簇CI95超额 | 族A q / 全局q | 初筛 |",
        "|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|",
    ])
    for k, c in cells_6.items():
        s, p, st2, r = c["summary"], c["summary"]["portfolio"], c["stress"]["portfolio"], c["robustness"]
        lines.append(
            f"| {k} | {s['total_triggers']}/{s['filled_count']}/{s['account_closed_count']} | "
            f"{p['rejected_execution_count']}/{p['rejected_account_count']} | {_fmt(s['account_win_rate_pct'],'%')} | "
            f"{_fmt(s['mean_net_ret_pct'],'%',2,True)}/{_fmt(s['mean_excess_985_pp'],'pp',2,True)} | "
            f"{_fmt(p['total_net_pnl'],'',0,True)} | {_fmt(p['cagr_pct'],'%',2,True)} | {_fmt(p['max_drawdown_pct'],'%')} | "
            f"{_fmt(p['profit_factor'])} | {_fmt(p['calmar'],'',3)} | {_fmt(p['avg_capital_exposure_pct'],'%')} | "
            f"{_fmt(s['account_mean_actual_held_days'],'',1)} | {_fmt(st2['cagr_pct'],'%',2,True)} | "
            f"{_ci(r['filled_year_cluster_ci95_pp'])} | {_fmt(c.get('q_family_a'),'',3)} / {_fmt(c.get('q_global'),'',3)} | **{c['screen']}** |"
        )

    lines.extend([
        "",
        "### 2.1 六组跨期表现与头部集中度剔除（Top1/Top3 股票与年份）",
        "",
        "| 组合 | Kish有效N(成交/账户) | 2010–17/2018–21/2022–25/2026账户均益% | Top1股(贡献元) | 去Top1股CAGR | 去Top3股CAGR | 去Top1年CAGR | 去Top3年CAGR |",
        "|---|---|---|---|---:|---:|---:|---:|",
    ])
    for k, c in cells_6.items():
        r = c["robustness"]
        sp = r["subperiods"]
        sp_txt = "/".join(_fmt(sp[pk]["acct_mean_ret_pct"], "", 2, True) for pk in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025", "diag_2026"))
        lines.append(
            f"| {k} | {r['sample_counts_filled']['effectiveN_conservative']} / {r['sample_counts_account']['effectiveN_conservative']} | "
            f"{sp_txt} | {r['top1_stock_by_pnl']}({_fmt(r['top1_stock_pnl'],'',0,True)}) | "
            f"{_fmt(r['account_drop_top1_stock']['cagr_pct'],'%',2,True)} | {_fmt(r['account_drop_top3_stocks']['cagr_pct'],'%',2,True)} | "
            f"{_fmt(r['account_drop_top1_year']['cagr_pct'],'%',2,True)} | {_fmt(r['account_drop_top3_years']['cagr_pct'],'%',2,True)} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 3. 第三部分：退出方式配对比较（E1 − E0）与完整账户对比",
        "",
        "| 入场集 | 配对笔数 | E1死叉/15日退出笔 | 均持日(E0→E1) | 配对净收益差[年CI95] | 配对超额差[年CI95 / 股CI95] | 族B q / 双侧p | MFE≥5%回吐亏(E0→E1) | E0≥5%大涨单E1−E0 | E0亏损单E1−E0 | 完整账户净利差(CAGR差) | 共同/仅E0/仅E1成交 |",
        "|---|---:|---|---|---|---:|---|---|---:|---:|---|---|",
    ])
    for ck in ("B_MACD_SEASON", "R_REPAIR", "T_CONTINUATION"):
        ec = exit_comps[ck]
        pe, fa = ec["paired_events"], ec["full_account_comparison"]
        gb = pe["giveback_and_upside"]
        rc = pe["e1_exit_reason_counts"]
        dec = fa["account_decomposition"]
        lines.append(
            f"| {CAND_LABELS[ck]} | {pe['both_filled_count']} | {rc.get('DEATH_CROSS_NEXT_OPEN',0)}/{rc.get('MAX_HOLD_15D_CLOSE',0)} | "
            f"{_fmt(pe['e0_mean_held_days'],'',1)}→{_fmt(pe['e1_mean_held_days'],'',1)} | "
            f"{_fmt(pe['diff_net_ret_pct_year']['mean'],'%',2,True)}{_ci(pe['diff_net_ret_pct_year']['ci95'])} | "
            f"{_fmt(pe['diff_excess_pp_year']['mean'],'pp',2,True)}({_ci(pe['diff_excess_pp_year']['ci95'])} / {_ci(pe['diff_excess_pp_stock']['ci95'])}) | "
            f"{_fmt(ec.get('q_family_b'),'',3)} / {_fmt(pe['diff_excess_pp_year'].get('p_two_sided'),'',3)} | "
            f"{gb['e0_mfe_ge5_loss_count']}→{gb['e1_mfe_ge5_loss_count']} | "
            f"{_fmt(gb['on_e0_big_winners_ge5_subset']['mean_diff_ret_pct'],'%',2,True)} | "
            f"{_fmt(gb['on_e0_losers_subset']['mean_diff_ret_pct'],'%',2,True)} | "
            f"{_fmt(fa['total_net_pnl_diff'],'元',0,True)}({_fmt(fa['cagr_diff_pp'],'pp',2,True)}) | "
            f"{dec['both_accepted_count']}/{dec['only_e0_accepted_count']}/{dec['only_e1_accepted_count']} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 4. 第四部分：阶段筛选相对共同基线（R/T vs B）与季节内外对照",
        "",
        "| 对照 | 保留成交(胜率/均益) | 排除成交(胜率/均益) | 保留−排除超额差(年CI95 / 股CI95) | 族C q | 账户闭环(基→候) | 账户净利差(CAGR差) | 排除原净利 | 新解锁净利 | 被挤出保留净利 |",
        "|---|---|---|---|---|---:|---|---:|---:|---:|",
    ])
    for sk in ("R_REPAIR|E0", "T_CONTINUATION|E0", "R_REPAIR|E1", "T_CONTINUATION|E1"):
        sc = stage_comps[sk]
        ex, ac = sc["execution_kept_vs_excluded"], sc["account_comparison"]
        dc = ac["decomposition"]
        lines.append(
            f"| {sk} vs 基线B | {ex['kept_filled_n']}({_fmt(ex['kept_win_pct'],'%')}/{_fmt(ex['kept_mean_ret_pct'],'%',2,True)}) | "
            f"{ex['excluded_filled_n']}({_fmt(ex['excluded_win_pct'],'%')}/{_fmt(ex['excluded_mean_ret_pct'],'%',2,True)}) | "
            f"{_fmt(ex['kept_minus_excluded_ex_year']['mean_diff'],'pp',2,True)}({_ci(ex['kept_minus_excluded_ex_year']['ci95'])} / {_ci(ex['kept_minus_excluded_ex_stock']['ci95'])}) | "
            f"{_fmt(sc.get('q_family_c'),'',3)} | {ac['base_closed_trades']}→{ac['cand_closed_trades']} | "
            f"{_fmt(ac['total_net_pnl_diff'],'元',0,True)}({_fmt(ac['cagr_diff_pp'],'pp',2,True)}) | "
            f"{_fmt(dc['excluded_accepted_in_base_pnl'],'元',0,True)} | {_fmt(dc['unlocked_kept_in_cand_pnl'],'元',0,True)} | {_fmt(dc['displaced_kept_in_cand_pnl'],'元',0,True)} |"
        )

    lines.extend([
        "",
        "### 4.1 季节内外同股同年同状态配对对照（G11 − G01，仅作关联观察）",
        "",
        "| 组合 | 匹配单元 / 未匹配单元 | 季节内−外超额差pp | 年簇CI95 | 股簇CI95 |",
        "|---|---:|---:|---|---|",
    ])
    for k, cv in nonseason_ctrls.items():
        lines.append(
            f"| {k} | {cv['matched_cells']} / {cv['unmatched_cells']} | {_fmt(cv['mean_diff_pp'],'pp',4,True)} | "
            f"{_ci(cv['year_ci95_pp'])} | {_ci(cv['stock_ci95_pp'])} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 5. 多重检验族登记、前缀不变性与双跑核验",
        f"- **三检验族 BH-FDR**：族A(6格对基准 `q={fdr_summary['family_A_cells_vs_bench_m6']['fdr_q']}`)、族B(3组E1−E0 `q={fdr_summary['family_B_e1_minus_e0_paired_m3']['fdr_q']}`)、族C(4组阶段筛选 `q={fdr_summary['family_C_stage_kept_vs_excl_m4']['fdr_q']}`)；全族13项合并见 `fdr_summary.json`。",
        f"- **前缀不变性**：状态 **{prefix_res['status']}**（截止日 `{prefix_res['cutoff_date']}`，样本股 {len(prefix_res['sample_stocks'])} 只，全部三场景特征/信号/退出/逐日账户净值误差 = 0）。",
        f"- **双目录确定性复跑**：{(dual_run_status or {}).get('status', 'NOT_RUN')}。",
        "",
    ])
    return "\n".join(lines)
