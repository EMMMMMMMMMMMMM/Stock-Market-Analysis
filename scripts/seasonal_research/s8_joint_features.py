"""季节启动联合研究：纯因果日周指标、PIT板块位置与固定实验分组。"""

from collections import defaultdict
from datetime import date

from seasonal_research.s3_execution_v2 import _pit_group_at

TRIGGERS = ("MACD", "MA5_20", "KDJ")
CONTEXTS = ("ALL", "SEASON", "SEASON_WEEK", "SEASON_WEEK_LEADER")


def macd(values):
    """EMA以第一根价格初始化；使用12/26/9，返回DIF与DEA。"""
    fast = slow = values[0] if values else 0.0
    dea = 0.0
    out = []
    for c in values:
        fast += 2 / 13 * (c - fast)
        slow += 2 / 27 * (c - slow)
        dif = fast - slow
        dea += 2 / 10 * (dif - dea)
        out.append((dif, dea))
    return out


def cross(a, b, pa, pb):
    """相等只作为前日边界，当日必须严格上穿。"""
    return a > b and pa <= pb


def stock_features(st):
    """周线始终滞后一完整周，不把本周尚未完成的收盘反填历史。"""
    cs, ds = st["close"], st["dates"]
    ms = macd(cs)
    weekly, wk_macd, wk, last_close, last_week_date = [], [], None, None, None
    k = dd = 50.0
    prior_k = prior_d = 50.0
    out = []
    for i, (d, c) in enumerate(zip(ds, cs)):
        key = date.fromisoformat(d).isocalendar()[:2]
        if wk is not None and key != wk:
            weekly.append(last_close)
            wk_macd = macd(weekly)
            last_week_date = ds[i - 1]
        wk, last_close = key, c
        ma20 = sum(cs[i - 19:i + 1]) / 20 if i >= 19 else None
        ma5 = sum(cs[i - 4:i + 1]) / 5 if i >= 4 else None
        hi, lo = max(st["high"][max(0, i - 8):i + 1]), min(st["low"][max(0, i - 8):i + 1])
        rsv = 100 * (c - lo) / (hi - lo) if hi > lo else 50.0
        k = 2 / 3 * k + rsv / 3
        dd = 2 / 3 * dd + k / 3
        volbase = sum(st["volume"][i - 20:i]) / 20 if i >= 20 else 0
        pm5 = sum(cs[i - 5:i]) / 5 if i >= 5 else 0
        pm20 = sum(cs[i - 20:i]) / 20 if i >= 20 else 0
        warmed = i >= 60
        dif, dea = ms[i]
        pdif, pdea = ms[i - 1] if i else (0, 0)
        wready = len(wk_macd) >= 26
        week_up = wk_macd[-1][0] > wk_macd[-1][1] if wready else None
        dist = c / ma20 - 1 if ma20 else None
        out.append({
            "date": d, "season": "04-01" <= d[5:] <= "08-31",
            "MACD": warmed and cross(dif, dea, pdif, pdea),
            "MA5_20": warmed and cross(ma5, ma20, pm5, pm20),
            "KDJ": warmed and cross(k, dd, prior_k, prior_d),
            "dif_positive": dif > 0, "week_up": week_up,
            "week_source_date": last_week_date, "dist_ma20": dist,
            "volume_ratio": st["volume"][i] / volbase if volbase > 0 else None,
            "ret20": c / cs[i - 20] - 1 if i >= 20 else None,
            "stage": "BELOW_MA20" if dist is not None and dist <= 0 else
                     "EXTENDED_10PCT" if dist is not None and dist >= .10 else "ABOVE_NOT_EXTENDED",
        })
        prior_k, prior_d = k, dd
    return out


def build_joint_features(u):
    """仅采用当日有效电力成分；五日收益用统一市场交易日对齐。"""
    stocks, od, oi = u["stocks_hfq"], u["open_dates"], u["open_idx"]
    stems = sorted(s for s in stocks if any(g == "E" for _, _, g in u["pit_intervals"].get(s, [])))
    features = {s: stock_features(stocks[s]) for s in stems}
    rows_by_date = defaultdict(list)
    bench = u["benchmarks"]["000985"]
    for s in stems:
        st = stocks[s]
        for i, f in enumerate(features[s]):
            d = f["date"]
            f["member"] = _pit_group_at(u["pit_intervals"][s], d) == "E"
            idx = oi.get(d, -1)
            prev = od[idx - 5] if idx >= 5 else None
            pi = st["date_to_idx"].get(prev)
            f["rs5"] = f["ret5"] = None
            if pi is not None and d in bench and prev in bench:
                f["ret5"] = st["close"][i] / st["close"][pi] - 1
                f["rs5"] = f["ret5"] - (bench[d]["close"] / bench[prev]["close"] - 1)
            if f["member"] and f["dist_ma20"] is not None:
                rows_by_date[d].append(f)
    breadth = {d: sum(f["dist_ma20"] > 0 for f in fs) / len(fs) for d, fs in rows_by_date.items()}
    for d, fs in rows_by_date.items():
        idx = oi[d]
        old = breadth.get(od[idx - 5]) if idx >= 5 else None
        ranks = sorted(f["ret5"] for f in fs if f["ret5"] is not None)
        for f in fs:
            f["breadth"] = breadth[d]
            f["breadth_chg5"] = breadth[d] - old if old is not None else None
            f["rank5"] = sum(v <= f["ret5"] for v in ranks) / len(ranks) if ranks and f["ret5"] is not None else None
    return features


def contexts(f):
    """固定四层对照，缺失信息不能通过更严格分组。"""
    flags = {"ALL": True, "SEASON": f["season"], "SEASON_WEEK": f["season"] and f["week_up"] is True}
    flags["SEASON_WEEK_LEADER"] = bool(
        flags["SEASON_WEEK"] and (f["dist_ma20"] or 0) > 0
        and (f["volume_ratio"] or 0) >= 1 and (f["rs5"] or 0) > 0
        and (f.get("rank5") or 0) >= .75 and (f.get("breadth") or 0) >= .5
        and (f.get("breadth_chg5") or 0) > 0)
    return [k for k in CONTEXTS if flags[k]]
