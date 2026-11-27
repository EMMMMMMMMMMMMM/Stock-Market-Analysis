#!/usr/bin/env python3
"""计划03｜季节区间规律排查与受限事前条件验证（S0 / S1 / 受限 S2 · v2 返修版）CLI 入口。

输出至全新批次目录 plan03_s0_s2_20261127_v2，不覆盖 v1 产物，不进入 S3–S5 扣费成交模拟。
"""

import json
import pathlib
import sys

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s0_protocol_and_data import (
    SW_L1_NAMES,
    build_frozen_protocol,
    load_benchmarks_with_local_verification,
    load_calendar_and_holidays,
    load_stocks_adjusted,
)
from seasonal_research.s1_yearly_paths import (
    analyze_direction_yearly,
    analyze_sw_index_yearly,
    compute_forward_label,
    scan_31_sw_monthly_omission,
)
from seasonal_research.s2_precondition_audit import (
    FROZEN_TEMPLATES,
    compute_bench_regime_map,
    compute_causal_stock_features,
    run_s2_audit_for_direction,
    verify_prefix_invariance,
)
from seasonal_research.report_plan03 import write_plan03_deliverables


def run_plan03_s0_s2(run_id="plan03_s0_s2_20261127_v3"):
    """执行计划03 v3 可执行分支（S0/S1/受限S2）并输出至全新批次目录。"""
    protocol = build_frozen_protocol(run_id=run_id)
    cal = load_calendar_and_holidays()
    open_dates = cal["open_dates"]
    open_set = cal["open_set"]
    open_idx = cal["open_idx"]
    holiday_anchors = cal["holiday_anchors"]

    benchmarks, sw_indices, local_audit = load_benchmarks_with_local_verification(open_set)
    stocks, isolated_bars = load_stocks_adjusted(open_set)

    group_map = {"E": [], "C": [], "R": [], "T": []}
    for stem, st in sorted(stocks.items()):
        gid = st["meta"]["group_id"]
        if gid in group_map:
            group_map[gid].append(stem)

    dir_stems = {
        "E_power": group_map["E"],
        "C_coal": group_map["C"],
        "R_spring": group_map["R"],
        "R_labor": group_map["R"],
        "R_national": group_map["R"],
        "T_spring": group_map["T"],
        "T_labor": group_map["T"],
        "T_national": group_map["T"],
    }

    primary_bm = benchmarks["000985_spliced"]
    bench_regime = compute_bench_regime_map(primary_bm, open_dates)
    obs_windows = protocol["observation_windows"]

    # P1-1 专项回归核验：华能国际 SSE_600011 2010-06-10 按市场日历第10个交易日收益
    huaneng_recheck = compute_forward_label(
        stocks["SSE_600011"], "2010-06-10", 10, open_dates, open_idx, primary_bm, 0.05, 0.02
    )

    s1_stock_maps = {}
    s1_benchmark_comp = {}
    s1_sw_maps = {}
    for wid, wspec in obs_windows.items():
        stems = dir_stems[wid]
        s1_stock_maps[wid] = analyze_direction_yearly(
            wid, wspec, stems, stocks, open_dates, open_idx, holiday_anchors, primary_bm, horizon=10
        )
        s1_benchmark_comp[wid] = {
            bm_id: analyze_direction_yearly(
                wid, wspec, stems, stocks, open_dates, open_idx, holiday_anchors, benchmarks[bm_id], horizon=10
            )["total_event_clusters"]
            for bm_id in ["000985_spliced", "000985_p02_only", "000300", "000905"]
        }
        sw_code = wspec.get("sw_proxy")
        if sw_code and sw_code in sw_indices:
            s1_sw_maps[wid] = analyze_sw_index_yearly(
                wid, wspec, sw_code, sw_indices[sw_code], open_dates, open_idx, holiday_anchors, primary_bm, horizon=10
            )

    s1_cases = {
        "SSE_600744_华银电力": analyze_direction_yearly(
            "E_power", obs_windows["E_power"], ["SSE_600744"], stocks, open_dates, open_idx, holiday_anchors, primary_bm, horizon=10
        ),
        "SSE_601086_国芳集团_春节": analyze_direction_yearly(
            "R_spring", obs_windows["R_spring"], ["SSE_601086"], stocks, open_dates, open_idx, holiday_anchors, primary_bm, horizon=10
        ),
        "SSE_601086_国芳集团_五一": analyze_direction_yearly(
            "R_labor", obs_windows["R_labor"], ["SSE_601086"], stocks, open_dates, open_idx, holiday_anchors, primary_bm, horizon=10
        ),
        "SSE_601086_国芳集团_国庆": analyze_direction_yearly(
            "R_national", obs_windows["R_national"], ["SSE_601086"], stocks, open_dates, open_idx, holiday_anchors, primary_bm, horizon=10
        ),
    }

    s1_omission = scan_31_sw_monthly_omission(sw_indices, SW_L1_NAMES, primary_bm)

    all_target_stems = sorted({s for lst in dir_stems.values() for s in lst})
    feat_map = {s: compute_causal_stock_features(stocks[s], primary_bm) for s in all_target_stems}

    s2_results = {}
    for wid, wspec in obs_windows.items():
        s2_results[wid] = run_s2_audit_for_direction(
            wid, wspec, dir_stems[wid], stocks, feat_map, open_dates, open_idx,
            holiday_anchors, primary_bm, bench_regime,
            s1_stock_maps[wid]["_cluster_first_onsets"],
            s1_stock_maps[wid]["_cluster_member_days"],
            horizon=10,
        )

    # v3 前缀不变性：直接调用正式选样函数 select_causal_triggers_for_direction
    sample_prefix_stems = [
        s for s in ["SSE_600744", "SSE_601086", "SSE_600011", "SSE_601088", "SZSE_000007", "SSE_600754",
                    "SSE_601111", "SSE_600900", "SZSE_000501", "SSE_600009", "SSE_600027", "SSE_600188"]
        if s in stocks
    ]
    prefix_check = verify_prefix_invariance(
        sample_prefix_stems, stocks, primary_bm, open_dates,
        obs_windows["E_power"], holiday_anchors, cutoff_date="2020-06-30",
    )

    # v3 专项反例回归 1：华能国际 T1A 2010-06-30 删除未来 2010-07-14 退出报价后首次触发仍须锁定 2010-06-30
    from seasonal_research.s2_precondition_audit import select_causal_triggers_for_direction, pair_g11_with_controls
    st_hn = stocks["SSE_600011"]
    sel_orig = select_causal_triggers_for_direction(
        obs_windows["E_power"], ["SSE_600011"], {"SSE_600011": st_hn},
        {"SSE_600011": feat_map["SSE_600011"]}, open_dates, holiday_anchors, bench_regime,
    )
    t1a_2010_orig = [r["date"] for r in sel_orig["g11_selected"]["T1A_VolBreak20"] if r["year"] == 2010]
    keep_no_0714 = [i for i, d in enumerate(st_hn["dates"]) if d != "2010-07-14"]
    kd_hn = [st_hn["dates"][i] for i in keep_no_0714]
    st_hn_del = {
        "meta": st_hn["meta"], "dates": kd_hn, "date_to_idx": {d: j for j, d in enumerate(kd_hn)},
        "open": [st_hn["open"][i] for i in keep_no_0714],
        "close": [st_hn["close"][i] for i in keep_no_0714],
        "volume": [st_hn["volume"][i] for i in keep_no_0714],
    }
    feat_hn_del = compute_causal_stock_features(st_hn_del, primary_bm)
    sel_del = select_causal_triggers_for_direction(
        obs_windows["E_power"], ["SSE_600011"], {"SSE_600011": st_hn_del},
        {"SSE_600011": feat_hn_del}, open_dates, holiday_anchors, bench_regime,
    )
    t1a_2010_del = [r["date"] for r in sel_del["g11_selected"]["T1A_VolBreak20"] if r["year"] == 2010]

    # v3 专项反例回归 2：华能国际 T3A 2014-05-19(above_ma20) 绝不匹配 2014-01-10(below_ma20)
    t3a_g11_2014 = [r for r in sel_orig["g11_selected"]["T3A_SqueezeBreak"] if r["year"] == 2014]
    t3a_g01_2014 = [r for r in sel_orig["g01_selected"]["T3A_SqueezeBreak"] if r["year"] == 2014]
    t3a_g11_v = [{**r, "excess": 0.01} for r in t3a_g11_2014]
    t3a_g01_v = [{**r, "excess": 0.0} for r in t3a_g01_2014]
    t3a_pair_check = pair_g11_with_controls(t3a_g11_v, t3a_g01_v, {}, {})

    v3_counterexample_checks = {
        "huaneng_t1a_2010_delete_0714": {
            "orig_2010_trigger_date": t1a_2010_orig,
            "after_delete_2010_07_14_trigger_date": t1a_2010_del,
            "invariant": (t1a_2010_orig == t1a_2010_del == ["2010-06-30"]),
        },
        "huaneng_t3a_2014_g01_state_match": {
            "g11_2014": [(r["date"], r["stock_state"]) for r in t3a_g11_2014],
            "g01_2014": [(r["date"], r["stock_state"]) for r in t3a_g01_2014],
            "paired_g01_count": len(t3a_pair_check["paired_g01"]),
            "unmatched_g01_count": t3a_pair_check["unmatched_g01"],
            "cross_state_rejected": (len(t3a_pair_check["paired_g01"]) == 0 and t3a_pair_check["unmatched_g01"] == len(t3a_g11_2014)),
        },
    }
    prefix_check["v3_counterexample_checks"] = v3_counterexample_checks

    frozen_inputs = {
        "plan02_standardized_batch": "backtest/data_seasonal_activation/ds_20261127_v1/standardized",
        "plan02_business_hash": "bb505bcf137db6fbfbcc89f0eb948fcadb5ba67caff658bec81ff49c0ec776e6",
        "stock_group_counts_used": {k: len(v) for k, v in group_map.items()},
        "local_cache_verified_reuse": local_audit,
        "data_isolations": {
            "non_calendar_bars_isolated": isolated_bars,
            "holiday_fixes": cal["isolations"]["holiday_new_year_dup_pk_corrected_in_memory"],
        },
    }

    trial_registry = {
        "total_frozen_templates": len(FROZEN_TEMPLATES),
        "directions_evaluated": list(obs_windows.keys()),
        "templates": FROZEN_TEMPLATES,
        "note": "v3 正式选样彻底与未来标签解耦（未来缺报价不释放首次触发名额），且 G01 严格按 (stock, year, mkt_regime, stock_state) 四元配对。",
    }

    out_dir = REPO_ROOT / "backtest/output_rotation_research" / run_id
    delivery = write_plan03_deliverables(
        out_dir, run_id, protocol, frozen_inputs, trial_registry,
        local_audit, isolated_bars, huaneng_recheck, s1_stock_maps, s1_cases,
        s1_benchmark_comp, s1_sw_maps, s1_omission, s2_results, prefix_check,
    )

    summary = {
        "run_id": run_id,
        "huaneng_2010_06_10": {
            "entry_date": huaneng_recheck.get("entry_date"),
            "exit_date": huaneng_recheck.get("exit_date"),
            "ret_pct": round(huaneng_recheck["ret"] * 100.0, 2) if huaneng_recheck.get("ret") is not None else None,
            "qualifies": huaneng_recheck.get("qualifies"),
        },
        "v3_counterexample_checks": v3_counterexample_checks,
        "prefix_invariance": prefix_check["status"],
        "prefix_scenarios": prefix_check["scenarios"],
        "output_dir": delivery["output_dir"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return summary


if __name__ == "__main__":
    run_plan03_s0_s2()
