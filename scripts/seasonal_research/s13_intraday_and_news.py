"""S13 盘中择时/选股贡献拆分、VWAP 独立诊断与 Pack C 政策消息 PIT 对齐模块。"""

from __future__ import annotations

import json
import pathlib
import statistics
from typing import Any

from seasonal_research.s12_pressure_events import build_frozen_protocol as build_s12_protocol
from seasonal_research.s12_pressure_gates import run_gate1_information_test
from seasonal_research.s13_execution_and_stats import simulate_basket_event


def _hhmm_to_min(hhmm: str) -> int:
    hh, mm = hhmm.split(":")
    return int(hh) * 60 + int(mm)


def _compute_vwap_at_cutoff(bars: list[dict[str, Any]], cutoff_hhmm: str) -> tuple[float | None, float | None]:
    """按累计成交额除以累计成交股数计算截至 cutoff_hhmm 的盘中 VWAP 与最新价。"""
    c_min = _hhmm_to_min(cutoff_hhmm)
    cum_amt = 0.0
    cum_vol = 0.0
    last_close: float | None = None
    for b in bars:
        t = str(b.get("time", ""))
        if len(t) < 5 or _hhmm_to_min(t[:5]) > c_min:
            continue
        amt = b.get("amount")
        vol = b.get("volume")
        cls = b.get("close")
        if amt is not None and vol is not None and float(amt) >= 0.0 and float(vol) >= 0.0:
            cum_amt += float(amt)
            cum_vol += float(vol)
        if cls is not None and float(cls) > 0:
            last_close = float(cls)
    if cum_vol <= 0 or cum_amt <= 0 or last_close is None:
        return None, last_close
    return cum_amt / cum_vol, last_close


def load_event_day_minutes_only(
    minute_dir: pathlib.Path,
    target_dates: set[str],
    target_codes: set[str],
) -> dict[str, dict[str, list[dict[str, Any]]]]:
    """精准加载指定事件日与候选股的 5 分钟线（不扫描无关历史日期，秒级完成）。"""
    out: dict[str, dict[str, list[dict[str, Any]]]] = {}
    if not minute_dir.exists():
        return out
    for fp in sorted(minute_dir.glob("*.json")):
        stem = fp.stem
        if stem not in target_codes:
            continue
        raw = json.loads(fp.read_text(encoding="utf-8"))
        fields = raw.get("fields", [])
        if not fields or "rows" not in raw:
            continue
        d_idx = fields.index("trade_date") if "trade_date" in fields else 0
        t_idx = fields.index("time") if "time" in fields else 1
        c_idx = fields.index("close") if "close" in fields else 5
        v_idx = fields.index("volume") if "volume" in fields else 6
        a_idx = fields.index("amount") if "amount" in fields else 7
        by_day: dict[str, list[dict[str, Any]]] = {}
        for row in raw["rows"]:
            d = str(row[d_idx])
            if d not in target_dates:
                continue
            by_day.setdefault(d, []).append({
                "time": str(row[t_idx]),
                "close": row[c_idx],
                "volume": row[v_idx],
                "amount": row[a_idx],
            })
        if by_day:
            out[stem] = by_day
    return out


def _summarize_s12_subset(
    label: str,
    timing_tag: str,
    subset_events: list[dict[str, Any]],
    universe: dict[str, Any],
    s12_proto: dict[str, Any],
    cutoff_date: str,
) -> dict[str, Any]:
    """在 S12 事件子集上复用 Gate1 逻辑计算 A/B/C/D 与 C-B / C-D。"""
    if not subset_events:
        return {
            "label": label,
            "timing_tag": timing_tag,
            "event_count": 0,
            "event_dates": [],
            "gate1_status": "NO_EVENTS",
            "group_means_pct": None,
            "C_minus_B_mean_pp": None,
            "C_minus_B_ci95": [None, None],
            "C_minus_B_p": None,
            "C_minus_D_mean_pp": None,
            "C_minus_D_ci95": [None, None],
            "C_minus_A_mean_pp": None,
            "c_percentile_in_b_100seeds": None,
        }
    g1 = run_gate1_information_test(universe, subset_events, s12_proto, cutoff_date=cutoff_date, n_boot=500)
    gm = g1.get("group_means_pct") or {}
    pc = g1.get("paired_comparisons") or {}
    return {
        "label": label,
        "timing_tag": timing_tag,
        "event_count": g1.get("eventN", 0),
        "event_dates": [ev["event_date"] for ev in subset_events],
        "gate1_status": g1.get("gate1_status"),
        "group_means_pct": {
            "A": gm.get("A_ret_pct"),
            "B": gm.get("B_mean_ret_pct"),
            "C": gm.get("C_ret_pct"),
            "D": gm.get("D_ret_pct"),
        },
        "C_minus_B_mean_pp": pc.get("C_minus_B_event", {}).get("mean"),
        "C_minus_B_ci95": pc.get("C_minus_B_event", {}).get("ci95"),
        "C_minus_B_p": pc.get("C_minus_B_event", {}).get("p_two_sided"),
        "C_minus_D_mean_pp": pc.get("C_minus_D_event", {}).get("mean"),
        "C_minus_D_ci95": pc.get("C_minus_D_event", {}).get("ci95"),
        "C_minus_A_mean_pp": pc.get("C_minus_A_event", {}).get("mean"),
        "c_percentile_in_b_100seeds": pc.get("c_percentile_in_b_100seeds"),
    }


def run_s12_timing_vs_selection(
    s12_baseline_dir: pathlib.Path,
    minute_dir: pathlib.Path,
    universe: dict[str, Any],
    power_daily_map: dict[str, dict[str, Any]],
    open_dates: list[str],
    open_idx: dict[str, int],
    s12_start: str = "2020-01-01",
    cutoff_date: str = "2026-11-26",
) -> dict[str, Any]:
    """在已复现验证的 S12 电力 28 批事件上分清择时与选股贡献，并做单案例与 VWAP 独立诊断。"""
    s12_proto = build_s12_protocol(start_date=s12_start, cutoff_date=cutoff_date)
    em_path = s12_baseline_dir / "events_manifest.json"
    em = json.loads(em_path.read_text(encoding="utf-8"))
    events = em.get("events", [])

    # 1. 基线全量 28 批
    baseline = _summarize_s12_subset("S12_BASELINE_ALL", "14:30_causal", events, universe, s12_proto, cutoff_date)

    # 2. 14:30 因果板块状态（严格只使用 t-1 收盘已知特征）与 15:00 收盘确认板块状态
    ev_prev_a3b: list[dict[str, Any]] = []
    ev_prev_not_a3b: list[dict[str, Any]] = []
    ev_prev_a1: list[dict[str, Any]] = []
    ev_prev_not_a1: list[dict[str, Any]] = []
    ev_close_a3b: list[dict[str, Any]] = []
    ev_close_not_a3b: list[dict[str, Any]] = []
    ev_close_b: list[dict[str, Any]] = []
    ev_close_not_b: list[dict[str, Any]] = []
    intraday_half_above_open_events: list[dict[str, Any]] = []

    target_dates: set[str] = set()
    target_codes: set[str] = set()

    for ev in events:
        d = ev["event_date"]
        target_dates.add(d)
        idx = open_idx.get(d)
        prev_d = open_dates[idx - 1] if idx is not None and idx > 0 else None
        prev_rec = power_daily_map.get(prev_d, {}) if prev_d else {}
        cur_rec = power_daily_map.get(d, {})

        (ev_prev_a3b if (prev_rec.get("A3") is True and prev_rec.get("B") is True) else ev_prev_not_a3b).append(ev)
        (ev_prev_a1 if prev_rec.get("A1") is True else ev_prev_not_a1).append(ev)
        (ev_close_a3b if (cur_rec.get("A3") is True and cur_rec.get("B") is True) else ev_close_not_a3b).append(ev)
        (ev_close_b if cur_rec.get("B") is True else ev_close_not_b).append(ev)

        cands = ev.get("candidates", [])
        for c in cands:
            target_codes.add(str(c["code"]))
        above_open = sum(
            1 for c in cands
            if c.get("intraday_ret_to_1430") is not None and float(c["intraday_ret_to_1430"]) > 0.0
        )
        if cands and above_open > len(cands) / 2.0:
            intraday_half_above_open_events.append({
                "event_date": d,
                "above_open_count": above_open,
                "comparable_count": len(cands),
                "ratio_pct": round(100.0 * above_open / len(cands), 2),
                "event_obj": ev,
            })

    # 3. 单案例明细（不据此推断策略有效）
    single_cases_report: list[dict[str, Any]] = []
    for item in intraday_half_above_open_events:
        sub = _summarize_s12_subset(
            f"SINGLE_CASE_1430_ABOVE_OPEN_{item['event_date']}",
            "14:30_causal_single_case_only",
            [item["event_obj"]],
            universe,
            s12_proto,
            cutoff_date,
        )
        single_cases_report.append({
            "event_date": item["event_date"],
            "above_open_count": item["above_open_count"],
            "comparable_count": item["comparable_count"],
            "ratio_pct": item["ratio_pct"],
            "note": "原 28 批中仅此 1 批满足 14:30 过半候选股回到开盘价上方；单列案例，不据此推断策略有效。",
            "group_means_pct": sub["group_means_pct"],
            "C_minus_B_mean_pp": sub["C_minus_B_mean_pp"],
        })

    # 4. #35/#63 VWAP 独立诊断（仅精准加载 28 批事件日的 5 分钟线）
    stock_min_map = load_event_day_minutes_only(minute_dir, target_dates, target_codes)
    vwap_above_1430_rets: list[float] = []
    vwap_below_1430_rets: list[float] = []
    vwap_above_1030_rets: list[float] = []
    vwap_below_1030_rets: list[float] = []
    vwap_valid_pairs = 0
    trade_cache: dict[tuple[str, str, int, float], dict[str, Any]] = {}

    for ev in events:
        d = ev["event_date"]
        above_1430_codes: list[str] = []
        below_1430_codes: list[str] = []
        above_1030_codes: list[str] = []
        below_1030_codes: list[str] = []
        for c in ev.get("candidates", []):
            code = str(c["code"])
            bars = stock_min_map.get(code, {}).get(d, [])
            if not bars:
                continue
            vw14, px14 = _compute_vwap_at_cutoff(bars, "14:30")
            if vw14 is not None and px14 is not None:
                vwap_valid_pairs += 1
                (above_1430_codes if px14 > vw14 else below_1430_codes).append(code)
            vw10, px10 = _compute_vwap_at_cutoff(bars, "10:30")
            if vw10 is not None and px10 is not None:
                (above_1030_codes if px10 > vw10 else below_1030_codes).append(code)

        if above_1430_codes and below_1430_codes:
            r_ab = simulate_basket_event(d, above_1430_codes, universe, 5, 1.0, 10000.0, 10.0, cutoff_date, trade_cache)
            r_bl = simulate_basket_event(d, below_1430_codes, universe, 5, 1.0, 10000.0, 10.0, cutoff_date, trade_cache)
            if r_ab["outcome_status"] == "COMPLETE" and r_bl["outcome_status"] == "COMPLETE":
                vwap_above_1430_rets.append(float(r_ab["net_ret_pct"]))
                vwap_below_1430_rets.append(float(r_bl["net_ret_pct"]))

        if above_1030_codes and below_1030_codes:
            r_ab10 = simulate_basket_event(d, above_1030_codes, universe, 5, 1.0, 10000.0, 10.0, cutoff_date, trade_cache)
            r_bl10 = simulate_basket_event(d, below_1030_codes, universe, 5, 1.0, 10000.0, 10.0, cutoff_date, trade_cache)
            if r_ab10["outcome_status"] == "COMPLETE" and r_bl10["outcome_status"] == "COMPLETE":
                vwap_above_1030_rets.append(float(r_ab10["net_ret_pct"]))
                vwap_below_1030_rets.append(float(r_bl10["net_ret_pct"]))

    vwap_diag = {
        "claim_ids": ["#35", "#63"],
        "conflict_handling": "第35、63条对低点方向存在矛盾，已排除出主检验；此处仅对两条共有的价格与累计均价(cum_amount/cum_volume)关系做独立诊断。",
        "coverage_window": f"{s12_start}..{cutoff_date} (仅限电力 5 分钟数据覆盖的 28 批事件)",
        "valid_stock_day_vwap_obs": vwap_valid_pairs,
        "at_1430": {
            "paired_events": len(vwap_above_1430_rets),
            "above_vwap_mean_net_pct": round(statistics.mean(vwap_above_1430_rets), 4) if vwap_above_1430_rets else None,
            "below_vwap_mean_net_pct": round(statistics.mean(vwap_below_1430_rets), 4) if vwap_below_1430_rets else None,
            "above_minus_below_pp": (
                round(statistics.mean(vwap_above_1430_rets) - statistics.mean(vwap_below_1430_rets), 4)
                if vwap_above_1430_rets
                else None
            ),
        },
        "at_1030": {
            "paired_events": len(vwap_above_1030_rets),
            "above_vwap_mean_net_pct": round(statistics.mean(vwap_above_1030_rets), 4) if vwap_above_1030_rets else None,
            "below_vwap_mean_net_pct": round(statistics.mean(vwap_below_1030_rets), 4) if vwap_below_1030_rets else None,
            "above_minus_below_pp": (
                round(statistics.mean(vwap_above_1030_rets) - statistics.mean(vwap_below_1030_rets), 4)
                if vwap_above_1030_rets
                else None
            ),
        },
    }

    return {
        "minute_coverage_summary": {
            "start_date": s12_start,
            "cutoff_date": cutoff_date,
            "s12_baseline_dir": str(s12_baseline_dir.name),
            "total_events_detected": len(events),
        },
        "baseline_all_28": baseline,
        "causal_1430_with_t_minus_1_state": {
            "prev_A3_AND_B": _summarize_s12_subset("PREV_t1_A3_AND_B", "14:30_causal", ev_prev_a3b, universe, s12_proto, cutoff_date),
            "prev_NOT_A3_AND_B": _summarize_s12_subset("PREV_t1_NOT_A3_AND_B", "14:30_causal", ev_prev_not_a3b, universe, s12_proto, cutoff_date),
            "prev_A1_TRUE": _summarize_s12_subset("PREV_t1_A1_TRUE", "14:30_causal", ev_prev_a1, universe, s12_proto, cutoff_date),
            "prev_A1_NOT_TRUE": _summarize_s12_subset("PREV_t1_A1_NOT_TRUE", "14:30_causal", ev_prev_not_a1, universe, s12_proto, cutoff_date),
        },
        "close_1500_joint_confirmation": {
            "close_A3_AND_B": _summarize_s12_subset("CLOSE_t_A3_AND_B", "15:00_close", ev_close_a3b, universe, s12_proto, cutoff_date),
            "close_NOT_A3_AND_B": _summarize_s12_subset("CLOSE_t_NOT_A3_AND_B", "15:00_close", ev_close_not_a3b, universe, s12_proto, cutoff_date),
            "close_B_TRUE": _summarize_s12_subset("CLOSE_t_B_TRUE", "15:00_close", ev_close_b, universe, s12_proto, cutoff_date),
            "close_B_NOT_TRUE": _summarize_s12_subset("CLOSE_t_B_NOT_TRUE", "15:00_close", ev_close_not_b, universe, s12_proto, cutoff_date),
        },
        "single_case_1430_half_above_open": single_cases_report,
        "vwap_diagnostic_35_63": vwap_diag,
    }


def _next_open_date_after(date_str: str, open_dates: list[str]) -> str | None:
    """严格 PIT：仅含日期的政策消息映射到发布日之后的下一个交易日。"""
    for d in open_dates:
        if d > date_str:
            return d
    return None


def run_pack_c_news_diagnostic(
    std_root: pathlib.Path,
    open_dates: list[str],
    open_idx: dict[str, int],
    events_by_dir: dict[str, dict[str, Any]],
    eval_by_dir_cell: dict[tuple[str, str], list[dict[str, Any]]],
) -> dict[str, Any]:
    """按 PIT 发布日期对齐 pack_C/C05_events.json，严格区分有消息、无事件与覆盖不足。"""
    c05_path = std_root / "pack_C" / "C05_events.json"
    if not c05_path.exists():
        return {"status": "DATA_INSUFFICIENT", "reason": "pack_C/C05_events.json 缺失", "events_total": 0}
    raw = json.loads(c05_path.read_text(encoding="utf-8"))
    fields = raw.get("fields", [])
    rows = [dict(zip(fields, r)) for r in raw.get("rows", [])]

    pub_dates = [str(r.get("published_date", "")) for r in rows if r.get("published_date")]
    cov_start = min(pub_dates) if pub_dates else None
    cov_end = max(pub_dates) if pub_dates else None

    pit_news: list[dict[str, Any]] = []
    for r in rows:
        pdate = str(r.get("published_date", ""))
        prec = str(r.get("time_precision", "date")).lower()
        if not pdate:
            continue
        avail_d = _next_open_date_after(pdate, open_dates) if prec == "date" else (
            pdate if pdate in open_idx else _next_open_date_after(pdate, open_dates)
        )
        if avail_d is None:
            continue
        pit_news.append({
            "published_date": pdate,
            "time_precision": prec,
            "pit_available_date": avail_d,
            "pit_available_idx": open_idx[avail_d],
            "affected_groups": str(r.get("affected_groups", r.get("group_id", "ALL"))),
            "title": str(r.get("title", r.get("event_name", "")))[:80],
        })

    dir_stats: dict[str, Any] = {}
    for did, ev_bundle in events_by_dir.items():
        group_id = did.split("_")[0]
        eval_map = {e["event_date"]: e for e in eval_by_dir_cell.get((did, "A3_AND_B"), [])}
        has_news: list[float] = []
        no_event: list[float] = []
        incomplete_cov: list[float] = []
        counts = {"HAS_PUBLISHED_NEWS": 0, "NO_EVENT_IN_COVERAGE": 0, "COVERAGE_INCOMPLETE_OR_OUTSIDE": 0}
        for ev in ev_bundle.get("A3_AND_B", []):
            d = ev["event_date"]
            e_idx = open_idx.get(d)
            ev_ret = eval_map.get(d, {}).get("net_ret_pct")
            if cov_start is None or cov_end is None or d < cov_start or d > cov_end or e_idx is None:
                counts["COVERAGE_INCOMPLETE_OR_OUTSIDE"] += 1
                if ev_ret is not None:
                    incomplete_cov.append(float(ev_ret))
                continue
            matched = [
                n for n in pit_news
                if (e_idx - 5) <= n["pit_available_idx"] <= e_idx
                and (group_id in n["affected_groups"] or "ALL" in n["affected_groups"].upper())
            ]
            if matched:
                counts["HAS_PUBLISHED_NEWS"] += 1
                if ev_ret is not None:
                    has_news.append(float(ev_ret))
            else:
                counts["NO_EVENT_IN_COVERAGE"] += 1
                if ev_ret is not None:
                    no_event.append(float(ev_ret))
        dir_stats[did] = {
            "counts": counts,
            "has_news_mean_net_pct": round(statistics.mean(has_news), 4) if has_news else None,
            "no_event_mean_net_pct": round(statistics.mean(no_event), 4) if no_event else None,
            "outside_coverage_mean_net_pct": round(statistics.mean(incomplete_cov), 4) if incomplete_cov else None,
        }

    return {
        "status": "PARTIAL_COVERAGE_DIAGNOSTIC_ONLY",
        "source_file": "pack_C/C05_events.json",
        "total_c05_records": len(rows),
        "pit_mapped_records": len(pit_news),
        "coverage_window": [cov_start, cov_end],
        "pit_rule": "time_precision=='date' 严格映射至 published_date 之后的下一个开市交易日；覆盖窗口外单列为 COVERAGE_INCOMPLETE_OR_OUTSIDE。",
        "by_direction": dir_stats,
    }
