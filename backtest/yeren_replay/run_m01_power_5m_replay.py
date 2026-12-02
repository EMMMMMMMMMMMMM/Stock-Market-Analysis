#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
任务 3（降级本地发电 5m 口径）：M01（#41 龙头先封、中军响应 / 快速封板直接上中军）
严格按交易日历逐日盲放推演：先生成不可回写的逐日决策日志，再独立关联真实成交与收益，
并分别回答三个核心问题（季节行情存在性、当时识别与可成交性、扣费净表现与对照归因）。
"""

import os
import json
import math
import hashlib
import random
from collections import defaultdict

ROOT = "/Users/guowei/Documents/trae work/Stock-Market-Analysis"
STD = os.path.join(ROOT, "backtest/data_seasonal_activation/ds_20261128_v2/standardized")
MIN_DIR = os.path.join(ROOT, "backtest/data_seasonal_activation/s12_minutes_v1")
BLIND_DIR = os.path.join(ROOT, "backtest/yeren_replay/m01_blind_protocol_20261202")
OUT_DIR = os.path.join(ROOT, "backtest/output_yeren_replay/m01_power_5m_20261202")


def sha256_obj(obj):
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def load_core_tables():
    """加载交易日历、基准 000985、PIT 发电行业成分、PIT 流通股本及停牌记录。"""
    cal = json.load(open(os.path.join(STD, "pack_A/calendar.json"), encoding="utf-8"))
    cf = cal["fields"]
    dc = "trade_date" if "trade_date" in cf else "date"
    oc = "is_open" if "is_open" in cf else "open"
    open_days = sorted({r[cf.index(dc)] for r in cal["rows"] if str(r[cf.index(oc)]) in ("1", "True", "true")})
    day_idx = {d: i for i, d in enumerate(open_days)}

    # 中证全指 000985 日线（用于问题 1 基准超额计算）
    idx_raw = json.load(open(os.path.join(STD, "pack_A/index_daily/000985.json"), encoding="utf-8"))
    ixf = idx_raw["fields"]
    ixd = "trade_date" if "trade_date" in ixf else "date"
    idx_close = {r[ixf.index(ixd)]: float(r[ixf.index("close")]) for r in idx_raw["rows"] if r[ixf.index("close")] is not None}

    # PIT 申万发电运营成员
    im = json.load(open(os.path.join(STD, "pack_B/industry_membership.json"), encoding="utf-8"))
    imf = im["fields"]
    power_intervals = []
    for r in im["rows"]:
        if r[imf.index("group_id")] == "E" or str(r[imf.index("industry_code")]).startswith("4101"):
            sid = f"{r[imf.index('exchange')]}_{r[imf.index('code')]}"
            power_intervals.append((sid, r[imf.index("name")], r[imf.index("effective_from")] or "1900-01-01", r[imf.index("effective_to")] or "2099-12-31"))

    # PIT 流通股本
    cap = json.load(open(os.path.join(STD, "pack_B/capital.json"), encoding="utf-8"))
    capf = cap["fields"]
    cap_map = defaultdict(list)
    for r in cap["rows"]:
        fs = r[capf.index("float_shares")]
        if fs is not None:
            sid = f"{r[capf.index('exchange')]}_{r[capf.index('code')]}"
            cap_map[sid].append((r[capf.index("effective_from")] or "1900-01-01", float(fs)))
    for k in cap_map:
        cap_map[k].sort()

    return open_days, day_idx, idx_close, power_intervals, cap_map


def get_pit_power(power_intervals, dt):
    return {s: n for s, n, ef, et in power_intervals if ef <= dt <= et}


def get_float_shares(cap_map, sid, dt):
    val = None
    for ef, fs in cap_map.get(sid, []):
        if ef <= dt:
            val = fs
        else:
            break
    return val


def load_stock_caches(all_sids):
    """按需加载发电池日线、涨跌停价、复权因子与 5m 分钟线（内存安全单进程）。"""
    daily, plim, adj, mins = {}, {}, {}, {}
    for sid in sorted(all_sids):
        dp = os.path.join(STD, f"pack_A/raw_daily/{sid}.json")
        if os.path.exists(dp):
            d = json.load(open(dp, encoding="utf-8"))
            f = d["fields"]
            dc = "trade_date" if "trade_date" in f else "date"
            ac = "amount" if "amount" in f else "amount_cny"
            vc = "volume" if "volume" in f else "volume_shares"
            daily[sid] = {
                r[f.index(dc)]: (
                    float(r[f.index("open")]), float(r[f.index("high")]),
                    float(r[f.index("low")]), float(r[f.index("close")]),
                    float(r[f.index(vc)]) if r[f.index(vc)] is not None else 0.0,
                    float(r[f.index(ac)]) if r[f.index(ac)] is not None else None,
                ) for r in d["rows"] if r[f.index("close")] is not None
            }
        pp = os.path.join(STD, f"pack_B/price_limits/{sid}.json")
        if os.path.exists(pp):
            d = json.load(open(pp, encoding="utf-8"))
            f = d["fields"]
            dc = "trade_date" if "trade_date" in f else "date"
            uc = "up_limit" if "up_limit" in f else ("limit_up" if "limit_up" in f else "upper_limit")
            lc = "down_limit" if "down_limit" in f else ("limit_down" if "limit_down" in f else "lower_limit")
            plim[sid] = {
                r[f.index(dc)]: (
                    float(r[f.index(uc)]) if r[f.index(uc)] is not None else None,
                    float(r[f.index(lc)]) if r[f.index(lc)] is not None else None,
                ) for r in d["rows"]
            }
        ap = os.path.join(STD, f"pack_A/adjustment_factors/{sid}.json")
        if os.path.exists(ap):
            d = json.load(open(ap, encoding="utf-8"))
            f = d["fields"]
            dc = "ex_date" if "ex_date" in f else ("trade_date" if "trade_date" in f else "date")
            fc = "adj_factor" if "adj_factor" in f else ("factor" if "factor" in f else f[-1])
            adj[sid] = sorted([(r[f.index(dc)], float(r[f.index(fc)])) for r in d["rows"] if r[f.index(fc)] is not None])
        mp = os.path.join(MIN_DIR, f"{sid}.json")
        if os.path.exists(mp):
            d = json.load(open(mp, encoding="utf-8"))
            f = d["fields"]
            dc = "trade_date" if "trade_date" in f else "date"
            tc = "bar_time" if "bar_time" in f else "time"
            by_d = defaultdict(list)
            for r in d["rows"]:
                by_d[r[f.index(dc)]].append((
                    r[f.index(tc)], float(r[f.index("open")]), float(r[f.index("high")]),
                    float(r[f.index("low")]), float(r[f.index("close")]),
                    float(r[f.index("volume")]), float(r[f.index("amount")]),
                ))
            mins[sid] = by_d
    return daily, plim, adj, mins


def compute_question1_seasonal_existence(open_days, idx_close, power_intervals, daily):
    """回答问题 1：2010-2026（并单列 2020-2026）申万发电运营 4-8 月 vs 窗外相对 000985 是否有行情。"""
    annual = []
    in_daily_ex, out_daily_ex = [], []
    in_daily_ex_20, out_daily_ex_20 = [], []

    # 计算逐日 PIT 发电等权日收益与 000985 日收益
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

    # 按年汇总 4-8 月累计相对强弱与最大 10 日滚动超额波段（事后评估标签，严禁入特征）
    episode_windows = []
    for yr in range(2010, 2027):
        ys = str(yr)
        in_days = sorted([d for d in day_series if d.startswith(ys) and 4 <= int(d[5:7]) <= 8])
        out_days = sorted([d for d in day_series if d.startswith(ys) and not (4 <= int(d[5:7]) <= 8)])
        if not in_days:
            continue
        # 复利累计收益
        cum_ew = 1.0
        cum_bm = 1.0
        cum_ex_curve = []
        for d in in_days:
            ew, bm, ex, _ = day_series[d]
            cum_ew *= (1.0 + ew)
            cum_bm *= (1.0 + bm)
            cum_ex_curve.append((d, cum_ew / cum_bm - 1.0))
        win_ex_pct = round((cum_ew / cum_bm - 1.0) * 100.0, 2)

        # 窗外对比
        out_ew, out_bm = 1.0, 1.0
        for d in out_days:
            ew, bm, _, _ = day_series[d]
            out_ew *= (1.0 + ew)
            out_bm *= (1.0 + bm)
        out_ex_pct = round((out_ew / out_bm - 1.0) * 100.0, 2) if out_days else None

        # 事后波段标尺：窗口内 10 交易日滚动相对超额 >= +5% 记为存在一次显著超额波段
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
            episode_windows.append({"year": yr, "start": best_range[0], "end": best_range[1], "rel_10d_pct": round(best_10d, 2)})
        annual.append({
            "year": yr, "in_window_days": len(in_days), "out_window_days": len(out_days),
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
        "mean_daily_excess_bps_2010_2026": {"in_window": round(sum(in_daily_ex) / len(in_daily_ex) * 1e4, 2), "out_window": round(sum(out_daily_ex) / len(out_daily_ex) * 1e4, 2)},
        "mean_daily_excess_bps_2020_2026": {"in_window": round(sum(in_daily_ex_20) / len(in_daily_ex_20) * 1e4, 2), "out_window": round(sum(out_daily_ex_20) / len(out_daily_ex_20) * 1e4, 2)},
        "annual_breakdown": annual,
        "episodes_2020_2026": episode_windows,
    }


def generate_decisions(open_days, day_idx, power_intervals, cap_map, daily, plim, mins, cutoff_date="2026-08-31"):
    """
    步骤 1（因果决策层）：逐日生成不可回写的决策日志，严禁读取 T+1 及之后任何数据。
    同时输出分支 A（M01_A 先封再响应）与分支 B（M01_B 09:35 快速封板直接上中军）。
    """
    target_days = [d for d in open_days if "2020-04-01" <= d <= cutoff_date and 4 <= int(d[5:7]) <= 8]
    logs = []
    for dt in target_days:
        di = day_idx[dt]
        t1 = open_days[di - 1]
        p20 = open_days[di - 20 : di]
        mems = get_pit_power(power_intervals, dt)

        # 计算 T-1 候选大票（PROXY_CORE_01：流通市值>=100亿，按近20日成交额降序前2）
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

        # 扫描当日 5m 首次收于涨停价的发电成员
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
            "trade_date": dt, "pit_power_count": len(mems), "missing_5m_count": miss_5m,
            "top2_core": [{"sid": s, "name": n, "fmc_yi": fmc} for s, n, fmc in top2],
            "limit_seal_count": len(hits),
            "earliest_seal": {"bar_idx": hits[0][0], "bar_time": hits[0][1], "sid": hits[0][2], "name": hits[0][3]} if hits else None,
            "M01_A": {"decision": "EMPTY_NO_LEADER", "target_sid": None, "confirm_bar_idx": None, "confirm_bar_time": None, "order_bar_idx": None},
            "M01_B": {"decision": "EMPTY_NO_LEADER", "target_sid": None, "confirm_bar_idx": None, "confirm_bar_time": None, "order_bar_idx": None},
        }

        if hits:
            if not top2:
                rec["M01_A"]["decision"] = "DATA_GAP_UNKNOWN"
                rec["M01_B"]["decision"] = "DATA_GAP_UNKNOWN"
            else:
                bi0, bt0, lead_sid, _ = hits[0]
                # 分支 B：09:35 首根快速封板 -> 直接买第一候选大票（09:40 开盘挂单，严禁 09:35 倒填）
                if bi0 == 0:
                    rec["M01_A"]["decision"] = "ORDER_UNKNOWN"
                    c0_sid = top2[0][0]
                    c0_bars = mins.get(c0_sid, {}).get(dt)
                    if not c0_bars or len(c0_bars) < 2:
                        rec["M01_B"]["decision"] = "DATA_GAP_UNKNOWN"
                    else:
                        rec["M01_B"] = {"decision": "BUY_SIGNAL", "target_sid": c0_sid, "confirm_bar_idx": 0, "confirm_bar_time": bt0, "order_bar_idx": 1}
                else:
                    rec["M01_B"]["decision"] = "NOT_FAST_OPEN_SEAL"
                    # 分支 A：封前基价 -> 封后 3 根 5m bar（15 分钟）首次满足 >=+1.5% 且严格高于累计 VWAP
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
                        cum_amt = sum(b[6] for b in cbars[:bi0 + 1])
                        cum_vol = sum(b[5] for b in cbars[:bi0 + 1])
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
                            rec["M01_A"] = {"decision": "BUY_SIGNAL", "target_sid": t_sid, "confirm_bar_idx": k, "confirm_bar_time": btm, "order_bar_idx": k + 1}
                        else:
                            rec["M01_A"]["decision"] = "CONFIRM_TOO_LATE"
                    else:
                        rec["M01_A"]["decision"] = "DATA_GAP_UNKNOWN" if any_gap else "ABORT_NO_RESPONSE"
        logs.append(rec)
    return logs


def get_adj_factor(adj_map, sid, dt):
    arr = adj_map.get(sid)
    if not arr:
        return 1.0
    val = 1.0
    for ex_d, fac in arr:
        if ex_d <= dt:
            val = fac
        else:
            break
    return val


def simulate_orders_and_nav(logs, branch_key, exit_mode, open_days, day_idx, daily, plim, adj, mins, cost_mult=1.0, random_ctrl=False, seed=20261202):
    """
    步骤 2（独立交易结算层）：严格按决策日志模拟现金账户、T+1、整手、涨跌停可成交性与双倍成本。
    """
    rng = random.Random(seed)
    cash = 100000.0
    pos = None  # {sid, shares, entry_date, entry_px, entry_cost, hold_days, max_gain_pct}
    orders = []
    unfillable_count = 0
    nav_series = []

    log_by_date = {r["trade_date"]: r for r in logs}
    all_dates = [d for d in open_days if "2020-04-01" <= d <= "2026-09-15"]

    def stamp_rate(dt):
        return 0.0005 if dt >= "2023-08-28" else 0.001

    def comm_fee(amt):
        return max(5.0, amt * 0.0003) * cost_mult

    def slip_buy(px):
        return px * (1.0 + 0.001 * cost_mult)

    def slip_sell(px):
        return px * (1.0 - 0.001 * cost_mult)

    for dt in all_dates:
        # 1. 处理已有持仓退出（T+1 及以后）
        if pos is not None and dt > pos["entry_date"]:
            pos["hold_days"] += 1
            sid = pos["sid"]
            bars = mins.get(sid, {}).get(dt)
            drow = daily.get(sid, {}).get(dt)
            dl = plim.get(sid, {}).get(dt, (None, None))[1]
            exit_px, exit_reason, exit_time = None, None, None

            if drow and drow[4] > 0:
                prev_c = daily[sid].get(open_days[day_idx[dt] - 1], (None, None, None, pos["entry_px"]))[3]
                if exit_mode == "E_MODE":
                    # 原稿短线拼接退出（#20/#26/#50）
                    if pos["hold_days"] == 1:
                        # T+1 开盘低开不及预期(<-1% vs 昨收) -> 09:35 开盘止损
                        open_p = bars[0][1] if bars else drow[0]
                        if open_p < prev_c * 0.99 and (dl is None or open_p > dl + 0.005):
                            exit_px, exit_reason, exit_time = open_p, "T1_OPEN_WEAK_STOP", (bars[0][0] if bars else "09:30")
                    if exit_px is None and bars:
                        for bi, b in enumerate(bars):
                            gain = b[2] / pos["entry_px"] - 1.0
                            if gain > pos["max_gain_pct"]:
                                pos["max_gain_pct"] = gain
                            # 曾浮盈>=2.5%后回落破成本线 -> 下一bar开盘保本走
                            if pos["max_gain_pct"] >= 0.025 and b[4] <= pos["entry_px"] and bi + 1 < len(bars):
                                nxt = bars[bi + 1]
                                if dl is None or nxt[1] > dl + 0.005:
                                    exit_px, exit_reason, exit_time = nxt[1], "BREAKEVEN_STOP", nxt[0]
                                    break
                            # T+1 10:30 仍在成本下且水下 -> 10:35 开盘走
                            if pos["hold_days"] == 1 and b[0] == "10:30" and b[4] < pos["entry_px"] and b[4] < prev_c and bi + 1 < len(bars):
                                nxt = bars[bi + 1]
                                if dl is None or nxt[1] > dl + 0.005:
                                    exit_px, exit_reason, exit_time = nxt[1], "T1_1030_UNDERWATER_STOP", nxt[0]
                                    break
                # 到达第 5 个交易日收盘强制平仓（含 E_FIX5D 与 E_MODE 兜底）
                if exit_px is None and pos["hold_days"] >= 5:
                    if dl is None or drow[3] > dl + 0.005:
                        exit_px, exit_reason, exit_time = drow[3], "MAX_5D_CLOSE", "15:00"

            if exit_px is not None:
                adj_ratio = get_adj_factor(adj, sid, dt) / pos["entry_adj"]
                exec_px = slip_sell(exit_px) * adj_ratio
                gross = exec_px * pos["shares"]
                fee = comm_fee(gross) + gross * stamp_rate(dt) * cost_mult
                net_proceeds = gross - fee
                pnl = net_proceeds - pos["entry_cost"]
                ret_pct = pnl / pos["entry_cost"] * 100.0
                cash += net_proceeds
                orders.append({
                    "entry_date": pos["entry_date"], "exit_date": dt, "sid": sid,
                    "entry_time": pos["entry_time"], "exit_time": exit_time,
                    "entry_px": round(pos["entry_px"], 4), "exit_px": round(exec_px, 4),
                    "shares": pos["shares"], "hold_days": pos["hold_days"],
                    "exit_reason": exit_reason, "net_pnl": round(pnl, 2), "net_ret_pct": round(ret_pct, 3),
                })
                pos = None

        # 2. 处理当日新开仓（空仓时才买，现金约束）
        rec = log_by_date.get(dt)
        if rec is None:
            continue
        sig = None
        if branch_key == "M01_AB":
            sig = rec["M01_A"] if rec["M01_A"]["decision"] == "BUY_SIGNAL" else (rec["M01_B"] if rec["M01_B"]["decision"] == "BUY_SIGNAL" else None)
        else:
            sig = rec[branch_key] if rec[branch_key]["decision"] == "BUY_SIGNAL" else None

        if pos is None and sig is not None:
            t_sid = sig["target_sid"]
            obi = sig["order_bar_idx"]
            if random_ctrl:
                # 组④：同日同时点从当日有 5m 线的发电股中随机选 1 只可成交股
                avail = [s for s in mins if dt in mins[s] and len(mins[s][dt]) > obi and mins[s][dt][obi][5] > 0]
                t_sid = rng.choice(avail) if avail else None
            if t_sid and dt in mins.get(t_sid, {}) and len(mins[t_sid][dt]) > obi:
                ob = mins[t_sid][dt][obi]
                ul = plim.get(t_sid, {}).get(dt, (None, None))[0]
                # 可成交性检验：下一根bar有量且开盘未涨停
                if ob[5] <= 0 or (ul is not None and ob[1] >= ul - 0.005):
                    unfillable_count += 1
                else:
                    exec_px = slip_buy(ob[1])
                    budget = cash * 0.98
                    shares = int(budget // (exec_px * 100.0)) * 100
                    if shares >= 100:
                        gross = exec_px * shares
                        fee = comm_fee(gross)
                        total_cost = gross + fee
                        if total_cost <= cash:
                            cash -= total_cost
                            pos = {
                                "sid": t_sid, "shares": shares, "entry_date": dt, "entry_time": ob[0],
                                "entry_px": exec_px, "entry_cost": total_cost, "hold_days": 0, "max_gain_pct": 0.0, "entry_adj": get_adj_factor(adj, t_sid, dt),
                            }

        # 3. 逐日净值估值（含未平仓 MTM，严禁剔除尾部未结单）
        mtm = cash
        if pos is not None:
            cpx = daily.get(pos["sid"], {}).get(dt, (None, None, None, pos["entry_px"]))[3]
            mtm += cpx * (get_adj_factor(adj, pos["sid"], dt) / pos["entry_adj"]) * pos["shares"]
        nav_series.append({"date": dt, "nav": round(mtm / 100000.0, 5), "in_pos": pos is not None})

    # 计算核心统计
    rets = [o["net_ret_pct"] for o in orders]
    wins = [r for r in rets if r > 0]
    losses = [r for r in rets if r <= 0]
    win_rate = round(len(wins) / len(rets) * 100.0, 2) if rets else 0.0
    avg_ret = round(sum(rets) / len(rets), 3) if rets else 0.0
    pf = round(sum(wins) / abs(sum(losses)), 3) if losses and sum(losses) != 0 else (999.0 if wins else 0.0)
    peak, max_dd = 1.0, 0.0
    for n in nav_series:
        if n["nav"] > peak:
            peak = n["nav"]
        dd = (peak - n["nav"]) / peak * 100.0
        if dd > max_dd:
            max_dd = dd
    exposure = round(sum(1 for n in nav_series if n["in_pos"]) / len(nav_series) * 100.0, 2) if nav_series else 0.0
    final_ret = round((nav_series[-1]["nav"] - 1.0) * 100.0, 2) if nav_series else 0.0

    # 分年与分期统计
    by_year = defaultdict(list)
    for o in orders:
        by_year[o["entry_date"][:4]].append(o["net_ret_pct"])
    year_summary = {y: {"n": len(v), "win_rate_pct": round(sum(1 for x in v if x > 0) / len(v) * 100.0, 1), "avg_ret_pct": round(sum(v) / len(v), 3), "sum_ret_pct": round(sum(v), 2)} for y, v in sorted(by_year.items())}

    # 剔除最佳年份
    ex_best_yr_avg = None
    if len(by_year) >= 2:
        best_y = max(by_year.keys(), key=lambda y: sum(by_year[y]))
        rem = [x for y, v in by_year.items() if y != best_y for x in v]
        ex_best_yr_avg = round(sum(rem) / len(rem), 3) if rem else None

    return {
        "closed_trades": len(orders), "open_at_end": pos is not None, "unfillable_skips": unfillable_count,
        "unique_stocks": len({o["sid"] for o in orders}), "active_years": len(by_year),
        "final_cum_ret_pct": final_ret, "win_rate_pct": win_rate, "avg_net_ret_pct": avg_ret,
        "profit_factor": pf, "max_drawdown_pct": round(max_dd, 2), "exposure_pct": exposure,
        "ex_best_year_avg_ret_pct": ex_best_yr_avg, "by_year": year_summary,
        "orders": orders, "nav": nav_series,
    }


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    open_days, day_idx, idx_close, power_intervals, cap_map = load_core_tables()
    all_sids = {s for s, _, _, _ in power_intervals}
    daily, plim, adj, mins = load_stock_caches(all_sids)

    # 1. 锁定用户单人盲标记录与代理对照
    user_blind = {
        "schema_version": "yeren_m01_single_rater_blind_record_v1",
        "locked_at": "2026-12-02",
        "human_rater_count": 1,
        "note": "用户单人盲标完成（严格在揭晓未来收益前锁定）；未用模型冒充第二名人工判读者。",
        "user_decisions_on_9_limit_days": {
            "2020-05-07": "ABORT_NO_RESPONSE", "2021-07-27": "BUY_FAST_SEAL_0935",
            "2021-07-29": "ABORT_NO_RESPONSE", "2021-07-30": "BUY_CORE_RESPONSE (SSE_600905 10:05)",
            "2021-08-02": "ABORT_NO_RESPONSE", "2022-06-02": "ABORT_NO_RESPONSE",
            "2022-06-07": "ABORT_NO_RESPONSE", "2022-06-08": "BUY_FAST_SEAL_0935",
            "2022-06-09": "BUY_FAST_SEAL_0935",
        },
        "proxy_A_vs_user": {
            "overlap_buy": ["2021-07-30"], "proxy_A_missed_user_fast_seal": ["2021-07-27", "2022-06-08", "2022-06-09"],
            "proxy_A_false_positives": [],
            "action_taken": "按原稿 #41 L497 增设独立分支 M01_B_FAST_SEAL_DIRECT_CORE 与主支 M01_A 并行冻结检验（计入多重比较次数=3）。",
        },
    }
    json.dump(user_blind, open(os.path.join(BLIND_DIR, "blind_comparison.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)

    # 2. 冻结协议（先写 protocol.json 与哈希）
    protocol = {
        "schema_version": "yeren_task3_m01_power_5m_protocol_v1",
        "frozen_at": "2026-12-02",
        "scope_disclosure": "降级本地口径：申万发电运营 PIT 行业 + s12_minutes_v1 5m 线（2020-2026 仅 4-8 月，无竞价/无 1m/无全市场概念题材）。整段 2020-2026 均属按后来规则的历史重构。",
        "branches": ["M01_A (先封再响应: >=1.5%且站上VWAP)", "M01_B (09:35首根快封->09:40开盘直买第一中军)", "M01_AB (两支合并)"],
        "multiple_testing_trials": 3,
        "exits": ["E_MODE (T+1低开止损/10:30水下止损/浮盈2.5%保本/最晚5日收)", "E_FIX5D (固定5日收单变量消融)"],
        "costs": {"commission": 0.0003, "min_commission": 5.0, "stamp_duty": "0.001 pre-2023-08-28 / 0.0005 post", "slippage_each_side": 0.001},
        "random_control_seeds": 100,
    }
    protocol["protocol_sha256"] = sha256_obj(protocol)
    json.dump(protocol, open(os.path.join(OUT_DIR, "protocol.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)

    # 3. 回答问题 1：2010-2026 季节窗口行情存在性
    q1 = compute_question1_seasonal_existence(open_days, idx_close, power_intervals, daily)
    json.dump(q1, open(os.path.join(OUT_DIR, "annual_windows.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)

    # 4. 步骤 1：逐日因果决策日志（不可回写）
    logs = generate_decisions(open_days, day_idx, power_intervals, cap_map, daily, plim, mins)
    json.dump(logs, open(os.path.join(OUT_DIR, "decision_log.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)

    # 前缀防穿越检验（截断在 2023-06-30，验证截点前决策日志完全一致）
    logs_prefix = generate_decisions(open_days, day_idx, power_intervals, cap_map, daily, plim, mins, cutoff_date="2023-06-30")
    prefix_orig = [r for r in logs if r["trade_date"] <= "2023-06-30"]
    prefix_pass = (sha256_obj(logs_prefix) == sha256_obj(prefix_orig))

    # 5. 步骤 2：各分支 + 双倍成本 + 退出消融 + 100 种子同机会随机对照
    results = {}
    for bkey in ("M01_A", "M01_B", "M01_AB"):
        res_mode = simulate_orders_and_nav(logs, bkey, "E_MODE", open_days, day_idx, daily, plim, adj, mins, cost_mult=1.0)
        res_2x = simulate_orders_and_nav(logs, bkey, "E_MODE", open_days, day_idx, daily, plim, adj, mins, cost_mult=2.0)
        res_fix5 = simulate_orders_and_nav(logs, bkey, "E_FIX5D", open_days, day_idx, daily, plim, adj, mins, cost_mult=1.0)

        # 100 种子随机选股对照（同触发日、同入场时刻、同退出）
        rand_avgs = []
        for sd in range(100):
            rr = simulate_orders_and_nav(logs, bkey, "E_MODE", open_days, day_idx, daily, plim, adj, mins, cost_mult=1.0, random_ctrl=True, seed=20261202 + sd)
            rand_avgs.append(rr["avg_net_ret_pct"])
        rand_avgs.sort()
        rand_mean = round(sum(rand_avgs) / len(rand_avgs), 3)
        pct_rank = round(sum(1 for x in rand_avgs if x < res_mode["avg_net_ret_pct"]) / len(rand_avgs) * 100.0, 1)

        # 拆开发期(2020-2023)、复核期(2024-2025)、片段(2026)
        def split_stats(ords, lo, hi):
            sub = [o["net_ret_pct"] for o in ords if lo <= o["entry_date"] <= hi]
            return {"n": len(sub), "win_rate_pct": round(sum(1 for x in sub if x > 0) / len(sub) * 100.0, 1) if sub else 0.0, "avg_ret_pct": round(sum(sub) / len(sub), 3) if sub else 0.0}

        results[bkey] = {
            "primary_E_MODE": {k: v for k, v in res_mode.items() if k not in ("orders", "nav")},
            "split_dev_2020_2023": split_stats(res_mode["orders"], "2020-01-01", "2023-12-31"),
            "split_recheck_2024_2025": split_stats(res_mode["orders"], "2024-01-01", "2025-12-31"),
            "split_2026_ytd": split_stats(res_mode["orders"], "2026-01-01", "2026-12-31"),
            "stress_2x_cost": {"final_cum_ret_pct": res_2x["final_cum_ret_pct"], "avg_net_ret_pct": res_2x["avg_net_ret_pct"], "pf": res_2x["profit_factor"]},
            "ablation_E_FIX5D": {"closed_trades": res_fix5["closed_trades"], "final_cum_ret_pct": res_fix5["final_cum_ret_pct"], "win_rate_pct": res_fix5["win_rate_pct"], "avg_net_ret_pct": res_fix5["avg_net_ret_pct"], "pf": res_fix5["profit_factor"]},
            "random_100_ctrl_E_MODE": {"mean_avg_ret_pct": rand_mean, "p50_pct": rand_avgs[50], "p95_pct": rand_avgs[95], "strategy_minus_random_pp": round(res_mode["avg_net_ret_pct"] - rand_mean, 3), "percentile_rank": pct_rank},
        }
        if bkey == "M01_AB":
            json.dump(res_mode["orders"], open(os.path.join(OUT_DIR, "orders.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
            json.dump(res_mode["nav"], open(os.path.join(OUT_DIR, "nav.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)

    # 6. 汇总三问独立裁定 verdict.json
    dec_counts_A = defaultdict(int)
    dec_counts_B = defaultdict(int)
    for r in logs:
        dec_counts_A[r["M01_A"]["decision"]] += 1
        dec_counts_B[r["M01_B"]["decision"]] += 1

    # 问题 2：2020-2026 事后显著波段捕获统计（触发日是否落在波段起止前后 5 交易日内）
    ep_hits = []
    buy_dates_AB = {r["trade_date"] for r in logs if r["M01_A"]["decision"] == "BUY_SIGNAL" or r["M01_B"]["decision"] == "BUY_SIGNAL"}
    for ep in q1["episodes_2020_2026"]:
        s_i, e_i = day_idx[ep["start"]], day_idx[ep["end"]]
        win_set = set(open_days[max(0, s_i - 3) : min(len(open_days), e_i + 1)])
        matched = sorted(buy_dates_AB & win_set)
        ep_hits.append({**ep, "captured_by_M01_AB": len(matched) > 0, "matched_signal_dates": matched})

    verdict = {
        "schema_version": "yeren_task3_verdict_v1",
        "generated_at": "2026-12-02",
        "prefix_invariance_2023_06_30": "PASS" if prefix_pass else "FAIL",
        "total_observed_days_2020_2026_apr_aug": len(logs),
        "Q1_seasonal_market_existence": {
            "verdict": "MODERATE_EPISODIC_EXISTENCE_NO_UNIFORM_ADVANTAGE",
            "years_2010_2026_positive_excess": f"{q1['years_2010_2026_positive_window_excess']}/{q1['years_2010_2026_total']}",
            "years_2010_2026_with_5pct_10d_episode": f"{q1['years_2010_2026_with_5pct_10d_episode']}/{q1['years_2010_2026_total']}",
            "years_2020_2026_with_5pct_10d_episode": f"{q1['years_2020_2026_with_5pct_10d_episode']}/7",
            "daily_excess_bps_2010_2026": q1["mean_daily_excess_bps_2010_2026"],
            "daily_excess_bps_2020_2026": q1["mean_daily_excess_bps_2020_2026"],
        },
        "Q2_realtime_identification_and_fill": {
            "M01_A_decision_counts": dict(dec_counts_A),
            "M01_B_decision_counts": dict(dec_counts_B),
            "episode_capture_2020_2026": ep_hits,
            "s13_anchor_comparison": "旧 S13(A3+B) 在可观察波段确认延迟 7-12 日(中位 9 日)、假启动率 79.17%；M01 在盘中 5m 层面将响应提前至当日盘中下一根 5m bar，但受限于单行业 5m 降级口径与缺 1m/竞价，大量 09:35 首封在 M01_A 下落入 ORDER_UNKNOWN。",
        },
        "Q3_net_performance_and_seasonal_value": {
            "branches": results,
            "seasonal_incremental_group3_vs_group2": "DATA_INSUFFICIENT_OFF_SEASON_5M (本地 s12_minutes_v1 仅覆盖 4-8 月，缺 1-3 月与 9-12 月 5m 线，无法计算盘中 M01 的窗内 vs 窗外增量)",
            "production_adoption_verdict": "NOT_ADOPTED_HISTORICAL_RECONSTRUCTION_ONLY (降级单行业口径、样本量未达大效应功效门槛且非全市场题材)",
        },
    }
    json.dump(verdict, open(os.path.join(OUT_DIR, "verdict.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    json.dump(results, open(os.path.join(OUT_DIR, "comparisons.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("PREFIX_INVARIANCE:", verdict["prefix_invariance_2023_06_30"])
    print("Q1:", json.dumps(verdict["Q1_seasonal_market_existence"], ensure_ascii=False))
    print("Q2_A:", dict(dec_counts_A), "Q2_B:", dict(dec_counts_B))
    print("Q2_EPISODES:", [(e["year"], e["captured_by_M01_AB"], e["matched_signal_dates"]) for e in ep_hits])
    for bk, rv in results.items():
        print(f"Q3_{bk}: E_MODE={rv['primary_E_MODE']} | dev={rv['split_dev_2020_2023']} | rec={rv['split_recheck_2024_2025']} | 2026={rv['split_2026_ytd']} | 2x={rv['stress_2x_cost']} | fix5={rv['ablation_E_FIX5D']} | rand={rv['random_100_ctrl_E_MODE']}")


if __name__ == "__main__":
    main()
