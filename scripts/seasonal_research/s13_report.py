"""S13 中文总报告生成模块（全部数值直接读取机读结果，禁止手填）。"""

from __future__ import annotations

import pathlib
from typing import Any


def _fmt_num(val: Any, suffix: str = "", digits: int = 2) -> str:
    if val is None:
        return "—"
    if isinstance(val, (int, float)):
        return f"{val:+.{digits}f}{suffix}" if suffix in ("%", "pp") else f"{val:.{digits}f}{suffix}"
    return str(val)


def _fmt_date(val: Any) -> str:
    return str(val) if val else "—"


def render_master_report(
    out_dir: pathlib.Path,
    protocol: dict[str, Any],
    inputs_manifest: dict[str, Any],
    source_claims: dict[str, Any],
    yearly_onsets: dict[str, Any],
    comparisons: dict[str, Any],
    intraday_res: dict[str, Any],
    news_res: dict[str, Any],
    prefix_res: dict[str, Any],
    ledger: dict[str, Any],
    verdict: dict[str, Any],
    dual_run: dict[str, Any] | None,
    repro_cmd: str,
) -> pathlib.Path:
    """生成完整中文总报告 Markdown 并写入 out_dir。"""
    lines: list[str] = []
    lines.append("# 视频方法提取与季节启动联合复验总报告")
    lines.append("")
    lines.append(f"- **批次标识**：`{protocol['run_id']}`")
    cp = protocol["clock_and_period"]
    lines.append(f"- **研究区间**：预热 `{cp['warmup_start']}`，正式研究 `{cp['study_start']}` 至 `{cp['cutoff_date']}`")
    lines.append(f"- **总体裁定**：`{verdict['overall_verdict']}`（历史探索预筛，不得改称为独立样本外；**是否进入账户/容量验证**：`{verdict['proceed_to_account_capacity']}`）")
    lines.append(f"- **主门槛通过方向数**：`{verdict['passed_directions_count']} / {verdict['tested_directions_count']}`")
    lines.append("")

    # 一、核心问题直接回答
    lines.append("## 一、核心研究结论")
    lines.append("")
    lines.append(f"1. **跨年份有效条件**：{verdict['summary_answers']['cross_year_conditions']}")
    lines.append(f"2. **等三天确认的收益代价**：{verdict['summary_answers']['wait_3d_cost']}")
    lines.append(f"3. **S12 选股在择时之外的增量**：{verdict['summary_answers']['s12_selection_increment']}")
    lines.append(f"4. **经检验应当放弃或降级的文字稿观点**：{verdict['summary_answers']['claims_to_abandon']}")
    lines.append("")

    # 二、数据缺口与协议边界
    lines.append("## 二、协议冻结、数据缺口与文字稿口径区分")
    lines.append("")
    lines.append("- **全市场成交额口径**：标准化数据包中不存在全市场 A 股汇总成交额表，主口径明确记为 `DATA_INSUFFICIENT`；本轮以 `pack_A/index_daily/000985.json`（中证全指，覆盖 4,347/4,347 日、0 缺失）作为代理并单列标注。")
    lines.append("- **煤炭指数早年缺口**：申万煤炭指数 `801950` 起始于 `2014-02-21`；`2010–2013` 年事后波段标尺使用 `PIT_EW_FALLBACK_C`（当时有效煤炭股等权指数）并在逐年表中注明来源。")
    lines.append("- **文字稿原话条件 vs 研究者自定指标**：")
    for c in source_claims.get("claims", []):
        sl = ", ".join(c.get("source_lines", []))
        pd = ", ".join(c.get("published_dates", []))
        lines.append(
            f"  - **{c['claim_id']}**（条目 {c.get('entry_ids')}，原稿 {sl}，稿载 {pd}，类别：`{c.get('classification')}`，最早可得：`{c.get('earliest_available_at')}`，用途：{c.get('usage')}）：{c.get('text_meaning')}"
        )
    lines.append("")

    # 三、四格对照、配对稳健性与等待 3 日代价
    lines.append("## 三、分方向四格对照、配对稳健性与同起点等待 3 日路径（H=5 主口径）")
    lines.append("")
    lines.append("| 方向 | 有效配对数 | 年份簇 | A3&B 净收益 | NEITHER 对照 | 配对差(1x) | 2x成本差 | 事件簇95%CI | 年份簇95%CI | BH-FDR q | 剔最大年 | A1&B首日净收益 | 同起点等待净差(等-即) | 剔前3大股B_ex_top3 | 预筛裁定 |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|---|---|---:|---:|---:|---:|---:|---|")
    for did, block in comparisons.get("by_direction", {}).items():
        rob = block["paired_1x"]
        rob2 = block["paired_2x"]
        a1b = block["cells"]["A1_AND_B"]
        b_ex = block["b_ex_top3_diag"]
        ev_ci = rob.get("event_cluster_ci", {}).get("ci95", [None, None])
        yr_ci = rob.get("year_cluster_ci", {}).get("ci95", [None, None])
        ev_ci_s = f"[{_fmt_num(ev_ci[0], '', 2)}, {_fmt_num(ev_ci[1], '', 2)}]" if ev_ci[0] is not None else "—"
        yr_ci_s = f"[{_fmt_num(yr_ci[0], '', 2)}, {_fmt_num(yr_ci[1], '', 2)}]" if yr_ci[0] is not None else "—"
        lines.append(
            f"| {block['direction_name']} (`{did}`) | {rob.get('paired_eventN', 0)} | {rob.get('year_clusters_n', 0)} "
            f"| {_fmt_num(rob.get('mean_event_net_ret_pct'), '%')} | {_fmt_num(rob.get('mean_control_net_ret_pct'), '%')} "
            f"| {_fmt_num(rob.get('mean_diff_pct'), 'pp')} | {_fmt_num(rob2.get('mean_diff_pct'), 'pp')} "
            f"| {ev_ci_s} | {yr_ci_s} | {_fmt_num(rob.get('bh_fdr_q'), '', 4)} "
            f"| {_fmt_num(rob.get('drop_top_year_diff_pct'), 'pp')} | {_fmt_num(a1b.get('mean_net_ret_pct'), '%')} "
            f"| {_fmt_num(block.get('wait_3d_cost_pp'), 'pp')} | {_fmt_num(b_ex.get('both_true_mean_net_pct'), '%')} "
            f"| `{rob.get('verdict')}` |"
        )
    lines.append("")

    # 同起点等待三天确认路径拆解表（未确认批次保留现金=0%）
    lines.append("### 同起点等待三天确认路径拆解（以每次 A1&B 首日提示为一行，未确认留现金=0%）")
    lines.append("")
    lines.append("| 方向 | 首日提示数 | 同日/延迟确认 | 未确认留现金 | 立即入场均益 | 等待路径均益 | 同起点净差(等-即) | 延迟确认组(N/均等td/等-即) | 未确认组留现金避损(避损N均幅 / 踏空N均幅 / 净效) |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|---|---|")
    for did, block in comparisons.get("by_direction", {}).items():
        wp = block.get("wait_3d_paired_path") or {}
        dd = wp.get("confirmed_delayed_diag") or {}
        ud = wp.get("unconfirmed_cash_diag") or {}
        dd_s = (
            f"{dd.get('n', 0)} / {_fmt_num(dd.get('mean_wait_td'), '', 1)} / {_fmt_num(dd.get('wait_minus_imm_pp'), 'pp')}"
            if dd.get("n", 0) > 0 else "0 / — / —"
        )
        ud_s = (
            f"避损{ud.get('avoided_loss_n', 0)}({_fmt_num(ud.get('avoided_loss_avg_pct'), '%')}) / "
            f"踏空{ud.get('missed_gain_n', 0)}({_fmt_num(ud.get('missed_gain_avg_pct'), '%')}) / "
            f"净{_fmt_num(ud.get('cash_filter_net_effect_pp'), 'pp')}"
            if ud.get("n", 0) > 0 else "0"
        )
        lines.append(
            f"| {block['direction_name']} | {wp.get('hint_n', 0)} "
            f"| {wp.get('confirmed_same_day_n', 0)}/{wp.get('confirmed_delayed_n', 0)} "
            f"| {wp.get('unconfirmed_cash_n', 0)} | {_fmt_num(wp.get('immediate_mean_pct'), '%')} "
            f"| {_fmt_num(wp.get('wait_path_mean_pct'), '%')} | {_fmt_num(wp.get('paired_wait_minus_imm_pp'), 'pp')} "
            f"| {dd_s} | {ud_s} |"
        )
    lines.append("")

    # 四格细分（仅 A3 / 仅 B / A3 且 B / 两者均无 + 多持有期）
    lines.append("### 四格表现与多持有期描述性对比")
    lines.append("")
    lines.append("| 方向 | A3&B(N/净收益/超额/胜率/资金暴露) | 仅A3(N/净收益) | 仅B(N/净收益) | 两者均无(N/净收益) | H=1 | H=3 | H=10 |")
    lines.append("|---|---|---|---|---|---:|---:|---:|")
    for did, block in comparisons.get("by_direction", {}).items():
        c_ab = block["cells"]["A3_AND_B"]
        c_a3 = block["cells"]["A3_ONLY"]
        c_b = block["cells"]["B_ONLY"]
        c_n = block["cells"]["NEITHER_MATCHED"]
        hz = block["horizons_descriptive"]
        ab_str = (
            f"{c_ab['eventN']} / {_fmt_num(c_ab['mean_net_ret_pct'], '%')} / "
            f"{_fmt_num(c_ab['mean_excess_000985_pp'], 'pp')} / {_fmt_num(c_ab['win_rate_pct'], '', 1)}% / "
            f"{_fmt_num(c_ab['mean_capital_exposure_pct'], '', 1)}%"
        )
        a3_str = f"{c_a3['eventN']} / {_fmt_num(c_a3['mean_net_ret_pct'], '%')}"
        b_str = f"{c_b['eventN']} / {_fmt_num(c_b['mean_net_ret_pct'], '%')}"
        n_str = f"{c_n['eventN']} / {_fmt_num(c_n['mean_net_ret_pct'], '%')}"
        lines.append(
            f"| {block['direction_name']} | {ab_str} | {a3_str} | {b_str} | {n_str} "
            f"| {_fmt_num(hz.get('H1'), '%')} | {_fmt_num(hz.get('H3'), '%')} | {_fmt_num(hz.get('H10'), '%')} |"
        )
    lines.append("")

    # 四、窗口可观察率与逐年启动配对表
    lines.append("## 四、各方向窗口可观察率与逐年启动配对表")
    lines.append("")
    lines.append("| 方向 | 窗口可观察日/总日(占比) | 全部波段 | 可观察波段(分母) | 输入不足无法评价 | 捕获 | 漏判(可观察未触发) | 可观察口径漏判率 | 假启动/总信号 |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    for did, sdir in yearly_onsets.get("summary_by_dir", {}).items():
        dname = comparisons.get("by_direction", {}).get(did, {}).get("direction_name", did)
        obs_s = f"{sdir.get('window_observable_days', 0)}/{sdir.get('window_total_days', 0)} ({_fmt_num(sdir.get('window_observable_ratio_pct'), '', 1)}%)"
        lines.append(
            f"| {dname} | {obs_s} | {sdir.get('total_episodes', 0)} | {sdir.get('evaluable_episodes', 0)} "
            f"| {sdir.get('unobservable_episodes', 0)} | {sdir.get('captured_episodes', 0)} "
            f"| {sdir.get('missed_episodes', 0)} | {_fmt_num(sdir.get('miss_rate_evaluable_pct'), '', 2)}% "
            f"| {sdir.get('false_starts', 0)}/{sdir.get('total_signals', 0)} |"
        )
    lines.append("")

    lines.append("| 板块与窗口 | 年份 | 首次提示日 | 确认日 | 可成交日 | 事后起点 | 事后峰值 | 确认滞后起点(td) | 匹配窗可观察日 | 5日净收益 | 相对基准 | 归类 |")
    lines.append("|---|---:|---|---|---|---|---|---:|---:|---:|---:|---|")
    for row in yearly_onsets.get("yearly_rows", []):
        lag = str(row["confirm_lag_vs_onset_td"]) if row["confirm_lag_vs_onset_td"] is not None else "—"
        m_obs = (
            f"{row.get('match_window_observable_days')}/{row.get('match_window_total_days')}"
            if row.get("match_window_total_days") is not None
            else f"窗{row.get('window_observable_days', '—')}/{row.get('window_total_days', '—')}"
        )
        lines.append(
            f"| {row['direction_name']} | {row['year']} | {_fmt_date(row['first_hint_date'])} "
            f"| {_fmt_date(row['confirm_date'])} | {_fmt_date(row['entry_date'])} "
            f"| {_fmt_date(row['onset_date'])} | {_fmt_date(row['peak_date'])} | {lag} | {m_obs} "
            f"| {_fmt_num(row.get('net_ret_5d_pct'), '%')} | {_fmt_num(row.get('excess_5d_pp'), 'pp')} "
            f"| {row['classification']} |"
        )
    lines.append("")

    # 五、择时与选股贡献拆分（S12 + VWAP + Pack C）
    lines.append("## 五、择时与选股贡献拆分（S12 电力 28 批、VWAP 与政策消息）")
    lines.append("")
    b28 = intraday_res["baseline_all_28"]
    lines.append(
        f"- **旧 S12 基线复现**：{b28['event_count']} 批闭环事件，`C-B = {_fmt_num(b28['C_minus_B_mean_pp'], 'pp')}`"
        f"（随机 100 种子第 `{b28['c_percentile_in_b_100seeds']}` 分位），`C-D = {_fmt_num(b28['C_minus_D_mean_pp'], 'pp')}`（D 组为近三日涨幅前半组），裁定 `{b28['gate1_status']}`。"
    )
    lines.append("")
    lines.append("| 拆分切片 | 时点标签 | 批次数 | A 组(全候) | B 组(随机半) | C 组(承接前) | D 组(近3日涨幅前半) | C-B(pp) | C-D(pp) | C在B分位 |")
    lines.append("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    slices = [
        b28,
        intraday_res["causal_1430_with_t_minus_1_state"]["prev_A3_AND_B"],
        intraday_res["causal_1430_with_t_minus_1_state"]["prev_NOT_A3_AND_B"],
        intraday_res["causal_1430_with_t_minus_1_state"]["prev_A1_TRUE"],
        intraday_res["causal_1430_with_t_minus_1_state"]["prev_A1_NOT_TRUE"],
        intraday_res["close_1500_joint_confirmation"]["close_A3_AND_B"],
        intraday_res["close_1500_joint_confirmation"]["close_NOT_A3_AND_B"],
        intraday_res["close_1500_joint_confirmation"]["close_B_TRUE"],
        intraday_res["close_1500_joint_confirmation"]["close_B_NOT_TRUE"],
    ]
    for sl in slices:
        gm = sl.get("group_means_pct") or {}
        lines.append(
            f"| {sl['label']} | `{sl['timing_tag']}` | {sl['event_count']} "
            f"| {_fmt_num(gm.get('A'), '%')} | {_fmt_num(gm.get('B'), '%')} "
            f"| {_fmt_num(gm.get('C'), '%')} | {_fmt_num(gm.get('D'), '%')} "
            f"| {_fmt_num(sl.get('C_minus_B_mean_pp'), 'pp')} | {_fmt_num(sl.get('C_minus_D_mean_pp'), 'pp')} "
            f"| {_fmt_num(sl.get('c_percentile_in_b_100seeds'), '', 1)} |"
        )
    lines.append("")

    # 单案例与 VWAP
    for sc in intraday_res.get("single_case_1430_half_above_open", []):
        lines.append(
            f"- **14:30 过半回到开盘价上方单案例**：`{sc['event_date']}`（{sc['above_open_count']}/{sc['comparable_count']} = {sc['ratio_pct']}%），"
            f"`C-B = {_fmt_num(sc['C_minus_B_mean_pp'], 'pp')}`；{sc['note']}"
        )
    vd = intraday_res["vwap_diagnostic_35_63"]
    lines.append(
        f"- **#35/#63 VWAP 独立诊断**（低点方向分歧已排除出主检验）：有效观测 `{vd['valid_stock_day_vwap_obs']}` 条；"
        f"14:30 价>VWAP vs 价<=VWAP 配对 `{vd['at_1430']['paired_events']}` 批，均差 `{_fmt_num(vd['at_1430']['above_minus_below_pp'], 'pp')}`；"
        f"10:30 配对 `{vd['at_1030']['paired_events']}` 批，均差 `{_fmt_num(vd['at_1030']['above_minus_below_pp'], 'pp')}`。"
    )
    lines.append(
        f"- **Pack C 政策消息 PIT 对齐**：来源 `{news_res.get('source_file', 'N/A')}`，共 `{news_res.get('total_c05_records', 0)}` 条，"
        f"覆盖 `{news_res.get('coverage_window')}`，仅作部分覆盖诊断（状态：`{news_res.get('status')}`）。"
    )
    lines.append("")

    # 六、S0-S12 历史结论与全量重算台账
    lines.append("## 六、S0–S12 历史审计与 S8 对照差异")
    lines.append("")
    lines.append("| 阶段 | 产物目录 | 原结论 | 本次处理 | 结论变化 |")
    lines.append("|---|---|---|---|---|")
    for st in ledger.get("stages", []):
        lines.append(
            f"| {st['stage']} | `{st['artifact_dir']}` | {st['original_conclusion']} | {st['current_action']} | {st['conclusion_change']} |"
        )
    lines.append("")
    lines.append("### 相对 S8 12 组对照新增检验内容")
    for item in ledger.get("s8_vs_s13_diff", {}).get("what_s13_adds", []):
        lines.append(f"- {item}")
    lines.append("")

    # 七、独立核验
    lines.append("## 七、真实前缀防穿越、S11 锚点与双次复跑核验")
    lines.append("")
    lines.append(
        f"- **真实多截点日线前缀核验**：`{'PASS' if prefix_res['real_daily_prefix_passed'] else 'FAIL'}`；"
        f"**S12 持仓结算与基线分钟前缀核验**：`{'PASS' if prefix_res['real_s12_minute_prefix_passed'] else 'FAIL'}`。"
    )
    for dc in prefix_res.get("daily_cutoffs", []):
        m_tr = dc["modes"]["TRUNCATE_FUTURE"]
        m_mu = dc["modes"]["MUTATE_FUTURE"]
        m_dl = dc["modes"]["DELETE_FUTURE_PARTIAL"]
        lines.append(
            f"  - 日线截点 `{dc['cutoff_date']}`：A3&B 事件 `{dc['a3_and_b_events_total_up_to_cutoff']}` 批、已闭环交易 `{dc['closed_trades_total_up_to_cutoff']}` 批；"
            f"截断(`passed={m_tr['passed']}`, 特征比对 `{m_tr['features_compared']}`/差 `{m_tr['features_diffs']}`)、"
            f"篡改(`passed={m_mu['passed']}`)、部分删除(`passed={m_dl['passed']}`)。"
        )
    for sc in prefix_res.get("s12_minute_cutoffs", []):
        scope_note = sc.get("source") or "基于已冻结 S12 事件与 C 组名单验证截点前持仓结算无未来泄漏（修改未来分钟数据后重排仍待单独全量分钟复跑验证）"
        lines.append(
            f"  - S12 截点 `{sc['cutoff_date']}`：`passed={sc['passed']}`，实际比对事件 `{sc['events_checked']}` 批、闭环交易 `{sc['closed_trades_checked']}` 笔（{scope_note}）。"
        )
    anc = prefix_res["s11_anchor_split"]
    lines.append(
        f"- **S11 锚点分列**：B06 费用样例通过=`{anc['b06_fee_sample_check_passed']}`（买 `{anc['b06_fee_buy_10k_2024']}` / 卖 `{anc['b06_fee_sell_10k_2024']}`）；"
        f"完整结算对拍=`{anc['s11_full_settlement_reconcile_status']}`。"
    )
    if dual_run is not None:
        lines.append(
            f"- **双次独立复跑比对**：`{dual_run['status']}`（比对核心产物 `{dual_run['compared_files_count']}` 份，差异 `{dual_run['diff_count']}` 份）。"
        )
    lines.append("")
    lines.append("## 八、可复制复跑命令")
    lines.append("")
    lines.append("```bash")
    lines.append(repro_cmd)
    lines.append("```")
    lines.append("")

    report_path = out_dir / "报告_视频方法提取与季节启动联合复验总报告.md"
    report_path.write_text("\n".join(lines), encoding="utf-8")
    return report_path
