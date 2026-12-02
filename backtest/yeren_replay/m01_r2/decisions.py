# -*- coding: utf-8 -*-
"""M01 R2 因果决策层（与冻结原意规则等价，用于隔离 F01/F02 结算修复归因）。"""

from .loader import get_float_shares, get_pit_power


def compute_question1_seasonal_existence(open_days, idx_close, power_intervals, daily):
    """回答问题 1：2010-2026 申万发电运营 4-8 月相对 000985 的窗口统计（保留对照锚点）。"""
    annual = []
    in_daily_ex, out_daily_ex = [], []
    in_daily_ex_20, out_daily_ex_20 = [], []

    day_series = {}
    for i in range(1, len(open_days)):
        dt, prev = open_days[i], open_days[i - 1]
        if dt < "2010-01-01" or dt > "2026-11-26":
            continue
        if dt not in idx_close or prev not in idx_close:
            continue
        bench_r = idx_close[dt] / idx_close[prev] - 1.0
        mems = get_pit_power(power_intervals, dt)
        rets = []
        for sid in mems:
            dm = daily.get(sid, {})
            if dt in dm and prev in dm and dm[dt][4] > 0 and dm[prev][3] > 0:
                r = dm[dt][3] / dm[prev][3] - 1.0
                if abs(r) <= 0.25:
                    rets.append(r)
        if not rets:
            continue
        ew_r = sum(rets) / len(rets)
        ex_r = ew_r - bench_r
        day_series[dt] = (ew_r, bench_r, ex_r, len(rets))
        mo = int(dt[5:7])
        if 4 <= mo <= 8:
            in_daily_ex.append(ex_r)
            if dt >= "2020-01-01":
                in_daily_ex_20.append(ex_r)
        else:
            out_daily_ex.append(ex_r)
            if dt >= "2020-01-01":
                out_daily_ex_20.append(ex_r)

    episode_windows = []
    for yr in range(2010, 2027):
        ys = str(yr)
        in_days = sorted([d for d in day_series if d.startswith(ys) and 4 <= int(d[5:7]) <= 8])
        out_days = sorted([d for d in day_series if d.startswith(ys) and not (4 <= int(d[5:7]) <= 8)])
        if not in_days:
            continue
        cum_ew = 1.0
        cum_bm = 1.0
        for d in in_days:
            ew, bm, _, _ = day_series[d]
            cum_ew *= (1.0 + ew)
            cum_bm *= (1.0 + bm)
        win_ex_pct = round((cum_ew / cum_bm - 1.0) * 100.0, 2)

        out_ew, out_bm = 1.0, 1.0
        for d in out_days:
            ew, bm, _, _ = day_series[d]
            out_ew *= (1.0 + ew)
            out_bm *= (1.0 + bm)
        out_ex_pct = round((out_ew / out_bm - 1.0) * 100.0, 2) if out_days else None

        best_10d = -999.0
        best_range = None
        for k in range(len(in_days) - 9):
            sub_ew, sub_bm = 1.0, 1.0
            for j in range(k, k + 10):
                ew, bm, _, _ = day_series[in_days[j]]
                sub_ew *= (1.0 + ew)
                sub_bm *= (1.0 + bm)
            rel10 = (sub_ew / sub_bm - 1.0) * 100.0
            if rel10 > best_10d:
                best_10d = rel10
                best_range = (in_days[k], in_days[k + 9])
        has_episode = best_10d >= 5.0
        if has_episode and yr >= 2020:
            episode_windows.append({
                "year": yr,
                "start": best_range[0],
                "end": best_range[1],
                "rel_10d_pct": round(best_10d, 2),
            })
        annual.append({
            "year": yr,
            "in_window_days": len(in_days),
            "out_window_days": len(out_days),
            "in_window_abs_pct": round((cum_ew - 1.0) * 100.0, 2),
            "in_window_excess_vs_000985_pct": win_ex_pct,
            "out_window_excess_vs_000985_pct": out_ex_pct,
            "best_10d_excess_pct": round(best_10d, 2),
            "best_10d_range": f"{best_range[0]}..{best_range[1]}" if best_range else None,
            "has_5pct_10d_episode": has_episode,
        })

    return {
        "years_2010_2026_total": len(annual),
        "years_2010_2026_positive_window_excess": sum(1 for a in annual if a["in_window_excess_vs_000985_pct"] > 0),
        "years_2010_2026_with_5pct_10d_episode": sum(1 for a in annual if a["has_5pct_10d_episode"]),
        "years_2020_2026_with_5pct_10d_episode": sum(1 for a in annual if a["year"] >= 2020 and a["has_5pct_10d_episode"]),
        "mean_daily_excess_bps_2010_2026": {
            "in_window": round(sum(in_daily_ex) / len(in_daily_ex) * 1e4, 2) if in_daily_ex else None,
            "out_window": round(sum(out_daily_ex) / len(out_daily_ex) * 1e4, 2) if out_daily_ex else None,
        },
        "mean_daily_excess_bps_2020_2026": {
            "in_window": round(sum(in_daily_ex_20) / len(in_daily_ex_20) * 1e4, 2) if in_daily_ex_20 else None,
            "out_window": round(sum(out_daily_ex_20) / len(out_daily_ex_20) * 1e4, 2) if out_daily_ex_20 else None,
        },
        "annual_breakdown": annual,
        "episodes_2020_2026": episode_windows,
    }


def generate_decisions(open_days, day_idx, power_intervals, cap_map, daily, plim, mins, cutoff_date="2026-08-31"):
    """逐日生成因果决策日志，只读取截至 dt 的公开或已完成数据。"""
    target_days = [d for d in open_days if "2020-04-01" <= d <= cutoff_date and 4 <= int(d[5:7]) <= 8]
    logs = []
    for dt in target_days:
        di = day_idx[dt]
        t1 = open_days[di - 1]
        p20 = open_days[di - 20 : di]
        mems = get_pit_power(power_intervals, dt)

        core_cands = []
        miss_5m = 0
        for sid, name in sorted(mems.items()):
            dm = daily.get(sid, {})
            if dt not in mins.get(sid, {}):
                miss_5m += 1
            fs = get_float_shares(cap_map, sid, t1)
            if fs is None or t1 not in dm:
                continue
            fmc = fs * dm[t1][3]
            amts = [dm[d][5] for d in p20 if d in dm and dm[d][5] is not None]
            if len(amts) < 20:
                continue
            if fmc >= 1e10:
                core_cands.append((sum(amts), sid, name, round(fmc / 1e8, 2)))
        core_cands.sort(key=lambda x: (-x[0], x[1]))
        top2 = [(s, n, fmc) for _, s, n, fmc in core_cands[:2]]

        hits = []
        for sid, name in sorted(mems.items()):
            bars = mins.get(sid, {}).get(dt)
            ul = plim.get(sid, {}).get(dt, (None, None))[0]
            if not bars or not ul:
                continue
            for bi, b in enumerate(bars):
                if b[4] >= ul - 0.005:
                    hits.append((bi, b[0], sid, name))
                    break
        hits.sort(key=lambda x: (x[0], x[2]))

        rec = {
            "trade_date": dt,
            "pit_power_count": len(mems),
            "missing_5m_count": miss_5m,
            "top2_core": [{"sid": s, "name": n, "fmc_yi": fmc} for s, n, fmc in top2],
            "limit_seal_count": len(hits),
            "earliest_seal": {
                "bar_idx": hits[0][0],
                "bar_time": hits[0][1],
                "sid": hits[0][2],
                "name": hits[0][3],
            } if hits else None,
            "M01_A": {
                "decision": "EMPTY_NO_LEADER",
                "target_sid": None,
                "confirm_bar_idx": None,
                "confirm_bar_time": None,
                "order_bar_idx": None,
            },
            "M01_B": {
                "decision": "EMPTY_NO_LEADER",
                "target_sid": None,
                "confirm_bar_idx": None,
                "confirm_bar_time": None,
                "order_bar_idx": None,
            },
        }

        if hits:
            if not top2:
                rec["M01_A"]["decision"] = "DATA_GAP_UNKNOWN"
                rec["M01_B"]["decision"] = "DATA_GAP_UNKNOWN"
            else:
                bi0, bt0, lead_sid, _ = hits[0]
                if bi0 == 0:
                    rec["M01_A"]["decision"] = "ORDER_UNKNOWN"
                    c0_sid = top2[0][0]
                    c0_bars = mins.get(c0_sid, {}).get(dt)
                    if not c0_bars or len(c0_bars) < 2:
                        rec["M01_B"]["decision"] = "DATA_GAP_UNKNOWN"
                    else:
                        rec["M01_B"] = {
                            "decision": "BUY_SIGNAL",
                            "target_sid": c0_sid,
                            "confirm_bar_idx": 0,
                            "confirm_bar_time": bt0,
                            "order_bar_idx": 1,
                        }
                else:
                    rec["M01_B"]["decision"] = "NOT_FAST_OPEN_SEAL"
                    best_trig = None
                    any_gap = False
                    for c_sid, _, _ in top2:
                        if c_sid == lead_sid:
                            continue
                        cbars = mins.get(c_sid, {}).get(dt)
                        if not cbars or len(cbars) <= bi0 + 1:
                            any_gap = True
                            continue
                        base_px = cbars[bi0 - 1][4]
                        cum_amt = sum(b[6] for b in cbars[: bi0 + 1])
                        cum_vol = sum(b[5] for b in cbars[: bi0 + 1])
                        for step in (1, 2, 3):
                            k = bi0 + step
                            if k >= len(cbars):
                                break
                            b = cbars[k]
                            cum_amt += b[6]
                            cum_vol += b[5]
                            if cum_vol <= 0:
                                continue
                            vwap = cum_amt / cum_vol
                            if (b[4] / base_px - 1.0) >= 0.015 and b[4] > vwap:
                                cand_t = (k, b[0], c_sid)
                                if best_trig is None or cand_t[0] < best_trig[0]:
                                    best_trig = cand_t
                                break
                    if best_trig is not None:
                        k, btm, t_sid = best_trig
                        if k + 1 < 48:
                            rec["M01_A"] = {
                                "decision": "BUY_SIGNAL",
                                "target_sid": t_sid,
                                "confirm_bar_idx": k,
                                "confirm_bar_time": btm,
                                "order_bar_idx": k + 1,
                            }
                        else:
                            rec["M01_A"]["decision"] = "CONFIRM_TOO_LATE"
                    else:
                        rec["M01_A"]["decision"] = "DATA_GAP_UNKNOWN" if any_gap else "ABORT_NO_RESPONSE"
        logs.append(rec)
    return logs
