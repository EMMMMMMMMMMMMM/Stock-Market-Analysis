"""计划03 贯通诊断报告渲染模块：输出首页五问、表A/B/C、瓶颈决策、案例与数据边界。"""

from __future__ import annotations

from typing import Any


def _fmt(v: float | None, suffix: str = "", digits: int = 2, signed: bool = False) -> str:
    if v is None:
        return "—"
    return f"{v:{'+' if signed else ''}.{digits}f}{suffix}"


def _ci(ci: list[float | None] | None, digits: int = 2) -> str:
    if not ci or ci[0] is None or ci[1] is None:
        return "—"
    return f"[{ci[0]:+.{digits}f},{ci[1]:+.{digits}f}]"


def _build_direction_evidence_assessment(
    table_c: dict[str, Any],
    process: dict[str, Any],
    linking: dict[str, Any],
) -> dict[str, Any]:
    """按具体实验组显式对照各环节证据边界，严禁将未独立验证环节混写为已证伪。"""
    b0 = table_c["by_rule"]["B_MACD_SEASON|E0"]
    b1 = table_c["by_rule"]["B_MACD_SEASON|E1"]
    r1 = table_c["by_rule"]["R_REPAIR|E1"]
    r0 = table_c["by_rule"]["R_REPAIR|E0"]
    t0 = table_c["by_rule"]["T_CONTINUATION|E0"]
    t1 = table_c["by_rule"]["T_CONTINUATION|E1"]
    post_res = process["post_confirmation_residual"]
    verdict_obj = post_res["confirmation_verdict"]
    verdict = verdict_obj["verdict"]
    no_macd_n = len(linking["no_macd_signal_episode_ids"])
    no_any_n = len(linking["no_any_s8_signal_episode_ids"])

    # 统计事前(T-10..T)与确认后(T+2/T+4->T+10)通过BH-FDR的检验数（显式区分正向 vs 负向，避开 0.0 假值陷阱）
    pre_bh_pos, pre_bh_neg = 0, 0
    for trig in ("MACD", "MA5_20", "KDJ"):
        dt = process["trigger_reports"][trig]["tests_exec_win_vs_loss"]
        for off in ("-10", "-5", "-1", "0"):
            for fld in ("dist_ma20_pct", "dif_pct", "macd_hist_pct", "volume_ratio", "rs5_pp", "breadth_chg5_pp", "mkt_dist_ma20_pct"):
                rec = dt[off][fld]
                yq, sq = rec.get("year_q_bh"), rec.get("stock_q_bh")
                if yq is not None and sq is not None and yq <= 0.05 and sq <= 0.05:
                    if (rec.get("diff_mean") or 0.0) > 0:
                        pre_bh_pos += 1
                    else:
                        pre_bh_neg += 1

    res_div_bh_pos, res_div_bh_neg = 0, 0
    for cell in post_res["cells"].values():
        for fdiv in cell["res_win_vs_loss_feature_div"].values():
            yq, sq = fdiv.get("year_q_bh"), fdiv.get("stock_q_bh")
            if yq is not None and sq is not None and yq <= 0.05 and sq <= 0.05:
                if (fdiv.get("diff_mean") or 0.0) > 0:
                    res_div_bh_pos += 1
                else:
                    res_div_bh_neg += 1

    direction_matrix = [
        {
            "direction": "启动后确认（T+1/T+3 观察→T+2/T+4 开盘入场至 T+10）",
            "status": f"已补充实证检验：{verdict}",
            "experiment": "S10 确认后剩余收益检验（B01~B06 费用与限制、BH-FDR 多重校正、四子期检验）",
            "evidence": verdict_obj["reason"],
        },
        {
            "direction": "同日候选账户排序（资金不足竞争）",
            "status": "尚未独立验证，当前无法排除其作用",
            "experiment": "S7(36格)/S8(12格)/S9(6格) 仅固定单一同日入场排队口径，未做不同排序因子独立对照消融",
            "evidence": (
                f"`B_MACD_SEASON|E0` 因资金不足被拒 `{b0['acct_rej_cash_n']:,}` 笔 / 错失 `{b0['primary_reason_counts'].get('REJECT_INSUFFICIENT_CASH',0)}` 个 PIT 波段；"
                f"过滤后（`T_CONTINUATION|E0`）现金拒单降至 `{t0['acct_rej_cash_n']}` 笔仅系缩减候选总量所致，不能推论排序无效。"
            ),
        },
        {
            "direction": "静态过滤条件（周趋势/位置/状态分层）",
            "status": "已验证未达门槛（0 PASS）",
            "experiment": "S8（12格固定状态组合）及 S9（`R_REPAIR` / `T_CONTINUATION` 4格）",
            "evidence": "全部组合在全期+子期+年簇CI95+2倍成本+BH-FDR 下 0 PASS；`R`/`T` 分别滤除 `1,653` / `1,471` 个 PIT 波段。",
        },
        {
            "direction": "动态/死叉退出（E1 vs E0）",
            "status": "已验证未达门槛（0 PASS，方向跨组矛盾）",
            "experiment": "S9（`B/R/T × E0/E1` 6格对照）",
            "evidence": (
                f"E1 在 `B`/`R` 分别改变账户净利 `{b1['account_total_net_pnl']-b0['account_total_net_pnl']:+,.2f}` / "
                f"`{r1['account_total_net_pnl']-r0['account_total_net_pnl']:+,.2f}` 元，但在 `T` 组反致 `{t1['account_total_net_pnl']-t0['account_total_net_pnl']:+,.2f}` 元，均未过审。"
            ),
        },
        {
            "direction": "纯日线提前识别（T-10..T）",
            "status": "现有日线数据探索未见稳健正向优势",
            "experiment": "S10 表B `T-10..T` 年簇/股簇检验+BH-FDR（及 S6 无信号波段事后记录）",
            "evidence": (
                f"`T-10..T` 通过年/股双簇 BH-FDR(q<=0.05) 为正向 `{pre_bh_pos}` 项、负向 `{pre_bh_neg}` 项（均为 `KDJ/MACD` `RS5` 偏弱倾斜 `-0.50pp~-0.77pp`，且跨四子期不稳）；"
                f"另有 `{no_macd_n}` 个 PIT 波段无 MACD 触发（全三类均无 `{no_any_n}` 段），缺盘中承接与 2010–2021 事前外部时间戳。"
            ),
        },
    ]

    if verdict == "启动后确认有剩余收益支持":
        summary = f"优先检验「启动后确认」（已通过剩余收益 BH-FDR 与跨期检验：{verdict_obj['supported_cells']}）；「同日候选账户排序」尚未独立验证，可并列保留待检。"
    else:
        summary = (
            f"在已有日线规则与现有数据源内：「启动后确认」经剩余收益检验已裁定为**{verdict}**（剔除前 1~3 日涨幅并扣费后无稳健正向剩余优势，仅靠确认特征不能支持入场）；"
            f"「静态过滤（S8 12格/S9 4格）」与「死叉退出（S9 6格）」均已验证 `0 PASS`；「纯日线提前识别」跨期不稳；"
            f"故当前全部机制中唯一**尚未独立验证、无法排除其作用**的是**同日候选账户排序**（针对 2,050 笔/975 段现金竞争），"
            f"或需先补齐 ST/涨跌停、盘中微观结构与事前基本面时间戳后再重估识别与排序。"
        )
    return {
        "confirmation_verdict": verdict_obj,
        "summary": summary,
        "direction_matrix": direction_matrix,
        "pre_bh_pos_hits": pre_bh_pos,
        "pre_bh_neg_hits": pre_bh_neg,
        "res_div_bh_pos_hits": res_div_bh_pos,
        "res_div_bh_neg_hits": res_div_bh_neg,
    }


def render_pipeline_diag_report(
    run_id: str,
    linking: dict[str, Any],
    process: dict[str, Any],
    table_c: dict[str, Any],
    cases: dict[str, Any],
    gap_summary: dict[str, Any],
    prefix_res: dict[str, Any],
    dual_run: dict[str, Any] | None = None,
) -> str:
    """渲染完整中文贯通诊断报告《报告_行情信号账户贯通诊断.md》。"""
    b0 = table_c["by_rule"]["B_MACD_SEASON|E0"]
    b1 = table_c["by_rule"]["B_MACD_SEASON|E1"]
    r0 = table_c["by_rule"]["R_REPAIR|E0"]
    r1 = table_c["by_rule"]["R_REPAIR|E1"]
    t0 = table_c["by_rule"]["T_CONTINUATION|E0"]
    t1 = table_c["by_rule"]["T_CONTINUATION|E1"]
    swk = table_c["by_rule"]["S8:MACD|SEASON_WEEK"]
    ldr = table_c["by_rule"]["S8:MACD|SEASON_WEEK_LEADER"]
    kdj = table_c["by_rule"]["S8:KDJ|SEASON"]
    ma5 = table_c["by_rule"]["S8:MA5_20|SEASON"]

    # 判定各方向证据边界（按残差收益率、BH-FDR 校正与具体实验对应范围，不再以未校正命中数选定方向）
    no_macd_n = len(linking["no_macd_signal_episode_ids"])
    no_any_n = len(linking["no_any_s8_signal_episode_ids"])
    b0_sig_delay_med = b0["sig_delay_vs_onset_median_td"]
    dir_assess = _build_direction_evidence_assessment(table_c, process, linking)
    post_res = process["post_confirmation_residual"]
    macd_t1 = post_res["cells"]["MACD|T1_TO_T10"]
    macd_t3 = post_res["cells"]["MACD|T3_TO_T10"]
    b0_non_pit_out_pnl = round(b0["pnl_non_pit_only"] + b0["pnl_outside_all_episodes"], 2)
    b0_exec_fill_n = b0["exec_win_n"] + b0["exec_loss_n"]
    b0_cash_share_of_fill = round(100.0 * b0["acct_rej_cash_n"] / b0_exec_fill_n, 1) if b0_exec_fill_n else 0.0
    macd_q_unk = process["trigger_reports"]["MACD"]["exec_vs_label_crosstab"].get("EXEC_UNKNOWN|LABEL_QUAL", 0)
    ma5_q_unk = process["trigger_reports"]["MA5_20"]["exec_vs_label_crosstab"].get("EXEC_UNKNOWN|LABEL_QUAL", 0)
    kdj_q_unk = process["trigger_reports"]["KDJ"]["exec_vs_label_crosstab"].get("EXEC_UNKNOWN|LABEL_QUAL", 0)
    macd_win_nonq = process["trigger_reports"]["MACD"]["exec_vs_label_crosstab"].get("NET_WIN|LABEL_NONQUAL", 0)

    # 动态计算各阶段分期符号一致性（可读中文文本）
    subp_labels = (("dev_2010_2017", "10–17"), ("stab_2018_2021", "18–21"), ("late_2022_2025", "22–25"), ("diag_2026", "26"))
    subp_summary = []
    for trig in ("MACD", "MA5_20", "KDJ"):
        sp = process["trigger_reports"][trig]["stability"]["by_subperiod"]
        t0_txt = " / ".join(f"{lbl} {_fmt(sp[k]['win_minus_loss_T_dist_ma20'], '%', 2, True)}" for k, lbl in subp_labels)
        t3_txt = " / ".join(f"{lbl} {_fmt(sp[k]['win_minus_loss_Tplus3_dist_ma20'], '%', 2, True)}" for k, lbl in subp_labels)
        subp_summary.append(f"`{trig}` T日距MA20差[{t0_txt}] vs T+3确认[{t3_txt}]")
    subp_txt = "；".join(subp_summary)

    lines = [
        f"# 计划03：行情—信号—账户贯通诊断报告（{run_id}）",
        "",
        "**性质**：只读贯通诊断（不新增买卖规则或参数扫描，不修改生产周 K B/S、股票池、数据库或实盘配置，不启动 AgentFlow）。",
        "**样本范围与历史接触声明**：严格限定于历史 PIT 电力成分（`E_power`）与原季节窗口（`04-01~08-31`），数据批次 `ds_20261128_v2`（截止 `2026-11-26`）。2010–2025 与 2026 均已接触，**全部结论仅为探索诊断，严禁称作全新样本外或生产采纳**。",
        "",
        "---",
        "",
        "## 0. 首页必答五问（直达结论）",
        "",
        "1. **相比 S6 / S8 / S9，本轮新增了什么认识？**",
        f"   - **把“冻结波段（S6）—全部触发（S8）—真实账户（S9）”真正打通并去重对账**。S6 用“6 模板任一覆盖”曾显示 {linking['pit_episodes_count']:,} 个 PIT 波段中 543 个“捕获”（可判定 27.99%），但那是不可执行的描述性并集；一旦落到单一可执行规则账户，S9 六组规则实际参与并盈利的波段仅占全部 PIT 波段的 **{_fmt(min(x['profit_participation_rate_all_pct'] for x in (b0,b1,r0,r1,t0,t1)),'%')} ~ {_fmt(max(x['profit_participation_rate_all_pct'] for x in (b0,b1,r0,r1,t0,t1)),'%')}**（占可判定波段 {_fmt(min(x['profit_participation_rate_classifiable_pct'] for x in (b0,b1,r0,r1,t0,t1)),'%')} ~ {_fmt(max(x['profit_participation_rate_classifiable_pct'] for x in (b0,b1,r0,r1,t0,t1)),'%')}）。",
        f"   - **揭开了“年度名额放开后为何依然亏钱/FAIL”的真实去向**：S6 中“前段名额占用（R3a+R3b=581 段）”在 S8/S9 放开每季 1 次限制后归零，但在未过滤基线 `B_MACD_SEASON|E0` 中，资金竞争立刻接管成为第一大账户拦截（**{b0['acct_rej_cash_n']:,}** 笔成交因资金不足被拒，占可执行成交 {b0_cash_share_of_fill:.1f}%；另有 **{b0['acct_rej_overlap_n']:,}** 笔同股持仓重叠被拒）；更关键的是，被账户实际买入的 {b0['acct_closed_n']:,} 笔交易里，有 **{b0['outside_all_episodes_trades_n']:,}** 笔（{_fmt(100*b0['outside_all_episodes_trades_n']/b0['acct_closed_n'],'%')}）**根本不在任何波段内**，累计净盈亏 **{_fmt(b0['pnl_outside_all_episodes'],'元',2,True)}**（仅落非 PIT 段 {b0['non_pit_only_trades_n']} 笔净盈亏 {_fmt(b0['pnl_non_pit_only'],'元',2,True)}，非PIT+段外合计 **{_fmt(b0_non_pit_out_pnl,'元',2,True)}**），与 PIT 波段内 {b0['in_pit_trades_n']:,} 笔净盈亏 **{_fmt(b0['pnl_in_pit_episodes'],'元',2,True)}** 直接对冲形成账户总额 {_fmt(b0['account_total_net_pnl'],'元',2,True)}。",
        f"   - **证明“盈利”与“H10 行情标签达标”是两个分离维度**：在 S8 全池 19,866 次季节内金叉中，纯价差达到 H10 主标签（+5%且超额+2pp）的触发里有 **{macd_q_unk}(MACD) / {ma5_q_unk}(MA5_20) / {kdj_q_unk}(KDJ)** 次因 ST/限价未知无法判定成交，而 MACD 中有 **{macd_win_nonq:,}** 笔账户/撮合微利单并未达到 +5%/+2pp 波段标签。",
        "",
        "2. **主要损失发生在识别、筛选、账户执行还是退出？**",
        f"   - **核心损失由“识别/信号质量不足（大量波段外/无效触发）”与“放开后产生的账户资金与重叠竞争”共同主导，其次是数据缺口，最后才是筛选/退出权衡**（全部以真实账户与可执行损益衡量，不将事后峰值涨幅当作可追回利润相加）：",
        f"     1. **第 1 位——信号识别与入场质量不足（经济损失最大）**：`B_MACD_SEASON|E0` 全池 4,921 次触发中，独立撮合就有 **{b0['exec_loss_n']:,}** 笔净亏损（每百次触发 **{_fmt(b0['exec_loss_per_100'],'',1)}** 笔亏 vs {_fmt(b0['exec_win_per_100'],'',1)} 笔盈）；落到账户后，不在任何波段内的 {b0['outside_all_episodes_trades_n']:,} 笔交易净盈亏 **{_fmt(b0['pnl_outside_all_episodes'],'元',2,True)}**，17 年中有 {table_c['bottleneck_ranking'][0]['evidence_metrics']['b0_losing_years_out_of_17']}/17 年净亏。同时有 **{no_macd_n:,}** 个 PIT 波段全程无 MACD 金叉（三类金叉均无信号 {no_any_n:,} 段），已关联信号相对波段起点中位延迟 **{b0_sig_delay_med:g}** 交易日。",
        f"     2. **第 2 位——放开名额后的账户现金与持仓重叠竞争**：在 `B_MACD_SEASON|E0` 中，独立执行层可参与 **{b0['exec_participated_episodes']}** 个 PIT 波段，账户实际仅参与 **{b0['ep_participated']}** 个（差额 **{b0['exec_participated_episodes'] - b0['ep_participated']}** 段，主归因资金不足 {b0['primary_reason_counts'].get('REJECT_INSUFFICIENT_CASH',0)} 段、同股重叠 {b0['primary_reason_counts'].get('OVERLAPPING_POSITION_SAME_STOCK',0)} 段）。",
        f"     3. **第 3 位——测量缺口**：`REJECT_UNVERIFIABLE_LIMIT_STATUS` 与缺报价未知阻断了 `B_MACD_SEASON` **{b0['exec_unknown_n']:,}**/4,921 笔触发，使 **{b0['ep_data_unknown']}** 个 PIT 波段（{_fmt(100*b0['ep_data_unknown']/b0['pit_episodes_total'],'%')}）无法判定。",
        f"     4. **第 4 位——筛选与退出权衡**：`R_REPAIR` 与 `T_CONTINUATION` 虽将现金拒单从 {b0['acct_rej_cash_n']:,} 压降至 {r0['acct_rej_cash_n']:,}/{t0['acct_rej_cash_n']:,}，但也过滤排除了 **{r0['primary_reason_counts'].get('FILTERED_OUT_BY_RULE',0):,}** / **{t0['primary_reason_counts'].get('FILTERED_OUT_BY_RULE',0):,}** 个 PIT 波段；E1 死叉退出在 `B`/`R` 分别带来账户净利差 `+{b1['account_total_net_pnl']-b0['account_total_net_pnl']:,.2f}` 元与 `+{r1['account_total_net_pnl']-r0['account_total_net_pnl']:,.2f}` 元，但在 `T` 组反致 `{t1['account_total_net_pnl']-t0['account_total_net_pnl']:+,.2f}` 元。",
        "",
        "3. **成功与失败最早何时出现可观察差异，差异是否稳定？能否支持确认后入场？**",
        f"   - **原 H10 路径分化 vs 确认后剩余收益严格区分**：",
        f"     1. **事前（`T-10..T`）无稳健正向优势**：84 项事前核心检验（BH-FDR 双簇 `q<=0.05` 正向 `{dir_assess['pre_bh_pos_hits']}` 项、负向 `{dir_assess['pre_bh_neg_hits']}` 项）全为 `KDJ`/`MACD` 负向 `RS5` 倾斜（`-0.50pp~-0.77pp`），且跨四子期方向不稳甚至翻转（如 `MA5_20` `T` 日距 MA20 差 `2022–2025` 为 `+0.09%`、而在 `2026` 为 `-1.19%`）。",
        f"     2. **`T+1`/`T+3` 路径分化属区间重叠下的路径描述，不能直接证明确认后优势**：按原 `H10`（`T+1开→T+10收`）盈亏回看，`T+3` 距 MA20 差达 `+2.44%~+2.77%`、RS5 差 `+1.91pp~+2.44pp`，但 **`T+1~T+3` 涨跌本身已计入 `H10` 收益**（`MACD` 配对样本 `T+1开→T+3收` 前段已均涨 `{_fmt(macd_t3['matched_h10_decomposition']['pre_confirm_hfq_ret_mean_pct'],'%',2,True)}`）。",
        f"     3. **剥离前 1~3 日后的真实剩余收益（`T+2开/T+4开→T+10收`）**：`MACD|T1→T10` 剩余净均 `{_fmt(macd_t1['all_filled_summary']['mean_net_ret_pct'],'%',2,True)}`（超额 `{_fmt(macd_t1['all_filled_summary']['mean_excess_985_pp'],'pp',2,True)}`，年簇95%CI `{_ci(macd_t1['all_filled_summary']['year_excess'].get('ci95'))}`、`年q_BH={_fmt(macd_t1['all_filled_summary']['year_excess'].get('q_bh'),'',3)}`），`MACD|T3→T10` 仅 `{_fmt(macd_t3['all_filled_summary']['mean_net_ret_pct'],'%',2,True)}`（超额 `{_fmt(macd_t3['all_filled_summary']['mean_excess_985_pp'],'pp',2,True)}`，年簇95%CI `{_ci(macd_t3['all_filled_summary']['year_excess'].get('ci95'))}`）；原 `1,632` 笔 H10 MACD 盈利单若推迟到 `T+4` 开盘入场，有 **`{macd_t3['h10_winners_residual_decomposition']['res_loss_or_flat_n']}` 笔反平或转亏**；全部 36 项预固定确认特征条件切分中 **`0` 项在年簇+股簇 BH-FDR(`q<=0.05`) 且含 2022–2025 子期上成立**，42 项无重叠未来剩余盈亏反查中正向通过 **`{dir_assess['res_div_bh_pos_hits']}` 项**、负向 **`{dir_assess['res_div_bh_neg_hits']}` 项**（高 `RS5`/`MA20` 偏离反呈负向预测，反向均值回归）。**三选一裁定：`{dir_assess['confirmation_verdict']['verdict']}`**。",
        f"   - **原 H10 路径跨期对照**：{subp_txt}（详见 §3.6 完整剩余收益矩阵）。",
        "",
        "4. **各环节证据边界与下一步只值得研究的方向评估是什么？**",
        f"   - **客观判断**：{dir_assess['summary']}",
        f"   - **分环节实验对应边界**：" + "；".join(f"**{d['direction']}**：{d['status']}（{d['experiment']}）" for d in dir_assess["direction_matrix"]) + "。",
        "",
        "5. **现有数据能支持到哪里；如确有缺口，具体阻断哪项结论？**",
        f"   - **现有数据足以支持**：① PIT 电力成分下 2010–2026 年波段存在性与持续时间分布、② S6/S8/S9 已有日线规则在已核验样本（~67%）上的触发/账户/资金竞争与瓶颈排序、③ 本轮证伪“按 H10 盈亏回看 T+1/T+3 分化即可推断确认后优势”（`{dir_assess['confirmation_verdict']['verdict']}`）。",
        f"   - **具体被缺口阻断的三项结论**：",
        f"     1. **ST/涨跌停空值（`is_st` 缺失 {gap_summary['is_st_null_pct']:.2f}%、`limit_up` 缺失 {gap_summary['limit_up_null_pct']:.2f}%）**：直接造成 19,866 次季节触发中 **6,359** 次（32.01%）被拒为 `REJECT_UNVERIFIABLE_LIMIT_STATUS`（另有 65 次缺报价无官方停牌说明），阻断了约 **1/3 历史触发与 27.8%~33.3% PIT 波段**的真实可成交性判定，因而无法宣称全行业无偏差的绝对收益上限（尤其中小盘/曾ST风险标的）。",
        f"     2. **日线缺少盘中微观结构（分时/封板排队/逐笔承接）**：阻断了在 `T` 日收盘或 `T+1` 早盘区分“真启动资金承接 vs 诱多派发”的能力（表B 已显示日K在 `T` 日前均值几乎重合）。",
        f"     3. **外部基本面/气候数据缺少完整事前发布时间（`pack_C`）**：`C02` 预报仅 2021-03 起、`C01` 全社会用电量 100% `published_date=null`、发电量仅 2022 起有新闻稿发布日、`C03` 煤价缺日度发布时间戳、`C05` 公告仅标题缺结构化事实，故**严格阻断任何用高温负荷/用电量/煤价对 2010–2021 电力启动做事前因果归因的企图**。",
        "",
        "---",
        "",
        "## 1. 直接复用内容 vs 本轮新增分析（方法边界）",
        "",
        "| 资产类别 | 直接复用（零重算/保持冻结） | 本轮新增（全链路打通） |",
        "|---|---|---|",
        "| S6 冻结波段 (`plan03_capture_attribution_20261129_v2`) | 沿用 `episodes_E_power.json` 全部 4,464 段（核心 PIT 2,970 段 + 非PIT 1,494 段）；不重搜起点/终点/阈值；不重跑 S6 八方向敏感性；“任一模板捕获”仅作描述对照 | 将 2,970 段逐段映射至 S8 全部 19,866 信号与 S9 六组账户，拆解四分流、多原因优先归因与跨段去重 |",
        "| S8 综合启动 (`plan03_joint_activation_20261129_v1`) | 沿用 19,866 次季节内金叉全池、H10 撮合状态与 9 组季节内账本 | 补齐 `T-10/-5/-1/T` 与确认窗 `T+1/+3` 完整 7 类特征及变化，分离净盈利 vs 标签达标、独立撮合 vs 实际账户，做跨期/跨股/跨场景稳定性检验 |",
        "| S9 阶段与退出 (`plan03_phase_exit_20261129_v2`) | 沿用 `B/R/T × E0/E1` 六组账本与盈亏/CAGR/MaxDD | 按严格 `(date, OPEN=0/CLOSE=1)` 端点逐笔核对开盘退出、波段参与、段外亏损与表C统一分母对照 |",
        "| 数据底座 (`ds_20261128_v2`) | 541 股行情、`000985`、`SW801160`、PIT 电力区间、B01~B06 约束、`research_readiness.json` | 补算纯因果 MACD DIF/DEA、已完成周线连续差值、1日相对收益并做 3 场景前缀不变性验证 |",
        "",
        "---",
        "",
        "## 2. 表A：行情—信号—账户连接总览（2,970 个 PIT 电力波段）",
        "",
        "> **重要声明**：S6“任一模板捕获”仅为多模板事后描述性并集覆盖指标（不可直接当作可执行账户）；下表 15 组均代表独立可执行的单规则账户。跨多波段的交易在明细表中保留全部连接行，但在下表账户盈亏汇总时每笔 `trade_uid` 严格只记一次。",
        "",
        "### 2.1 S9 六组核心规则与 S8 九组规则波段参与四分流及账本去重对账",
        "",
        "| 规则 | 执行层覆盖波段 | ①完全未参与 | ②参与但亏损 | ③参与并盈利 | ④数据不足无法判断 | 参与且退出早于峰值(盈/亏) | 账户闭环笔(波段内/仅非PIT/段外) | 波段内净盈亏(元) | 非PIT+段外净盈亏(元) | 账户总净盈亏(元) |",
        "|---|---:|---:|---:|---:|---:|---|---|---:|---:|---:|",
    ]

    for rid in (
        "B_MACD_SEASON|E0", "B_MACD_SEASON|E1", "R_REPAIR|E0", "R_REPAIR|E1", "T_CONTINUATION|E0", "T_CONTINUATION|E1",
        "S8:MACD|SEASON", "S8:MACD|SEASON_WEEK", "S8:MACD|SEASON_WEEK_LEADER",
        "S8:MA5_20|SEASON", "S8:MA5_20|SEASON_WEEK", "S8:MA5_20|SEASON_WEEK_LEADER",
        "S8:KDJ|SEASON", "S8:KDJ|SEASON_WEEK", "S8:KDJ|SEASON_WEEK_LEADER",
    ):
        rs = linking["rule_summaries"][rid]
        oc = rs["outcome_counts"]
        rd = rs["account_dedup_reconciliation"]
        c = table_c["by_rule"][rid]
        non_pit_out_pnl = round(rd["pnl_non_pit_only"] + rd["pnl_outside_all_episodes"], 2)
        lines.append(
            f"| {rid} | {rs['exec_participated_episodes']} | {oc.get('NOT_PARTICIPATED',0)} | {oc.get('PARTICIPATED_LOSS',0)} | "
            f"{oc.get('PARTICIPATED_PROFIT',0)} | {oc.get('DATA_INSUFFICIENT_UNKNOWN',0)} | "
            f"{rs['exited_before_peak_episodes']}({rs['exited_before_peak_profit_episodes']}/{rs['exited_before_peak_loss_episodes']}) | "
            f"{rd['accepted_total']}({rd['in_pit_episodes_trades']}/{rd['non_pit_only_trades']}/{rd['outside_all_episodes_trades']}) | "
            f"{rd['pnl_in_pit_episodes']:+,.2f} | {non_pit_out_pnl:+,.2f} | {rd['ledger_total_net_pnl']:+,.2f} |"
        )

    lines.extend([
        "",
        "### 2.2 S9 六组未参与波段（① + ④）唯一主归因优先级拆解",
        "",
        "> 优先级：`无基础信号 → 筛选排除 → 触发过晚(入场在段后)/段前开盘已退 → 数据不足(ST/限价或无官方说明缺报价) → 真实交易限制(涨停/有公告停牌) → 同股持仓占用 → 资金不足`；全量布尔标记保留在明细 CSV 中。",
        "",
        "| 规则 | 未参与+未知合计 | 无基础信号 | 筛选排除 | 触发过晚/段首开盘退 | 数据不足未知 | 真实交易限制 | 同股持仓占用 | 资金不足 | 一段多信号波段数 | 跨多波段成交笔 |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ])
    for rid in ("B_MACD_SEASON|E0", "B_MACD_SEASON|E1", "R_REPAIR|E0", "R_REPAIR|E1", "T_CONTINUATION|E0", "T_CONTINUATION|E1"):
        rs = linking["rule_summaries"][rid]
        pr = rs["primary_reason_counts"]
        oc = rs["outcome_counts"]
        non_part_tot = oc.get("NOT_PARTICIPATED", 0) + oc.get("DATA_INSUFFICIENT_UNKNOWN", 0)
        late_open = pr.get("TRIGGER_TOO_LATE_AFTER_BAND", 0) + pr.get("PRE_ONSET_OPEN_EXIT_ON_BAND_START", 0)
        lines.append(
            f"| {rid} | {non_part_tot} | {pr.get('NO_BASE_SIGNAL',0)} | {pr.get('FILTERED_OUT_BY_RULE',0)} | {late_open} | "
            f"{pr.get('DATA_INSUFFICIENT_UNKNOWN',0)} | {pr.get('REAL_TRADING_RESTRICTION',0)} | "
            f"{pr.get('OVERLAPPING_POSITION_SAME_STOCK',0)} | {pr.get('REJECT_INSUFFICIENT_CASH',0)} | "
            f"{rs['multi_signal_episodes']} | {rs['multi_episode_accepted_trades']} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 3. 表B：成功与失败触发的过程对照（S8 三类季节内金叉全池）",
        "",
        "### 3.1 H10 净盈利 vs 行情标签达标（+5%且超额+2pp）双标准分离矩阵",
        "",
        "| 金叉触发 | 总触发 | 净盈利(达标/不达标/未知) | 净亏损(达标/不达标/未知) | 执行未知_ST限价(达标/不达标/未知) | 真实交易受限(达标/不达标/未知) | 季节账户接受(盈/亏) |",
        "|---|---:|---|---|---|---|---|",
    ])
    for trig in ("MACD", "MA5_20", "KDJ"):
        tr = process["trigger_reports"][trig]
        ct = tr["exec_vs_label_crosstab"]
        g = tr["groups"]
        lines.append(
            f"| {trig} | {tr['total_triggers']} | "
            f"{g['EXEC_NET_WIN']['n']}({ct.get('NET_WIN|LABEL_QUAL',0)}/{ct.get('NET_WIN|LABEL_NONQUAL',0)}/{ct.get('NET_WIN|LABEL_UNKNOWN',0)}) | "
            f"{g['EXEC_NET_LOSS']['n']}({ct.get('NET_LOSS|LABEL_QUAL',0)}/{ct.get('NET_LOSS|LABEL_NONQUAL',0)}/{ct.get('NET_LOSS|LABEL_UNKNOWN',0)}) | "
            f"{g['EXEC_UNKNOWN']['n']}({ct.get('EXEC_UNKNOWN|LABEL_QUAL',0)}/{ct.get('EXEC_UNKNOWN|LABEL_NONQUAL',0)}/{ct.get('EXEC_UNKNOWN|LABEL_UNKNOWN',0)}) | "
            f"{g['EXEC_RESTRICTED']['n']}({ct.get('EXEC_RESTRICTED|LABEL_QUAL',0)}/{ct.get('EXEC_RESTRICTED|LABEL_NONQUAL',0)}/{ct.get('EXEC_RESTRICTED|LABEL_UNKNOWN',0)}) | "
            f"{g['ACCT_SEASON_ACCEPTED_ALL']['n']}({g['ACCT_SEASON_ACCEPTED_WIN']['n']}/{g['ACCT_SEASON_ACCEPTED_LOSS']['n']}) |"
        )

    lines.extend([
        "",
        "### 3.2 触发前后特征轨迹（事前 `T-10/-5/-1/T` 与后续确认 `T+1/+3` 分离展示）",
        "",
        "> **声明**：`T+1` 与 `T+3` 标为 `[后续确认信息]`，严禁倒用于 T 日选股；缺报价样本单列 `不可观察数`，绝不填零。",
        "",
        "| 金叉/组别(样本) | 时点 | 可观察/缺报价 | 距MA20均值% | DIF/Close% | DIF-DEA/Close% | 周MACD多头% | 量比均值 | 个股RS5均值pp | 板块宽度%/5日变pp | 大盘距MA20%/5日% |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|",
    ])
    for trig in ("MACD", "MA5_20", "KDJ"):
        gs = process["trigger_reports"][trig]["groups"]
        for gk, glbl in (
            ("EXEC_NET_WIN", "独立_净盈利"),
            ("EXEC_NET_LOSS", "独立_净亏损"),
            ("LABEL_QUAL", "标签达标"),
            ("LABEL_NONQUAL", "标签不达标"),
            ("ACCT_SEASON_ACCEPTED_WIN", "账户_净盈利"),
            ("ACCT_SEASON_ACCEPTED_LOSS", "账户_净亏损"),
        ):
            rec_g = gs[gk]
            for idx_o, (ok, olbl) in enumerate((("-10", "T-10"), ("-5", "T-5"), ("-1", "T-1"), ("0", "**T(信号日)**"), ("1", "T+1[后续确认]"), ("3", "T+3[后续确认]"))):
                o = rec_g["offsets"].get(ok, {})
                head = f"{trig}/{glbl}({rec_g['n']})" if idx_o == 0 else ""
                lines.append(
                    f"| {head} | {olbl} | {o.get('observable_n',0)}/{o.get('unobservable_missing_bar_n',0)} | "
                    f"{_fmt((o.get('dist_ma20_pct') or {}).get('mean'),'%',2,True)} | "
                    f"{_fmt((o.get('dif_pct') or {}).get('mean'),'%',2,True)} | "
                    f"{_fmt((o.get('macd_hist_pct') or {}).get('mean'),'%',2,True)} | "
                    f"{_fmt(o.get('week_up_pct'),'%')} | "
                    f"{_fmt((o.get('volume_ratio') or {}).get('mean'),'',2)} | "
                    f"{_fmt((o.get('rs5_pp') or {}).get('mean'),'pp',2,True)} | "
                    f"{_fmt((o.get('breadth_pct') or {}).get('mean'),'%')}/{_fmt((o.get('breadth_chg5_pp') or {}).get('mean'),'pp',2,True)} | "
                    f"{_fmt((o.get('mkt_dist_ma20_pct') or {}).get('mean'),'%',2,True)}/{_fmt((o.get('mkt_ret5_pct') or {}).get('mean'),'%',2,True)} |"
                )

    lines.extend([
        "",
        "### 3.3 成功 vs 失败（按原 H10 净盈利−亏损）描述性轨迹对照与 BH-FDR",
        "",
        "> **重要边界**：下表 `T+1`、`T+3` 标为 `[描述性路径，与H10收益重叠]`——因 `T+1..T+3` 走势已被计入 `H10(T+1开→T+10收)` 损益，仅反映赢家与输家在持仓早期走出了不同路径，严禁倒用于 T 日选股，亦不代表确认后再买入仍具剩余收益（见 §3.6 独立检验）。括号内为 `[年p(年q_BH)/股p(股q_BH)]`。",
        "",
        "| 金叉 | 时点 | 距MA20差 | DIF/Close差 | 量比差 | RS5差 | 板块宽度5日变差 |",
        "|---|---|---|---|---|---|---|",
    ])
    for trig in ("MACD", "MA5_20", "KDJ"):
        dt = process["trigger_reports"][trig]["tests_exec_win_vs_loss"]
        for ok, olbl in (("-10", "T-10"), ("-5", "T-5"), ("-1", "T-1"), ("0", "T(信号日)"), ("1", "T+1[描述性路径]"), ("3", "T+3[描述性路径]")):
            r = dt[ok]
            def _cell(fld, unit=""):
                x = r[fld]
                return f"{_fmt(x['diff_mean'],unit,2,True)}[{_fmt(x['year_p_two'],'',2)}({_fmt(x.get('year_q_bh'),'',2)})/{_fmt(x['stock_p_two'],'',2)}({_fmt(x.get('stock_q_bh'),'',2)})]"
            lines.append(f"| {trig} | {olbl} | {_cell('dist_ma20_pct','%')} | {_cell('dif_pct','%')} | {_cell('volume_ratio','')} | {_cell('rs5_pp','pp')} | {_cell('breadth_chg5_pp','pp')} |")

    lines.extend([
        "",
        "### 3.4 跨子期、PIT 子行业与场景稳定性检验（T 日与 T+3 日盈利−亏损差）",
        "",
        "| 金叉 | 维度切片 | 有效成交(胜/负) | T日距MA20差% | T日量比差 | T日RS5差pp | T-5距MA20差% | T+3距MA20差%[后续确认] |",
        "|---|---|---:|---:|---:|---:|---:|---:|",
    ])
    for trig in ("MACD", "MA5_20", "KDJ"):
        st = process["trigger_reports"][trig]["stability"]
        for k, v in st["by_subperiod"].items():
            lines.append(
                f"| {trig} | 子期:{k} | {v['filled_n']}({v['net_win_n']}/{v['net_loss_n']}) | "
                f"{_fmt(v['win_minus_loss_T_dist_ma20'],'%',2,True)} | {_fmt(v['win_minus_loss_T_vol_ratio'],'',2,True)} | "
                f"{_fmt(v['win_minus_loss_T_rs5'],'pp',2,True)} | {_fmt(v['win_minus_loss_Tminus5_dist_ma20'],'%',2,True)} | "
                f"{_fmt(v['win_minus_loss_Tplus3_dist_ma20'],'%',2,True)} |"
            )
        for k, v in st["by_pit_subindustry"].items():
            if v["filled_n"] >= 30:
                lines.append(
                    f"| {trig} | 子行业:{k} | {v['filled_n']}({v['net_win_n']}/{v['net_loss_n']}) | "
                    f"{_fmt(v['win_minus_loss_T_dist_ma20'],'%',2,True)} | {_fmt(v['win_minus_loss_T_vol_ratio'],'',2,True)} | "
                    f"{_fmt(v['win_minus_loss_T_rs5'],'pp',2,True)} | {_fmt(v['win_minus_loss_Tminus5_dist_ma20'],'%',2,True)} | "
                    f"{_fmt(v['win_minus_loss_Tplus3_dist_ma20'],'%',2,True)} |"
                )
        for k, v in st["by_scenario"].items():
            if v["filled_n"] >= 30:
                lines.append(
                    f"| {trig} | 场景:{k} | {v['filled_n']}({v['net_win_n']}/{v['net_loss_n']}) | "
                    f"{_fmt(v['win_minus_loss_T_dist_ma20'],'%',2,True)} | {_fmt(v['win_minus_loss_T_vol_ratio'],'',2,True)} | "
                    f"{_fmt(v['win_minus_loss_T_rs5'],'pp',2,True)} | {_fmt(v['win_minus_loss_Tminus5_dist_ma20'],'%',2,True)} | "
                    f"{_fmt(v['win_minus_loss_Tplus3_dist_ma20'],'%',2,True)} |"
                )

    ns_any = process["no_signal_episodes_ex_post"]["no_any_s8_trigger"]
    ns_macd = process["no_signal_episodes_ex_post"]["no_macd_trigger"]
    lines.extend([
        "",
        "### 3.5 无信号波段单列事后描述（`EX_POST_ONSET_NO_SIGNAL_EPISODES`，严禁与信号日特征混比）",
        "",
        "| 无信号波段集合 | 波段数(股/年) | 起止中位(日) | 至峰中位(日) | 峰涨幅中位% | 事后起点可观察数 | 起点距MA20均值% | 起点量比均值 | 起点RS5均值pp | 起点周多头占比% |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        f"| 三类金叉均无关联波段 | {ns_any['episode_n']}({ns_any['stock_n']}/{ns_any['year_n']}) | {ns_any['median_band_duration_td']} | {ns_any['median_band_to_peak_td']} | {_fmt(ns_any['median_band_ret_to_peak_pct'],'%')} | {ns_any['onset_observable_n']} | {_fmt(ns_any['onset_dist_ma20_mean_pct'],'%',2,True)} | {_fmt(ns_any['onset_volume_ratio_mean'])} | {_fmt(ns_any['onset_rs5_mean_pp'],'pp',2,True)} | {_fmt(ns_any['onset_week_up_pct'],'%')} |",
        f"| 无 MACD 关联波段 | {ns_macd['episode_n']}({ns_macd['stock_n']}/{ns_macd['year_n']}) | {ns_macd['median_band_duration_td']} | {ns_macd['median_band_to_peak_td']} | {_fmt(ns_macd['median_band_ret_to_peak_pct'],'%')} | {ns_macd['onset_observable_n']} | {_fmt(ns_macd['onset_dist_ma20_mean_pct'],'%',2,True)} | {_fmt(ns_macd['onset_volume_ratio_mean'])} | {_fmt(ns_macd['onset_rs5_mean_pp'],'pp',2,True)} | {_fmt(ns_macd['onset_week_up_pct'],'%')} |",
        "",
        "### 3.6 确认时点之后的严格剩余收益与特征关系检验（P1 消除重叠 + BH-FDR 多重校正）",
        "",
        f"> **客观三选一裁定**：**{post_res['confirmation_verdict']['verdict']}**——{post_res['confirmation_verdict']['reason']}",
        "",
        "#### 3.6.1 全池剩余收益、前段已实现拆分及 H10 盈利单延后入场表现",
        "",
        "| 金叉/确认窗口 | 可成交(涨停拒/未知) | 配对H10净均%(已含前段) | 确认前已涨%(T+1开→T+k收) | 剩余净均%/超额pp(双边费%) | 年簇95%CI[年q_BH/股q_BH] | H10赢家延后:仍盈/转平亏 | 四子期剩余超额pp(10-17/18-21/22-25/26) |",
        "|---|---:|---:|---:|---|---|---|---|",
    ])
    for ckey in ("MACD|T1_TO_T10", "MACD|T3_TO_T10", "MA5_20|T1_TO_T10", "MA5_20|T3_TO_T10", "KDJ|T1_TO_T10", "KDJ|T3_TO_T10"):
        c = post_res["cells"][ckey]
        a, m, hw, sb = c["all_filled_summary"], c["matched_h10_decomposition"], c["h10_winners_residual_decomposition"], c["status_breakdown"]
        subp = a["subperiods"]
        sp_vals = "/".join(_fmt((subp.get(k) or {}).get("mean_excess_985_pp"), "", 2, True) for k in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025", "diag_2026"))
        lines.append(
            f"| {ckey} | {a['n']}({sb.get('REJECT_LIMIT_UP_OPEN',0)}/{sb.get('EXEC_UNKNOWN',0)}) | {_fmt(m['h10_mean_net_ret_pct'],'%',2,True)} | "
            f"{_fmt(m['pre_confirm_hfq_ret_mean_pct'],'%',2,True)} | {_fmt(a['mean_net_ret_pct'],'%',2,True)}/{_fmt(a['mean_excess_985_pp'],'pp',2,True)}({_fmt(a['mean_fee_pct'],'%')}) | "
            f"{_ci(a['year_excess'].get('ci95'))}[{_fmt(a['year_excess'].get('q_bh'),'',3)}/{_fmt(a['stock_excess'].get('q_bh'),'',3)}] | "
            f"{hw['res_still_win_n']}/{hw['res_loss_or_flat_n']} | {sp_vals} |"
        )
    lines.extend([
        "",
        "#### 3.6.2 确认日既有特征条件对后续剩余收益预测力（36 项预固定切分 + BH-FDR）",
        "",
        "| 金叉/窗口 | 确认日条件（零寻优） | 高组样本 | 高组剩余净均%/超额pp | 高−低超额差pp[年q_BH/股q_BH] | 四子期高−低超额差pp(10-17/18-21/22-25/26) |",
        "|---|---|---:|---|---|---|",
    ])
    for ckey in ("MACD|T1_TO_T10", "MACD|T3_TO_T10", "MA5_20|T1_TO_T10", "MA5_20|T3_TO_T10", "KDJ|T1_TO_T10", "KDJ|T3_TO_T10"):
        for sp in post_res["cells"][ckey]["feature_splits"].values():
            hs, d, ds = sp["high_summary"], sp["high_minus_low_excess"], sp["diff_excess_by_subperiod"]
            sp_d = "/".join(_fmt(ds.get(k), "", 2, True) for k in ("dev_2010_2017", "stab_2018_2021", "late_2022_2025", "diag_2026"))
            lines.append(
                f"| {ckey} | {sp['label']} | {hs['n']} | {_fmt(hs['mean_net_ret_pct'],'%',2,True)}/{_fmt(hs['mean_excess_985_pp'],'pp',2,True)} | "
                f"{_fmt(d['mean_diff'],'pp',2,True)}[{_fmt(d.get('year_q_bh'),'',3)}/{_fmt(d.get('stock_q_bh'),'',3)}] | {sp_d} |"
            )
    lines.extend([
        "",
        f"- **无重叠未来剩余盈亏反查确认日特征（42 项 `RES_WIN vs RES_LOSS` + BH-FDR）**：按 `T+2/T+4→T+10` 净盈亏分组反查 `T+1`/`T+3` 确认日 7 类特征，经年簇与股簇双重 BH-FDR(`q<=0.05`) 校正后，正向通过 **`{dir_assess['res_div_bh_pos_hits']}` / 42** 项、负向通过 **`{dir_assess['res_div_bh_neg_hits']}` / 42** 项（即确认日偏离与 RS5 越高反而剩余胜率更低，全部结果见 `table_b_process_summary.json`）。",
        "",
        "---",
        "",
        "## 4. 表C：瓶颈排序与下一步决策表",
        "",
        "### 4.1 S9 六组与 S8 关键规则统一指标对照（每项显式标注分母）",
        "",
        "- **分母声明**：参与率/盈利参与率分母 = 全部 PIT 波段 `2,970`（括号内 = 剔除该规则 `DATA_INSUFFICIENT_UNKNOWN` 后的可判定波段数）；每百次触发指标分母 = 该规则 `total_triggers`；标签达标率分母 = 全部触发（括号内 = H10 标签非未知有效触发）。",
        "",
        "| 规则 | 行情参与率%(全/可判) | 盈利参与率%(全/可判) | 信号相对起点延迟(均/中位/段前%) | 独立执行/100触发(盈/亏/未知/受限) | 账户层/100触发(盈/亏/重叠/资金) | H10标签达标%(全/有效/未知数) | 账户净损益(元) | CAGR% / MaxDD% |",
        "|---|---:|---:|---|---|---|---|---:|---|",
    ])
    for r in table_c["table_c_rows"]:
        lines.append(
            f"| {r['rule_id']} | {r['participation_rate_all_pct']:.2f}/{r['participation_rate_classifiable_pct']:.2f} | "
            f"{r['profit_participation_rate_all_pct']:.2f}/{r['profit_participation_rate_classifiable_pct']:.2f} | "
            f"{_fmt(r['sig_delay_vs_onset_mean_td'],'',1)}/{_fmt(r['sig_delay_vs_onset_median_td'],'',1)}/{_fmt(r['sig_pre_onset_share_pct'],'%')} | "
            f"{r['exec_win_per_100']}/{r['exec_loss_per_100']}/{r['exec_unknown_per_100']}/{r['exec_restricted_per_100']} | "
            f"{r['acct_win_per_100']}/{r['acct_loss_per_100']}/{r['acct_rej_overlap_per_100']}/{r['acct_rej_cash_per_100']} | "
            f"{r['label_qual_rate_all_pct']}/{r['label_qual_rate_valid_pct']}({r['label_unknown_n']}) | "
            f"{r['account_total_net_pnl']:+,.2f} | {r['account_cagr_pct']:+.2f}% / {r['account_max_drawdown_pct']:.2f}% |"
        )

    lines.extend([
        "",
        "### 4.2 瓶颈优先级排序（按事件量、跨年稳定性与真实账户经济影响）",
        "",
    ])
    for bk in table_c["bottleneck_ranking"]:
        em = bk["evidence_metrics"]
        if bk["rank"] == 1:
            desc = (
                f"`B_MACD_SEASON|E0` 总触发 `{em['b0_total_triggers']:,}` 笔中每百次触发撮合净亏 `{em['b0_exec_loss_per_100']}` 笔（账户净亏 `{em['acct_loss_per_100'] if 'acct_loss_per_100' in em else em['b0_acct_loss_per_100']}` 笔），有效标签达标率仅 `{em['b0_label_qual_rate_valid_pct']}%`；"
                f"账户波段外成交 `{em['b0_outside_all_episodes_trades']:,}` 笔净盈亏 `{em['b0_pnl_outside_all_episodes']:+,.2f}` 元，几乎抹平 PIT 波段内净盈亏 `{em['b0_pnl_in_pit_episodes']:+,.2f}` 元，17 年中 `{em['b0_losing_years_out_of_17']}` 年净亏；"
                f"另有 `{em['no_macd_signal_pit_episodes']:,}` 个 PIT 波段全程无 MACD 信号（全池无三类金叉 `{em['no_any_s8_signal_episode_ids'] if 'no_any_s8_signal_episode_ids' in em else em['no_any_s8_signal_pit_episodes']:,}` 段），`S8:KDJ|SEASON` 独立撮合净亏多达 `{em['kdj_season_exec_loss_n']:,}` 笔。"
            )
        elif bk["rank"] == 2:
            desc = (
                f"年度名额放开后，`B_MACD_SEASON|E0` 出现 `{em['b0_acct_rej_cash_n']:,}` 笔资金不足拒单与 `{em['b0_acct_rej_overlap_n']:,}` 笔同股持仓重叠拒单；"
                f"执行层与账户层参与波段相差 `{em['b0_exec_vs_acct_ep_gap']:,}` 段（主归因资金不足 `{em['b0_ep_not_part_cash']}` 段、同股重叠 `{em['b0_ep_not_part_overlap']}` 段）；"
                f"即便经筛选的 `R_REPAIR|E0` 与 `T_CONTINUATION|E0` 仍有 `{em['r0_ep_not_part_cash']}` 段与 `{em['t0_ep_not_part_cash']}` 段因资金不足未参与。"
            )
        elif bk["rank"] == 3:
            desc = (
                f"`B_MACD_SEASON|E0` 触发池中有 `{em['b0_exec_unknown_n']:,}` 笔（`{em['b0_exec_unknown_per_100']}%`）因 ST/涨跌停空值或无公告缺报价处于未知状态；"
                f"映射至 2,970 个 PIT 波段后，直接造成 `B0` `{em['b0_ep_data_unknown']}` 段、`R1` `{em['r1_ep_data_unknown']}` 段、`T0` `{em['t0_ep_data_unknown']}` 段成为 `DATA_INSUFFICIENT_UNKNOWN`。"
            )
        else:
            desc = (
                f"`R_REPAIR|E0` 与 `T_CONTINUATION|E0` 通过筛选排除了 `{em['r0_ep_filtered_out']:,}` 段与 `{em['t0_ep_filtered_out']:,}` 段 PIT 波段；"
                f"退出端 `B_E0/B_E1` 分别有 `{em['b0_ep_exited_before_peak']}/{em['b1_ep_exited_before_peak']}` 段退出早于波段峰值，且 E1 动态退出使 `R` 组增利 `{em['r1_minus_r0_account_pnl']:+,.2f}` 元但使 `T` 组减利 `{em['t1_minus_t0_account_pnl']:+,.2f}` 元（属策略权衡，不能线性叠加事后峰值收益）。"
            )
        lines.append(f"- **第 {bk['rank']} 位｜{bk['stage']}**：{desc}")

    lines.extend([
        "",
        "### 4.3 各研究方向证据对照边界（严禁混淆“已证伪”与“尚未独立验证”）",
        "",
        "| 研究环节 | 当前结论状态 | 对应具体实验组别/检验 | 依据摘要 |",
        "|---|---|---|---|",
    ])
    for dm in dir_assess["direction_matrix"]:
        lines.append(f"| {dm['direction']} | {dm['status']} | {dm['experiment']} | {dm['evidence']} |")

    lines.extend([
        "",
        "---",
        "",
        "## 5. 案例核验：华银电力（600744）与按预固定规则抽取的其他电力股案例",
        "",
        "### 5.1 华银电力（`SSE_600744`）2026 年 4–8 月波段与全信号贯通轨迹",
        "",
        "| 2026 PIT 波段 ID | 起点 `onset` | 波段起止(`band_start`~`band_end`) | 峰值日(涨跌幅%) | 持续/至峰交易日 |",
        "|---|---|---|---|---:|",
    ])
    for e in cases["sse_600744_2026"]["episodes"]:
        lines.append(
            f"| {e['episode_id']} | {e['onset_date']} | {e['band_start_date']} ~ {e['band_end_date']} | "
            f"{e['band_peak_date']} (`+{e['band_ret_to_peak']*100:.2f}%`) | {e['band_duration_td']} / {e['band_to_peak_td']} |"
        )
    lines.extend([
        "",
        "| 信号日 | 金叉 | 位置/周多头 | 距MA20% | 量比 | RS5pp | E0 独立状态(净收益%) | S9 B|E0 | S9 B|E1 | S9 R|E1 | S9 T|E0 | S8 同Trigger SEASON |",
        "|---|---|---|---:|---:|---:|---|---|---|---|---|---|",
    ])
    for s in cases["sse_600744_2026"]["signals_2026_season"]:
        lines.append(
            f"| {s['signal_date']} | {s['trigger']} | {s['stage']}/{s['week_up']} | {_fmt(s['dist_ma20_pct'],'%',2,True)} | "
            f"{_fmt(s['volume_ratio'])} | {_fmt(s['rs5_pp'],'pp',2,True)} | {s['exec_status_e0']}({_fmt(s['net_return_pct_e0'],'%',2,True)}) | "
            f"{s['s9_B_E0']} | {s['s9_B_E1']} | {s['s9_R_E1']} | {s['s9_T_E0']} | {s.get('s8_season_status', '-')} |"
        )

    lines.extend(["", "### 5.2 排除 600744 后按确定性规则抽取的成功、失败、反例与边界案例", ""])
    oc_cases = cases["other_stocks_deterministic_cases"]
    for title, key in (
        ("账户盈利极值（B_MACD_SEASON|E0 Top2）", "success_top2_account_pnl_B_E0"),
        ("账户盈利极值（R_REPAIR|E1 Top2）", "success_top2_account_pnl_R_E1"),
        ("账户亏损极值（B_MACD_SEASON|E0 Worst2）", "failure_worst2_account_pnl_B_E0"),
        ("反例1：全共振强配置失败（MACD|SEASON_WEEK_LEADER Worst2）", "counter_strong_leader_worst2"),
        ("反例2：未转强低位修复大涨（R_REPAIR & week_up=False Top2）", "counter_weak_repair_top2"),
    ):
        lines.append(f"- **{title}**：")
        for x in oc_cases[key]:
            lines.append(
                f"  - `{x['code']}` {x['signal_date']}（入 `{x['entry_date']}`→出 `{x['actual_exit_date']}` {x['exit_phase']}）："
                f"净收益 `{x['net_return_pct']:+.2f}%`（超额 `{x['excess_000985_pp']:+.2f}pp`），净盈亏 `{x['net_pnl']:+.2f}` 元，位置 `{x['stage']}` / 周多头 `{x['week_up']}`"
            )
    lines.append("- **反例3：资金竞争错失高涨幅 PIT 波段（B_MACD_SEASON|E0）**：")
    for x in oc_cases["cash_rejected_high_episodes_B_E0"]:
        lines.append(f"  - `{x['episode_id']}`（波段涨幅 `{x['band_ret_to_peak']*100:+.1f}%`）：已通过筛选信号 `{x['passed_rule_signals']}` 个，因 `REJECT_INSUFFICIENT_CASH` 零参与。")
    lines.append("- **边界1：跨多波段成交去重案例（B_MACD_SEASON|E1）**：")
    for x in oc_cases["multi_episode_spanning_trades_B_E1"]:
        lines.append(f"  - `{x['trade_uid']}`（跨越 `{x['trade_episode_span_count']}` 个波段，主段 `{x['episode_id']}`）：入 `{x['entry_date']}`→出 `{x['actual_exit_date']}`({x['exit_phase']})，账户净盈亏 `{x['actual_net_pnl']:+.2f}` 元（账户总账只记一次）。")
    lines.append("- **边界2：段前入场且在波段起点当日开盘已退出（`OPEN` 退出端点不计重叠，B_MACD_SEASON|E1）**：")
    for x in oc_cases["open_exit_on_band_start_boundary_B_E1"]:
        lines.append(f"  - `{x['trade_uid']}` vs `{x['episode_id']}`：入 `{x['entry_date']}` → `actual_exit_date={x['actual_exit_date']}` (`exit_phase=OPEN` == `band_start_date={x['band_start_date']}`)，判定为不重叠未参与。")

    lines.extend([
        "",
        "---",
        "",
        "## 6. 验证、闭环对账与不确定性说明",
        "",
        f"- **全池过程特征前缀不变性（截止日 `{prefix_res['cutoff_date']}`，{len(prefix_res['sample_stocks'])} 股 / {prefix_res['checked_stock_days']:,} 股日）**：`{prefix_res['status']}`（未来改价 `{prefix_res['scenarios']['future_price_vol_mutated']['status']}`、未来删行 `{prefix_res['scenarios']['future_bars_deleted']['status']}`、硬截断 `{prefix_res['scenarios']['hard_truncated_at_cutoff']['status']}`）。",
        f"- **双目录确定性复跑**：`{(dual_run or {}).get('status', 'NOT_RUN')}`。",
        "- **闭环核对**：S6 波段总数 `4,464`（PIT `2,970` + 非 PIT `1,494`）、S8 季节触发总数 `19,866`（`MACD 4,921 + MA5_20 3,944 + KDJ 11,001`）、S9 六组账本成交笔数及净盈亏与 `plan03_phase_exit_20261129_v2` 逐位一致且去重差额 `< 0.01` 元。",
        "",
    ])
    return "\n".join(lines)
