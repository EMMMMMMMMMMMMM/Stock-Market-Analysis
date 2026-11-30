"""计划03 阶段六执行器：波段捕获与漏判归因（只读诊断，不改生产规则、不新增参数扫描）。

用法：
  python scripts/research_seasonal_capture_attribution.py --directions E_power C_coal
  python scripts/research_seasonal_capture_attribution.py            # 全量 8 方向
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import pathlib
import statistics
import sys
import traceback
from collections import Counter, defaultdict

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

from seasonal_research.s0_protocol_and_data import build_frozen_protocol, load_calendar_and_holidays
from seasonal_research.s1_yearly_paths import get_window_dates_for_year
from seasonal_research.s2_precondition_audit import compute_bench_regime_map, compute_causal_stock_features
from seasonal_research.s3_loader_v2 import load_v2_universe
from seasonal_research.s3_execution_v2 import execute_signal_v2, select_v2_triggers_and_controls
from seasonal_research.s6_capture_attribution import attribute_axis, build_trade_ledger, summarize_reasons
from seasonal_research.s6_data_coverage import audit_all, audit_table
from seasonal_research.s6_diagnostics import (build_pre_state, control_summary, prefix_invariance, same_stock_year_pairs,
                                              segment_table, spot_checks, state_control_table, summarize_group,
                                              validate_pre_state_dates)
from seasonal_research.s6_episode_axis import WIN_GROUP_MAP, build_direction_axis, load_sw_index
from seasonal_research.s6_report import (OUTCOME_COLS, compute_report_metrics, render_attribution_report_md,
                                         summarize_by_template)

DATASET_ID = "ds_20261128_v2"
DEFAULT_RUN_ID = "plan03_capture_attribution_20261129_v2"
STD = ROOT / "backtest/data_seasonal_activation" / DATASET_ID / "standardized"
INDUSTRY_CODE = {"E": "801160", "C": "801950", "R": "801200", "T": "801210"}


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def frozen_description_protocol(proto, run_id):
    """登记“描述性”口径：标签/聚类/波段几何/捕获规则；声明不改模板与参数。"""
    return {
        "analysis_id": run_id,
        "dataset_id": DATASET_ID,
        "base_protocol_id": f"{proto['schema_version']}|{proto['dataset_id']}|{proto['stock_cutoff_trade_date']}",
        "purpose": "解释季节行情何时启动、现有冻结规则为何抓住或错过；诊断用途，非策略搜索",
        "not_a_parameter_scan": True,
        "label_frozen": {
            "horizon_td": 10, "abs_min": 0.05, "excess_min_vs_000985": 0.02,
            "entry": "T+1 开盘", "exit": "T+10 收盘", "cluster_merge_gap_td": 10,
            "sensitivity_only": [[5, 0.05, 0.02], [15, 0.05, 0.02], [10, 0.03, 0.01], [10, 0.08, 0.03]],
            "sensitivity_years": [2010, 2015, 2020, 2025, 2026],
        },
        "band_geometry": {
            "start": "首次合格日次一交易日开盘", "end": "簇内最后合格日之后第 10 个交易日收盘",
            "peak": "区间内最高收盘所在日", "ret_to_peak": "峰值收盘/起点开盘-1",
            "label_span_days": "末合格日-首合格日+1",
            "band_duration_td": "band_end_date-band_start_date+1（交易日）",
            "band_to_peak_td": "band_peak_date-band_start_date+1（交易日）",
        },
        "capture_rule": "成交持仓区间与 [band_start, peak] 有重叠且入场不晚于峰值",
        "reason_codes": {
            "R0": "持仓覆盖峰值且盈利（成功捕获）", "R1": "段内全模板未触发",
            "R2": "触发晚于峰值或晚于本段结束", "R3a": "前段净亏损交易占用当年唯一名额",
            "R3b": "前段盈利交易占用当年唯一名额", "R4": "事件发生日不在该方向 PIT 成分内",
            "R5": "触发但真实交易限制未成交", "R6": "参与但退出早于波段峰值",
            "R8": "持仓覆盖峰值但持有到亏损（回吐）", "R7": "数据不足/右端截断/涨跌停不可核验",
        },
        "no_strategy_parameter_change": ["6 个冻结模板不变", "H=10 不变", "每股每年每模板 1 次入场不变",
                                        "观察窗口与交易日历不变", "费用/滑点/涨跌停/ST 规则不变"],
        "agentflow": "不启动",
    }


def label_coverage_audit(axis):
    """核对主标签覆盖：主簇 vs 5/15 日敏感性、3%/8% 阈值；仅统计 PIT 成分内事件。"""
    main = [e for e in axis["episodes"] if e.get("member_on_onset")]
    sens_keys = ["h5_5_2", "h15_5_2", "h10_3_1", "h10_8_3"]
    out = {"episodes_pit_member": len(main), "episodes_all": len(axis["episodes"]), "by_year": {}, "onset_sensitivity": {}}
    for k in sens_keys:
        sub = [e for e in main if (e.get("sens_onset_qualifies") or {}).get(k) is not None]
        out["onset_sensitivity"][k] = {
            "episodes_with_check": len(sub),
            "onset_also_qualifies": sum(1 for e in sub if (e.get("sens_onset_qualifies") or {}).get(k)),
            "share": round(sum(1 for e in sub if (e.get("sens_onset_qualifies") or {}).get(k)) / len(sub), 4) if sub else None,
        }
    for yr in sorted({e["year"] for e in main}):
        sub = [e for e in main if e["year"] == yr]
        out["by_year"][str(yr)] = {
            "episodes": len(sub),
            "median_span_days": statistics.median([e["span_days"] for e in sub]) if sub else None,
            "median_label_span_days": statistics.median([e.get("label_span_days", e["span_days"]) for e in sub]) if sub else None,
            "median_band_duration_td": statistics.median([e["band_duration_td"] for e in sub if e.get("band_duration_td") is not None]) if sub else None,
            "median_band_to_peak_td": statistics.median([e["band_to_peak_td"] for e in sub if e.get("band_to_peak_td") is not None]) if sub else None,
            "median_band_ret_to_peak": round(statistics.median([e["band_ret_to_peak"] for e in sub if e["band_ret_to_peak"] is not None]), 4) if sub else None,
        }
    return out


def coverage_and_gap_list(uni):
    """核查 C01–C05 与 B 包关键表的可用时点，并量化涨跌停/成交额缺口；生成结构化补数单。"""
    cov = audit_all(
        STD, STD / "pack_A/calendar.json", STD / "pack_B/missing_bars.json",
        STD / "pack_B/suspension_records.json", STD / "pack_B/capital.json",
        next((STD / "pack_B/price_limits").glob("*.json"), None),
    )
    # 涨跌停状态与成交额的真实缺口
    n_rows = n_is_st_null = n_lu_null = 0
    for p in (STD / "pack_B/price_limits").glob("*.json"):
        obj = json.loads(p.read_text(encoding="utf-8"))
        f = {k: i for i, k in enumerate(obj["fields"])}
        for r in obj["rows"]:
            n_rows += 1
            n_is_st_null += r[f["is_st"]] is None
            n_lu_null += r[f["limit_up"]] is None
    amt_null = sum(1 for st in uni["stocks_hfq"].values() for a in st["amount"] if a is None)
    amt_all = sum(len(st["amount"]) for st in uni["stocks_hfq"].values())
    cov["pack_B"]["price_limits_gap"] = {
        "rows": n_rows, "is_st_null": n_is_st_null, "limit_up_null": n_lu_null,
        "is_st_null_share": round(n_is_st_null / n_rows, 4), "limit_up_null_share": round(n_lu_null / n_rows, 4),
    }
    cov.setdefault("pack_A", {})["amount_gap"] = {"rows": amt_all, "null": amt_null, "null_share": round(amt_null / amt_all, 4)}
    cov["补数单"] = [
        {"对象": "全 A 股逐日涨跌停/ST 状态（pack_B price_limits）", "时间范围": "2010-01-01–2026-11-26",
         "频率": "日频", "字段": ["date", "code", "prev_close", "is_st", "limit_pct", "limit_up", "limit_down", "no_limit"],
         "用途": "解除 REJECT_UNVERIFIABLE_LIMIT_STATUS 造成的成交不可判定，区分真实交易限制与测量缺口",
         "现状": f"is_st 空值率 {round(n_is_st_null / n_rows, 4):.2%}，limit_up 空值率 {round(n_lu_null / n_rows, 4):.2%}"},
        {"对象": "发电量/用电量月度发布日历（C01）", "时间范围": "2010–2021（当前只有 2022 后有 published_date）",
         "频率": "月频 + 发布日/时", "字段": ["series_id", "period_end", "published_date", "published_time", "time_precision", "value", "yoy"],
         "用途": "让 2010–2021 的电力供需机制可按当时时点回放，避免用事后修订值触发"},
        {"对象": "重点城市日度天气预报存档（C02）", "时间范围": "2010–2020（当前预报仅 2021 起）",
         "频率": "日频，至少提前 1/3/7 天", "字段": ["region", "issued_date", "issued_time", "target_start", "variable", "value"],
         "用途": "检验高温/寒潮—负荷—电力行情链条在 2010–2020 的可执行性"},
        {"对象": "动力煤现货/长协价格序列（C03）", "时间范围": "2010–2026",
         "频率": "日频", "字段": ["series_id", "date", "price", "unit", "published_date", "published_time"],
         "用途": "煤价—火电利润机制在 2016 前后供给侧改革与 2021 限价阶段的连续回放"},
        {"对象": "节假日出行/预订高频指标（C04）", "时间范围": "2010–2026",
         "频率": "日频或周频", "字段": ["date", "region", "metric", "value", "published_date"],
         "用途": "五一/国庆旅游行情的“预订—客流—股价”时点对齐；当前只有低频社零与 EMI 口径"},
        {"对象": "公司层面经营公告与事件（C05）", "时间范围": "2010–2026",
         "频率": "事件级，含精确到分钟的发布时间", "字段": ["code", "announcement_id", "title", "published_date", "published_time", "event_type", "summary_fact"],
         "用途": "区分“公告前已启动”与“公告驱动”；当前只有标题级信息，缺正文事实与事件类型标签"},
    ]
    return cov


def alternative_label_coverage(dirs, years, win_map, uni, feat_map, cal, axes):
    """核对主标签覆盖：在样本年计算 5/15 日替代标签的独立事件簇，统计未被主标签覆盖的簇。"""
    import bisect
    from seasonal_research.s6_episode_axis import build_episodes_for_stock
    covered_td = 10
    out = {"years": years, "covered_td": covered_td, "alternatives": ["h5_5_2", "h15_5_2"], "by_direction": {}}
    for wid in dirs:
        spec = win_map[wid]
        main_pos = {}
        for e in axes[wid]["episodes"]:
            main_pos.setdefault((e["stock"], e["year"]), []).append(
                [e["onset_win_pos"] + i for i in range(len(e["member_days"]))])
        stats = {alt: {"clusters": 0, "uncovered": 0, "uncovered_rets": []} for alt in out["alternatives"]}
        for yr in years:
            w_dates = get_window_dates_for_year(spec, yr, uni["open_dates"], cal["holiday_anchors"])
            for stem in axes[wid]["universe_stems"]:
                st = uni["stocks_hfq"][stem]
                flat = sorted(p for cl in main_pos.get((stem, yr), []) for p in cl)
                for alt, h, a, e in (("h5_5_2", 5, 0.05, 0.02), ("h15_5_2", 15, 0.05, 0.02)):
                    res = build_episodes_for_stock(stem, st, uni["benchmarks"]["000985"], cal["open_dates"],
                                                   cal["open_idx"], w_dates, horizon=h, abs_min=a, excess_min=e)
                    for ep in res["episodes"]:
                        stats[alt]["clusters"] += 1
                        t = ep["onset_win_pos"]
                        i = bisect.bisect_left(flat, t - covered_td)
                        cov = i < len(flat) and flat[i] <= t + covered_td
                        if not cov:
                            stats[alt]["uncovered"] += 1
                            if ep["band_ret_to_peak"] is not None:
                                stats[alt]["uncovered_rets"].append(ep["band_ret_to_peak"])
        out["by_direction"][wid] = {
            alt: {"clusters": v["clusters"], "uncovered": v["uncovered"],
                  "uncovered_share": round(v["uncovered"] / v["clusters"], 4) if v["clusters"] else None,
                  "uncovered_median_ret": round(statistics.median(v["uncovered_rets"]), 4) if v["uncovered_rets"] else None}
            for alt, v in stats.items()}
    return out


def _write_csv(path, rows, cols):
    with open(path, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        for r in rows:
            w.writerow({k: ("" if r.get(k) is None else r.get(k)) for k in cols})


def run(args):
    run_id = args.run_id
    out_dir = ROOT / "backtest/output_rotation_research" / run_id
    proto = build_frozen_protocol(dataset_id=DATASET_ID, run_id=run_id)
    win_map = proto["observation_windows"]
    cal = load_calendar_and_holidays()
    uni = load_v2_universe(STD)
    bench = uni["benchmarks"]["000985"]
    feat_map = {s: compute_causal_stock_features(v, bench) for s, v in uni["stocks_hfq"].items()}
    regime = compute_bench_regime_map(bench, cal["open_dates"])
    bench_dates = sorted(bench)
    sw_by_group = {g: load_sw_index(STD, INDUSTRY_CODE[g]) for g in ("E", "C", "R", "T")}
    ctx = {
        "bench": bench, "bench_dates": bench_dates, "bench_idx": {d: i for i, d in enumerate(bench_dates)},
        "sw": sw_by_group, "sw_dates": {g: sorted(b) for g, b in sw_by_group.items()},
        "sw_idx": {g: {d: i for i, d in enumerate(sorted(b))} for g, b in sw_by_group.items()},
        "group_of": WIN_GROUP_MAP,
    }

    dirs = args.directions or list(win_map.keys())
    axes, attributions, ledger_all, selections, runtimes = {}, [], {}, {}, {}
    for wid in dirs:
        import time
        t0 = time.time()
        spec, group = win_map[wid], WIN_GROUP_MAP[wid]
        sw = load_sw_index(STD, INDUSTRY_CODE[group])
        axis = build_direction_axis(wid, spec, uni, feat_map, bench, cal["open_dates"], cal["open_idx"],
                                    cal["holiday_anchors"], sw, regime)
        axes[wid] = axis
        sel = select_v2_triggers_and_controls(wid, spec, uni, feat_map, regime, mode="pit")
        selections[wid] = {k: len(v) for k, v in sel["g11_selected"].items()} | {"controls_g01": sum(len(v) for v in sel["g01_selected"].values())}
        ledger = build_trade_ledger(sel["g11_selected"], lambda s, d: execute_signal_v2(s, d, 10, uni),
                                    uni, 10, bench, cal["open_dates"], cal["open_idx"])
        for k, v in ledger.items():
            ledger_all[(k[0], k[1], k[2], wid)] = v
        att = attribute_axis(wid, axis, sel["g11_selected"], ledger, cal["open_dates"], cal["open_idx"])
        attributions.append(att)
        runtimes[wid] = {"seconds": round(time.time() - t0, 1), "episodes": len(axis["episodes"]),
                         "selected_triggers": sum(len(v) for v in sel["g11_selected"].values())}
        print(f"[{wid}] episodes={len(axis['episodes'])} triggers={runtimes[wid]['selected_triggers']} {runtimes[wid]['seconds']}s", flush=True)

    reason_summary = summarize_reasons(attributions)
    label_cov = {a["direction"]: label_coverage_audit(axes[a["direction"]]) for a in attributions}
    alt_cov = alternative_label_coverage(dirs, [2015, 2020, 2025, 2026], win_map, uni, feat_map, cal, axes)
    seg_rows = segment_table(attributions, uni)
    case_600744 = [r for r in seg_rows if r["stock"] == "SSE_600744" and r["year"] == 2026]

    # 事前状态：同触发池同参考时点（signal_date）成功 vs 失败 + 无行情/小波动负偏移 + 同股全年同状态对照
    pre = build_pre_state(attributions, axes, ledger_all, uni, feat_map, cal, ctx)
    pre_date_validation = validate_pre_state_dates(pre, cal["open_idx"])
    season_days = set()
    for wid in dirs:
        spec = win_map[wid]
        for yr in range(2010, 2027):
            season_days.update(get_window_dates_for_year(spec, yr, uni["open_dates"], cal["holiday_anchors"]))
    ctrl = state_control_table(uni, feat_map, regime, season_days)
    sp = pre["same_pool_at_signal_date"]
    contrast = {
        "definitions": {
            "same_pool_at_signal_date": "同一已成交 G11 触发池（按股票/模板/信号日去重），统一在 signal_date 处向过去取 -20/-10/-5/0 日特征",
            "trigger_win": "已成交触发且 net_return_pct > 0",
            "trigger_loss": "已成交触发且 net_return_pct <= 0",
            "trigger_false_start": "已成交触发且 net_return_pct <= 0 且 MAE <= -5%",
            "trigger_r0": "在至少一个波段实现 R0_持仓覆盖峰值 的已成交触发",
            "trigger_non_r0_false": "未实现 R0 且满足假启动口径的已成交触发",
            "trigger_label_qual": "触发日后 10 日描述标签达标（+5% 且超额 +2pp）",
            "trigger_label_nonqual": "触发日后 10 日描述标签未达标",
            "hindsight_onset_success": "事后波段起点描述（参考时点为 onset_date，仅作波段特征描述，不得与 signal_date 口径直接对比）",
            "no_wave": "该股票该年在窗口内最大 10 日收益 < 2%（以窗口首日为参考日，严格向过去偏移 -20/-10/-5/0）",
            "small_move": "最大 10 日收益在 [2%,5%)（以窗口首日为参考日，严格向过去偏移 -20/-10/-5/0）",
            "control": "同股、同（市场状态, 个股状态）在全年非季节窗口的均值",
        },
        "same_pool_at_signal_date": {
            "trigger_win": summarize_group(sp["trigger_win"]),
            "trigger_loss": summarize_group(sp["trigger_loss"]),
            "trigger_false_start": summarize_group(sp["trigger_false_start"]),
            "trigger_r0": summarize_group(sp["trigger_r0"]),
            "trigger_non_r0_false": summarize_group(sp["trigger_non_r0_false"]),
            "trigger_label_qual": summarize_group(sp["trigger_label_qual"]),
            "trigger_label_nonqual": summarize_group(sp["trigger_label_nonqual"]),
            "by_template": summarize_by_template(sp["all_filled"]),
            "counts": {k: len(v) for k, v in sp.items()},
        },
        "hindsight_onset_success": summarize_group(pre["hindsight_onset_success"]),
        "no_wave": summarize_group(pre["no_wave"]),
        "small_move": summarize_group(pre["small_move"]),
        "counts": {
            "same_pool_all_filled": len(sp["all_filled"]),
            "trigger_win": len(sp["trigger_win"]),
            "trigger_loss": len(sp["trigger_loss"]),
            "trigger_false_start": len(sp["trigger_false_start"]),
            "trigger_r0": len(sp["trigger_r0"]),
            "hindsight_onset_success": len(pre["hindsight_onset_success"]),
            "no_wave": len(pre["no_wave"]),
            "small_move": len(pre["small_move"]),
        },
        "control_outside_season": {
            "trigger_win": control_summary(sp["trigger_win"], ctrl, uni, feat_map, regime, "signal_date"),
            "trigger_loss": control_summary(sp["trigger_loss"], ctrl, uni, feat_map, regime, "signal_date"),
            "trigger_false_start": control_summary(sp["trigger_false_start"], ctrl, uni, feat_map, regime, "signal_date"),
            "trigger_r0": control_summary(sp["trigger_r0"], ctrl, uni, feat_map, regime, "signal_date"),
            "no_wave": control_summary(pre["no_wave"], ctrl, uni, feat_map, regime, "window_start"),
            "small_move": control_summary(pre["small_move"], ctrl, uni, feat_map, regime, "window_start"),
        },
        "same_stock_year_pairs": same_stock_year_pairs(attributions),
    }

    # 抽查：12 只股票上直接跑生产选样，验证未来不改过去
    sample = [s for s in sorted(uni["sec_meta"]) if uni["sec_meta"][s].get("group_id") == "E"][:12]
    try:
        prefix = prefix_invariance(uni, feat_map, cal, "E_power", win_map["E_power"], sample)
    except Exception as e:  # noqa: BLE001
        prefix = {"status": "ERROR", "error": repr(e), "trace": traceback.format_exc()[-1500:]}
    spots = spot_checks(attributions, axes, ledger_all)
    cov = coverage_and_gap_list(uni)
    verify_receipt = {"pre_state_dates": pre_date_validation, "prefix_invariance": prefix, "spot_checks": spots}
    report_metrics = compute_report_metrics(attributions, alt_cov, label_cov)
    report_md = render_attribution_report_md(run_id, report_metrics, contrast, case_600744, cov, verify_receipt, selections)

    out_dir.mkdir(parents=True, exist_ok=True)
    protocol = frozen_description_protocol(proto, run_id)
    protocol["inputs_sha256"] = {
        "protocol": sha256_file(ROOT / "backtest/output_rotation_research/plan03_s0_s2_20261127_v3/frozen_protocol.json")
        if (ROOT / "backtest/output_rotation_research/plan03_s0_s2_20261127_v3/frozen_protocol.json").exists() else None,
        "calendar": sha256_file(STD / "pack_A/calendar.json"),
        "securities": sha256_file(STD / "pack_A/securities.json"),
        "holidays": sha256_file(STD / "pack_A/holidays.json"),
    }
    (out_dir / f"分析协议_波段捕获与漏判归因_{run_id}.json").write_text(json.dumps(protocol, ensure_ascii=False, indent=1), encoding="utf-8")
    (out_dir / "summary.json").write_text(json.dumps({
        "analysis_id": run_id,
        "direction_reason_summary": reason_summary, "label_coverage": label_cov,
        "yearly_axis_status": {d: axes[d]["yearly"] for d in dirs},
        "selections": selections, "runtimes": runtimes,
    }, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
    (out_dir / "事前状态对照.json").write_text(json.dumps(contrast, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
    (out_dir / "标签覆盖敏感性.json").write_text(json.dumps(alt_cov, ensure_ascii=False, indent=1), encoding="utf-8")
    (out_dir / "案例_600744_2026.json").write_text(json.dumps(case_600744, ensure_ascii=False, indent=1), encoding="utf-8")
    (out_dir / "数据覆盖与补数单.json").write_text(json.dumps(cov, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
    (out_dir / "验证回执.json").write_text(json.dumps(verify_receipt, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
    (out_dir / "报告指标.json").write_text(json.dumps(report_metrics, ensure_ascii=False, indent=1), encoding="utf-8")
    (out_dir / "报告_季节区间波段捕获与漏判归因.md").write_text(report_md, encoding="utf-8")
    _write_csv(out_dir / "逐段对照表.csv", seg_rows, list(seg_rows[0].keys()) if seg_rows else ["direction"])
    pre_rows = []
    for a in attributions:
        for r in a["episode_rows"]:
            for off in (20, 10, 5, 0):
                f = r.get(f"pre_{off}d") or {}
                m = r.get(f"pre_{off}d_mkt") or {}
                ind = r.get(f"pre_{off}d_ind") or {}
                pre_rows.append({"direction": a["direction"], "stock": r["stock"], "year": r["year"],
                                 "onset_date": r["onset_date"], "offset_td": -off if off else 0,
                                 "pre_date": r.get(f"pre_{off}d_date"),
                                 "dist_ma20": f.get("dist_ma20"), "vol_ratio": f.get("vol_ratio"),
                                 "rs5": f.get("rs5"), "amt_ratio": f.get("amt_ratio"), "std20": f.get("std20"),
                                 "mkt_ret5": m.get("ret5"), "mkt_dist_ma20": m.get("dist_ma20"),
                                 "ind_excess5": ind.get("excess5"), "ind_excess20": ind.get("excess20")})
    _write_csv(out_dir / "逐段预特征.csv", pre_rows, ["direction", "stock", "year", "onset_date", "offset_td", "pre_date",
                                                    "dist_ma20", "vol_ratio", "rs5", "amt_ratio", "std20", "mkt_ret5",
                                                    "mkt_dist_ma20", "ind_excess5", "ind_excess20"])
    reason_rows = []
    for d, v in reason_summary.items():
        row = {"direction": d, "episodes": v["episodes"]}
        row.update({c: v["outcome_counts"].get(c, 0) for c in OUTCOME_COLS})
        row["captured_share_raw"] = v["captured_share"]
        reason_rows.append(row)
    _write_csv(out_dir / "原因汇总.csv", reason_rows, list(reason_rows[0].keys()))
    for a in attributions:
        slim = [{"direction": a["direction"], **{k: v for k, v in row.items() if not k.startswith("pre_")}} for row in a["episode_rows"]]
        (out_dir / f"episodes_{a['direction']}.json").write_text(json.dumps(slim, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
        _write_csv(out_dir / f"template_detail_{a['direction']}.csv", a["template_detail"], sorted({k for row in a["template_detail"] for k in row}))
    print("written", out_dir)
    return {"summary": reason_summary, "label_coverage": label_cov, "prefix": prefix, "coverage": cov, "report_metrics": report_metrics}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--directions", nargs="*", default=None)
    ap.add_argument("--run-id", default=DEFAULT_RUN_ID)
    run(ap.parse_args())
