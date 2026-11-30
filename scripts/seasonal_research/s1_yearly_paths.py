"""S1 逐年季节路径、启动区间分布、无行情年份、失败案例与 31 申万行业描述扫描模块（v2 市场日历端点版）。

v2 核心修正（P1-1）：
- 严格由市场交易日历（A01 open_dates / open_idx）确定进入日 t+1 与退出日 t+H；
- 禁止按个股数组下标推进（避免停牌/缺报价拉长实际持有期）；
- 进入日或退出日任一缺报价时显式标为 missing_quote_unknown（不猜测、不顺延）。
"""

import bisect
from collections import defaultdict


def _percentile(sorted_vals, p):
    if not sorted_vals:
        return None
    k = (len(sorted_vals) - 1) * p
    f = int(k)
    c = min(f + 1, len(sorted_vals) - 1)
    if f == c:
        return round(sorted_vals[f], 2)
    return round(sorted_vals[f] * (c - k) + sorted_vals[c] * (k - f), 2)


def get_window_dates_for_year(win_spec, year, open_dates, holiday_anchors):
    """返回某年度指定观察窗内的全部开市交易日列表（严格按市场交易日历）。"""
    if win_spec["type"] == "calendar_months":
        s_str = f"{year}-{win_spec['start_mmdd']}"
        e_str = f"{year}-{win_spec['end_mmdd']}"
        lo = bisect.bisect_left(open_dates, s_str)
        hi = bisect.bisect_right(open_dates, e_str)
        return open_dates[lo:hi]
    if win_spec["type"] == "pre_holiday":
        anch = holiday_anchors.get(win_spec["holiday"], {}).get(year)
        if not anch:
            return []
        end_idx = anch["last_td_idx"]
        start_idx = max(0, end_idx - win_spec["lookback_td"] + 1)
        return open_dates[start_idx:end_idx + 1]
    return []


def compute_forward_label(
    stock_obj,
    signal_date,
    horizon,
    open_dates,
    open_idx,
    bench_series,
    abs_min=0.05,
    excess_min=0.02,
):
    """严格按市场交易日历确定 signal_date 后第 1 个交易日开盘至第 horizon 个交易日收盘的价格层描述标签。"""
    cal_i = open_idx.get(signal_date)
    if cal_i is None:
        return {
            "status": "not_in_calendar",
            "right_censored": False,
            "missing_quote_unknown": True,
            "ret": None,
            "bench_ret": None,
            "excess": None,
            "qualifies": False,
        }
    if cal_i + horizon >= len(open_dates):
        return {
            "status": "right_censored",
            "right_censored": True,
            "missing_quote_unknown": False,
            "ret": None,
            "bench_ret": None,
            "excess": None,
            "qualifies": False,
        }

    d_entry = open_dates[cal_i + 1]
    d_exit = open_dates[cal_i + horizon]
    d2i = stock_obj["date_to_idx"]
    i_in = d2i.get(d_entry)
    i_out = d2i.get(d_exit)

    if i_in is None or i_out is None:
        miss_type = "both" if (i_in is None and i_out is None) else ("entry" if i_in is None else "exit")
        return {
            "status": "missing_quote_unknown",
            "missing_endpoint": miss_type,
            "entry_date": d_entry,
            "exit_date": d_exit,
            "right_censored": False,
            "missing_quote_unknown": True,
            "ret": None,
            "bench_ret": None,
            "excess": None,
            "qualifies": False,
        }

    p_entry = stock_obj["open"][i_in]
    p_exit = stock_obj["close"][i_out]
    if p_entry <= 0 or p_exit <= 0:
        return {
            "status": "invalid_price",
            "right_censored": False,
            "missing_quote_unknown": True,
            "ret": None,
            "bench_ret": None,
            "excess": None,
            "qualifies": False,
        }
    ret = (p_exit - p_entry) / p_entry

    b_in = bench_series.get(d_entry)
    b_out = bench_series.get(d_exit)
    if not b_in or not b_out or b_in["open"] <= 0:
        return {
            "status": "benchmark_right_censored_or_missing",
            "entry_date": d_entry,
            "exit_date": d_exit,
            "right_censored": True,
            "missing_quote_unknown": False,
            "ret": ret,
            "bench_ret": None,
            "excess": None,
            "qualifies": False,
        }

    b_ret = (b_out["close"] - b_in["open"]) / b_in["open"]
    excess = ret - b_ret
    qualifies = (ret >= abs_min and excess >= excess_min)
    return {
        "status": "valid",
        "right_censored": False,
        "missing_quote_unknown": False,
        "entry_date": d_entry,
        "exit_date": d_exit,
        "ret": ret,
        "bench_ret": b_ret,
        "excess": excess,
        "qualifies": qualifies,
    }


def _cluster_qualifying_days(qual_items, horizon):
    """将同股同窗内重叠的合格波段归并为独立事件簇（按市场日历窗口序号间隔 <= horizon 合并）。"""
    if not qual_items:
        return []
    clusters = []
    cur = [qual_items[0]]
    for item in qual_items[1:]:
        if item["win_pos"] - cur[-1]["win_pos"] <= horizon:
            cur.append(item)
        else:
            clusters.append(cur)
            cur = [item]
    clusters.append(cur)

    out = []
    for cl in clusters:
        best = max(cl, key=lambda x: x["ret"])
        out.append({
            "onset_date": cl[0]["date"],
            "onset_win_pos": cl[0]["win_pos"],
            "end_date": cl[-1]["date"],
            "span_days": cl[-1]["win_pos"] - cl[0]["win_pos"] + 1,
            "qualifying_days": len(cl),
            "peak_ret": round(best["ret"], 4),
            "peak_excess": round(best["excess"], 4),
            "member_dates": [x["date"] for x in cl],
        })
    return out


def analyze_direction_yearly(
    win_id,
    win_spec,
    stock_stems,
    stocks,
    open_dates,
    open_idx,
    holiday_anchors,
    bench_series,
    horizon=10,
    abs_min=0.05,
    excess_min=0.02,
):
    """对单一研究方向按 2010–2026 逐年生成事件簇、启动偏移、无行情年份与缺报价统计（市场日历口径）。"""
    yearly_rows = []
    all_onset_offsets = []
    all_clusters_count = 0
    total_valid_evals = 0
    total_missing_quote_unknown = 0
    total_right_censored = 0
    no_wave_years = []
    high_breadth_years = []
    cluster_first_onsets = {}  # (stem, date) -> cluster_info
    cluster_member_days = set()  # (stem, date) 属于任意合格波段簇的日期

    for yr in range(2010, 2027):
        w_dates = get_window_dates_for_year(win_spec, yr, open_dates, holiday_anchors)
        if not w_dates:
            yearly_rows.append({"year": yr, "window_days": 0, "active_stocks": 0, "status": "NO_WINDOW"})
            continue
        w_pos_map = {d: i for i, d in enumerate(w_dates)}
        active_stocks = 0
        stocks_with_wave = 0
        stocks_small_move_only = 0
        stocks_unknown_or_censored_only = 0
        yr_clusters = []
        yr_offsets = []
        yr_max_rets = []
        yr_max_excesses = []
        yr_missing_unknown = 0

        for stem in stock_stems:
            st = stocks[stem]
            d2i = st["date_to_idx"]
            in_win_dates = [(w_pos_map[d], d) for d in w_dates if d in d2i]
            if len(in_win_dates) < 5:
                continue
            active_stocks += 1

            qual_items = []
            max_ret = None
            max_ex = None
            valid_evals = 0

            for wpos, d in in_win_dates:
                lbl = compute_forward_label(
                    st, d, horizon, open_dates, open_idx, bench_series, abs_min, excess_min
                )
                if lbl["right_censored"]:
                    total_right_censored += 1
                    continue
                if lbl["missing_quote_unknown"]:
                    total_missing_quote_unknown += 1
                    yr_missing_unknown += 1
                    continue
                valid_evals += 1
                total_valid_evals += 1
                if max_ret is None or lbl["ret"] > max_ret:
                    max_ret = lbl["ret"]
                    max_ex = lbl["excess"]
                if lbl["qualifies"]:
                    qual_items.append({
                        "date": d,
                        "win_pos": wpos,
                        "ret": lbl["ret"],
                        "excess": lbl["excess"],
                    })

            if valid_evals == 0:
                stocks_unknown_or_censored_only += 1
                continue
            yr_max_rets.append(max_ret)
            yr_max_excesses.append(max_ex)
            if qual_items:
                stocks_with_wave += 1
                cls = _cluster_qualifying_days(qual_items, horizon)
                yr_clusters.extend(cls)
                yr_offsets.append(cls[0]["onset_win_pos"])
                all_onset_offsets.append(cls[0]["onset_win_pos"])
                for cl in cls:
                    cluster_first_onsets[(stem, cl["onset_date"])] = cl
                    for md in cl["member_dates"]:
                        cluster_member_days.add((stem, md))
            elif max_ret is not None and max_ret >= 0.02:
                stocks_small_move_only += 1

        all_clusters_count += len(yr_clusters)
        evaluable_stocks = active_stocks - stocks_unknown_or_censored_only
        # [P2修复] 按可评价股票数（evaluable_stocks）计算分母；
        # 1. active_stocks==0：当年窗口内无足够报价标的，标为 INSUFFICIENT_DATA_NO_ACTIVE_STOCKS；
        # 2. evaluable_stocks==0：有足够报价但全部标签均不可计算，标为 INSUFFICIENT_DATA_NO_EVALUABLE_STOCKS；
        # 3. evaluable_stocks>0 且 wave_rate<0.15：确认为无波段年。
        if evaluable_stocks <= 0:
            status_str = (
                "INSUFFICIENT_DATA_NO_ACTIVE_STOCKS"
                if active_stocks == 0
                else "INSUFFICIENT_DATA_NO_EVALUABLE_STOCKS"
            )
            yearly_rows.append({
                "year": yr,
                "window_start": w_dates[0] if w_dates else None,
                "window_end": w_dates[-1] if w_dates else None,
                "window_days": len(w_dates),
                "active_stocks": active_stocks,
                "evaluable_stocks": 0,
                "stocks_with_wave": 0,
                "wave_stock_rate": None,
                "stocks_small_move_only": 0,
                "stocks_unknown_or_censored_only": stocks_unknown_or_censored_only,
                "missing_quote_unknown_stock_days": yr_missing_unknown,
                "status": status_str,
            })
            continue
        wave_rate = round(stocks_with_wave / evaluable_stocks, 4)
        if wave_rate < 0.15:
            no_wave_years.append(yr)
        elif wave_rate >= 0.50:
            high_breadth_years.append(yr)

        yr_offsets_sorted = sorted(yr_offsets)
        med_pos = _percentile(yr_offsets_sorted, 0.5)
        med_date = w_dates[int(round(med_pos))] if (med_pos is not None and int(round(med_pos)) < len(w_dates)) else None

        yearly_rows.append({
            "year": yr,
            "window_start": w_dates[0],
            "window_end": w_dates[-1],
            "window_days": len(w_dates),
            "active_stocks": active_stocks,
            "evaluable_stocks": evaluable_stocks,
            "stocks_with_wave": stocks_with_wave,
            "wave_stock_rate": wave_rate,
            "stocks_small_move_only": stocks_small_move_only,
            "stocks_unknown_or_censored_only": stocks_unknown_or_censored_only,
            "missing_quote_unknown_stock_days": yr_missing_unknown,
            "total_event_clusters": len(yr_clusters),
            "onset_offset_p25": _percentile(yr_offsets_sorted, 0.25),
            "onset_offset_median": med_pos,
            "onset_offset_p75": _percentile(yr_offsets_sorted, 0.75),
            "onset_median_date": med_date,
            "median_best_ret": round(sorted(yr_max_rets)[len(yr_max_rets) // 2], 4) if yr_max_rets else None,
            "median_best_excess": round(sorted(yr_max_excesses)[len(yr_max_excesses) // 2], 4) if yr_max_excesses else None,
        })

    all_sorted = sorted(all_onset_offsets)
    return {
        "window_id": win_id,
        "window_name": win_spec["name"],
        "horizon": horizon,
        "endpoint_basis": "market_trading_calendar_exact",
        "threshold": {"abs_min": abs_min, "excess_min": excess_min},
        "total_valid_evals": total_valid_evals,
        "total_missing_quote_unknown": total_missing_quote_unknown,
        "total_right_censored": total_right_censored,
        "total_event_clusters": all_clusters_count,
        "onset_offset_summary": {
            "p10": _percentile(all_sorted, 0.10),
            "p25": _percentile(all_sorted, 0.25),
            "median": _percentile(all_sorted, 0.50),
            "p75": _percentile(all_sorted, 0.75),
            "p90": _percentile(all_sorted, 0.90),
            "note": "单位为市场日历窗口内第几个交易日（0=窗口首日）",
        },
        "weak_or_no_wave_years_lt15pct": no_wave_years,
        "broad_wave_years_ge50pct": high_breadth_years,
        "yearly": yearly_rows,
        "_cluster_first_onsets": cluster_first_onsets,
        "_cluster_member_days": cluster_member_days,
    }


def analyze_sw_index_yearly(win_id, win_spec, sw_code, sw_bars, open_dates, open_idx, holiday_anchors, bench_series, horizon=10):
    """对申万一级行业指数执行 S1 逐年季节路径核验（市场日历端点口径）。"""
    dates = sorted(sw_bars.keys())
    st_like = {
        "dates": dates,
        "date_to_idx": {d: i for i, d in enumerate(dates)},
        "open": [sw_bars[d]["open"] for d in dates],
        "close": [sw_bars[d]["close"] for d in dates],
    }
    yearly = []
    wave_years = []
    no_wave_years = []
    for yr in range(2010, 2027):
        w_dates = get_window_dates_for_year(win_spec, yr, open_dates, holiday_anchors)
        w_pos_map = {d: i for i, d in enumerate(w_dates)}
        in_win = [(w_pos_map[d], d) for d in w_dates if d in st_like["date_to_idx"]]
        if len(in_win) < 5:
            yearly.append({"year": yr, "status": "UNAVAILABLE"})
            continue
        qual = []
        best_r, best_ex = None, None
        valid_count = 0
        for wpos, d in in_win:
            lbl = compute_forward_label(st_like, d, horizon, open_dates, open_idx, bench_series, 0.05, 0.02)
            if lbl["right_censored"] or lbl["missing_quote_unknown"]:
                continue
            valid_count += 1
            if best_r is None or lbl["ret"] > best_r:
                best_r, best_ex = lbl["ret"], lbl["excess"]
            if lbl["qualifies"]:
                qual.append({"date": d, "win_pos": wpos, "ret": lbl["ret"], "excess": lbl["excess"]})
        # [P2修复] 行业指数：有效评估为 0 时不能推断行情，标记"不可判断"，不计入无行情分母
        if valid_count == 0:
            yearly.append({"year": yr, "status": "INSUFFICIENT_DATA_ALL_CENSORED_OR_MISSING"})
            continue
        cls = _cluster_qualifying_days(qual, horizon)
        if cls:
            wave_years.append(yr)
        else:
            no_wave_years.append(yr)
        yearly.append({
            "year": yr,
            "has_wave": bool(cls),
            "clusters": len(cls),
            "first_onset_date": cls[0]["onset_date"] if cls else None,
            "first_onset_offset": cls[0]["onset_win_pos"] if cls else None,
            "best_ret": round(best_r, 4) if best_r is not None else None,
            "best_excess": round(best_ex, 4) if best_ex is not None else None,
        })
    return {
        "window_id": win_id,
        "sw_code": sw_code,
        "wave_years_count": len(wave_years),
        "no_wave_years_count": len(no_wave_years),
        "wave_years": wave_years,
        "no_wave_years": no_wave_years,
        "yearly": yearly,
    }


def scan_31_sw_monthly_omission(sw_indices, sw_names, bench_series):
    """对全部 31 个申万一级行业指数做全年自然月描述性遗漏扫描（2010–2025 完整年，不自动立项）。"""
    results = []
    for code, bars in sorted(sw_indices.items()):
        by_month = defaultdict(list)
        ym_dates = defaultdict(list)
        for d in sorted(bars.keys()):
            if "2010-01-01" <= d <= "2025-12-31" and d in bench_series:
                ym_dates[(int(d[:4]), int(d[5:7]))].append(d)
        for (yr, mo), dlist in sorted(ym_dates.items()):
            if len(dlist) < 5:
                continue
            d0, d1 = dlist[0], dlist[-1]
            r_sec = (bars[d1]["close"] - bars[d0]["open"]) / bars[d0]["open"]
            r_bm = (bench_series[d1]["close"] - bench_series[d0]["open"]) / bench_series[d0]["open"]
            by_month[mo].append((r_sec, r_sec - r_bm))
        for mo, vals in sorted(by_month.items()):
            if len(vals) < 5:
                continue
            avg_ex = sum(v[1] for v in vals) / len(vals)
            pos_ex_rate = sum(1 for v in vals if v[1] > 0) / len(vals)
            avg_ret = sum(v[0] for v in vals) / len(vals)
            results.append({
                "sw_code": code,
                "sw_name": sw_names.get(code, code),
                "month": mo,
                "years_n": len(vals),
                "mean_ret": round(avg_ret, 4),
                "mean_excess_vs_000985": round(avg_ex, 4),
                "pos_excess_year_rate": round(pos_ex_rate, 4),
            })
    results.sort(key=lambda x: (x["mean_excess_vs_000985"], x["pos_excess_year_rate"]), reverse=True)
    return {
        "note": "仅作全行业全年描述性遗漏扫描（2010-2025），任何新增方向须另行登记假设，不直接当作交易规则。",
        "top_10_sector_months": results[:10],
        "bottom_5_sector_months": results[-5:],
        "total_sector_month_cells": len(results),
    }
