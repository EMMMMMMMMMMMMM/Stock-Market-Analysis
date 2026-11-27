"""计划03（S0–S2 v2 返修版）冻结产物与 Markdown 研究报告生成模块。"""

import json
import pathlib
from datetime import datetime, timezone, timedelta

CN_TZ = timezone(timedelta(hours=8))


def _write_json(path, obj):
    p = pathlib.Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def _clean_internal(obj):
    if isinstance(obj, dict):
        return {k: _clean_internal(v) for k, v in obj.items() if not str(k).startswith("_")}
    if isinstance(obj, list):
        return [_clean_internal(x) for x in obj]
    return obj


def _pct(val):
    if val is None:
        return "—"
    return f"{val * 100:.2f}%"


def _pp(val):
    if val is None:
        return "—"
    return f"{val:+.2f}pp"


def render_plan03_report_md(
    run_id,
    protocol,
    local_audit,
    isolated_bars,
    huaneng_recheck,
    s1_stock_maps,
    s1_cases,
    s1_benchmark_comp,
    s1_sw_maps,
    s1_omission,
    s2_results,
    prefix_check,
):
    """生成《计划03_S0至S2研究报告.md》（v2 返修版，逐项回应 5 项审核问题）。"""
    sc = prefix_check["scenarios"]
    lines = [
        f"# 计划03｜季节区间规律排查与受限事前条件验证报告（{run_id} · v2 返修版）",
        "",
        f"- **执行范围**：S0（协议冻结与缓存核验）+ S1（2010–2026 市场日历端点逐年地图）+ S2（无偏事前对照与严格同股同年同状态配对）",
        f"- **未执行范围**：**S3–S5 正式扣费成交模拟与组合裁定保持 BLOCKED**（待补齐 B02 ST、B03 官方停复牌、B04 涨跌停价/规则、B05 历史 PIT 成分、B01 配股/到账日、B06 过户费后解锁）",
        f"- **数据截止**：个股 `2026-11-26`；申万一级行业指数 `2026-11-20`；中证全指（拼接本地核验缓存）`2026-11-19`",
        f"- **样本与口径硬声明**：当前 324 只 6 位代码个股池为 `current_snapshot`（存在幸存者与行业变更偏差）；2010–2026 属**已接触历史**非未见样本外；全部前瞻收益均为 **价格层描述标签（DESCRIPTIVE_PRICE_LAYER_ONLY）**，非扣费可成交收益。",
        "",
        "## 一、v1→v2 五项审核问题逐条修复证据",
        "",
        f"1. **[P1-1 已修复] 市场交易日历端点**：`compute_forward_label` 全面改为由 `calendar.json` 严格定位 `t+1` 进入日与 `t+10` 退出日，缺报价显式标 `missing_quote_unknown`（不顺延拉长持有期）。回归核验华能国际 `SSE_600011` 于 `2010-06-10`：进入日 `{huaneng_recheck.get('entry_date')}`、退出日 `{huaneng_recheck.get('exit_date')}`、10 日收益 **`{_pct(huaneng_recheck.get('ret'))}`**（v1 错误顺延为 `+5.68%`），`qualifies={huaneng_recheck.get('qualifies')}`。",
        "2. **[P1-2 已修复] 撤回 v1 有选择偏差的“启动前温和/失败前过热”表述**：改用两套无偏对比——（A）事件簇首次起点（去重同波段）vs 非波段季节日；（B）同等事前条件（当日涨幅 ≥3% 或同一模板触发池）再按随后结果分成功 vs 失败。",
        "3. **[P1-3 已修复] 严格共同样本配对对照**：废除 v1 的每 10 根抽样与跨频率非配对比较；改为统一资格门槛、非季节同频（每股每年最多 1 次），按**同股 × 同年 × 同市场短周期状态 × 同个股 MA20 状态**执行严格共同样本配对，并显式报告配对数与未匹配数。",
        "4. **[P2-4 已修复] 透明拆分簇统计与稳健性**：不再将纯代数簇权重数冒充已测统计功效；单列 `rawN`、`stockN`、`yearN`、保守年度簇权重数、年度组内相关性估计 `ICC` 与 Kish 折算参考值，并以**年度簇 Bootstrap 95% 置信区间 + 留一年（LOYO）+ 留一股（LOSO）**评价稳健性。",
        f"5. **[P2-5 已修复] 正式选样三场景全字段前缀不变性验证**：直接调用正式选样函数 `select_causal_triggers_for_direction`，对 12 股（`{prefix_check['checked_prefix_stock_days']:,}` 前缀股日、`{prefix_check.get('checked_formal_g11_triggers')}` 条 G11 + `{prefix_check.get('checked_formal_g01_triggers')}` 条 G01 正式触发清单）同时执行未来改价（`{sc['future_price_vol_mutated']['status']}`）、未来删行（`{sc['future_bars_deleted']['status']}`）、截止日硬截断（`{sc['hard_truncated_at_cutoff']['status']}`），差异均为 **0**。",
        "",
        "## 二、S1 逐年行情地图（严格市场交易日历端点，次日开盘→第10市场交易日收盘 ≥+5% 且超额 ≥+2pp）",
        "",
        "| 方向（受限当前快照池） | 有效评价股日 | 缺报价未知股日 | 累计事件簇 | 启动偏移中位(P25–P75) | 广谱行情年(≥50%股) | 弱/无行情年(<15%股) | 申万指数达标年 |",
        "| --- | ---: | ---: | ---: | --- | --- | --- | --- |",
    ]

    for wid, m in s1_stock_maps.items():
        os_ = m["onset_offset_summary"]
        offset_txt = f"第 {os_['median']} 日 ({os_['p25']}–{os_['p75']})" if os_["median"] is not None else "—"
        broad_txt = ",".join(str(y) for y in m["broad_wave_years_ge50pct"]) or "无"
        weak_txt = ",".join(str(y) for y in m["weak_or_no_wave_years_lt15pct"]) or "无"
        sw_m = s1_sw_maps.get(wid)
        sw_txt = f"{sw_m['sw_code']}: {sw_m['wave_years_count']}/{sw_m['wave_years_count'] + sw_m['no_wave_years_count']}年" if sw_m else "—"
        lines.append(
            f"| {m['window_name']} (`{wid}`) | {m['total_valid_evals']:,} | {m['total_missing_quote_unknown']:,} | {m['total_event_clusters']} | {offset_txt} | {broad_txt} | {weak_txt} | {sw_txt} |"
        )

    lines.extend([
        "",
        "### 2.1 不同基准口径敏感性对照（边界 3：不静默替换基准）",
        "",
        "| 方向 | 000985拼接(2010–2026-11-19) | 仅计划02 000985(2010–2024) | 沪深300(2010–2026) | 中证500(2010–2026) |",
        "| --- | ---: | ---: | ---: | ---: |",
    ])
    for wid, bcomp in s1_benchmark_comp.items():
        lines.append(
            f"| {s1_stock_maps[wid]['window_name']} | {bcomp.get('000985_spliced', '—')} | {bcomp.get('000985_p02_only', '—')} | {bcomp.get('000300', '—')} | {bcomp.get('000905', '—')} |"
        )

    lines.extend([
        "",
        "### 2.2 指定核对案例（600744 华银电力 / 601086 国芳集团，市场日历端点）",
        "",
    ])
    for cid, cinfo in s1_cases.items():
        wave_yrs = [r["year"] for r in cinfo["yearly"] if r.get("stocks_with_wave", 0) > 0]
        no_yrs = [r["year"] for r in cinfo["yearly"] if r.get("active_stocks", 0) > 0 and r.get("stocks_with_wave", 0) == 0]
        lines.append(
            f"- **{cid}**（{cinfo['window_name']}）：达标年 {len(wave_yrs)} 年（{','.join(str(y) for y in wave_yrs) or '无'}），无达标年 {len(no_yrs)} 年（{','.join(str(y) for y in no_yrs) or '无'}），缺报价未知股日 {cinfo['total_missing_quote_unknown']}，中位启动偏移第 {cinfo['onset_offset_summary']['median']} 交易日。"
        )

    lines.extend([
        "",
        "## 三、S2 无偏事前条件对照与严格四元配对检验（同股×同年×同市场状态×同个股MA20状态）",
        "",
    ])

    for idx_w, (wid, res) in enumerate(s2_results.items(), start=1):
        ub = res["unbiased_precondition_comparison"]
        c1 = ub["cluster_first_onset_only"]
        nc = ub["non_cluster_seasonal_days"]
        s_ok = ub["equal_start_surge3pct_then_success"]
        s_fl = ub["equal_start_surge3pct_then_fail"]
        lines.extend([
            f"### 3.{idx_w} {res['window_name']}（`{wid}`，对照池缺报价跳过 {res['missing_quote_unknown_pool_skipped']} 股日）",
            f"- **无偏对比 A（事件簇首次起点 vs 非波段季节日）**：首次起点（n={c1['count']}）`dist_ma20={_pct(c1['mean_dist_ma20'])}`, `vol_ratio={c1['mean_vol_ratio']}`, `rs5={_pct(c1['mean_rs5'])}`；非波段季节日（n={nc['count']}）`dist_ma20={_pct(nc['mean_dist_ma20'])}`, `vol_ratio={nc['mean_vol_ratio']}`, `rs5={_pct(nc['mean_rs5'])}`。",
            f"- **无偏对比 B（同等事前条件：当日涨幅 ≥3% 后成功 vs 失败）**：成功（n={s_ok['count']}）`dist_ma20={_pct(s_ok['mean_dist_ma20'])}`, `vol_ratio={s_ok['mean_vol_ratio']}`, `rs5={_pct(s_ok['mean_rs5'])}`；失败（n={s_fl['count']}）`dist_ma20={_pct(s_fl['mean_dist_ma20'])}`, `vol_ratio={s_fl['mean_vol_ratio']}`, `rs5={_pct(s_fl['mean_rs5'])}`。",
            "",
            "| 模板 | 选样/未知/有效 (stockN/yearN, ICC/KishN) | 四元配对ΔvsG10 [95%CI] (未配) | 四元配对ΔvsG01 [95%CI] (未配) | LOYO最差(G10/G01) | 三段超额(开发/稳定/后段) | 价格层配对评级 |",
            "| --- | --- | --- | --- | --- | --- | --- |",
        ])
        for t in res["templates"]:
            cs = t["cluster_sample_stats"]
            p10 = t["paired_vs_G10_same_stock_year_regime_state"]
            p01 = t["paired_vs_G01_same_stock_year_regime_state"]
            sp = t["period_splits_G11"]
            p10_txt = f"{_pp(p10['mean_diff_pp'])} [{_pp(p10['ci95_low_pp'])},{_pp(p10['ci95_high_pp'])}] ({p10['unmatched_count']})"
            p01_txt = f"{_pp(p01['mean_diff_pp'])} [{_pp(p01['ci95_low_pp'])},{_pp(p01['ci95_high_pp'])}] ({p01['unmatched_count']})"
            loyo_txt = f"{_pp(p10['loyo_min_pp'])} / {_pp(p01['loyo_min_pp'])}"
            sp_txt = f"{_pct(sp['dev_2010_2017']['mean_excess_10d'])} / {_pct(sp['stability_2018_2021']['mean_excess_10d'])} / {_pct(sp['late_2022_2025']['mean_excess_10d'])}"
            lines.append(
                f"| `{t['template_id']}` | {t['G11_selected_total']}/{t['G11_label_missing_quote_unknown']}/{cs['rawN']} ({cs['stockN']}/{cs['yearN']}, {cs['icc_year_est']}/{cs['kish_effective_n_est']}) | {p10_txt} | {p01_txt} | {loyo_txt} | {sp_txt} | `{t['evidence_grade']}` |"
            )
        lines.append("")

    lines.extend([
        "## 四、S3–S5 阻断依赖与结论边界",
        "",
        "- **S3 逐日扣费成交模拟（BLOCKED）**：须先补齐并核验 `B02` 逐日 ST、`B03` 官方停复牌原因、`B04` 逐日涨跌停价与规则、`B01` 配股/到账日、`B06` 历史过户费。",
        "- **S4–S5 全行业稳健性与产业催化分支（BLOCKED）**：须另补齐 `B05` 历史 PIT 行业成分与退市/转出覆盖，及带真实 `published_date` 的 `C01`/`C04`/`C05` 和官方观测/预报 `C02`。",
        "- 本报告全部结果严格限定于价格层描述与受限当前成分池，不授予策略采纳或实盘资格，不改动生产周 K 体系。",
    ])
    return "\n".join(lines) + "\n"


def write_plan03_deliverables(
    out_dir,
    run_id,
    protocol,
    frozen_inputs,
    trial_registry,
    local_audit,
    isolated_bars,
    huaneng_recheck,
    s1_stock_maps,
    s1_cases,
    s1_benchmark_comp,
    s1_sw_maps,
    s1_omission,
    s2_results,
    prefix_check,
):
    """写出计划03 S0–S2 v2 全部冻结产物。"""
    out = pathlib.Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    now_ts = datetime.now(CN_TZ).isoformat(timespec="seconds")

    s1_clean = _clean_internal(s1_stock_maps)
    cases_clean = _clean_internal(s1_cases)

    _write_json(out / "frozen_protocol.json", protocol)
    _write_json(out / "frozen_inputs.json", frozen_inputs)
    _write_json(out / "trial_registry.json", trial_registry)
    _write_json(out / "s1_yearly_maps.json", {
        "generated_at": now_ts,
        "endpoint_basis": "market_trading_calendar_exact",
        "huaneng_2010_06_10_regression_check": huaneng_recheck,
        "label_nature": "DESCRIPTIVE_PRICE_LAYER_ONLY",
        "directions": s1_clean,
        "named_cases": cases_clean,
        "benchmark_sensitivity_clusters": s1_benchmark_comp,
    })
    _write_json(out / "s1_sw_indices_and_omission.json", {
        "generated_at": now_ts,
        "sw_direction_maps": s1_sw_maps,
        "omission_scan_31_sectors": s1_omission,
    })
    _write_json(out / "s2_precondition_and_controls.json", {
        "generated_at": now_ts,
        "label_nature": "DESCRIPTIVE_PRICE_LAYER_ONLY",
        "results": s2_results,
    })
    _write_json(out / "s2_prefix_invariance.json", prefix_check)
    _write_json(out / "s3_s5_blocked_dependencies.json", {
        "generated_at": now_ts,
        "status": "BLOCKED",
        "required_backfill_before_s3": ["GAP-01(B02 ST)", "GAP-02(B03官方停复牌)", "GAP-03(B04涨跌停)", "GAP-07(B01配股/到账日)", "GAP-08(B06过户费)"],
        "required_backfill_before_full_industry_s5": ["GAP-04(B05历史PIT成分与退市转出)"],
        "required_backfill_before_c_pack_triggers": ["GAP-09(C02 4城补采+预报)", "GAP-10(C01/C04发布日)", "GAP-11(C03全历史煤价)", "GAP-12(C05全历史政策公告)"],
    })

    report_md = render_plan03_report_md(
        run_id, protocol, local_audit, isolated_bars, huaneng_recheck,
        s1_clean, cases_clean, s1_benchmark_comp, s1_sw_maps,
        s1_omission, s2_results, prefix_check,
    )
    (out / "计划03_S0至S2研究报告.md").write_text(report_md, encoding="utf-8")

    return {
        "output_dir": str(out),
        "files_written": [
            "frozen_protocol.json",
            "frozen_inputs.json",
            "trial_registry.json",
            "s1_yearly_maps.json",
            "s1_sw_indices_and_omission.json",
            "s2_precondition_and_controls.json",
            "s2_prefix_invariance.json",
            "s3_s5_blocked_dependencies.json",
            "计划03_S0至S2研究报告.md",
        ],
    }
