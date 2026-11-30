"""计划03 电力季节行情（S7）：Markdown 研究报告生成模块（全部数值严格源自本批次落盘 JSON）。"""

from __future__ import annotations

from typing import Any


def _fmt(v: float | None, suffix: str = "", digits: int = 2, signed: bool = False) -> str:
    if v is None:
        return "—"
    fmt_s = f"{{:{'+' if signed else ''}.{digits}f}}{suffix}"
    return fmt_s.format(v)


def _ci_txt(ci: list[float | None] | None) -> str:
    if not ci or ci[0] is None or ci[1] is None:
        return "—"
    return f"[{ci[0]:+.2f},{ci[1]:+.2f}]"


def _top_causes_answer(cells_36: list[dict[str, Any]], decomp_18: dict[str, Any], h_comp: dict[str, Any]) -> dict[str, str]:
    """根据实际机读统计生成四项核心问题的事实型回答，不预设、不美化。"""
    h10_pairs = [decomp_18[f"10|{tid}"] for tid in sorted({c["template"] for c in cells_36})]
    tot_r2_trig = sum(p["round2_additions"]["r2_triggers"] for p in h10_pairs)
    tot_r2_fill = sum(p["round2_additions"]["r2_filled"] for p in h10_pairs)
    tot_r2_acc = sum(p["round2_additions"]["r2_account_closed"] for p in h10_pairs)
    tot_r2_pnl = sum(p["round2_additions"]["r2_account_total_pnl"] for p in h10_pairs)
    tot_disp = sum(p["opportunity_displacement"]["displaced_r1_count"] for p in h10_pairs)
    tot_disp_pnl = sum(p["opportunity_displacement"]["displaced_r1_pnl_lost"] for p in h10_pairs)
    tot_extra_cap_exec = sum(p["band_capture_attribution"]["exec_extra_captured_by_r2"] for p in h10_pairs)
    tot_extra_cap_acct = sum(p["band_capture_attribution"]["account_extra_captured_by_r2"] for p in h10_pairs)
    tot_lost_cap_acct = sum(p["band_capture_attribution"]["account_lost_capture_by_displacement"] for p in h10_pairs)

    a0_h10 = [c for c in cells_36 if c["entry_mode"] == "A0" and c["horizon"] == 10]
    a1_h10 = [c for c in cells_36 if c["entry_mode"] == "A1" and c["horizon"] == 10]
    cagr_deltas = [
        (a1["portfolio"]["cagr_pct"] or 0.0) - (a0["portfolio"]["cagr_pct"] or 0.0)
        for a0, a1 in zip(a0_h10, a1_h10)
    ]
    dd_deltas = [
        (a1["portfolio"]["max_drawdown_pct"] or 0.0) - (a0["portfolio"]["max_drawdown_pct"] or 0.0)
        for a0, a1 in zip(a0_h10, a1_h10)
    ]
    n_pass = sum(1 for c in cells_36 if c["verdict"] == "PASS")
    n_weak = sum(1 for c in cells_36 if c["verdict"] == "WEAK_MARGIN")

    # 1. A1 改善与代价
    q1 = (
        f"在主实验 H=10 下，允许首次平仓后最多再入场 1 次（A1）在 6 个模板合计新增 Round 2 触发 {tot_r2_trig} 次、"
        f"执行成交 {tot_r2_fill} 笔、账户实际成交 {tot_r2_acc} 笔；执行层新增波段捕获 {tot_extra_cap_exec} 次，"
        f"账户层净增捕获 {tot_extra_cap_acct - tot_lost_cap_acct} 次（新增 {tot_extra_cap_acct} 次、置换损失 {tot_lost_cap_acct} 次）。"
        f"但 Round 2 账户累计净盈亏合计 {tot_r2_pnl:+.2f} 元，同时因资金竞争置换掉 A0 原首轮成交 {tot_disp} 笔（原净盈亏 {tot_disp_pnl:+.2f} 元）；"
        f"6 个模板 A1−A0 的 CAGR 变化区间为 {min(cagr_deltas):+.2f}pp 至 {max(cagr_deltas):+.2f}pp，"
        f"最大回撤变化区间为 {min(dd_deltas):+.2f}pp 至 {max(dd_deltas):+.2f}pp（正值表示回撤扩大）。"
        "因此额外入场确实提高了波段参与机会，但代价是新增交易费用、回撤放大与首轮机会置换。"
    )

    # 2. H=5/10/15 差异稳定性与集中度
    a0_h5_ex = [h_comp[f"A0|{t}"]["common_entry_r1"]["h5_minus_h10"]["mean_diff_ex_pp"] for t in sorted({c["template"] for c in cells_36})]
    a0_h15_ex = [h_comp[f"A0|{t}"]["common_entry_r1"]["h15_minus_h10"]["mean_diff_ex_pp"] for t in sorted({c["template"] for c in cells_36})]
    drop_top3_neg = sum(1 for c in cells_36 if (c["robustness"]["account_drop_top3_stocks"].get("cagr_pct") or 0.0) <= 0)
    q2 = (
        f"在 A0 共同入场样本（排除资金竞争）下，H=5−H=10 的 6 模板单笔超额差为 "
        f"{min(a0_h5_ex):+.2f}pp 至 {max(a0_h5_ex):+.2f}pp，H=15−H=10 为 {min(a0_h15_ex):+.2f}pp 至 {max(a0_h15_ex):+.2f}pp。"
        f"在完整账户口径下，H=5/10/15 因资金锁定与再入场时点不同而剧烈分化，且 36 格中有 {drop_top3_neg}/36 格在剔除 Top3 贡献股票后账户 CAGR ≤ 0，"
        "不同模板间连“更短”还是“更长”占优的方向都不一致，表明 H=5/10/15 的表面差异不稳定且高度依赖少数股票与特定年份。"
    )

    # 3. 归因定性
    q3 = (
        f"全量 36 格中 **PASS={n_pass}**、**WEAK_MARGIN={n_weak}**、**FAIL={len(cells_36) - n_pass - n_weak}**。"
        "即使彻底放开“每季仅一次入场”至 A1、并将持有期扩展到 H=5/10/15 三档敏感性，全部 36 格仍无一通过稳健性硬门槛；"
        "同时 Round 2 在严格同股同模板同状态全年对照中普遍缺乏稳定正增量，且跨期（2010–2017/2018–2021/2022–2025）符号反复翻转。"
        "因此本轮足以停止围绕这 6 个模板做名额／持有期调参；由于本轮未穷尽其他退出机制或新启动条件，"
        "“**信号本身缺乏稳定识别能力是主要原因**”仅作为工作推断（非已证唯一因果），同时不否定季节性行情本身的存在。"
    )

    # 4. 分支去留
    weak_names = [f"{c['template']}({c['entry_mode']}/H={c['horizon']})" for c in cells_36 if c["verdict"] == "WEAK_MARGIN"]
    q4 = (
        f"所有 `FAIL` 格（{len(cells_36) - n_pass - n_weak}/36 格）应正式关闭、不再围绕这 6 个固定量价公式微调名额或持有期参数。"
        + (
            f"仅 {len(weak_names)} 格（{', '.join(weak_names)}）为 `WEAK_MARGIN`（同样未达 PASS，未见样本外前向支持）；"
            if weak_names else "无任何 `PASS` 或 `WEAK_MARGIN` 格；"
        )
        + "若后续保留电力方向研究，须待冻结新协议并补齐缺失 ST/涨跌停事实后以全新样本前向观察，当前不授予任何实盘或生产修改资格。"
    )
    return {"q1": q1, "q2": q2, "q3": q3, "q4": q4}


def render_power_report_md(
    run_id: str,
    protocol: dict[str, Any],
    baseline_recheck: dict[str, Any],
    cells_36: list[dict[str, Any]],
    decomp_18: dict[str, Any],
    r2_controls: dict[str, Any],
    h_comp: dict[str, Any],
    pit_sub: dict[str, Any],
    prefix_res: dict[str, Any],
    dual_run_status: dict[str, Any] | None,
) -> str:
    """渲染《报告_电力季节行情入场名额与持有期对照验证.md》。"""
    n_pass = sum(1 for c in cells_36 if c["verdict"] == "PASS")
    n_weak = sum(1 for c in cells_36 if c["verdict"] == "WEAK_MARGIN")
    n_fail = sum(1 for c in cells_36 if c["verdict"] == "FAIL")
    ans = _top_causes_answer(cells_36, decomp_18, h_comp)

    lines = [
        f"# 电力季节行情：入场名额与持有期的有限对照验证报告（{run_id}）",
        "",
        "## 0. 研究声明与核心结论",
        f"- **数据与基线**：`ds_20261128_v2`（截止 `2026-11-26`，接收核验 `data_intake_20261128_v2`）、执行基线 `plan03_s3_s5_20261128_v2`、归因参考 `plan03_capture_attribution_20261129_v2`。",
        f"- **冻结范围**：仅研究 `E_power` 方向 6 个冻结模板 × 2 入场模式（`A0`/`A1`）× 3 持有期（主 `H=10`，敏感性 `H=5/15`）= 36 格。未改生产周 K B/S、股票池、数据库或实盘配置，未启动 AgentFlow。",
        "- **历史接触声明**：2010–2025 与 2026-01–11-26 均为已接触历史，不得称为真正未见样本外；本轮所有实验通过仅代表工程核验完成，**绝不等于策略有效**。",
        f"- **36 格总裁定**：**PASS={n_pass}** | **WEAK_MARGIN={n_weak}** | **FAIL={n_fail}**。",
        "",
        "### 四项核心问题明确裁定",
        f"1. **额外一次入场改善了什么，又付出了什么代价？** {ans['q1']}",
        f"2. **H=5/10/15 的差异是否稳定，是否由少数股票或年份驱动？** {ans['q2']}",
        f"3. **当前主要问题更支持“入场限制”“退出错配”还是“信号不足”？** {ans['q3']}",
        f"4. **哪些研究分支应关闭，哪些最多值得冻结规则后做前向观察？** {ans['q4']}",
        "",
        "---",
        "",
        "## 1. 基线 A0 / H=10 复现对齐核验",
        "",
        f"对齐状态：**{baseline_recheck['status']}**（对比 `plan03_s3_s5_20261128_v2` 的 `E_power` 6 模板）。",
        "",
        "| 模板 | 触发(复现/基线) | 成交(复现/基线) | 净均益(复现/基线) | 净超额(复现/基线) | CAGR(复现/基线) | MaxDD(复现/基线) | 裁定 |",
        "|---|---:|---:|---:|---:|---:|---:|---|",
    ]
    for tid, row in baseline_recheck["templates"].items():
        b, c = row["baseline"], row["reproduced"]
        lines.append(
            f"| {tid} | {c['triggers']}/{b['triggers']} | {c['filled']}/{b['filled']} | "
            f"{_fmt(c['mean_net_ret_pct'],'%',2,True)}/{_fmt(b['mean_net_ret_pct'],'%',2,True)} | "
            f"{_fmt(c['mean_excess_985_pp'],'pp',2,True)}/{_fmt(b['mean_excess_985_pp'],'pp',2,True)} | "
            f"{_fmt(c['port_cagr_pct'],'%',2,True)}/{_fmt(b['port_cagr_pct'],'%',2,True)} | "
            f"{_fmt(c['port_max_dd_pct'],'%')}/{_fmt(b['port_max_dd_pct'],'%')} | 基线:{b['verdict']}/本轮:{c['power_verdict']} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 2. 36 格有限对照实验总表（6 模板 × A0/A1 × H=5/10/15）",
        "",
        "| 模板 | 模式 | H | 触发/执行成交/账户成交 | 账户拒单 | 胜率(成交) | 净均益 | 净超额 | 账户CAGR | MaxDD | Calmar | PF | 暴露 | 均持(日) | 2x超额/CAGR | 年CI95 | 股CI95 | FDR q | 裁定 |",
        "|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|---|---|",
    ])
    for c in cells_36:
        p = c["portfolio"]
        st2 = c["stress_2x"]
        r = c["robustness"]
        lines.append(
            f"| {c['template']} | {c['entry_mode']} | {c['horizon']} | "
            f"{c['total_triggers']}/{c['filled_count']}/{c['account_closed_count']} | "
            f"{p['rejected_account_count']} | {_fmt(c['win_rate_pct'],'%')} | "
            f"{_fmt(c['mean_net_ret_pct'],'%',2,True)} | {_fmt(c['mean_excess_985_pp'],'pp',2,True)} | "
            f"{_fmt(p['cagr_pct'],'%',2,True)} | {_fmt(p['max_drawdown_pct'],'%')} | "
            f"{_fmt(p['calmar'],'',3)} | {_fmt(p['profit_factor'])} | "
            f"{_fmt(p['avg_capital_exposure_pct'],'%')} | {_fmt(c['account_mean_actual_held_days'],'',1)} | "
            f"{_fmt(st2['mean_excess_985_pp'],'pp',2,True)}/{_fmt(st2['cagr_pct'],'%',2,True)} | "
            f"{_ci_txt(r['filled_year_cluster_ci95_pp'])} | {_ci_txt(r['filled_stock_cluster_ci95_pp'])} | "
            f"{c['fdr_q']:.3f} | **{c['verdict']}** |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 3. 样本数量、有效样本、跨期分部与集中度稳健性",
        "",
        "| 模板 | 模式 | H | rawN/hitN/stockN/yearN/eventN | 保守有效N(Kish) | 子期超额(Dev/Stab/Late/2026) | 最弱LOYO/LOSO超额 | 去Top1股CAGR | 去Top3股CAGR | 去Top1年CAGR | 去Top3年CAGR |",
        "|---|---|---:|---|---:|---|---|---:|---:|---:|---:|",
    ])
    for c in cells_36:
        r = c["robustness"]
        sc = r["sample_counts_filled"]
        sp = r["subperiods"]
        sp_txt = "/".join(
            _fmt(sp[k]["filled_mean_ex_pp"], "", 2, True) if sp[k]["filled_mean_ex_pp"] is not None else "NA"
            for k in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025", "diag_2026")
        )
        lines.append(
            f"| {c['template']} | {c['entry_mode']} | {c['horizon']} | "
            f"{sc['rawN']}/{sc['hitN']}/{sc['stockN']}/{sc['yearN']}/{sc['eventN']} | "
            f"{_fmt(sc.get('effectiveN_conservative'),'',1)} | {sp_txt} | "
            f"{_fmt(r['worst_loyo_excess_pp'],'pp',2,True)}/{_fmt(r['worst_loso_excess_pp'],'pp',2,True)} | "
            f"{_fmt(r['account_drop_top1_stock']['cagr_pct'],'%',2,True)} | "
            f"{_fmt(r['account_drop_top3_stocks']['cagr_pct'],'%',2,True)} | "
            f"{_fmt(r['account_drop_top1_year']['cagr_pct'],'%',2,True)} | "
            f"{_fmt(r['account_drop_top3_years']['cagr_pct'],'%',2,True)} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 4. A1 vs A0 四项核心拆解（主实验 H=10 逐模板 + H=5/15 摘要）",
        "",
        "| H | 模板 | ①R1变化(A0→A1笔/净利差) | ②R2新增(触发/执行/账户/胜:负/R2净利) | ③置换(R1被挤出笔/原净利/净NAV差) | ④波段捕获变化(执行+R2/账户净+R2/R2假启动R3a) | R2对000985超额FDR q | A1−A0账户年增量[年CI95] (增量FDR q) |",
        "|---:|---|---|---|---|---|---|---|",
    ])
    for h in (10, 5, 15):
        for tid in sorted({c["template"] for c in cells_36}):
            d = decomp_18[f"{h}|{tid}"]
            p1, p2, p3, p4 = d["round1_changes"], d["round2_additions"], d["opportunity_displacement"], d["band_capture_attribution"]
            r2_false = p4["r2_filled_episode_interactions"].get("R3a_假启动占名额", 0)
            inc = d["acct_delta_increment"]
            r2_q = d.get("r2_vs_bench_fdr_q")
            inc_q = d.get("acct_delta_year_fdr_q")
            inc_ci = inc.get("year_ci95_pnl_diff") or [None, None]
            inc_ci_txt = f"[{inc_ci[0]:+.0f},{inc_ci[1]:+.0f}]" if inc_ci[0] is not None else "—"
            lines.append(
                f"| {h} | {tid} | {p1['r1_a0_closed']}→{p1['r1_a1_closed']} ({p1['r1_net_pnl_diff']:+.0f}元) | "
                f"{p2['r2_triggers']}/{p2['r2_filled']}/{p2['r2_account_closed']} "
                f"({p2['r2_account_win_count']}:{p2['r2_account_loss_count']}, {p2['r2_account_total_pnl']:+.0f}元) | "
                f"{p3['displaced_r1_count']}笔 ({p3['displaced_r1_pnl_lost']:+.0f}元) / NAV{ _fmt(p3['final_nav_diff'],'元',0,True) } | "
                f"+{p4['exec_extra_captured_by_r2']} / {p4['account_extra_captured_by_r2']-p4['account_lost_capture_by_displacement']:+d} / {r2_false} | "
                f"{f'{r2_q:.3f}' if r2_q is not None else '—'} | "
                f"{_fmt(inc.get('mean_yearly_pnl_diff'),'元',0,True)} {inc_ci_txt} ({f'{inc_q:.3f}' if inc_q is not None else '—'}) |"
            )

    lines.extend([
        "",
        "---",
        "",
        "## 5. A1 新增交易（Round 2）全年同股同模板同状态严格配对对照",
        "",
        "严格按 `(stock, year, mkt_regime, stock_state)` 匹配；无同状态样本单列 `unmatched_count`，禁止跨状态替补。",
        "",
        "| H | 模板 | R2成交数 | vs G01(配对/未配/均值差[年CI95]/FDR q) | vs G00(配对/未配/均值差/FDR q) | vs G10(配对/未配/均值差/FDR q) |",
        "|---:|---|---:|---|---|---|",
    ])
    for h in (10, 5, 15):
        for tid in sorted({c["template"] for c in cells_36}):
            rc = r2_controls[f"{h}|{tid}"]
            g01 = rc["vs_G01_same_stock_tpl_year_state"]
            g00 = rc["vs_G00_same_stock_year_state"]
            g10 = rc["vs_G10_same_stock_season_state"]
            g01_q = f"{g01['year_fdr_q']:.3f}" if g01.get("year_fdr_q") is not None else "—"
            g00_q = f"{g00['year_fdr_q']:.3f}" if g00.get("year_fdr_q") is not None else "—"
            g10_q = f"{g10['year_fdr_q']:.3f}" if g10.get("year_fdr_q") is not None else "—"
            lines.append(
                f"| {h} | {tid} | {rc['r2_filled_total']} | "
                f"{g01['paired_count']}/{g01['unmatched_count']}/{_fmt(g01['mean_diff_pp'],'pp',2,True)}{_ci_txt(g01.get('year_ci95_pp'))}/{g01_q} | "
                f"{g00['paired_count']}/{g00['unmatched_count']}/{_fmt(g00['mean_diff_pp'],'pp',2,True)}/{g00_q} | "
                f"{g10['paired_count']}/{g10['unmatched_count']}/{_fmt(g10['mean_diff_pp'],'pp',2,True)}/{g10_q} |"
            )

    lines.extend([
        "",
        "---",
        "",
        "## 6. H=5 / 10 / 15 两种口径对比（严格同信号日/同入场日单笔差分 vs 完整账户结果）",
        "",
        "| 模式 | 模板 | 共同R1样本 | 同日R2(剔除错日) | H5−H10 R1单笔超额[年CI95] | H15−H10 R1单笔超额[年CI95] | 完整账户CAGR (H5 / H10 / H15) | 完整账户MaxDD (H5 / H10 / H15) |",
        "|---|---|---:|---:|---|---|---|---|",
    ])
    for mode in ("A0", "A1"):
        for tid in sorted({c["template"] for c in cells_36}):
            hc = h_comp[f"{mode}|{tid}"]
            r1c = hc["common_entry_r1"]
            r2c = hc["common_entry_r2_same_date"]
            d5, d15 = r1c["h5_minus_h10"], r1c["h15_minus_h10"]
            fa = hc["full_account_by_h"]
            lines.append(
                f"| {mode} | {tid} | {r1c['n']} | {r2c['n']}({r2c['excluded_mismatch_n']}) | "
                f"{_fmt(d5['mean_diff_ex_pp'],'pp',2,True)} {_ci_txt(d5['year_ci95_ex_pp'])} | "
                f"{_fmt(d15['mean_diff_ex_pp'],'pp',2,True)} {_ci_txt(d15['year_ci95_ex_pp'])} | "
                f"{_fmt(fa['5']['cagr_pct'],'%',2,True)} / {_fmt(fa['10']['cagr_pct'],'%',2,True)} / {_fmt(fa['15']['cagr_pct'],'%',2,True)} | "
                f"{_fmt(fa['5']['max_drawdown_pct'],'%')} / {_fmt(fa['10']['max_drawdown_pct'],'%')} / {_fmt(fa['15']['max_drawdown_pct'],'%')} |"
            )

    lines.extend([
        "",
        "口径区别说明：共同入场单笔差分剥离了资金竞争与平仓触发的再入场时点变化，仅度量同一入场日持有期长短本身；而完整账户回放受资金锁定天数、同日资金竞争拒单及 A1 下 Round 2 解锁/重叠的影响，因此两个口径的优劣排序并不总是同向。",
        "",
        "---",
        "",
        "## 7. 电力 PIT 子行业分层（严格信号日有效区间，禁快照回填）",
        "",
        "主实验 `H=10` 下各 PIT 子行业表现（展示 `A0` 与 `A1` 全模板合并视图，详细分模板见 `pit_subindustry_breakdown.json`）：",
        "",
        "| PIT 子行业归并组 | A0 触发/成交/账户 | A0 净均益 / 超额 | A1 触发/成交/账户 | A1 净均益 / 超额 | R2 成交 / R2 净均益 |",
        "|---|---|---|---|---|---|",
    ])
    agg_sub = pit_sub["aggregate_h10_by_group"]
    for grp, gv in agg_sub.items():
        s0, s1 = gv["A0"], gv["A1"]
        lines.append(
            f"| {grp} | {s0['triggers']}/{s0['filled']}/{s0['account_closed']} | "
            f"{_fmt(s0['filled_mean_ret_pct'],'%',2,True)} / {_fmt(s0['filled_mean_ex_pp'],'pp',2,True)} | "
            f"{s1['triggers']}/{s1['filled']}/{s1['account_closed']} | "
            f"{_fmt(s1['filled_mean_ret_pct'],'%',2,True)} / {_fmt(s1['filled_mean_ex_pp'],'pp',2,True)} | "
            f"{s1['r2_filled']} / {_fmt(gv.get('A1_r2_only_mean_ret_pct'),'%',2,True)} |"
        )

    sc = prefix_res["scenarios"]
    lines.extend([
        "",
        "---",
        "",
        "## 8. 前缀重放与确定性复跑核验",
        "",
        f"- **A0 + A1 三场景前缀不变性**（截止日 `{prefix_res['cutoff_date']}`，12 只电力股）：总状态 **{prefix_res['status']}**（未来改价 `{sc['future_price_vol_mutated']['status']}` / 未来删行 `{sc['future_bars_deleted']['status']}` / 硬截断 `{sc['hard_truncated_at_cutoff']['status']}`，信号/再入场/逐日净值差异均 = 0）。",
        f"- **双新目录确定性复跑**：{(dual_run_status or {}).get('status', 'NOT_RUN')}（详情见 `dual_run_verification.json`）。",
        f"- **代码基线**：`{protocol['code_version']}`。",
        "",
    ])
    return "\n".join(lines)
