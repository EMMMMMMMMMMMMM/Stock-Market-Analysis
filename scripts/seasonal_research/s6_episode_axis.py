"""计划03 波段捕获归因（S6）：冻结描述标签下的事件轴、逐段波段几何与启动前状态特征。

本模块只读，不改变生产规则：事件轴用于事后描述（允许读取未来），
其中所有 `pre_*` 特征严格只用 T 及之前数据，供可执行条件对照。
"""

from __future__ import annotations

import bisect
import math
from collections import defaultdict
from typing import Any

from seasonal_research.s0_protocol_and_data import load_compact_table
from seasonal_research.s1_yearly_paths import compute_forward_label, get_window_dates_for_year

# 方向 -> PIT 分组（与 S3 一致）
WIN_GROUP_MAP = {
    "E_power": "E", "C_coal": "C",
    "R_spring": "R", "R_labor": "R", "R_national": "R",
    "T_spring": "T", "T_labor": "T", "T_national": "T",
}


def load_sw_index(std_root, code):
    """读取 pack_A/index_daily/sw_l1 指定申万一级指数为日期->OHLC 字典（只读）。"""
    from pathlib import Path
    path = Path(std_root) / "pack_A" / "index_daily" / "sw_l1" / f"{code}.json"
    _, fields, rows = load_compact_table(path)
    bars = {}
    for r in rows:
        rec = dict(zip(fields, r))
        bars[rec["date"]] = {
            "open": float(rec["open"]), "close": float(rec["close"]),
            "high": float(rec["high"]), "low": float(rec["low"]),
            "amount": float(rec.get("amount") or 0.0),
        }
    return bars


def front_features(bars, dates, idx):
    """计算某序列在 idx 处仅用 <= idx 的 5/20 日收益、MA20 偏离与量额比。"""
    out = {"ret5": None, "ret20": None, "dist_ma20": None, "amt_ratio": None}
    if idx is None or idx < 20 or idx >= len(dates):
        return out
    closes = [bars[d]["close"] for d in dates[max(0, idx - 20):idx + 1]]
    if len(closes) < 21 or closes[-21] <= 0:
        return out
    out["ret5"] = bars[dates[idx]]["close"] / bars[dates[idx - 5]]["close"] - 1.0
    out["ret20"] = bars[dates[idx]]["close"] / closes[0] - 1.0
    ma20 = sum(closes[-20:]) / 20.0
    out["dist_ma20"] = (bars[dates[idx]]["close"] - ma20) / ma20 if ma20 > 0 else None
    amts = [bars[d].get("amount") or 0.0 for d in dates[idx - 20:idx]]
    if amts and sum(amts) > 0:
        out["amt_ratio"] = (bars[dates[idx]].get("amount") or 0.0) / (sum(amts) / len(amts))
    return out


def _td_index(calendar, date):
    """在市场交易日历中定位日期序号；缺失返回 None。"""
    i = bisect.bisect_left(calendar, date)
    return i if i < len(calendar) and calendar[i] == date else None


def _cluster_days(qual_items, horizon):
    """按市场日历窗口序号间隔 <= horizon 归并同股同窗合格日（与 S1 完全一致）。"""
    if not qual_items:
        return []
    clusters, cur = [], [qual_items[0]]
    for item in qual_items[1:]:
        if item["win_pos"] - cur[-1]["win_pos"] <= horizon:
            cur.append(item)
        else:
            clusters.append(cur)
            cur = [item]
    clusters.append(cur)
    return clusters


def build_episodes_for_stock(
    stem, st, bench, calendar, open_idx, w_dates, horizon=10,
    abs_min=0.05, excess_min=0.02, enable_sensitivity=False,
):
    """为单只股票单年窗口生成事件簇、波段几何与 5/15 日敏感性标签覆盖。"""
    d2i = st["date_to_idx"]
    w_pos_map = {d: i for i, d in enumerate(w_dates)}
    in_win = [(w_pos_map[d], d) for d in w_dates if d in d2i]
    qual, sens = [], defaultdict(list)
    max_ret, max_ex = None, None
    valid_n, missing_n, censored_n = 0, 0, 0
    for wpos, d in in_win:
        lbl = compute_forward_label(st, d, horizon, calendar, open_idx, bench, abs_min, excess_min)
        if lbl["right_censored"]:
            censored_n += 1
            continue
        if lbl["missing_quote_unknown"]:
            missing_n += 1
            continue
        valid_n += 1
        if max_ret is None or lbl["ret"] > max_ret:
            max_ret, max_ex = lbl["ret"], lbl["excess"]
        if lbl["qualifies"]:
            qual.append({"date": d, "win_pos": wpos, "ret": lbl["ret"], "excess": lbl["excess"]})
        if enable_sensitivity:
            for h, a, e in ((5, 0.05, 0.02), (15, 0.05, 0.02), (10, 0.03, 0.01), (10, 0.08, 0.03)):
                s = compute_forward_label(st, d, h, calendar, open_idx, bench, a, e)
                if s["status"] == "valid" and s["qualifies"]:
                    sens[f"h{h}_{int(a*100)}_{int(e*100)}"].append(d)

    episodes = []
    for cl in _cluster_days(qual, horizon):
        onset = cl[0]["date"]
        last_q = cl[-1]["date"]
        i0 = open_idx[onset]
        band_start = calendar[i0 + 1] if i0 + 1 < len(calendar) else None
        i_last = open_idx[last_q]
        band_end = calendar[min(len(calendar) - 1, i_last + horizon)]
        if band_start is None or band_start not in d2i:
            continue
        peak_date, peak_close = None, None
        k0, k1 = d2i[band_start], d2i.get(band_end, len(st["dates"]) - 1)
        for i in range(k0, k1 + 1):
            d = st["dates"][i]
            if peak_close is None or st["close"][i] > peak_close:
                peak_close, peak_date = st["close"][i], d
        band_open = st["open"][d2i[band_start]]
        i_bs = open_idx[band_start]
        i_be = open_idx.get(band_end, min(len(calendar) - 1, i_last + horizon))
        i_pk = open_idx.get(peak_date) if peak_date else None
        label_span_days = cl[-1]["win_pos"] - cl[0]["win_pos"] + 1
        band_duration_td = i_be - i_bs + 1
        band_to_peak_td = (i_pk - i_bs + 1) if i_pk is not None else None
        band_peak_offset_td = (i_pk - i_bs) if i_pk is not None else None
        band_end_offset_td = i_be - i_bs
        episodes.append({
            "episode_id": f"{stem}|{onset}",
            "stock": stem, "onset_date": onset, "onset_win_pos": cl[0]["win_pos"],
            "end_date": last_q,
            "span_days": label_span_days,
            "label_span_days": label_span_days,
            "band_duration_td": band_duration_td,
            "band_to_peak_td": band_to_peak_td,
            "band_peak_offset_td": band_peak_offset_td,
            "band_end_offset_td": band_end_offset_td,
            "n_qual_days": len(cl),
            "band_start_date": band_start, "band_end_date": band_end,
            "band_start_open": round(band_open, 4), "band_peak_date": peak_date,
            "band_peak_close": round(peak_close, 4) if peak_close else None,
            "band_ret_to_peak": round(peak_close / band_open - 1.0, 6) if band_open and peak_close else None,
            "band_ret_to_end": round(st["close"][d2i[band_end]] / band_open - 1.0, 6) if band_end in d2i else None,
            "best_member_ret": round(max(x["ret"] for x in cl), 6),
            "best_member_excess": round(max(x["excess"] for x in cl), 6),
            "member_days": [x["date"] for x in cl],
            "sens_onset_qualifies": {k: (onset in v) for k, v in sens.items()} if enable_sensitivity else None,
        })
    return {
        "episodes": episodes, "valid_evals": valid_n, "missing_quotes": missing_n,
        "right_censored": censored_n, "max_ret": max_ret, "max_excess": max_ex,
        "qual_days": len(qual),
    }


def _feature_at(st, ft, d):
    """读取个股在指定日的事前特征（若当日不在该股行情序列则为 None）。"""
    i = st["date_to_idx"].get(d)
    if i is None:
        return None
    c, m20, v20 = st["close"][i], ft["ma20"][i], ft["vol20_avg"][i]
    a20 = sum(st["amount"][max(0, i - 20):i])
    return {
        "dist_ma20": (c - m20) / m20 if m20 else None,
        "vol_ratio": st["volume"][i] / v20 if v20 else None,
        "amt_ratio": st["amount"][i] / (a20 / 20.0) if a20 > 0 and i >= 20 else None,
        "rs5": ft["rs5"][i], "ret5": ft["ret5"][i], "ret1": ft["ret1"][i],
        "std20": ft["std20"][i],
    }


def build_direction_axis(
    win_id, win_spec, universe, feat_map, bench, calendar, open_idx,
    holiday_anchors, sw_bars, mkt_regime, horizon=10,
):
    """构建单方向 2010–2026 事件轴：事件簇、波段几何、启动前 20/10/5/0 日状态与年度无行情/小波动。"""
    group = WIN_GROUP_MAP[win_id]
    stems = [s for s, m in universe["sec_meta"].items()
             if any(g == group for _, _, g in universe["pit_intervals"].get(s, [])) or m.get("group_id") == group]
    stems = [s for s in stems if s in universe["stocks_hfq"]]
    bench_dates = sorted(bench.keys())
    sw_dates = sorted(sw_bars.keys())
    sw_idx = {d: i for i, d in enumerate(sw_dates)}

    episodes, yearly, no_wave_samples = [], [], []
    for yr in range(2010, 2027):
        w_dates = get_window_dates_for_year(win_spec, yr, calendar, holiday_anchors)
        if not w_dates:
            yearly.append({"year": yr, "status": "NO_WINDOW"})
            continue
        yr_ep, yr_stocks, yr_small, yr_none, yr_missing = 0, 0, 0, 0, 0
        for stem in stems:
            st, ft = universe["stocks_hfq"][stem], feat_map[stem]
            res = build_episodes_for_stock(
                stem, st, bench, calendar, open_idx, w_dates, horizon,
                enable_sensitivity=(yr in (2010, 2015, 2020, 2025, 2026)),
            )
            if res["valid_evals"] == 0:
                yr_missing += 1
                continue
            yr_stocks += 1
            if not res["episodes"]:
                if res["max_ret"] is not None and res["max_ret"] >= 0.02:
                    yr_small += 1
                    no_wave_samples.append({"stock": stem, "year": yr, "type": "small_move", "max_ret": res["max_ret"]})
                else:
                    yr_none += 1
                    no_wave_samples.append({"stock": stem, "year": yr, "type": "no_wave", "max_ret": res["max_ret"]})
                continue
            yr_ep += len(res["episodes"])
            for ep in res["episodes"]:
                ep["direction"], ep["year"] = win_id, yr
                ep["member_on_onset"] = _is_member(universe, stem, ep["onset_date"], group)
                i_on = open_idx[ep["onset_date"]]
                # 启动前 20/10/5 日与当日：严格按市场日历取日，个股缺该日则记 None
                for off in (20, 10, 5, 0):
                    d_ref = calendar[i_on - off] if i_on - off >= 0 else None
                    ep[f"pre_{off}d"] = _feature_at(st, ft, d_ref) if d_ref else None
                    ep[f"pre_{off}d_date"] = d_ref
                    # 市场与行业状态
                    b_idx = _td_index(bench_dates, d_ref) if d_ref else None
                    sb_idx = sw_idx.get(d_ref) if d_ref else None
                    bf = front_features(bench, bench_dates, b_idx) if b_idx is not None else {}
                    mkt = {"regime": mkt_regime.get(d_ref) if d_ref else None,
                           "ret5": bf.get("ret5"), "ret20": bf.get("ret20"), "dist_ma20": bf.get("dist_ma20")}
                    ind = front_features(sw_bars, sw_dates, sb_idx) if sb_idx is not None else {}
                    if ind.get("ret5") is not None and mkt["ret5"] is not None:
                        ind["excess5"] = ind["ret5"] - mkt["ret5"]
                    if ind.get("ret20") is not None and mkt["ret20"] is not None:
                        ind["excess20"] = ind["ret20"] - mkt["ret20"]
                    ep[f"pre_{off}d_mkt"] = mkt
                    ep[f"pre_{off}d_ind"] = {k: ind.get(k) for k in ("ret5", "ret20", "dist_ma20", "amt_ratio", "excess5", "excess20")}
                episodes.append(ep)
        yearly.append({
            "year": yr, "window_start": w_dates[0], "window_end": w_dates[-1], "window_days": len(w_dates),
            "evaluable_stocks": yr_stocks, "episodes": yr_ep,
            "stocks_small_move": yr_small, "stocks_no_wave": yr_none, "stocks_insufficient": yr_missing,
            "status": "OK" if yr_stocks else "INSUFFICIENT_DATA",
        })
    return {"window_id": win_id, "window_name": win_spec["name"], "episodes": episodes,
            "yearly": yearly, "no_wave_samples": no_wave_samples, "universe_stems": stems}


def _is_member(universe, stem, date, group):
    """判定个股在指定日期是否属于目标 PIT 分组（无区间记录时退回当前分组）。"""
    ivs = universe["pit_intervals"].get(stem)
    if ivs:
        for ef, et, g in ivs:
            if ef <= date <= et:
                return g == group
    return universe["sec_meta"][stem].get("group_id") == group


def summarize_pre_states(episodes):
    """按事件结果分组汇总启动前状态（成功/参与退出早/未参与），供报告直接引用。"""
    def _bucket(sel, label):
        rows = []
        for ep in sel:
            for off in (20, 10, 5, 0):
                f = ep.get(f"pre_{off}d") or {}
                m = ep.get(f"pre_{off}d_mkt") or {}
                ind = ep.get(f"pre_{off}d_ind") or {}
                if f.get("dist_ma20") is None:
                    continue
                rows.append((off, f.get("dist_ma20"), f.get("vol_ratio"), f.get("rs5"),
                             f.get("amt_ratio"), f.get("std20"), m.get("regime"),
                             m.get("dist_ma20"), ind.get("excess5"), ind.get("excess20")))
        out = {"label": label, "episode_n": len(sel)}
        for off in (20, 10, 5, 0):
            sub = [r for r in rows if r[0] == off]
            def _mean(i):
                vals = [r[i] for r in sub if r[i] is not None]
                return round(sum(vals) / len(vals), 4) if vals else None
            out[f"off{off}"] = {
                "n": len(sub), "dist_ma20": _mean(1), "vol_ratio": _mean(2), "rs5": _mean(3),
                "amt_ratio": _mean(4), "std20": _mean(5),
                "mkt_bull_share": round(sum(1 for r in sub if r[6] == "bull_short") / len(sub), 4) if sub else None,
                "mkt_dist_ma20": _mean(7), "ind_excess5": _mean(8), "ind_excess20": _mean(9),
            }
        return out
    return {"_helper": _bucket}
