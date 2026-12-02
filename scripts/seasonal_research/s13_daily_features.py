"""视频方法提取与季节启动联合复验：全交易日 PIT 观察表与 A1/A3/B/B_ex_top3 特征计算模块。"""

from __future__ import annotations

import bisect
import statistics
from typing import Any

from seasonal_research.s12_pressure_data_audit import is_confirmed_suspended as _s12_is_confirmed_suspended
from seasonal_research.s13_protocol_and_claims import DIRECTIONS_SPEC


def build_direction_windows(
    open_dates: list[str],
    open_idx: dict[str, int],
    holiday_anchors: dict[str, dict[int, dict[str, Any]]],
    start_date: str,
    cutoff_date: str,
) -> dict[str, dict[int, list[str]]]:
    """按协议构建各方向逐年窗口交易日列表（含跨年节前窗口，严格基于统一市场交易日历）。"""
    study_dates = [d for d in open_dates if start_date <= d <= cutoff_date]
    years = sorted({int(d[:4]) for d in study_dates})
    out: dict[str, dict[int, list[str]]] = {}

    for spec in DIRECTIONS_SPEC:
        did = spec["direction_id"]
        wtype = spec["window_type"]
        by_year: dict[int, list[str]] = {}
        if wtype == "calendar_months":
            s_mmdd, e_mmdd = spec["start_mmdd"], spec["end_mmdd"]
            for yr in years:
                w = [d for d in study_dates if int(d[:4]) == yr and s_mmdd <= d[5:] <= e_mmdd]
                if w:
                    by_year[yr] = w
        elif wtype == "out_of_calendar_months":
            ex_s, ex_e = spec["exclude_start_mmdd"], spec["exclude_end_mmdd"]
            for yr in years:
                w = [d for d in study_dates if int(d[:4]) == yr and not (ex_s <= d[5:] <= ex_e)]
                if w:
                    by_year[yr] = w
        elif wtype == "pre_holiday":
            hname = spec["holiday"]
            lb = int(spec["lookback_td"])
            hmap = holiday_anchors.get(hname, {})
            for yr in years:
                anc = hmap.get(yr)
                if not anc:
                    continue
                end_i = int(anc["last_td_idx"])
                start_i = max(0, end_i - lb + 1)
                w = [open_dates[i] for i in range(start_i, end_i + 1) if start_date <= open_dates[i] <= cutoff_date]
                if w:
                    by_year[yr] = w
        out[did] = by_year
    return out


def _is_confirmed_suspended(
    susp_list: list[dict[str, Any]] | None,
    d: str,
    raw_bar: dict[str, Any] | None = None,
) -> bool:
    """复用 S12 口径：严格使用 suspend_date/suspend_end、实盘成交 bar 与非 S_MISSING_BAR_ONLY 确认停牌。"""
    return _s12_is_confirmed_suspended(susp_list, d, raw_bar=raw_bar)


def get_pit_members_at(universe: dict[str, Any], group_id: str, d: str) -> list[str]:
    """返回日期 d 当日 PIT 有效且已上市未退市的目标行业成分股代码列表。"""
    sec_meta = universe["sec_meta"]
    pit_intervals = universe["pit_intervals"]
    members: list[str] = []
    for stem, intervals in pit_intervals.items():
        meta = sec_meta.get(stem)
        if not meta:
            continue
        ld = meta.get("list_date")
        dd = meta.get("delist_date")
        if ld and d < ld:
            continue
        if dd and d > dd:
            continue
        matched = False
        for ef, et, gid in intervals:
            if ef <= d <= et:
                if gid == group_id:
                    matched = True
                break
        if matched:
            members.append(stem)
    members.sort()
    return members


def _eval_breadth_bounds(
    active_members: list[str],
    d: str,
    prev_d: str | None,
    bm_ret: float | None,
    hfq_bars_map: dict[str, dict[str, dict[str, Any]]],
) -> dict[str, Any]:
    """计算严格超半数跑赢基准 B（缺比较留分母做上下界，跨50%记UNKNOWN，恰好50%为False）。"""
    denom = len(active_members)
    if denom == 0 or prev_d is None or bm_ret is None:
        return {
            "status": None,
            "wins": 0,
            "valid": 0,
            "missing": denom,
            "denom": denom,
            "lower_pct": None,
            "upper_pct": None,
            "coverage_pct": 0.0,
        }
    wins = 0
    valid = 0
    for c in active_members:
        bars = hfq_bars_map.get(c)
        if not bars:
            continue
        b_cur = bars.get(d)
        b_prev = bars.get(prev_d)
        if not b_cur or not b_prev or b_prev["close"] <= 0:
            continue
        valid += 1
        ret_c = b_cur["close"] / b_prev["close"] - 1.0
        if ret_c > bm_ret:
            wins += 1
    missing = denom - valid
    lower = wins / denom
    upper = (wins + missing) / denom
    if wins * 2 > denom:
        status: bool | None = True
    elif (wins + missing) * 2 <= denom:
        status = False
    else:
        status = None
    return {
        "status": status,
        "wins": wins,
        "valid": valid,
        "missing": missing,
        "denom": denom,
        "lower_pct": round(lower * 100.0, 2),
        "upper_pct": round(upper * 100.0, 2),
        "coverage_pct": round(valid / denom * 100.0, 2),
    }


def _top3_capacity_proxies(
    active_members: list[str],
    d_idx: int,
    open_dates: list[str],
    raw_prices: dict[str, dict[str, dict[str, Any]]],
) -> list[str]:
    """按截至 t-1 过去20个市场交易日成交额中位数选出前3只容量股代理（严格事前）。"""
    if len(active_members) <= 3 or d_idx < 1:
        return []
    prev_window = open_dates[max(0, d_idx - 20):d_idx]
    scored: list[tuple[float, str]] = []
    for c in active_members:
        rp = raw_prices.get(c, {})
        amts = [float(rp[pd]["amount"]) for pd in prev_window if pd in rp and rp[pd].get("amount") is not None and rp[pd]["amount"] >= 0]
        med = statistics.median(amts) if amts else -1.0
        scored.append((med, c))
    scored.sort(key=lambda x: (-x[0], x[1]))
    return [c for med, c in scored[:3] if med >= 0]


def compute_group_daily_features(
    universe: dict[str, Any],
    group_id: str,
    start_date: str,
    cutoff_date: str,
    warmup_start: str = "2009-01-01",
    skip_b_ex_top3: bool = False,
) -> dict[str, dict[str, Any]]:
    """逐市场交易日计算某行业的 PIT 成交份额 S、A1、A3、B、B_ex_top3 及事前基准状态。"""
    open_dates = universe["open_dates"]
    bm_map = universe["benchmarks"].get("000985", {})
    raw_prices = universe["raw_prices"]
    hfq_bars_map = universe["hfq_bars_map"]
    susp_lookup = universe["susp_lookup"]

    calc_dates = [d for d in open_dates if warmup_start <= d <= cutoff_date]
    calc_idx = {d: i for i, d in enumerate(calc_dates)}

    # 预计算 000985 日收益与截至 t-1 的 20 日收益
    bm_ret_1d: dict[str, float | None] = {}
    bm_ret_20d_prev: dict[str, float | None] = {}
    for i, d in enumerate(calc_dates):
        if i >= 1 and d in bm_map and calc_dates[i - 1] in bm_map and bm_map[calc_dates[i - 1]]["close"] > 0:
            bm_ret_1d[d] = bm_map[d]["close"] / bm_map[calc_dates[i - 1]]["close"] - 1.0
        else:
            bm_ret_1d[d] = None
        if i >= 21 and calc_dates[i - 1] in bm_map and calc_dates[i - 21] in bm_map and bm_map[calc_dates[i - 21]]["close"] > 0:
            bm_ret_20d_prev[d] = bm_map[calc_dates[i - 1]]["close"] / bm_map[calc_dates[i - 21]]["close"] - 1.0
        else:
            bm_ret_20d_prev[d] = None

    # 预筛该行业历史出现过的候选证券，避免逐日全市场扫描（数学结果完全一致）
    sec_meta = universe["sec_meta"]
    pit_intervals = universe["pit_intervals"]
    cand_items = [
        (stem, sec_meta[stem], [(ef, et, gid) for ef, et, gid in ivs])
        for stem, ivs in pit_intervals.items()
        if stem in sec_meta and any(gid == group_id for _, _, gid in ivs)
    ]
    cand_items.sort(key=lambda x: x[0])

    share_series: list[float | None] = []
    a1_series: list[bool | None] = []
    by_date: dict[str, dict[str, Any]] = {}

    for i, d in enumerate(calc_dates):
        prev_d = calc_dates[i - 1] if i >= 1 else None
        pit_all: list[str] = []
        for stem, meta, ivs in cand_items:
            ld = meta.get("list_date")
            dd = meta.get("delist_date")
            if (ld and d < ld) or (dd and d > dd):
                continue
            for ef, et, gid in ivs:
                if ef <= d <= et:
                    if gid == group_id:
                        pit_all.append(stem)
                    break
        active: list[str] = []
        suspended: list[str] = []
        for c in pit_all:
            rb = raw_prices.get(c, {}).get(d)
            if _is_confirmed_suspended(susp_lookup.get(c, []), d, raw_bar=rb):
                suspended.append(c)
            else:
                active.append(c)

        # 成交份额 S（000985 代理分母；非停牌成分缺成交额时 S 记 None）
        bm_bar = bm_map.get(d)
        bm_amt = float(bm_bar["amount"]) if (bm_bar and bm_bar.get("amount") is not None) else 0.0
        sec_amt = 0.0
        missing_amt_cnt = 0
        for c in active:
            rb = raw_prices.get(c, {}).get(d)
            if rb is None or rb.get("amount") is None or float(rb["amount"]) < 0:
                missing_amt_cnt += 1
            else:
                sec_amt += float(rb["amount"])

        if len(pit_all) == 0 or bm_amt <= 0 or missing_amt_cnt > 0:
            share_val: float | None = None
            share_reason = (
                "no_pit_members" if len(pit_all) == 0
                else ("missing_bm_amount" if bm_amt <= 0 else f"missing_member_amount:{missing_amt_cnt}")
            )
        else:
            share_val = sec_amt / bm_amt
            share_reason = "ok_000985_proxy"

        # A1: S_t > median(S_{t-20..t-1})，不得跳过未知日期拼满
        if share_val is None or i < 20:
            a1_val: bool | None = None
            med20: float | None = None
        else:
            prev20 = share_series[i - 20:i]
            if any(x is None for x in prev20):
                a1_val = None
                med20 = None
            else:
                med20 = statistics.median(prev20)  # type: ignore[arg-type]
                a1_val = bool(share_val > med20)

        share_series.append(share_val)
        a1_series.append(a1_val)

        # A3: 连续3个市场交易日均满足 A1
        if i < 2:
            a3_val: bool | None = None
        else:
            w3 = a1_series[i - 2:i + 1]
            if all(x is True for x in w3):
                a3_val = True
            elif any(x is False for x in w3):
                a3_val = False
            else:
                a3_val = None

        # 仅对研究期内日期计算 B 与 B_ex_top3（节省无关预热日耗时，同时保留全部研究期特征）
        if d >= start_date:
            b_info = _eval_breadth_bounds(active, d, prev_d, bm_ret_1d[d], hfq_bars_map)
            if a3_val is True and b_info["status"] is True and not skip_b_ex_top3:
                top3 = _top3_capacity_proxies(active, i, calc_dates, raw_prices)
                rem_active = [c for c in active if c not in set(top3)]
                b_ex3 = _eval_breadth_bounds(rem_active, d, prev_d, bm_ret_1d[d], hfq_bars_map)
            else:
                top3 = []
                b_ex3 = {"status": b_info["status"], "wins": 0, "valid": 0, "missing": 0, "denom": 0, "lower_pct": None, "upper_pct": None, "coverage_pct": 0.0}

            # 四格分类
            b_st = b_info["status"]
            if a3_val is True and b_st is True:
                cell = "A3_AND_B"
            elif a3_val is True and b_st is False:
                cell = "A3_ONLY"
            elif a3_val is False and b_st is True:
                cell = "B_ONLY"
            elif a3_val is False and b_st is False:
                cell = "NEITHER"
            else:
                cell = "UNKNOWN"

            a1_and_b: bool | None = (
                True if (a1_val is True and b_st is True)
                else (False if (a1_val is False or b_st is False) else None)
            )
            bm20_prev = bm_ret_20d_prev[d]
            bm20_sign = ("POS" if bm20_prev >= 0 else "NEG") if bm20_prev is not None else "UNKNOWN"

            by_date[d] = {
                "group_id": group_id,
                "date": d,
                "available_at": "15:00_close",
                "pit_total_n": len(pit_all),
                "active_n": len(active),
                "suspended_n": len(suspended),
                "missing_amt_n": missing_amt_cnt,
                "sector_amount_cny": round(sec_amt, 2),
                "bm_000985_amount_cny": round(bm_amt, 2),
                "full_market_share_status": "DATA_INSUFFICIENT",
                "share_000985_proxy": round(share_val, 8) if share_val is not None else None,
                "share_med20_prev": round(med20, 8) if med20 is not None else None,
                "share_status": share_reason,
                "A1": a1_val,
                "A3": a3_val,
                "B": b_st,
                "B_wins": b_info["wins"],
                "B_valid": b_info["valid"],
                "B_missing": b_info["missing"],
                "B_denom": b_info["denom"],
                "B_lower_pct": b_info["lower_pct"],
                "B_upper_pct": b_info["upper_pct"],
                "B_coverage_pct": b_info["coverage_pct"],
                "B_ex_top3": b_ex3["status"],
                "B_ex_top3_wins": b_ex3["wins"],
                "B_ex_top3_denom": b_ex3["denom"],
                "top3_capacity_proxies": top3,
                "A1_AND_B": a1_and_b,
                "cell": cell,
                "bm_ret_1d": round(bm_ret_1d[d], 6) if bm_ret_1d[d] is not None else None,
                "bm_ret_20d_prev": round(bm20_prev, 6) if bm20_prev is not None else None,
                "bm20_prev_sign": bm20_sign,
                "active_members": active,
            }
    return by_date


def build_compact_daily_table(
    group_features: dict[str, dict[str, dict[str, Any]]],
    windows: dict[str, dict[int, list[str]]],
) -> dict[str, Any]:
    """将全方向日特征表序列化为项目要求的紧凑 meta/fields/rows JSON 结构。"""
    fields = [
        "direction_id", "group_id", "year", "date", "available_at",
        "pit_total_n", "active_n", "suspended_n", "missing_amt_n",
        "share_000985_proxy", "share_med20_prev", "share_status",
        "A1", "A3", "B", "B_wins", "B_denom", "B_coverage_pct",
        "B_ex_top3", "A1_AND_B", "cell", "bm20_prev_sign",
    ]
    rows: list[list[Any]] = []
    for spec in DIRECTIONS_SPEC:
        did = spec["direction_id"]
        gid = spec["group_id"]
        gmap = group_features.get(gid, {})
        for yr, wdates in sorted(windows.get(did, {}).items()):
            for d in wdates:
                rec = gmap.get(d)
                if not rec:
                    continue
                rows.append([
                    did, gid, yr, d, rec["available_at"],
                    rec["pit_total_n"], rec["active_n"], rec["suspended_n"], rec["missing_amt_n"],
                    rec["share_000985_proxy"], rec["share_med20_prev"], rec["share_status"],
                    rec["A1"], rec["A3"], rec["B"], rec["B_wins"], rec["B_denom"], rec["B_coverage_pct"],
                    rec["B_ex_top3"], rec["A1_AND_B"], rec["cell"], rec["bm20_prev_sign"],
                ])
    return {
        "meta": {
            "schema_version": "seasonal_breadth_daily_features_v1",
            "storage_format": "compact_array_rows_v1",
            "key": ["direction_id", "date", "available_at"],
            "market_denominator_note": "主规格全市场A股成交额缺失(DATA_INSUFFICIENT)；当前share_000985_proxy采用000985中证全指成交额研究代理。",
            "row_count": len(rows),
        },
        "fields": fields,
        "rows": rows,
    }
