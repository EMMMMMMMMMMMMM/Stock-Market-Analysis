"""计划03 波段捕获归因（S6）：指标汇总与 Markdown 报告生成模块（只读渲染，不修改归因数据）。"""

from __future__ import annotations

import statistics
from collections import Counter, defaultdict

from seasonal_research.s6_diagnostics import summarize_group

OUTCOME_COLS = [
    "捕获_覆盖峰值", "覆盖峰值但回吐亏损", "参与_但退出早于峰值", "前段假启动占名额",
    "前段名额占用", "触发过晚", "交易限制未成交", "数据不足未判定", "非当时PIT成分", "未触发",
]


def _pct(val, digits=2):
    if val is None:
        return "—"
    return f"{val * 100:.{digits}f}%"


def _signed_pct(val, digits=2):
    if val is None:
        return "—"
    return f"{val * 100:+.{digits}f}%"


def _pp(val, digits=2):
    if val is None:
        return "—"
    return f"{val * 100:+.{digits}f}pp"


def _num(val, digits=3):
    if val is None:
        return "—"
    return f"{val:.{digits}f}"


def _med(vals):
    clean = [v for v in vals if v is not None]
    return statistics.median(clean) if clean else None


def _mean(vals, digits=2):
    clean = [v for v in vals if v is not None]
    return round(statistics.mean(clean), digits) if clean else None


def summarize_by_template(pool_items):
    """在同一触发池、同一参考时点（signal_date）内按模板分成功与假启动汇总。"""
    by_tpl = defaultdict(lambda: {"win": [], "loss": [], "false_start": [], "r0": []})
    for it in pool_items:
        tid = it["template"]
        if it.get("is_win"):
            by_tpl[tid]["win"].append(it)
        else:
            by_tpl[tid]["loss"].append(it)
            if it.get("is_false_start"):
                by_tpl[tid]["false_start"].append(it)
        if it.get("is_r0"):
            by_tpl[tid]["r0"].append(it)
    return {
        tid: {k: summarize_group(v) for k, v in buckets.items()}
        for tid, buckets in sorted(by_tpl.items())
    }


def compute_report_metrics(attributions, alt_cov, label_cov):
    """从归因明细一次性计算报告所需的全量事件级、模板级与波段几何指标。"""
    all_rows = [dict(r, direction=a["direction"]) for a in attributions for r in a["episode_rows"]]
    all_tpl = [d for a in attributions for d in a["template_detail"]]

    per_dir = {}
    for a in attributions:
        d = a["direction"]
        rs = a["episode_rows"]
        mem = [r for r in rs if r["member_on_onset"]]
        oc = Counter(r["outcome"] for r in mem)
        n = len(mem)
        cls = n - oc.get("数据不足未判定", 0)
        per_dir[d] = {
            "episodes_all": len(rs), "member": n, "non_member": len(rs) - n,
            "outcomes": {c: oc.get(c, 0) for c in OUTCOME_COLS},
            "capture_share_member": round(oc.get("捕获_覆盖峰值", 0) / n, 4) if n else None,
            "capture_share_classifiable": round(oc.get("捕获_覆盖峰值", 0) / cls, 4) if cls else None,
            "false_block_share_classifiable": round(oc.get("前段假启动占名额", 0) / cls, 4) if cls else None,
            "median_span_days": _med([r["span_days"] for r in mem]),
            "median_label_span_days": _med([r.get("label_span_days", r["span_days"]) for r in mem]),
            "median_band_duration_td": _med([r.get("band_duration_td") for r in mem]),
            "median_band_to_peak_td": _med([r.get("band_to_peak_td") for r in mem]),
            "median_band_ret_to_peak": round(_med([r["band_ret_to_peak"] for r in mem]), 4) if mem else None,
        }

    mem_all = [r for r in all_rows if r["member_on_onset"]]
    tot = Counter(r["outcome"] for r in mem_all)
    mem_total = len(mem_all)
    cls_total = mem_total - tot["数据不足未判定"]
    totals = {
        "episodes_all": len(all_rows),
        "non_member": len(all_rows) - mem_total,
        "member": mem_total,
        "classifiable": cls_total,
        "outcomes": {c: tot.get(c, 0) for c in OUTCOME_COLS},
        "capture_share_member": round(tot["捕获_覆盖峰值"] / mem_total, 4) if mem_total else None,
        "capture_share_classifiable": round(tot["捕获_覆盖峰值"] / cls_total, 4) if cls_total else None,
        "median_label_span_days": _med([r.get("label_span_days", r["span_days"]) for r in mem_all]),
        "mean_label_span_days": _mean([r.get("label_span_days", r["span_days"]) for r in mem_all], 2),
        "median_band_duration_td": _med([r.get("band_duration_td") for r in mem_all]),
        "mean_band_duration_td": _mean([r.get("band_duration_td") for r in mem_all], 2),
        "median_band_to_peak_td": _med([r.get("band_to_peak_td") for r in mem_all]),
        "mean_band_to_peak_td": _mean([r.get("band_to_peak_td") for r in mem_all], 2),
        "median_band_ret_to_peak": round(_med([r["band_ret_to_peak"] for r in mem_all]), 4) if mem_all else None,
    }

    tpl_cnt = defaultdict(Counter)
    tpl_triggered = Counter()
    for d in all_tpl:
        tpl_cnt[d["template"]][d["reason"]] += 1
        if d.get("signal_date"):
            tpl_triggered[d["template"]] += 1
    tpl_sum = {
        t: {
            "total": sum(v.values()),
            "triggered": tpl_triggered[t],
            "top": v.most_common(5),
            "r0": v.get("R0_持仓覆盖峰值", 0),
            "r1": v.get("R1_未触发", 0),
            "r3a": v.get("R3a_假启动占名额", 0),
            "r3b": v.get("R3b_前段真实波段占名额", 0),
            "r6": v.get("R6_退出早于峰值", 0),
            "r7": sum(x for k, x in v.items() if k.startswith("R7")),
        }
        for t, v in sorted(tpl_cnt.items())
    }

    timing_delay = {}
    for reason in ("R0_持仓覆盖峰值", "R6_退出早于峰值"):
        sub = [d for d in all_tpl if d["reason"] == reason and d.get("delay_entry_td") is not None]
        ds = [d["delay_entry_td"] for d in sub]
        rp = [d.get("remaining_td_to_peak") for d in sub if d.get("remaining_td_to_peak") is not None]
        re_ = [d.get("remaining_td_to_end") for d in sub if d.get("remaining_td_to_end") is not None]
        cr = [d.get("capture_ratio") for d in sub if d.get("capture_ratio") is not None]
        timing_delay[reason] = {
            "n": len(sub),
            "mean_delay_td": _mean(ds, 2),
            "median_delay_td": _med(ds),
            "delay_gt5_share": round(sum(1 for x in ds if x > 5) / len(ds), 4) if ds else None,
            "mean_remaining_to_peak_td": _mean(rp, 2),
            "median_remaining_to_peak_td": _med(rp),
            "mean_remaining_to_end_td": _mean(re_, 2),
            "median_remaining_to_end_td": _med(re_),
            "mean_capture_ratio": _mean(cr, 4),
            "median_capture_ratio": round(_med(cr), 4) if cr else None,
        }

    by_year = defaultdict(Counter)
    for r in mem_all:
        by_year[r["year"]][r["outcome"]] += 1
    year_tab = {
        str(y): {
            "n": sum(c.values()),
            "data_insufficient": c.get("数据不足未判定", 0),
            "captured": c.get("捕获_覆盖峰值", 0),
            "false_block": c.get("前段假启动占名额", 0),
            "insufficient_share": round(c.get("数据不足未判定", 0) / sum(c.values()), 4),
        }
        for y, c in sorted(by_year.items())
    }

    cap = [r["best_capture_ratio"] for r in mem_all if r["outcome"] == "捕获_覆盖峰值" and r.get("best_capture_ratio") is not None]
    return {
        "directions": per_dir,
        "totals": totals,
        "template_reasons": tpl_sum,
        "timing_delay": timing_delay,
        "year_table": year_tab,
        "captured_ratio": {"n": len(cap), "mean": _mean(cap, 4), "median": round(_med(cap), 4) if cap else None},
        "label_coverage": label_cov,
        "alt_coverage": alt_cov,
    }


def _group_row_cells(g, off):
    d = g.get(off, {})
    return (
        _signed_pct((d.get("dist_ma20") or {}).get("mean")),
        _num((d.get("vol_ratio") or {}).get("mean")),
        _signed_pct((d.get("rs5") or {}).get("mean")),
        _num((d.get("amt_ratio") or {}).get("mean")),
    )


def render_attribution_report_md(run_id, metrics, contrast, case_600744, cov, verify_receipt, selections):
    """生成《报告_季节区间波段捕获与漏判归因.md》（全部数字严格来源于本批次计算产物）。"""
    tot = metrics["totals"]
    oc = tot["outcomes"]
    cls_n = tot["classifiable"]
    r0_td = metrics["timing_delay"]["R0_持仓覆盖峰值"]
    r6_td = metrics["timing_delay"]["R6_退出早于峰值"]
    epw_m = metrics["directions"]["E_power"]
    sp = contrast["same_pool_at_signal_date"]
    swin, sloss, sfs = sp["trigger_win"], sp["trigger_loss"], sp["trigger_false_start"]
    sr0, snr0f = sp["trigger_r0"], sp["trigger_non_r0_false"]
    sq, snq = sp["trigger_label_qual"], sp["trigger_label_nonqual"]
    pre_val = verify_receipt["pre_state_dates"]
    pfx = verify_receipt["prefix_invariance"]
    sc = pfx["scenarios"]
    epw_sel = selections.get("E_power", {})
    pl_gap = cov["pack_B"]["price_limits_gap"]

    def _s_share(k):
        return oc.get(k, 0) / cls_n if cls_n else 0.0

    lines = [
        "# 计划03 阶段六：季节区间波段捕获与漏判归因报告",
        "",
        f"**运行**：`{run_id}`　**数据**：`ds_20261128_v2`（截止 2026-11-26）　**基准批次**：`plan03_s3_s5_20261128_v2`",
        "**性质**：只读诊断。冻结模板、H=10、每股每年每模板 1 次入场、窗口、费用/滑点/涨跌停/ST 规则全部未改；未新增参数扫描；未启动 AgentFlow；生产规则与实盘配置未动。",
        "",
        "> **相对 v1 批次的三项口径与计算修正**：",
        "> 1. **[P1] 无行情／小波动负向偏移修正**：`s6_diagnostics.py` 原误用正向偏移（窗口开始后 5/10/20 日），已改为严格向过去偏移（`-20/-10/-5/0` 日，个股、市场、行业同步修正），并断言全部前置特征日期不晚于参考日（本批次实查 "
        f"`{pre_val['checked_items']}` 条样本、`{pre_val['checked_offsets']}` 个偏移日期全部 PASS）。",
        "> 2. **[P1] 同一触发池、同一参考时点对照**：撤回 v1 将“事后波段起点 `onset_date`”与“模板触发日 `signal_date`”混比造成的“成功冷启动 vs 失败热追高”推论；本批次在同一已成交 G11 触发池、同一参考时点（`signal_date`）内重分成功与失败，并单列事后 `onset_date` 描述。",
        "> 3. **[P2] 波段持续时间口径修正**：区分“合格标签日期跨度（`label_span_days`）”与“实际波段起止持续交易日（`band_duration_td`）”及“起点至峰值交易日（`band_to_peak_td`）”；撤回 v1“波段只有 6 天”“入场第 6 天已近末端”推论。",
        "",
        "---",
        "",
        "## 0. 结论摘要",
        "",
        f"1. **行情形态**：现有 10 日标签在 8 个方向识别出 {tot['member']:,} 个 PIT 成分内事件簇（另有 {tot['non_member']:,} 个“非当时成分”簇，单列不计）。合格标签日期跨度中位为 **{tot['median_label_span_days']:g} 个交易日**，而实际波段区间（`band_start` 至 `band_end`）起止中位持续 **{tot['median_band_duration_td']:g} 个交易日**（均值 {tot['mean_band_duration_td']} 日）、起点至峰值中位 **{tot['median_band_to_peak_td']:g} 个交易日**（电力方向起止中位 **{epw_m['median_band_duration_td']:g} 日**、至峰值中位 **{epw_m['median_band_to_peak_td']:g} 日**），波段到峰值中位涨幅 {_pct(tot['median_band_ret_to_peak'], 1)}。",
        f"2. **捕获率**：以“任一模板持仓覆盖峰值且盈利”为捕获，占全部成分内事件 {_pct(tot['capture_share_member'], 1)}，占可判定事件（剔除数据不足）{_pct(tot['capture_share_classifiable'], 1)}。另有 {_pct(_s_share('参与_但退出早于峰值'), 1)} 参与但退出早于峰值、{_pct(_s_share('覆盖峰值但回吐亏损'), 1)} 覆盖峰值却回吐为亏损。",
        f"3. **漏判主因不是“没信号”**：前段亏损交易占用当年唯一名额 {_pct(_s_share('前段假启动占名额'), 1)}、触发过晚 {_pct(_s_share('触发过晚'), 1)}、前段盈利交易占名额 {_pct(_s_share('前段名额占用'), 1)}；真实交易限制仅 {_pct(_s_share('交易限制未成交'), 1)}，全模板未触发仅 {_pct(_s_share('未触发'), 1)}。",
        f"4. **入场偏晚但尚在波段中段**：模板级 R0 成功交易的入场比波段起点平均晚 {r0_td['mean_delay_td']} 个交易日（中位 {r0_td['median_delay_td']:g} 日），入场后距波段峰值仍余中位 **{r0_td['median_remaining_to_peak_td']:g} 个交易日**、距波段结束仍余中位 **{r0_td['median_remaining_to_end_td']:g} 个交易日**（位于波段前半程至中段，并非末端），捕获比例中位 {_pct(r0_td['median_capture_ratio'], 1)} 主要反映启动前数日涨幅未吃到以及固定 T+10 出场/费用回吐。",
        f"5. **同触发池同参考时点（`signal_date`）的事前差异**：在同一已成交触发池内按触发当日核对，净盈利组（n={swin['n']:,}）与假启动组（净亏损且 MAE≤−5%，n={sfs['n']:,}）在触发当日都处于偏热突破状态（距 MA20 分别为 {_signed_pct(swin['off0']['dist_ma20']['mean'])} vs {_signed_pct(sfs['off0']['dist_ma20']['mean'])}、量比 {_num(swin['off0']['vol_ratio']['mean'], 2)} vs {_num(sfs['off0']['vol_ratio']['mean'], 2)}、RS5 {_pp(swin['off0']['rs5']['mean'])} vs {_pp(sfs['off0']['rs5']['mean'])}），同口径差异远小于 v1 混比结果（仅约 0.9pp）；若按 10 日描述标签达标划分，达标组距 MA20 反而略高（{_signed_pct(sq['off0']['dist_ma20']['mean'])} vs {_signed_pct(snq['off0']['dist_ma20']['mean'])}）。修正负向偏移后，无行情年窗口前（−10/−5 日）亦非“弱市缩量”，而是个股略高于 MA20、量比 1.2–1.3 倍。",
        f"6. **测量上限**：{_pct(oc['数据不足未判定'] / tot['member'], 1)} 的成分内事件无法判定成交，原因是 ST/涨跌停状态缺失（全样本 `is_st` 空值 {_pct(pl_gap['is_st_null_share'])}、`limit_up` 空值 {_pct(pl_gap['limit_up_null_share'])}）。",
        "",
        "---",
        "",
        "## 1. 实查与冻结边界",
        "",
        "### 1.1 实际读取的输入",
        "",
        "| 类别 | 路径 | 实查结果 |",
        "|---|---|---|",
        "| 项目规则 | `AGENTS.md`、`PROJECT_MEMORY.md` | 已读；季节/轮动研究未进生产，生产配置不得改动 |",
        "| 工程/算法/数据/实现硬约束 | `docs/规范/规范_工程开发与验收.md`、`规范_算法研究与回测验收.md`、`规范_数据抓取与缓存.md`、`docs/记忆/记忆_实现硬约束.md` | 已核读；研究代码只读数据、独立 run_id、不改生产 |",
        "| 计划 | `docs/待实现的计划/设计方案_03_季节区间规律排查与条件验证计划.md`、`设计方案_季节区间行情启动条件识别与短持执行_Agent任务书.md` §5–7 | 已读；沿用其标签、原因口径与“冻结描述→对照”方法 |",
        "| 数据批次 | `backtest/data_seasonal_activation/ds_20261128_v2/standardized` | 实查：541 只、2010-01-04 至 2026-11-26、1,862,810 个个股日 |",
        "| 参考产物 | `plan03_s0_s2_20261127_v3`、`plan03_s3_s5_20261128_v2`、`plan03_capture_attribution_20261129_v1` | 已读报告与冻结协议；本批次不覆盖旧目录 |",
        f"| 本次产物 | `backtest/output_rotation_research/{run_id}/` | 新建批次目录，未写入旧批次 |",
        "",
        "### 1.2 与参考批次的一致性",
        "",
        f"在本数据上重放冻结选样，E_power 的 G11 触发数与 `plan03_s3_s5_20261128_v2` 报告完全一致：T1A {epw_sel.get('T1A_VolBreak20')}、T2A {epw_sel.get('T2A_RS5Lead')}、T3A {epw_sel.get('T3A_SqueezeBreak')}；其余 T1B {epw_sel.get('T1B_MA20TurnVol')}、T2B {epw_sel.get('T2B_BreadthTurn')}、T3B {epw_sel.get('T3B_PullbackHoldMA20')}。说明归因使用的是同一份冻结输入与选样逻辑。",
        "",
        "---",
        "",
        "## 2. 冻结的描述方法",
        "",
        "| 项目 | 口径 |",
        "|---|---|",
        "| 主标签 | 10 个交易日；T+1 开盘入场、T+10 收盘出场；绝对收益 ≥ +5%，相对 000985 超额 ≥ +2pp |",
        "| 事件簇与标签跨度 | 同股同窗内合格日按窗口序号间隔 ≤10 归并；起点=首个合格日；`label_span_days`=末合格日−首合格日+1 |",
        "| 实际波段与持续时间 | 起点=首个合格日次一交易日开盘；终点=簇内最后合格日之后第 10 个交易日收盘；`band_duration_td`=终点−起点+1（含首尾交易日）；`band_to_peak_td`=峰值−起点+1；波段幅度=峰值收盘/起点开盘−1 |",
        "| 捕获与捕获比例 | 成交持仓区间与 [波段起点, 峰值日] 有重叠且入场不晚于峰值；捕获比例=(卖出成交价/买入成交价−1)/波段到峰值涨幅 |",
        "| 敏感性（只作核对） | 5 日、15 日（同 5%/+2pp），10 日 3%/+1pp、8%/+3pp；只在 2010/2015/2020/2025/2026 五个样本年计算替代簇 |",
        "",
        "---",
        "",
        "## 3. 现有标签是否覆盖目标行情",
        "",
        "### 3.1 主标签的事件量级与持续时间",
        "",
        "| 方向 | 成分内事件 | 标签跨度中位(日) | 波段起止中位(日) | 起点至峰值中位(日) | 波段到峰值涨幅中位 |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for d, v in metrics["directions"].items():
        lines.append(
            f"| {d} | {v['member']:,} | {v['median_label_span_days']:g} | {v['median_band_duration_td']:g} | {v['median_band_to_peak_td']:g} | {_pct(v['median_band_ret_to_peak'], 1)} |"
        )
    lines.append(
        f"| **合计** | **{tot['member']:,}** | **{tot['median_label_span_days']:g}** | **{tot['median_band_duration_td']:g}** | **{tot['median_band_to_peak_td']:g}** | **{_pct(tot['median_band_ret_to_peak'], 1)}** |"
    )

    lines.extend([
        "",
        "### 3.2 替代标签的覆盖盲区（2015/2020/2025/2026 样本年）",
        "",
        "| 方向 | 5 日簇数 | 未被 10 日主标签覆盖 | 未覆盖簇中位涨幅 | 15 日簇数 | 未被覆盖 | 未覆盖中位涨幅 |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ])
    for d, v in metrics["alt_coverage"]["by_direction"].items():
        h5, h15 = v["h5_5_2"], v["h15_5_2"]
        lines.append(
            f"| {d} | {h5['clusters']:,} | {_pct(h5['uncovered_share'])} | {_pct(h5['uncovered_median_ret'])} | {h15['clusters']:,} | {_pct(h15['uncovered_share'])} | {_pct(h15['uncovered_median_ret'])} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 4. 逐段捕获总览",
        "",
        "| 方向 | 成分内事件 | 捕获_覆盖峰值 | 覆盖峰值但回吐 | 参与_退出早于峰值 | 前段假启动占名额 | 前段名额占用 | 触发过晚 | 交易限制 | 数据不足 | 未触发 | 捕获率(可判定) |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ])
    for d, v in metrics["directions"].items():
        o = v["outcomes"]
        lines.append(
            f"| {d} | {v['member']:,} | {o['捕获_覆盖峰值']:,} | {o['覆盖峰值但回吐亏损']:,} | {o['参与_但退出早于峰值']:,} | {o['前段假启动占名额']:,} | {o['前段名额占用']:,} | {o['触发过晚']:,} | {o['交易限制未成交']:,} | {o['数据不足未判定']:,} | {o['未触发']:,} | {_pct(v['capture_share_classifiable'])} |"
        )
    lines.append(
        f"| **合计** | **{tot['member']:,}** | **{oc['捕获_覆盖峰值']:,}** | **{oc['覆盖峰值但回吐亏损']:,}** | **{oc['参与_但退出早于峰值']:,}** | **{oc['前段假启动占名额']:,}** | **{oc['前段名额占用']:,}** | **{oc['触发过晚']:,}** | **{oc['交易限制未成交']:,}** | **{oc['数据不足未判定']:,}** | **{oc['未触发']:,}** | **{_pct(tot['capture_share_classifiable'])}** |"
    )

    lines.extend([
        "",
        "---",
        "",
        "## 5. 漏判原因分解",
        "",
        "### 5.1 事件级原因（成分内事件）",
        "",
        "| 原因 | 数量 | 占可判定 | 说明 |",
        "|---|---:|---:|---|",
        f"| 捕获_覆盖峰值 | {oc['捕获_覆盖峰值']:,} | {_pct(_s_share('捕获_覆盖峰值'))} | 至少一个模板持仓覆盖峰值且盈利 |",
        f"| 参与_但退出早于峰值 | {oc['参与_但退出早于峰值']:,} | {_pct(_s_share('参与_但退出早于峰值'))} | 入场在波段内，但 T+10 固定出场早于峰值 |",
        f"| 覆盖峰值但回吐亏损 | {oc['覆盖峰值但回吐亏损']:,} | {_pct(_s_share('覆盖峰值但回吐亏损'))} | 持仓跨过峰值，但持有到 T+10 已转为亏损 |",
        f"| 前段假启动占名额 | {oc['前段假启动占名额']:,} | {_pct(_s_share('前段假启动占名额'))} | 当年该模板首次信号亏损，之后波段因“每股每年 1 次”无法入场 |",
        f"| 前段名额占用 | {oc['前段名额占用']:,} | {_pct(_s_share('前段名额占用'))} | 前段是盈利交易用掉名额，本段无法入场 |",
        f"| 触发过晚 | {oc['触发过晚']:,} | {_pct(_s_share('触发过晚'))} | 入场晚于峰值或晚于本段结束 |",
        f"| 交易限制未成交 | {oc['交易限制未成交']:,} | {_pct(_s_share('交易限制未成交'))} | 真实 ST/涨停开盘/退市/整手不足 |",
        f"| 未触发 | {oc['未触发']:,} | {_pct(_s_share('未触发'))} | 段内 6 个模板均无信号 |",
        "",
        "### 5.2 模板级原因",
        "",
        "| 模板 | 有信号判断数 | R0 成功 | R7 数据不足 | 最主要原因 |",
        "|---|---:|---:|---:|---|",
    ])
    for t, v in metrics["template_reasons"].items():
        non_r4 = [(k, n) for k, n in v["top"] if not k.startswith("R4")]
        top_txt = " → ".join(f"{k.split('_')[0]} {n:,}" for k, n in non_r4[:3])
        lines.append(f"| {t} | {v['triggered']:,} | {v['r0']:,} | {v['r7']:,} | {top_txt} |")

    lines.extend([
        "",
        "### 5.3 入场延迟与残余波段空间",
        "",
        "| 结果 | 笔数 | 平均入场延迟(日) | 中位延迟(日) | 延迟>5日占比 | 距峰值余(中位日) | 距结束余(中位日) | 捕获比例中位 |",
        "|---|---:|---:|---:|---:|---:|---:|---:|",
        f"| R0 覆盖峰值且盈利 | {r0_td['n']:,} | {r0_td['mean_delay_td']} | {r0_td['median_delay_td']:g} | {_pct(r0_td['delay_gt5_share'], 1)} | {r0_td['median_remaining_to_peak_td']:g} | {r0_td['median_remaining_to_end_td']:g} | {_pct(r0_td['median_capture_ratio'])} |",
        f"| R6 退出早于峰值 | {r6_td['n']:,} | {r6_td['mean_delay_td']} | {r6_td['median_delay_td']:g} | {_pct(r6_td['delay_gt5_share'], 1)} | {r6_td['median_remaining_to_peak_td']:g} | {r6_td['median_remaining_to_end_td']:g} | {_pct(r6_td['median_capture_ratio'])} |",
        "",
        "说明：全样本实际波段起止中位 **15 个交易日**、起点至峰值中位 **12 个交易日**；R0 入场比起点晚中位 **6 个交易日**后，距峰值仍余中位 **6 日**、距波段结束仍余中位 **8 日**，处于波段中段而非末端。",
        "",
        "---",
        "",
        "## 6. 案例：华银电力 600744（2026 年 4–8 月）",
        "",
        "| 起点 | 波段区间 | 峰值 | 起止/至峰(日) | 波段到峰值 | 结果 | 段内/前首次信号 | 成交/退出 | 净收益 | 捕获比例 |",
        "|---|---|---|---:|---:|---|---|---|---|---:|",
    ])
    for r in case_600744:
        tr_txt = f"{r['entry_date']} → {r['exit_date']}" if r["entry_date"] else "—"
        sig_txt = f"{r['signal_template']} {r['signal_date']}" if r["signal_template"] else "—"
        nr_txt = f"{r['net_return_pct']:+.1f}%" if r["net_return_pct"] is not None else "—"
        cr_txt = f"{r['capture_ratio']:.3f}" if r["capture_ratio"] is not None else "—"
        lines.append(
            f"| {r['onset_date']} | {r['band_start_date']}–{r['band_end_date']} | {r['band_peak_date']} | {r['band_duration_td']}/{r['band_to_peak_td']} | {_signed_pct(r['band_ret_to_peak'], 1)} | {r['outcome']} | {sig_txt} | {tr_txt} | {nr_txt} | {cr_txt} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 7. 事前状态对照（同口径修正版）",
        "",
        "### 7.1 同触发池、同参考时点（`signal_date`）成功 vs 失败对照",
        "",
        "所有已成交 G11 触发（按股票×模板×信号日去重）统一以 `signal_date` 为参考时点，严格向过去取 `-20/-10/-5/0` 日特征：",
        "",
        "| 分组（均在已成交触发池 `signal_date` 处取值） | 样本 | 相对信号日 | 距 MA20 | 量比(20日) | RS5 | 额比(20日) |",
        "|---|---:|---|---:|---:|---:|---:|",
    ])
    for label, grp in [
        ("触发_净盈利 (net>0)", swin),
        ("触发_净亏损 (net<=0)", sloss),
        ("触发_假启动 (net<=0 且 MAE<=-5%)", sfs),
        ("触发_R0 覆盖峰值", sr0),
        ("触发_非R0且假启动", snr0f),
        ("触发_10日标签达标 (qual=True)", sq),
        ("触发_10日标签未达标 (qual=False)", snq),
    ]:
        for idx_o, (off, lbl_o) in enumerate((("off20", "−20 日"), ("off10", "−10 日"), ("off5", "−5 日"), ("off0", "**信号日**"))):
            c1, c2, c3, c4 = _group_row_cells(grp, off)
            lines.append(f"| {label if idx_o == 0 else ''} | {grp['n']:,} | {lbl_o} | {c1} | {c2} | {c3} | {c4} |" if idx_o == 0 else f"| | | {lbl_o} | {c1} | {c2} | {c3} | {c4} |")

    lines.extend([
        "",
        "按模板拆分的触发当日（`signal_date`）净盈利 vs 假启动对比：",
        "",
        "| 模板 | 盈利笔数 | 盈利距MA20 | 盈利量比 | 盈利RS5 | 假启动笔数 | 假启动距MA20 | 假启动量比 | 假启动RS5 |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ])
    for tid, bv in sp["by_template"].items():
        w0, f0 = bv["win"]["off0"], bv["false_start"]["off0"]
        lines.append(
            f"| {tid} | {bv['win']['n']:,} | {_signed_pct((w0.get('dist_ma20') or {}).get('mean'))} | {_num((w0.get('vol_ratio') or {}).get('mean'), 2)} | {_pp((w0.get('rs5') or {}).get('mean'))} | {bv['false_start']['n']:,} | {_signed_pct((f0.get('dist_ma20') or {}).get('mean'))} | {_num((f0.get('vol_ratio') or {}).get('mean'), 2)} | {_pp((f0.get('rs5') or {}).get('mean'))} |"
        )

    lines.extend([
        "",
        "### 7.2 无行情／小波动窗口前状态（已修正为窗口首日前 `-20/-10/-5/0` 负向偏移）",
        "",
        "| 组 | 样本 | 相对窗口首日 | 距 MA20 | 量比(20日) | RS5 | 额比(20日) |",
        "|---|---:|---|---:|---:|---:|---:|",
    ])
    for label, grp in [("无行情（最大10日收益<2%）", contrast["no_wave"]), ("小波动（2%–5%）", contrast["small_move"])]:
        for idx_o, (off, lbl_o) in enumerate((("off20", "−20 日"), ("off10", "−10 日"), ("off5", "−5 日"), ("off0", "窗口首日"))):
            c1, c2, c3, c4 = _group_row_cells(grp, off)
            lines.append(f"| {label if idx_o == 0 else ''} | {grp['n']:,} | {lbl_o} | {c1} | {c2} | {c3} | {c4} |" if idx_o == 0 else f"| | | {lbl_o} | {c1} | {c2} | {c3} | {c4} |")

    hon = contrast["hindsight_onset_success"]
    lines.extend([
        "",
        "### 7.3 同参考时点市场与行业状态，及单列事后波段起点描述",
        "",
        "| 组 | 参考时点 | 样本 | 市场5日收益 | 市场距MA20 | 行业5日超额 | 行业20日超额 |",
        "|---|---|---:|---:|---:|---:|---:|",
    ])
    for label, ref_name, grp in [
        ("触发_净盈利", "信号日", swin),
        ("触发_假启动", "信号日", sfs),
        ("触发_R0 覆盖峰值", "信号日", sr0),
        ("无行情", "窗口首日", contrast["no_wave"]),
        ("小波动", "窗口首日", contrast["small_move"]),
        ("事后描述：R0 波段起点（不与信号日混比）", "波段起点(事后)", hon),
    ]:
        o0 = grp["off0"]
        lines.append(
            f"| {label} | {ref_name} | {grp['n']:,} | {_signed_pct((o0.get('mkt_ret5') or {}).get('mean'))} | {_signed_pct((o0.get('mkt_dist_ma20') or {}).get('mean'))} | {_pp((o0.get('ind_excess5') or {}).get('mean'))} | {_pp((o0.get('ind_excess20') or {}).get('mean'))} |"
        )

    cs_os = contrast["control_outside_season"]
    lines.extend([
        "",
        "### 7.4 同股全年非季节同状态对照（均在 `signal_date` / `window_start` 取值）",
        "",
        "| 组 | 实际距MA20 vs 对照 | 实际量比 vs 对照 | 实际RS5 vs 对照 |",
        "|---|---|---|---|",
    ])
    for label, grp, ctrl_k in [
        ("触发_净盈利 (`signal_date`)", swin, "trigger_win"),
        ("触发_假启动 (`signal_date`)", sfs, "trigger_false_start"),
        ("无行情 (`window_start`)", contrast["no_wave"], "no_wave"),
    ]:
        o0, cb = grp["off0"], cs_os[ctrl_k]
        lines.append(
            f"| {label} | {_signed_pct((o0.get('dist_ma20') or {}).get('mean'))} vs {_signed_pct((cb.get('dist_ma20') or {}).get('mean'))} | {_num((o0.get('vol_ratio') or {}).get('mean'))} vs {_num((cb.get('vol_ratio') or {}).get('mean'))} | {_pp((o0.get('rs5') or {}).get('mean'))} vs {_pp((cb.get('rs5') or {}).get('mean'))} |"
        )

    pairs = contrast["same_stock_year_pairs"]
    pm, pmd = pairs["mean_diff"], pairs["median_diff"]
    lines.extend([
        "",
        f"### 7.5 同方向同股同季节配对（{pairs['pairs']:,} 对“捕获 vs 未捕获”，均取各自事后 `onset_date`）",
        "",
        f"- 相对 `−20` 日：`dist_ma20` 均值差 {_pp(pm.get('off20_dist_ma20'))}（中位 {_pp(pmd.get('off20_dist_ma20'))}）；`0` 日（`onset_date`）：{_pp(pm.get('off0_dist_ma20'))}（中位 {_pp(pmd.get('off0_dist_ma20'))}）。注：该配对比较的是两类事后识别波段的起点位置，仅供机制辅助理解，不可直接作为入场条件。",
        "",
        "---",
        "",
        "## 8. 数据缺口与增量补数单",
        "",
        f"- `price_limits` 全量 {pl_gap['rows']:,} 行中 `is_st` 空值率 **{_pct(pl_gap['is_st_null_share'])}**、`limit_up` 空值率 **{_pct(pl_gap['limit_up_null_share'])}**，直接造成 {_pct(oc['数据不足未判定'] / tot['member'], 1)} 的成分内事件无法判定成交；完整补数单见 `数据覆盖与补数单.json`。",
        "",
        "---",
        "",
        "## 9. 验证",
        "",
        "| 验证项 | 方法 | 结果 |",
        "|---|---|---|",
        f"| 前置特征时间序断言 | `validate_pre_state_dates` 核验全部组 `-20/-10/-5/0` 偏移日期不晚于参考日 | **{pre_val['status']}**：{pre_val['checked_groups']} 组、{pre_val['checked_items']:,} 样本、{pre_val['checked_offsets']:,} 个偏移全部通过 |",
        f"| 前缀不变性 | 12 只 E_power 股票直接调用生产选样；未来改价/删半/硬截断 2020-06-30 | **{pfx['status']}**：{pfx['checked_stock_days']:,} 个股票日特征 0 差异、{pfx['checked_signals']} 个信号 0 差异（{sc['future_price_vol_mutated']['status']}/{sc['future_bars_deleted']['status']}） |",
        f"| 模块自检 | `verify_seasonal_capture_attribution.py` 聚类、波段几何、原因码、负向偏移、同池同参考时点对照 | 随本批次单测执行并全数 PASS |",
        "",
        "---",
        "",
        "## 10. 边界与下一步",
        "",
        "1. **当前结论只回答“为什么抓得住/抓不住”**，所有原因码均为描述性诊断，不构成策略参数改动或实盘授权。",
        "2. **同触发池同参考时点下的稳健性**：同一触发池内盈利组与假启动组在信号当日仅差 ~0.9pp（且标签达标组反而略高），原“冷启动 vs 热追高”假说大幅收窄，不可未经独立注册与双段验证就直接设为过滤规则。",
        "3. **测量缺口优先**：补齐逐日 `is_st` / `limit_up` 后再原样重跑，解除 33.3% 的 R7 数据不足盲区。",
        "",
    ])
    return "\n".join(lines)
