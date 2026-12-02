"""视频方法提取与季节启动联合复验：事件触发提取、同层无放回对照匹配与 S6 事后波段配对模块。"""

from __future__ import annotations

import pathlib
from typing import Any

from seasonal_research.s0_protocol_and_data import load_compact_table
from seasonal_research.s13_protocol_and_claims import DIRECTIONS_SPEC
from seasonal_research.s6_episode_axis import build_episodes_for_stock


def extract_direction_events(
    direction_spec: dict[str, Any],
    year_windows: dict[int, list[str]],
    gmap: dict[str, dict[str, Any]],
    open_dates: list[str],
    open_idx: dict[str, int],
    min_spacing_td: int = 5,
) -> dict[str, Any]:
    """按协议提取主信号 A3_AND_B、首日提示 A1_AND_B 及四格事件（首日去重、起点不明单列、5日不重叠间隔）。"""
    did = direction_spec["direction_id"]
    gid = direction_spec["group_id"]

    # 建立全窗口内有序日期与归属年份映射（支持跨年节前窗口）
    date_to_win_year: dict[str, int] = {}
    ordered_win_dates: list[str] = []
    for yr, wdates in sorted(year_windows.items()):
        for d in wdates:
            if d not in date_to_win_year:
                date_to_win_year[d] = yr
                ordered_win_dates.append(d)
    ordered_win_dates.sort()

    def _extract_runs(pred_key: str, target_val: Any, enforce_spacing: bool) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """提取连续满足的首日事件，区分正常起点与起点不明（前一交易日状态 UNKNOWN）。"""
        included: list[dict[str, Any]] = []
        origin_unknown_list: list[dict[str, Any]] = []
        last_included_idx: int | None = None

        for d in ordered_win_dates:
            rec = gmap.get(d)
            if not rec:
                continue
            cur_val = rec.get(pred_key)
            if cur_val != target_val:
                continue
            d_i = open_idx.get(d)
            if d_i is None:
                continue
            prev_d = open_dates[d_i - 1] if d_i >= 1 else None
            prev_rec = gmap.get(prev_d) if prev_d else None
            prev_val = prev_rec.get(pred_key) if prev_rec else None

            # 若前一交易日同满足，则属同一连续段，仅计首日
            if prev_val == target_val:
                continue

            # 判断前一可验证状态是否不明
            is_origin_unknown = (prev_val is None or prev_val == "UNKNOWN")

            # 查找前 5 个交易日内最早一次 A1_AND_B 作为首次提示日
            first_hint_date = None
            lead_days = None
            for back in range(5, -1, -1):
                if d_i - back >= 0:
                    cand_d = open_dates[d_i - back]
                    crec = gmap.get(cand_d)
                    if crec and crec.get("A1_AND_B") is True:
                        first_hint_date = cand_d
                        lead_days = back
                        break

            ev_obj = {
                "direction_id": did,
                "group_id": gid,
                "window_year": date_to_win_year[d],
                "calendar_year": int(d[:4]),
                "month": int(d[5:7]),
                "event_date": d,
                "event_idx": d_i,
                "entry_date": open_dates[d_i + 1] if d_i + 1 < len(open_dates) else None,
                "cell": rec["cell"],
                "A1": rec["A1"],
                "A3": rec["A3"],
                "B": rec["B"],
                "B_ex_top3": rec["B_ex_top3"],
                "B_wins": rec["B_wins"],
                "B_denom": rec["B_denom"],
                "bm20_prev_sign": rec["bm20_prev_sign"],
                "origin_unknown": is_origin_unknown,
                "first_hint_date": first_hint_date,
                "confirm_delay_vs_hint_td": lead_days,
                "active_members": list(rec["active_members"]),
            }
            if is_origin_unknown:
                origin_unknown_list.append(ev_obj)
                continue
            if enforce_spacing and last_included_idx is not None and (d_i - last_included_idx) < min_spacing_td:
                ev_obj["excluded_by_spacing"] = True
                continue
            included.append(ev_obj)
            last_included_idx = d_i
        return included, origin_unknown_list

    a3_b, a3_b_unk = _extract_runs("cell", "A3_AND_B", enforce_spacing=True)
    a1_b, a1_b_unk = _extract_runs("A1_AND_B", True, enforce_spacing=True)
    a3_only, _ = _extract_runs("cell", "A3_ONLY", enforce_spacing=True)
    b_only, _ = _extract_runs("cell", "B_ONLY", enforce_spacing=True)

    # 收集所有 NEITHER 候选对照日（按日期排序）
    neither_days: list[dict[str, Any]] = []
    for d in ordered_win_dates:
        rec = gmap.get(d)
        if not rec or rec.get("cell") != "NEITHER":
            continue
        d_i = open_idx.get(d)
        if d_i is None:
            continue
        neither_days.append({
            "direction_id": did,
            "group_id": gid,
            "window_year": date_to_win_year[d],
            "calendar_year": int(d[:4]),
            "month": int(d[5:7]),
            "event_date": d,
            "event_idx": d_i,
            "entry_date": open_dates[d_i + 1] if d_i + 1 < len(open_dates) else None,
            "cell": "NEITHER",
            "bm20_prev_sign": rec["bm20_prev_sign"],
            "active_members": list(rec["active_members"]),
        })

    return {
        "direction_id": did,
        "A3_AND_B": a3_b,
        "A3_AND_B_origin_unknown": a3_b_unk,
        "A1_AND_B": a1_b,
        "A1_AND_B_origin_unknown": a1_b_unk,
        "A3_ONLY": a3_only,
        "B_ONLY": b_only,
        "NEITHER_pool": neither_days,
    }


def match_events_to_controls(
    events: list[dict[str, Any]],
    neither_pool: list[dict[str, Any]],
    horizon_td: int = 5,
) -> dict[str, Any]:
    """按同行业、同年、同月、t-1基准20日收益正负无放回匹配 NEITHER 对照日，且未来收益区间不与已配事件重叠。"""
    sorted_evs = sorted(events, key=lambda x: x["event_date"])
    # 预先登记全部待匹配事件的未来持有区间 [event_idx+1, event_idx+horizon_td]
    ev_intervals = [(e["event_idx"] + 1, e["event_idx"] + horizon_td) for e in sorted_evs]

    def _overlaps_any_event(c_idx: int) -> bool:
        c_lo, c_hi = c_idx + 1, c_idx + horizon_td
        for e_lo, e_hi in ev_intervals:
            if not (c_hi < e_lo or c_lo > e_hi):
                return True
        return False

    used_control_dates: set[str] = set()
    matched_pairs: list[dict[str, Any]] = []
    unmatched_events: list[dict[str, Any]] = []

    for ev in sorted_evs:
        stratum = (ev["direction_id"], ev["calendar_year"], ev["month"], ev["bm20_prev_sign"])
        cands = [
            c for c in neither_pool
            if (c["direction_id"], c["calendar_year"], c["month"], c["bm20_prev_sign"]) == stratum
            and c["event_date"] not in used_control_dates
            and not _overlaps_any_event(c["event_idx"])
        ]
        if not cands:
            unmatched_events.append({
                "event_date": ev["event_date"],
                "stratum": list(stratum),
                "reason": "no_non_overlapping_neither_in_same_year_month_bm20_stratum",
            })
            continue
        # 优先日历距离最近，同分按控制日较早者破同分
        cands.sort(key=lambda c: (abs(c["event_idx"] - ev["event_idx"]), c["event_date"]))
        best = cands[0]
        used_control_dates.add(best["event_date"])
        matched_pairs.append({
            "direction_id": ev["direction_id"],
            "window_year": ev["window_year"],
            "calendar_year": ev["calendar_year"],
            "month": ev["month"],
            "bm20_prev_sign": ev["bm20_prev_sign"],
            "event": ev,
            "control": best,
            "td_distance": abs(best["event_idx"] - ev["event_idx"]),
        })

    return {
        "matched_pairs": matched_pairs,
        "unmatched_events": unmatched_events,
        "matched_count": len(matched_pairs),
        "unmatched_count": len(unmatched_events),
    }


def _load_sw_index_as_stock_obj(std_root: pathlib.Path, sw_code: str, open_set: set[str]) -> dict[str, Any] | None:
    """将申万一级行业指数读成兼容 S6 build_episodes_for_stock 的对象。"""
    fp = std_root / f"pack_A/index_daily/sw_l1/{sw_code}.json"
    if not fp.exists():
        return None
    _, fields, rows = load_compact_table(fp)
    di, oi, hi, li, ci = fields.index("date"), fields.index("open"), fields.index("high"), fields.index("low"), fields.index("close")
    dates, opens, highs, lows, closes = [], [], [], [], []
    for r in rows:
        d = r[di]
        if d not in open_set:
            continue
        o_v, c_v = float(r[oi]), float(r[ci])
        if o_v <= 0 or c_v <= 0:
            continue
        dates.append(d)
        opens.append(o_v)
        highs.append(float(r[hi]))
        lows.append(float(r[li]))
        closes.append(c_v)
    return {
        "dates": dates,
        "date_to_idx": {d: i for i, d in enumerate(dates)},
        "open": opens,
        "high": highs,
        "low": lows,
        "close": closes,
    }


def _build_pit_ew_index_obj(
    universe: dict[str, Any],
    group_id: str,
    gmap: dict[str, dict[str, Any]],
    open_dates: list[str],
) -> dict[str, Any]:
    """当某行业早期年份缺申万指数（如煤炭 2010–2013）时，构造 PIT 等权合成行业指数作 S6 波段回退标尺。"""
    hfq = universe["hfq_bars_map"]
    dates, opens, highs, lows, closes = [], [], [], [], []
    nav = 1000.0
    for i, d in enumerate(open_dates):
        rec = gmap.get(d)
        if not rec or i == 0:
            continue
        prev_d = open_dates[i - 1]
        active = rec["active_members"]
        rets_oc, rets_cc = [], []
        for c in active:
            bars = hfq.get(c, {})
            if d in bars and prev_d in bars and bars[prev_d]["close"] > 0:
                rets_cc.append(bars[d]["close"] / bars[prev_d]["close"] - 1.0)
                rets_oc.append(bars[d]["open"] / bars[prev_d]["close"] - 1.0)
        if not rets_cc:
            continue
        mean_o = sum(rets_oc) / len(rets_oc)
        mean_c = sum(rets_cc) / len(rets_cc)
        o_val = nav * (1.0 + mean_o)
        c_val = nav * (1.0 + mean_c)
        dates.append(d)
        opens.append(o_val)
        highs.append(max(o_val, c_val))
        lows.append(min(o_val, c_val))
        closes.append(c_val)
        nav = c_val
    return {
        "dates": dates,
        "date_to_idx": {d: i for i, d in enumerate(dates)},
        "open": opens,
        "high": highs,
        "low": lows,
        "close": closes,
    }


def score_episodes_and_pair_signals(
    std_root: pathlib.Path,
    universe: dict[str, Any],
    group_features: dict[str, dict[str, dict[str, Any]]],
    windows: dict[str, dict[int, list[str]]],
    events_by_dir: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """复用 S6 波段标尺逐年识别行业事后波段，并与主信号 A3_AND_B 执行一对一贪心配对。"""
    open_dates = universe["open_dates"]
    open_idx = universe["open_idx"]
    open_set = set(open_dates)
    bm985 = universe["benchmarks"]["000985"]

    sw_cache: dict[str, dict[str, Any] | None] = {}
    ew_cache: dict[str, dict[str, Any]] = {}

    yearly_rows: list[dict[str, Any]] = []
    summary_by_dir: dict[str, dict[str, Any]] = {}

    for spec in DIRECTIONS_SPEC:
        did = spec["direction_id"]
        gid = spec["group_id"]
        sw_code = spec["sw_proxy"]
        if sw_code not in sw_cache:
            sw_cache[sw_code] = _load_sw_index_as_stock_obj(std_root, sw_code, open_set)
        sw_obj = sw_cache[sw_code]

        evs_all = events_by_dir[did]["A3_AND_B"]
        evs_by_yr: dict[int, list[dict[str, Any]]] = {}
        for e in evs_all:
            evs_by_yr.setdefault(e["window_year"], []).append(e)

        dir_total_eps = 0
        dir_captured_eps = 0
        dir_missed_eps = 0
        dir_unobservable_eps = 0
        dir_total_sigs = len(evs_all)
        dir_false_starts = 0
        dir_win_total_days = 0
        dir_win_obs_days = 0
        no_episode_years: list[int] = []
        no_signal_years: list[int] = []
        unobservable_years: list[int] = []

        gmap = group_features[gid]
        for yr, wdates in sorted(windows[did].items()):
            win_total = len(wdates)
            win_obs = sum(1 for d in wdates if gmap.get(d, {}).get("cell") != "UNKNOWN")
            dir_win_total_days += win_total
            dir_win_obs_days += win_obs
            if win_obs == 0:
                unobservable_years.append(yr)

            # 若申万指数覆盖该年窗口超过半数交易日，则用申万指数，否则回退 PIT 等权合成指数
            use_obj = sw_obj
            ep_source = f"SW_{sw_code}"
            if sw_obj is None or sum(1 for d in wdates if d in sw_obj["date_to_idx"]) < max(1, len(wdates) // 2):
                if gid not in ew_cache:
                    ew_cache[gid] = _build_pit_ew_index_obj(universe, gid, gmap, open_dates)
                use_obj = ew_cache[gid]
                ep_source = f"PIT_EW_FALLBACK_{gid}"

            ep_res = build_episodes_for_stock(
                ep_source, use_obj, bm985, open_dates, open_idx, wdates,
                horizon=10, abs_min=0.05, excess_min=0.02, enable_sensitivity=False,
            )
            eps = ep_res["episodes"]
            sigs = sorted(evs_by_yr.get(yr, []), key=lambda x: x["event_date"])

            if not eps:
                no_episode_years.append(yr)
            if not sigs:
                no_signal_years.append(yr)

            # 统计每个波段自身及可匹配窗口([onset-5, band_end])内的可观察交易日数
            ep_obs_meta: list[dict[str, int]] = []
            for ep in eps:
                ep_s = open_idx.get(ep["onset_date"], -1)
                ep_e = open_idx.get(ep["band_end_date"], -1)
                ep_in_win = [d for d in wdates if ep_s <= open_idx.get(d, -1) <= ep_e]
                ep_obs_n = sum(1 for d in ep_in_win if gmap.get(d, {}).get("cell") != "UNKNOWN")
                match_in_win = [d for d in wdates if (ep_s - 5) <= open_idx.get(d, -1) <= ep_e]
                match_obs_n = sum(1 for d in match_in_win if gmap.get(d, {}).get("cell") != "UNKNOWN")
                ep_obs_meta.append({
                    "ep_total_days": len(ep_in_win),
                    "ep_observable_days": ep_obs_n,
                    "match_window_total_days": len(match_in_win),
                    "match_window_observable_days": match_obs_n,
                })

            # 一对一贪心配对：按最早未匹配波段、最早合格信号配对（相交条件：信号入场前至+5日与波段[onset, band_end]相交）
            matched_ep_idxs: set[int] = set()
            matched_sig_idxs: set[int] = set()
            pairs_yr: list[tuple[int, dict[str, Any], dict[str, Any]]] = []

            for ei, ep in enumerate(eps):
                ep_s = open_idx.get(ep["onset_date"], -1)
                ep_e = open_idx.get(ep["band_end_date"], -1)
                for si, sg in enumerate(sigs):
                    if si in matched_sig_idxs:
                        continue
                    s_i = sg["event_idx"]
                    if not (s_i + 5 < ep_s or s_i > ep_e):
                        matched_ep_idxs.add(ei)
                        matched_sig_idxs.add(si)
                        pairs_yr.append((ei, ep, sg))
                        break

            dir_total_eps += len(eps)
            dir_captured_eps += len(matched_ep_idxs)
            dir_false_starts += len(sigs) - len(matched_sig_idxs)

            # 生成逐年逐轮明细行（严格区分可观察未触发“漏判”与输入不足“无法评价”）
            for ei, ep, sg in pairs_yr:
                s_i = sg["event_idx"]
                on_i = open_idx[ep["onset_date"]]
                pk_i = open_idx.get(ep["band_peak_date"]) if ep.get("band_peak_date") else None
                lag_td = s_i - on_i
                rem_to_peak = (pk_i - s_i) if pk_i is not None else None
                rem_upside = None
                if ep.get("band_peak_close") and sg["event_date"] in use_obj["date_to_idx"]:
                    c_sig = use_obj["close"][use_obj["date_to_idx"][sg["event_date"]]]
                    if c_sig > 0 and pk_i is not None and pk_i >= s_i:
                        rem_upside = round((ep["band_peak_close"] / c_sig - 1.0) * 100.0, 2)
                yearly_rows.append({
                    "direction_id": did, "direction_name": spec["name"], "year": yr,
                    "episode_source": ep_source, "classification": "捕获",
                    "first_hint_date": sg["first_hint_date"],
                    "confirm_date": sg["event_date"],
                    "entry_date": sg["entry_date"],
                    "onset_date": ep["onset_date"],
                    "peak_date": ep["band_peak_date"],
                    "confirm_lag_vs_onset_td": lag_td,
                    "days_to_peak_after_confirm": rem_to_peak,
                    "remaining_upside_pct": rem_upside,
                    "confirm_delay_vs_hint_td": sg["confirm_delay_vs_hint_td"],
                    "B_ex_top3": sg["B_ex_top3"],
                    "window_observable_days": win_obs,
                    "window_total_days": win_total,
                    **ep_obs_meta[ei],
                })
            for ei, ep in enumerate(eps):
                if ei not in matched_ep_idxs:
                    om = ep_obs_meta[ei]
                    if om["match_window_observable_days"] == 0:
                        cls_label = "无法评价（输入不足）"
                        dir_unobservable_eps += 1
                    else:
                        cls_label = "漏判"
                        dir_missed_eps += 1
                    yearly_rows.append({
                        "direction_id": did, "direction_name": spec["name"], "year": yr,
                        "episode_source": ep_source, "classification": cls_label,
                        "first_hint_date": None, "confirm_date": None, "entry_date": None,
                        "onset_date": ep["onset_date"], "peak_date": ep["band_peak_date"],
                        "confirm_lag_vs_onset_td": None, "days_to_peak_after_confirm": None,
                        "remaining_upside_pct": round((ep["band_ret_to_peak"] or 0.0) * 100.0, 2),
                        "confirm_delay_vs_hint_td": None, "B_ex_top3": None,
                        "window_observable_days": win_obs,
                        "window_total_days": win_total,
                        **om,
                    })
            for si, sg in enumerate(sigs):
                if si not in matched_sig_idxs:
                    yearly_rows.append({
                        "direction_id": did, "direction_name": spec["name"], "year": yr,
                        "episode_source": ep_source, "classification": "假启动",
                        "first_hint_date": sg["first_hint_date"],
                        "confirm_date": sg["event_date"],
                        "entry_date": sg["entry_date"],
                        "onset_date": None, "peak_date": None,
                        "confirm_lag_vs_onset_td": None, "days_to_peak_after_confirm": None,
                        "remaining_upside_pct": None,
                        "confirm_delay_vs_hint_td": sg["confirm_delay_vs_hint_td"],
                        "B_ex_top3": sg["B_ex_top3"],
                        "window_observable_days": win_obs,
                        "window_total_days": win_total,
                        "ep_total_days": None, "ep_observable_days": None,
                        "match_window_total_days": None, "match_window_observable_days": None,
                    })
            if not eps and not sigs:
                yearly_rows.append({
                    "direction_id": did, "direction_name": spec["name"], "year": yr,
                    "episode_source": ep_source,
                    "classification": "无行情且输入不足" if win_obs == 0 else "无行情无信号",
                    "first_hint_date": None, "confirm_date": None, "entry_date": None,
                    "onset_date": None, "peak_date": None,
                    "confirm_lag_vs_onset_td": None, "days_to_peak_after_confirm": None,
                    "remaining_upside_pct": None, "confirm_delay_vs_hint_td": None, "B_ex_top3": None,
                    "window_observable_days": win_obs,
                    "window_total_days": win_total,
                    "ep_total_days": None, "ep_observable_days": None,
                    "match_window_total_days": None, "match_window_observable_days": None,
                })

        dir_evaluable_eps = dir_captured_eps + dir_missed_eps
        summary_by_dir[did] = {
            "window_total_days": dir_win_total_days,
            "window_observable_days": dir_win_obs_days,
            "window_unobservable_days": dir_win_total_days - dir_win_obs_days,
            "window_observable_ratio_pct": round(100.0 * dir_win_obs_days / dir_win_total_days, 2) if dir_win_total_days > 0 else None,
            "total_episodes": dir_total_eps,
            "evaluable_episodes": dir_evaluable_eps,
            "unobservable_episodes": dir_unobservable_eps,
            "captured_episodes": dir_captured_eps,
            "missed_episodes": dir_missed_eps,
            "miss_rate_evaluable_pct": round(100.0 * dir_missed_eps / dir_evaluable_eps, 2) if dir_evaluable_eps > 0 else None,
            "capture_rate_evaluable_pct": round(100.0 * dir_captured_eps / dir_evaluable_eps, 2) if dir_evaluable_eps > 0 else None,
            "total_signals": dir_total_sigs,
            "false_starts": dir_false_starts,
            "false_start_rate_pct": round(100.0 * dir_false_starts / dir_total_sigs, 2) if dir_total_sigs > 0 else None,
            "no_episode_years": no_episode_years,
            "no_signal_years": no_signal_years,
            "unobservable_years": unobservable_years,
        }

    return {"yearly_rows": yearly_rows, "summary_by_dir": summary_by_dir}
