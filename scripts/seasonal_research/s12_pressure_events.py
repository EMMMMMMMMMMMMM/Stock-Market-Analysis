"""季节窗口内共同抛压后承接辨识研究：协议冻结、板块序列选择、事件识别与承接评分。"""

from __future__ import annotations

import hashlib
import json
import math
import pathlib
from typing import Any

from seasonal_research.s12_pressure_data_audit import is_complete_minute_day, is_confirmed_suspended
from seasonal_research.s12_pressure_minute_loader import parse_frequency_minutes


def build_frozen_protocol(
    start_date: str = "2010-01-01",
    cutoff_date: str = "2026-11-26",
) -> dict[str, Any]:
    """构造并冻结唯一预注册实验协议（非参数网格，查看未来收益前落盘）。"""
    core = {
        "schema_version": "pressure_absorption_protocol_v1",
        "protocol_version": "1.0.1",
        "study_name": "季节窗口内共同抛压后的承接辨识研究",
        "independence_declaration": (
            "本实验采用独立板块日内抛压事件，不以 MACD 金叉为必要条件，不改变周 K B/S V4.1 生产体系，"
            "不重新优化已停步的 S11 第3日强弱排序原型，不复用已证伪的筹码松动代理预警。"
        ),
        "research_scope": {
            "start_date": start_date,
            "cutoff_date": cutoff_date,
            "seasonal_mmdd": ["04-01", "08-31"],
            "universe_mode": "PIT_S_SW_POWER_E",
            "historical_contact_note": "2010-2026 全部既有历史均属历史探索，不得改称为独立样本外。",
        },
        "sector_sequence_policy": {
            "primary_source": "SW801160_MINUTE",
            "fallback_source": "FIXED_PIT_EW_MINUTE",
            "fallback_selection_rule": "仅在看收益前由数据完整性决定；禁止先比较收益再择优",
            "fallback_min_coverage_ratio": 0.80,
            "fallback_min_stocks": 2,
        },
        "event_definition": {
            "prior_sector_5d_ret_min_exclusive": 0.0,
            "morning_cutoff_hhmm": "10:30",
            "morning_drawdown_min": 0.01,
            "breadth_down_ratio_min_exclusive": 0.50,
            "register_permanently_at_1030": True,
            "cooldown_trading_days": 10,
        },
        "observation_and_scoring": {
            "observation_cutoff_hhmm": "14:30",
            "score_nature": "PRICE_VOLUME_PROXY_ONLY_NOT_INSTITUTIONAL_ACCUMULATION",
            "resilience_weight": 0.5,
            "recovery_weight": 0.5,
            "tie_break": "ASCENDING_STOCK_CODE",
            "selection_fraction": "floor(K / 2)",
            "min_comparable_batch_size": 2,
            "descriptive_only_metrics": ["volume_to_1430", "amount_to_1430", "recovery_minutes"],
        },
        "comparison_groups": {
            "A": "ALL_CANDIDATES_EQUAL_WEIGHT",
            "B": "RANDOM_HALF_100_SEEDS",
            "B_seeds": list(range(100)),
            "C": "ABSORPTION_SCORE_TOP_HALF",
            "D": "RECENT_3D_RETURN_TO_1430_TOP_HALF",
            "equal_total_batch_target_budget": True,
            "unfillable_keeps_cash_no_replacement": True,
        },
        "execution_rules": {
            "entry_timing": "NEXT_TRADING_DAY_OPEN",
            "holding_trading_days": 5,
            "exit_timing": "HOLD_DAY_5_CLOSE_WITH_DELAY_RULES",
            "slippage_bps_one_way": 10.0,
            "initial_capital": 300000.0,
            "batch_target_budget": 150000.0,
            "capacity_test_capital": 10000000.0,
            "capacity_test_batch_budget": 5000000.0,
        },
        "gate1_prescreen_thresholds": {
            "min_events": 20,
            "min_effective_n_trade": 100.0,
            "min_year_clusters": 4,
            "min_c_percentile_in_b": 90.0,
            "max_fdr_q": 0.05,
            "require_positive_c_minus_d_and_c_minus_a": True,
            "require_cluster_ci95_lower_gt_zero": True,
            "require_year_cluster_ci95_lower_gt_zero": True,
            "require_no_unverifiable_exits": True,
        },
    }
    canon = json.dumps(core, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    core["protocol_content_sha256"] = hashlib.sha256(canon.encode("utf-8")).hexdigest()
    return core


def freeze_protocol_file(out_dir: pathlib.Path, protocol: dict[str, Any]) -> dict[str, Any]:
    """将冻结协议落盘至 protocol.json 并附带文件字节哈希。"""
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / "protocol.json"
    text = json.dumps(protocol, ensure_ascii=False, indent=2) + "\n"
    path.write_text(text, encoding="utf-8")
    file_sha = hashlib.sha256(path.read_bytes()).hexdigest()
    return {"path": str(path), "protocol_content_sha256": protocol["protocol_content_sha256"], "file_sha256": file_sha}


def _extract_day_bars_to_cutoff(
    bars: list[dict[str, Any]] | None,
    cutoff_hhmm: str = "14:30",
) -> list[dict[str, Any]]:
    """过滤并排序截止指定时刻前已完成分钟序列（排除午休 11:30~13:00 及未来时段）。"""
    if not bars:
        return []
    out: list[dict[str, Any]] = []
    for b in bars:
        if not isinstance(b, dict):
            continue
        t = str(b.get("time") or "")
        if len(t) != 5 or t < "09:30" or t > cutoff_hhmm or ("11:30" < t < "13:00"):
            continue
        px = b.get("close", b.get("price"))
        if px is None or isinstance(px, bool):
            continue
        px_f = float(px)
        if not math.isfinite(px_f) or px_f <= 0:
            continue
        op_raw = b.get("open", px_f)
        op_f = float(op_raw) if (op_raw is not None and not isinstance(op_raw, bool)) else px_f
        vol_raw = b.get("volume", b.get("volume_shares"))
        vol_f = float(vol_raw) if (vol_raw is not None and not isinstance(vol_raw, bool) and math.isfinite(float(vol_raw))) else 0.0
        amt_raw = b.get("amount", b.get("amount_cny"))
        amt_f = float(amt_raw) if (amt_raw is not None and not isinstance(amt_raw, bool) and math.isfinite(float(amt_raw))) else None
        rec: dict[str, Any] = {
            "time": t,
            "close": px_f,
            "open": op_f if (math.isfinite(op_f) and op_f > 0) else px_f,
            "volume": vol_f,
            "amount": amt_f,
        }
        for meta_k in ("frequency_minutes", "granularity_minutes", "granularity", "frequency", "freq", "granularity_seconds", "clock_semantics", "duplicate_timestamp", "is_open_auction_point"):
            if meta_k in b and b[meta_k] is not None:
                rec[meta_k] = b[meta_k]
        out.append(rec)
    out.sort(key=lambda x: x["time"])
    return out


def _hhmm_to_min(hhmm: str) -> int:
    return int(hhmm[:2]) * 60 + int(hhmm[3:5])


def _has_declared_frequency(bars: list[dict[str, Any]]) -> bool:
    """判定分钟序列是否携带声明频率元数据。"""
    return any(
        any(k in b and b[k] is not None and str(b[k]).strip() != "" for k in ("frequency_minutes", "granularity_minutes", "granularity", "frequency", "freq", "granularity_seconds"))
        for b in bars
    )


def _is_valid_series_for_cutoff(bars: list[dict[str, Any]], cutoff_hhmm: str) -> bool:
    """校验序列无重复时点/非法时钟语义；携带声明频率时严格校验截止时刻前的完整网格。"""
    if not bars:
        return False
    times = [b["time"] for b in bars]
    if len(times) != len(set(times)) or any(b.get("duplicate_timestamp") for b in bars):
        return False
    for b in bars:
        sem = b.get("clock_semantics")
        if sem is not None and str(sem).strip() not in ("", "shanghai_interval_end", "shanghai_hhmm"):
            return False
    if _has_declared_frequency(bars):
        return is_complete_minute_day(bars, cutoff_hhmm=cutoff_hhmm)
    morning = [b for b in bars if b["time"] <= "10:30"]
    need_1430 = cutoff_hhmm >= "14:30"
    return (
        len(morning) >= 2
        and _bar_at_or_before(morning, "10:30") is not None
        and (_bar_at_or_before(bars, "14:30") is not None if need_1430 else True)
    )


def _bar_at_or_before(bars: list[dict[str, Any]], hhmm: str, max_lag_min: int = 5) -> dict[str, Any] | None:
    """获取目标时刻及之前最近一根有效分钟 bar，若滞后超过 max_lag_min 分钟则判缺失防陈旧代用。"""
    cand = [b for b in bars if b["time"] <= hhmm]
    if not cand:
        return None
    last = cand[-1]
    if _hhmm_to_min(hhmm) - _hhmm_to_min(last["time"]) > max_lag_min:
        return None
    return last


def resolve_sector_minute_series(
    trade_date: str,
    pit_members: list[str],
    sw_minute_map: dict[str, list[dict[str, Any]]],
    stock_minute_map: dict[str, dict[str, list[dict[str, Any]]]],
    raw_prices: dict[str, dict[str, dict[str, Any]]],
    proto: dict[str, Any],
    cutoff_hhmm: str = "14:30",
    susp_lookup: dict[str, list[dict[str, Any]]] | None = None,
    force_source: str | None = None,
) -> tuple[str, list[dict[str, Any]], dict[str, Any]]:
    """按截止时点严格因果确定板块分钟序列：10:30 仅读 <=10:30 数据，且缺日线不缩分母。"""
    pol = proto["sector_sequence_policy"]
    need_1430 = cutoff_hhmm >= "14:30"

    if force_source in (None, "SW801160_MINUTE"):
        sw_bars = _extract_day_bars_to_cutoff(sw_minute_map.get(trade_date), cutoff_hhmm)
        if _is_valid_series_for_cutoff(sw_bars, cutoff_hhmm):
            return "SW801160_MINUTE", sw_bars, {"pit_count": len(pit_members), "sw_bars_count": len(sw_bars)}
        if force_source == "SW801160_MINUTE":
            return "DATA_INSUFFICIENT", [], {"reason": "SW801160_MISSING_AT_CUTOFF", "cutoff": cutoff_hhmm}

    # SW801160 缺失时：冻结非确认停牌 PIT 分母，严禁把缺日线股移出分母抬高覆盖率
    if not pit_members:
        return "DATA_INSUFFICIENT", [], {"reason": "NO_PIT_MEMBERS"}

    susp_map = susp_lookup or {}
    frozen_pit = [
        s for s in pit_members
        if not is_confirmed_suspended(susp_map.get(s), trade_date, raw_prices.get(s, {}).get(trade_date))
    ]
    if len(frozen_pit) < pol["fallback_min_stocks"]:
        return "DATA_INSUFFICIENT", [], {"reason": "TOO_FEW_FROZEN_PIT_MEMBERS", "frozen_pit": len(frozen_pit)}

    valid_series: dict[str, dict[str, float]] = {}
    common_times: set[str] | None = None
    stock_freqs: set[int] = set()
    stock_sems: set[str] = set()
    for s in frozen_pit:
        rb = raw_prices.get(s, {}).get(trade_date)
        if not rb or (rb.get("open") or 0) <= 0:
            continue
        op = float(rb["open"])
        sb = _extract_day_bars_to_cutoff(stock_minute_map.get(s, {}).get(trade_date), cutoff_hhmm)
        if not _is_valid_series_for_cutoff(sb, cutoff_hhmm):
            continue
        if _has_declared_frequency(sb):
            f_s = parse_frequency_minutes(sb[0])
            if f_s is not None:
                stock_freqs.add(f_s)
        stock_sems.add(str(sb[0].get("clock_semantics") or "shanghai_interval_end"))
        tmap = {b["time"]: b["close"] / op for b in sb}
        valid_series[s] = tmap
        common_times = set(tmap.keys()) if common_times is None else (common_times & set(tmap.keys()))

    cov_ratio = len(valid_series) / len(frozen_pit)
    if cov_ratio < pol["fallback_min_coverage_ratio"] or not common_times:
        return "DATA_INSUFFICIENT", [], {
            "reason": "PIT_EW_COVERAGE_BELOW_THRESHOLD",
            "covered": len(valid_series),
            "denominator": len(frozen_pit),
            "coverage_ratio": round(cov_ratio, 4),
        }

    times_sorted = sorted(common_times)
    ew_freq = max(stock_freqs) if stock_freqs else None
    ew_sem = "shanghai_hhmm" if (ew_freq == 1 and stock_sems == {"shanghai_hhmm"}) else "shanghai_interval_end"
    ew_bars = [
        {
            "time": t,
            "close": 1000.0 * sum(valid_series[s][t] for s in valid_series) / len(valid_series),
            "open": 1000.0,
            "volume": 0.0,
            "amount": None,
            **({"frequency_minutes": ew_freq, "clock_semantics": ew_sem} if ew_freq is not None else {}),
        }
        for t in times_sorted
    ]
    if not _is_valid_series_for_cutoff(ew_bars, cutoff_hhmm):
        return "DATA_INSUFFICIENT", [], {"reason": "PIT_EW_INSUFFICIENT_MORNING_GRID" if not need_1430 else "PIT_EW_MISSING_1430_GRID"}
    return "FIXED_PIT_EW_MINUTE", ew_bars, {
        "covered": len(valid_series),
        "denominator": len(frozen_pit),
        "coverage_ratio": round(cov_ratio, 4),
    }


def compute_morning_max_drawdown(morning_bars: list[dict[str, Any]]) -> dict[str, Any] | None:
    """计算开盘至 10:30 分钟收盘序列的最大回撤，返回峰值/谷值时点与回撤幅度。"""
    if len(morning_bars) < 2:
        return None
    peak_px = morning_bars[0]["close"]
    peak_time = morning_bars[0]["time"]
    best_dd = -1.0
    best_pair: tuple[str, float, str, float] | None = None
    for b in morning_bars[1:]:
        px = b["close"]
        t = b["time"]
        dd = (peak_px - px) / peak_px if peak_px > 0 else 0.0
        if dd > best_dd:
            best_dd = dd
            best_pair = (peak_time, peak_px, t, px)
        if px > peak_px:
            peak_px = px
            peak_time = t
    if best_pair is None:
        return None
    return {
        "peak_time": best_pair[0],
        "peak_close": best_pair[1],
        "trough_time": best_pair[2],
        "trough_close": best_pair[3],
        "max_drawdown": max(0.0, best_dd),
    }


def _avg_percentile_ranks(values: list[float]) -> list[float]:
    """计算批内平均秩百分位（范围 [0, 1]，同值获相同百分位）。"""
    n = len(values)
    if n < 2:
        return [0.5] * n
    out = []
    for v in values:
        less = sum(1 for x in values if x < v)
        eq = sum(1 for x in values if x == v)
        out.append((less + 0.5 * (eq - 1)) / (n - 1))
    return out


def detect_events_and_score_candidates(
    universe: dict[str, Any],
    sw_daily: dict[str, dict[str, Any]],
    sw_minute_map: dict[str, list[dict[str, Any]]],
    stock_minute_map: dict[str, dict[str, list[dict[str, Any]]]],
    proto: dict[str, Any],
    start_date: str = "2010-01-01",
    cutoff_date: str = "2026-11-26",
) -> dict[str, Any]:
    """全严格因果执行 10:30 独立事件登记/冷却与 14:30 候选打分（上午不触碰任何下午数据）。"""
    od = universe["open_dates"]
    pit_intervals = universe["pit_intervals"]
    sec_meta = universe["sec_meta"]
    raw_prices = universe["raw_prices"]
    stocks_hfq = universe["stocks_hfq"]
    susp_lookup = universe.get("susp_lookup") or {}
    ev_cfg = proto["event_definition"]
    cooldown_td = int(ev_cfg["cooldown_trading_days"])

    power_stems = sorted(
        s for s in sec_meta
        if any(g == "E" for _, _, g in pit_intervals.get(s, [])) or (not pit_intervals.get(s) and sec_meta[s].get("group_id") == "E")
    )

    last_event_idx: int | None = None
    events: list[dict[str, Any]] = []
    audit_log: list[dict[str, Any]] = []

    for idx, d in enumerate(od):
        if d < start_date or d > cutoff_date:
            continue
        if not ("04-01" <= d[5:] <= "08-31"):
            continue
        if last_event_idx is not None and (idx - last_event_idx) <= cooldown_td:
            continue
        if idx < 6:
            continue

        # 1. 截至前一交易日 t-1，板块最近 5 个交易日收益为正
        d_prev1, d_prev6 = od[idx - 1], od[idx - 6]
        sw_p1, sw_p6 = sw_daily.get(d_prev1), sw_daily.get(d_prev6)
        if not sw_p1 or not sw_p6 or sw_p6["close"] <= 0:
            continue
        sec_5d_ret = sw_p1["close"] / sw_p6["close"] - 1.0
        if sec_5d_ret <= ev_cfg["prior_sector_5d_ret_min_exclusive"]:
            continue

        # 确定当日 PIT 电力成分（仅用 <= d 可知身份）
        pit_members: list[str] = []
        for s in power_stems:
            sec = sec_meta[s]
            ld = sec.get("list_date") or "0000-00-00"
            dd = sec.get("delist_date") or "9999-12-31"
            if not (ld <= d < dd):
                continue
            ivs = pit_intervals.get(s)
            is_e = any(ef <= d <= et and g == "E" for ef, et, g in ivs) if ivs else (sec.get("group_id") == "E")
            if is_e:
                pit_members.append(s)

        if not pit_members:
            continue

        # 2. 严格仅用 <=10:30 数据选择早盘板块序列并检验最大回撤
        sec_src, morning_bars, sec_diag_1030 = resolve_sector_minute_series(
            d, pit_members, sw_minute_map, stock_minute_map, raw_prices, proto,
            cutoff_hhmm=ev_cfg["morning_cutoff_hhmm"], susp_lookup=susp_lookup,
        )
        if sec_src == "DATA_INSUFFICIENT":
            audit_log.append({"date": d, "stage": "SECTOR_MINUTE_1030", "status": "DATA_INSUFFICIENT", "detail": sec_diag_1030})
            continue

        dd_info = compute_morning_max_drawdown(morning_bars)
        if not dd_info or dd_info["max_drawdown"] < ev_cfg["morning_drawdown_min"]:
            continue

        # 3. 10:30 广度判定：冻结非确认停牌 PIT 分母，缺日线与缺分钟同计入未知上界，禁止缩分母
        confirmed_susp = {
            s for s in pit_members
            if is_confirmed_suspended(susp_lookup.get(s), d, raw_prices.get(s, {}).get(d))
        }
        frozen_pit = [s for s in pit_members if s not in confirmed_susp]
        if not frozen_pit:
            continue

        down_1030, missing_1030, missing_daily = 0, 0, 0
        for s in frozen_pit:
            rb = raw_prices.get(s, {}).get(d)
            if not rb or (rb.get("open") or 0) <= 0:
                missing_daily += 1
                continue
            op = float(rb["open"])
            sb = _extract_day_bars_to_cutoff(stock_minute_map.get(s, {}).get(d), ev_cfg["morning_cutoff_hhmm"])
            if not _is_valid_series_for_cutoff(sb, ev_cfg["morning_cutoff_hhmm"]):
                missing_1030 += 1
                continue
            lag_1030 = 0 if _has_declared_frequency(sb) else 5
            b1030 = _bar_at_or_before(sb, ev_cfg["morning_cutoff_hhmm"], max_lag_min=lag_1030)
            if b1030 is None:
                missing_1030 += 1
            elif b1030["close"] < op:
                down_1030 += 1

        missing_total = missing_daily + missing_1030
        denom = len(frozen_pit)
        min_down_ratio = down_1030 / denom
        max_down_ratio = (down_1030 + missing_total) / denom
        if min_down_ratio <= ev_cfg["breadth_down_ratio_min_exclusive"]:
            if max_down_ratio > ev_cfg["breadth_down_ratio_min_exclusive"]:
                audit_log.append({
                    "date": d, "stage": "BREADTH_1030", "status": "UNVERIFIABLE_MISSING_1030",
                    "down": down_1030, "missing": missing_total,
                    "missing_daily": missing_daily, "missing_1030": missing_1030,
                    "confirmed_suspended": len(confirmed_susp), "denom": denom,
                })
            continue

        # 4. 10:30 一经确认即永久登记并触发 10 日冷却（此后即使下午缺数据亦不撤销事件与冷却）
        last_event_idx = idx
        t_peak, t_trough = dd_info["peak_time"], dd_info["trough_time"]
        breadth_obj = {
            "down": down_1030,
            "missing": missing_total,
            "missing_daily": missing_daily,
            "missing_1030": missing_1030,
            "confirmed_suspended": len(confirmed_susp),
            "denom": denom,
        }

        # 5. 14:30 阶段评分（严格沿用 10:30 已确定板块源，下午缺数据只标无法评分）
        sec_src_1430, sec_bars_1430, sec_diag_1430 = resolve_sector_minute_series(
            d, pit_members, sw_minute_map, stock_minute_map, raw_prices, proto,
            cutoff_hhmm="14:30", susp_lookup=susp_lookup, force_source=sec_src,
        )
        b_sec_peak = _bar_at_or_before(sec_bars_1430, t_peak) if sec_src_1430 != "DATA_INSUFFICIENT" else None
        b_sec_trough = _bar_at_or_before(sec_bars_1430, t_trough) if sec_src_1430 != "DATA_INSUFFICIENT" else None
        b_sec_1430 = _bar_at_or_before(sec_bars_1430, "14:30") if sec_src_1430 != "DATA_INSUFFICIENT" else None
        if sec_src_1430 == "DATA_INSUFFICIENT" or not (b_sec_peak and b_sec_trough and b_sec_1430):
            events.append({
                "event_date": d,
                "year": int(d[:4]),
                "registered_at_1030": True,
                "status": "SECTOR_1430_MISSING",
                "scoring_status": "UNSCORABLE_AFTERNOON_DATA_MISSING",
                "sector_source": sec_src,
                "sector_5d_ret": round(sec_5d_ret, 6),
                "morning_drawdown": dd_info,
                "breadth_1030": breadth_obj,
                "afternoon_recovered": None,
                "k_obs": 0,
                "candidates": [],
                "excluded": [],
                "detail": sec_diag_1430,
            })
            continue
        sec_r_draw = b_sec_trough["close"] / b_sec_peak["close"] - 1.0
        sec_r_rec = b_sec_1430["close"] / b_sec_trough["close"] - 1.0

        # 6. 14:30 候选审核与承接打分
        d_prev3 = od[idx - 3]
        excluded: list[dict[str, str]] = []
        candidates: list[dict[str, Any]] = []
        for s in pit_members:
            if s in confirmed_susp:
                excluded.append({"code": s, "reason": "CONFIRMED_SUSPENDED"})
                continue
            rb_d = raw_prices.get(s, {}).get(d)
            if not rb_d or (rb_d.get("open") or 0) <= 0:
                excluded.append({"code": s, "reason": "MISSING_DAILY_BAR"})
                continue
            sb = _extract_day_bars_to_cutoff(stock_minute_map.get(s, {}).get(d), "14:30")
            if not _is_valid_series_for_cutoff(sb, "14:30"):
                excluded.append({"code": s, "reason": "MISSING_INTRADAY_AT_PEAK_TROUGH_OR_1430"})
                continue
            lag_1430 = 0 if _has_declared_frequency(sb) else 5
            bp = _bar_at_or_before(sb, t_peak, max_lag_min=lag_1430)
            bt = _bar_at_or_before(sb, t_trough, max_lag_min=lag_1430)
            b1430 = _bar_at_or_before(sb, "14:30", max_lag_min=lag_1430)
            if bp is None or bt is None or b1430 is None or bt["close"] <= 0 or bp["close"] <= 0:
                excluded.append({"code": s, "reason": "MISSING_INTRADAY_AT_PEAK_TROUGH_OR_1430"})
                continue
            st_h = stocks_hfq.get(s)
            idx_t = st_h["date_to_idx"].get(d) if st_h else None
            idx_3 = st_h["date_to_idx"].get(d_prev3) if st_h else None
            if idx_t is None or idx_3 is None or st_h["close"][idx_3] <= 0 or rb_d["open"] <= 0:
                excluded.append({"code": s, "reason": "MISSING_3D_LOOKBACK_FOR_GROUP_D"})
                continue

            # 严格仅用事件日开盘已知后复权乘子（不触碰事件日 15:00 收盘价），将 14:30 原始价对齐到 t-3 基准
            adj_ratio_t = st_h["open"][idx_t] / float(rb_d["open"])
            ret_3d_1430 = (b1430["close"] * adj_ratio_t) / st_h["close"][idx_3] - 1.0
            res_a = (bt["close"] / bp["close"] - 1.0) - sec_r_draw
            rec_b = (b1430["close"] / bt["close"] - 1.0) - sec_r_rec

            # 描述性特征（仅观察，严禁入分或入过滤）
            vol_1430 = sum(b["volume"] for b in sb)
            amt_1430 = sum(b["amount"] for b in sb if b["amount"] is not None)
            rec_bars = [b["time"] for b in sb if b["time"] > t_trough and b["close"] >= bp["close"]]
            candidates.append({
                "code": s,
                "resilience_a": res_a,
                "recovery_b": rec_b,
                "ret_3d_to_1430": ret_3d_1430,
                "intraday_ret_to_1430": b1430["close"] / float(rb_d["open"]) - 1.0,
                "descriptive": {
                    "volume_to_1430": round(vol_1430, 2),
                    "amount_to_1430": round(amt_1430, 2) if amt_1430 > 0 else None,
                    "recovered_peak_time": rec_bars[0] if rec_bars else None,
                },
            })

        k_obs = len(candidates)
        if k_obs < 2:
            events.append({
                "event_date": d, "year": int(d[:4]), "registered_at_1030": True,
                "status": "SINGLETON_OR_EMPTY_LT2", "scoring_status": "UNSCORABLE_LT2_CANDIDATES",
                "sector_source": sec_src,
                "sector_5d_ret": round(sec_5d_ret, 6), "morning_drawdown": dd_info,
                "breadth_1030": breadth_obj,
                "afternoon_recovered": sec_r_rec > 0, "k_obs": k_obs,
                "candidates": candidates, "excluded": excluded,
            })
            continue

        pct_a = _avg_percentile_ranks([c["resilience_a"] for c in candidates])
        pct_b = _avg_percentile_ranks([c["recovery_b"] for c in candidates])
        for i, c in enumerate(candidates):
            c["pct_resilience_a"] = round(pct_a[i], 6)
            c["pct_recovery_b"] = round(pct_b[i], 6)
            c["absorption_score"] = round(0.5 * (pct_a[i] + pct_b[i]), 6)

        k_sel = k_obs // 2
        c_ranked = sorted(candidates, key=lambda x: (-x["absorption_score"], x["code"]))
        d_ranked = sorted(candidates, key=lambda x: (-x["ret_3d_to_1430"], x["code"]))
        events.append({
            "event_date": d, "year": int(d[:4]), "registered_at_1030": True,
            "status": "COMPARABLE", "scoring_status": "SCORED", "sector_source": sec_src,
            "sector_5d_ret": round(sec_5d_ret, 6), "morning_drawdown": dd_info,
            "breadth_1030": breadth_obj,
            "sector_draw_ret": round(sec_r_draw, 6), "sector_rec_ret": round(sec_r_rec, 6),
            "afternoon_recovered": sec_r_rec > 0,
            "k_obs": k_obs, "k_sel": k_sel,
            "candidates": candidates,
            "group_A_codes": [c["code"] for c in sorted(candidates, key=lambda x: x["code"])],
            "group_C_codes": [c["code"] for c in c_ranked[:k_sel]],
            "group_D_codes": [c["code"] for c in d_ranked[:k_sel]],
            "excluded": excluded,
        })

    return {
        "events": events,
        "comparable_count": sum(1 for e in events if e["status"] == "COMPARABLE"),
        "singleton_count": sum(1 for e in events if e["status"] == "SINGLETON_OR_EMPTY_LT2"),
        "unscorable_count": sum(1 for e in events if e["status"] == "SECTOR_1430_MISSING"),
        "audit_log": audit_log,
    }
