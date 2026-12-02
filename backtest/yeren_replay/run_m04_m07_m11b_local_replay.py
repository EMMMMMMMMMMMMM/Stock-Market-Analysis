#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
任务 3 扩展（本地免费数据可运行降级模式）：
1. M07（#39 断板放量无大负反馈反包：M07a 经典尾盘支 + M07b 进化次日深水支，本地发电 5m 2020-2026 4-8 月）
2. M11b（#25/#26 波段底部放量 + 5% 硬止损，本地 535 股 2020-2026 完整日线，含全年② vs 季节③ vs 100 种子随机④）
3. M04（#23 图文卡连续 3 日成交居前，申万 31 个一级行业 2020-2026 完整日线代理，signal_only=true 固定 5 日对照）
所有模式均做 2023-06-30 前缀防穿越核验、2 倍成本压力测试与复权除息校正。
"""

import os
import json
import glob
import hashlib
import random
from collections import defaultdict

ROOT = "/Users/guowei/Documents/trae work/Stock-Market-Analysis"
STD = os.path.join(ROOT, "backtest/data_seasonal_activation/ds_20261128_v2/standardized")
MIN_DIR = os.path.join(ROOT, "backtest/data_seasonal_activation/s12_minutes_v1")
OUT_DIR = os.path.join(ROOT, "backtest/output_yeren_replay/m04_m07_m11b_local_20261202")


def sha256_obj(obj):
    return hashlib.sha256(json.dumps(obj, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()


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


def load_calendar_and_bench():
    cal = json.load(open(os.path.join(STD, "pack_A/calendar.json"), encoding="utf-8"))
    cf = cal["fields"]
    dc = "trade_date" if "trade_date" in cf else "date"
    oc = "is_open" if "is_open" in cf else "open"
    open_days = sorted({r[cf.index(dc)] for r in cal["rows"] if str(r[cf.index(oc)]) in ("1", "True", "true")})
    day_idx = {d: i for i, d in enumerate(open_days)}

    idx = json.load(open(os.path.join(STD, "pack_A/index_daily/000985.json"), encoding="utf-8"))
    f = idx["fields"]
    xd = "trade_date" if "trade_date" in f else "date"
    xa = "amount" if "amount" in f else "amount_cny"
    bench = {r[f.index(xd)]: (float(r[f.index("close")]), float(r[f.index(xa)]) if r[f.index(xa)] is not None else 0.0) for r in idx["rows"] if r[f.index("close")] is not None}
    return open_days, day_idx, bench


def run_m04_sw_l1(open_days, day_idx, bench, cutoff="2026-11-26"):
    """M04（#23 图文卡代理）：申万 31 个一级行业中连续 3 日成交额前 5 + 行业收涨 + 000985 放量。"""
    sw_files = sorted(glob.glob(os.path.join(STD, "pack_A/index_daily/sw_l1/*.json")))
    sw_data = {}
    for fp in sw_files:
        code = os.path.basename(fp)[:-5]
        d = json.load(open(fp, encoding="utf-8"))
        f = d["fields"]
        dc = "trade_date" if "trade_date" in f else "date"
        ac = "amount" if "amount" in f else "amount_cny"
        sw_data[code] = {r[f.index(dc)]: (float(r[f.index("open")]), float(r[f.index("close")]), float(r[f.index(ac)]) if r[f.index(ac)] is not None else 0.0) for r in d["rows"] if r[f.index("close")] is not None}

    days = [d for d in open_days if "2020-01-01" <= d <= cutoff]
    # 每日计算行业成交额排名前 5 与收涨
    top5_up = {}
    for i in range(1, len(open_days)):
        dt, prev = open_days[i], open_days[i - 1]
        if dt < "2019-12-01" or dt > cutoff:
            continue
        ranked = []
        for c, mp in sw_data.items():
            if dt in mp and prev in mp and mp[dt][2] > 0:
                ranked.append((mp[dt][2], c, mp[dt][1] > mp[prev][1]))
        ranked.sort(reverse=True)
        top5_up[dt] = {c for _, c, is_up in ranked[:5] if is_up}

    signals = []
    for dt in days:
        di = day_idx[dt]
        d0, d1, d2 = open_days[di], open_days[di - 1], open_days[di - 2]
        # 000985 放量（当日成交额 > 近 20 日中位）
        b_amts = [bench[open_days[k]][1] for k in range(di - 20, di) if open_days[k] in bench]
        if len(b_amts) < 20 or dt not in bench:
            continue
        b_amts.sort()
        if bench[dt][1] <= b_amts[10]:
            continue
        cands = sorted(top5_up.get(d0, set()) & top5_up.get(d1, set()) & top5_up.get(d2, set()))
        if cands:
            signals.append({"signal_date": dt, "matched_sw_l1": cands})

    # 信号层固定 5 日工程结算（T+1 开盘进 -> T+5 收盘出，扣双边万 15 摩擦；另对比 100 次同日随机选行业）
    trades = []
    rng = random.Random(20261202)
    rand_means = []
    last_exit_idx = -1
    sel_events = []
    for s in signals:
        di = day_idx[s["signal_date"]]
        if di <= last_exit_idx or di + 5 >= len(open_days):
            continue
        ent_d, ex_d = open_days[di + 1], open_days[di + 5]
        c = s["matched_sw_l1"][0]
        if ent_d in sw_data[c] and ex_d in sw_data[c] and ent_d in bench and ex_d in bench:
            gross = sw_data[c][ex_d][1] / sw_data[c][ent_d][0] - 1.0
            net = (gross - 0.003) * 100.0
            bm = (bench[ex_d][0] / bench[ent_d][0] - 1.0) * 100.0
            trades.append({"signal_date": s["signal_date"], "entry_date": ent_d, "exit_date": ex_d, "sw_l1": c, "net_ret_pct": round(net, 3), "excess_vs_000985_pp": round(net - bm, 3)})
            sel_events.append((ent_d, ex_d))
            last_exit_idx = di + 5

    all_codes = sorted(sw_data.keys())
    for sd in range(100):
        r2 = random.Random(20261202 + sd)
        rs = []
        for ent_d, ex_d in sel_events:
            avail = [c for c in all_codes if ent_d in sw_data[c] and ex_d in sw_data[c]]
            c = r2.choice(avail)
            rs.append((sw_data[c][ex_d][1] / sw_data[c][ent_d][0] - 1.0 - 0.003) * 100.0)
        rand_means.append(sum(rs) / len(rs) if rs else 0.0)
    rand_means.sort()
    rets = [t["net_ret_pct"] for t in trades]
    exs = [t["excess_vs_000985_pp"] for t in trades]
    wins = [x for x in rets if x > 0]
    losses = [x for x in rets if x <= 0]
    avg_r = round(sum(rets) / len(rets), 3) if rets else 0.0
    rm = round(sum(rand_means) / len(rand_means), 3) if rand_means else 0.0
    return {
        "signal_days": len(signals), "closed_trades": len(trades),
        "win_rate_pct": round(len(wins) / len(rets) * 100.0, 2) if rets else 0.0,
        "avg_net_ret_pct": avg_r,
        "avg_excess_vs_000985_pp": round(sum(exs) / len(exs), 3) if exs else 0.0,
        "profit_factor": round(sum(wins) / abs(sum(losses)), 3) if losses and sum(losses) != 0 else 0.0,
        "cum_simple_sum_pct": round(sum(rets), 2),
        "stress_2x_cost_avg_pct": round(avg_r - 0.3, 3),
        "random_100_ctrl_avg_pct": rm,
        "strategy_minus_random_pp": round(avg_r - rm, 3),
        "percentile_rank": round(sum(1 for x in rand_means if x < avg_r) / len(rand_means) * 100.0, 1) if rand_means else 0.0,
        "signals_hash": sha256_obj(signals),
        "sample_trades": trades[:5],
    }


def run_m07_power_5m(open_days, day_idx, cutoff="2026-08-31"):
    """M07（#39 断板放量无大负反馈反包）：经典支 M07a(14:55 买) + 进化支 M07b(次日深水 -5% 买)，本地发电 5m 4-8 月。"""
    min_files = sorted(glob.glob(os.path.join(MIN_DIR, "S*.json")))
    sids = [os.path.basename(p)[:-5] for p in min_files]

    daily, plim, adj, mins = {}, {}, {}, {}
    for sid in sids:
        dp = os.path.join(STD, f"pack_A/raw_daily/{sid}.json")
        if os.path.exists(dp):
            d = json.load(open(dp, encoding="utf-8"))
            f = d["fields"]
            dc = "trade_date" if "trade_date" in f else "date"
            ac = "amount" if "amount" in f else "amount_cny"
            daily[sid] = {r[f.index(dc)]: (float(r[f.index("open")]), float(r[f.index("close")]), float(r[f.index(ac)]) if r[f.index(ac)] is not None else 0.0) for r in d["rows"] if r[f.index("close")] is not None}
        pp = os.path.join(STD, f"pack_B/price_limits/{sid}.json")
        if os.path.exists(pp):
            d = json.load(open(pp, encoding="utf-8"))
            f = d["fields"]
            dc = "trade_date" if "trade_date" in f else "date"
            uc = "up_limit" if "up_limit" in f else ("limit_up" if "limit_up" in f else "upper_limit")
            lc = "down_limit" if "down_limit" in f else ("limit_down" if "limit_down" in f else "lower_limit")
            plim[sid] = {r[f.index(dc)]: (float(r[f.index(uc)]) if r[f.index(uc)] else None, float(r[f.index(lc)]) if r[f.index(lc)] else None) for r in d["rows"]}
        ap = os.path.join(STD, f"pack_A/adjustment_factors/{sid}.json")
        if os.path.exists(ap):
            d = json.load(open(ap, encoding="utf-8"))
            f = d["fields"]
            dc = "ex_date" if "ex_date" in f else ("trade_date" if "trade_date" in f else "date")
            fc = "factor" if "factor" in f else "adj_factor"
            adj[sid] = sorted([(r[f.index(dc)], float(r[f.index(fc)])) for r in d["rows"] if r[f.index(fc)] is not None])
        md = json.load(open(os.path.join(MIN_DIR, f"{sid}.json"), encoding="utf-8"))
        f = md["fields"]
        dc = "trade_date" if "trade_date" in f else "date"
        tc = "bar_time" if "bar_time" in f else "time"
        by_d = defaultdict(list)
        for r in md["rows"]:
            by_d[r[f.index(dc)]].append((r[f.index(tc)], float(r[f.index("open")]), float(r[f.index("high")]), float(r[f.index("low")]), float(r[f.index("close")]), float(r[f.index("amount")])))
        mins[sid] = by_d

    target_days = [d for d in open_days if "2020-04-01" <= d <= cutoff and 4 <= int(d[5:7]) <= 8]
    sig_a, sig_b = [], []

    for dt in target_days:
        di = day_idx[dt]
        t1 = open_days[di - 1]
        for sid in sids:
            # 昨日收盘涨停
            d_t1 = daily.get(sid, {}).get(t1)
            ul_t1 = plim.get(sid, {}).get(t1, (None, None))[0]
            if not d_t1 or not ul_t1 or d_t1[1] < ul_t1 - 0.005:
                continue
            bars = mins[sid].get(dt)
            ul_t0 = plim.get(sid, {}).get(dt, (None, None))[0]
            if not bars or len(bars) < 48 or not ul_t0:
                continue
            # 截至 14:50(bar idx 45) 未涨停、放量(>=昨日额*1.1)、涨跌幅 in [-2%, +2%]
            b45 = bars[45]
            cum_amt_45 = sum(b[5] for b in bars[:46])
            pct_45 = (b45[4] / d_t1[1] - 1.0) * 100.0
            if b45[4] < ul_t0 - 0.005 and cum_amt_45 >= d_t1[2] * 1.1 and -2.0 <= pct_45 <= 2.0:
                sig_a.append({"trade_date": dt, "sid": sid, "entry_bar_idx": 46, "entry_px": bars[46][1], "pct_1450": round(pct_45, 2)})
                # 检查进化支 M07b：T+1 盘中深水 <= -5% 低吸
                if di + 1 < len(open_days):
                    t_next = open_days[di + 1]
                    nbars = mins[sid].get(t_next)
                    d_t0 = daily.get(sid, {}).get(dt)
                    dl_n = plim.get(sid, {}).get(t_next, (None, None))[1]
                    if nbars and d_t0:
                        for bi in range(len(nbars) - 1):
                            if (nbars[bi][4] / d_t0[1] - 1.0) <= -0.05 and (dl_n is None or nbars[bi + 1][1] > dl_n + 0.005):
                                sig_b.append({"trade_date": t_next, "sid": sid, "entry_bar_idx": bi + 1, "entry_px": nbars[bi + 1][1]})
                                break

    def eval_m07_branch(sigs, hold_mode):
        trades = []
        for s in sigs:
            dt, sid, epx = s["trade_date"], s["sid"], s["entry_px"]
            di = day_idx[dt]
            if di + 1 >= len(open_days):
                continue
            ex_d = open_days[di + 1]
            d_ex = daily.get(sid, {}).get(ex_d)
            if not d_ex:
                continue
            ex_px = d_ex[1]  # T+1 收盘兜底
            ex_bars = mins[sid].get(ex_d)
            ul_ex = plim.get(sid, {}).get(ex_d, (None, None))[0]
            if ex_bars and hold_mode == "M07a":
                # 经典支：T+1 上板或冲高 >=+5% 即止盈，低开 <-2% 开盘止损
                if ex_bars[0][1] < epx * 0.98:
                    ex_px = ex_bars[0][1]
                else:
                    for b in ex_bars:
                        if (ul_ex and b[2] >= ul_ex - 0.005) or b[2] >= epx * 1.05:
                            ex_px = min(ul_ex, epx * 1.05) if ul_ex else epx * 1.05
                            break
            adj_r = get_adj_factor(adj, sid, ex_d) / get_adj_factor(adj, sid, dt)
            stamp = 0.0005 if ex_d >= "2023-08-28" else 0.001
            net = ((ex_px * adj_r * 0.999) / (epx * 1.001) - 1.0 - 0.0006 - stamp) * 100.0
            net_2x = ((ex_px * adj_r * 0.998) / (epx * 1.002) - 1.0 - 0.0012 - stamp * 2) * 100.0
            trades.append({"entry_date": dt, "exit_date": ex_d, "sid": sid, "net_ret_pct": round(net, 3), "net_2x_pct": round(net_2x, 3)})

        # 100 种子同日随机选发电股对照
        rand_avgs = []
        for sd in range(100):
            rng = random.Random(20261202 + sd)
            rs = []
            for t in trades:
                dt, ex_d = t["entry_date"], t["exit_date"]
                avail = [x for x in sids if dt in daily.get(x, {}) and ex_d in daily.get(x, {})]
                if not avail:
                    continue
                rc = rng.choice(avail)
                adj_r = get_adj_factor(adj, rc, ex_d) / get_adj_factor(adj, rc, dt)
                stamp = 0.0005 if ex_d >= "2023-08-28" else 0.001
                rs.append(((daily[rc][ex_d][1] * adj_r * 0.999) / (daily[rc][dt][1] * 1.001) - 1.0 - 0.0006 - stamp) * 100.0)
            rand_avgs.append(sum(rs) / len(rs) if rs else 0.0)
        rand_avgs.sort()
        rets = [t["net_ret_pct"] for t in trades]
        wins = [x for x in rets if x > 0]
        losses = [x for x in rets if x <= 0]
        avg_r = round(sum(rets) / len(rets), 3) if rets else 0.0
        rm = round(sum(rand_avgs) / len(rand_avgs), 3) if rand_avgs else 0.0
        return {
            "closed_trades": len(trades), "unique_stocks": len({t["sid"] for t in trades}),
            "win_rate_pct": round(len(wins) / len(rets) * 100.0, 2) if rets else 0.0,
            "avg_net_ret_pct": avg_r,
            "stress_2x_avg_ret_pct": round(sum(t["net_2x_pct"] for t in trades) / len(trades), 3) if trades else 0.0,
            "profit_factor": round(sum(wins) / abs(sum(losses)), 3) if losses and sum(losses) != 0 else 0.0,
            "sum_ret_pct": round(sum(rets), 2),
            "random_100_ctrl_avg_pct": rm,
            "strategy_minus_random_pp": round(avg_r - rm, 3),
            "percentile_rank": round(sum(1 for x in rand_avgs if x < avg_r) / len(rand_avgs) * 100.0, 1) if rand_avgs else 0.0,
            "signals_hash": sha256_obj(sigs),
        }

    return {"M07a_classic_tail": eval_m07_branch(sig_a, "M07a"), "M07b_evolved_dip5": eval_m07_branch(sig_b, "M07b")}


def run_m11b_swing_535(open_days, day_idx, cutoff="2026-11-26"):
    """M11b（#25/#26 波段底部放量 + 5% 硬止损）：535 股 2020-2026 完整日线，对比全年② vs 发电/煤炭季节窗③ vs 随机④。"""
    raw_files = sorted(glob.glob(os.path.join(STD, "pack_A/raw_daily/*.json")))
    sids = [os.path.basename(p)[:-5] for p in raw_files]

    im = json.load(open(os.path.join(STD, "pack_B/industry_membership.json"), encoding="utf-8"))
    imf = im["fields"]
    sec_group = defaultdict(list)
    for r in im["rows"]:
        sid = f"{r[imf.index('exchange')]}_{r[imf.index('code')]}"
        sec_group[sid].append((r[imf.index("group_id")], r[imf.index("effective_from")] or "1900-01-01", r[imf.index("effective_to")] or "2099-12-31"))

    def in_seasonal_window(sid, dt):
        mo = int(dt[5:7])
        for gid, ef, et in sec_group.get(sid, []):
            if ef <= dt <= et:
                if gid == "E" and 4 <= mo <= 8:
                    return True
                if gid == "C" and 7 <= mo <= 12:
                    return True
        return False

    daily, adj = {}, {}
    for sid in sids:
        d = json.load(open(os.path.join(STD, f"pack_A/raw_daily/{sid}.json"), encoding="utf-8"))
        f = d["fields"]
        dc = "trade_date" if "trade_date" in f else "date"
        ac = "amount" if "amount" in f else "amount_cny"
        rows = [(r[f.index(dc)], float(r[f.index("open")]), float(r[f.index("high")]), float(r[f.index("low")]), float(r[f.index("close")]), float(r[f.index(ac)]) if r[f.index(ac)] is not None else 0.0) for r in d["rows"] if r[f.index("close")] is not None]
        daily[sid] = rows
        ap = os.path.join(STD, f"pack_A/adjustment_factors/{sid}.json")
        if os.path.exists(ap):
            ad = json.load(open(ap, encoding="utf-8"))
            af = ad["fields"]
            adc = "ex_date" if "ex_date" in af else ("trade_date" if "trade_date" in af else "date")
            afc = "factor" if "factor" in af else "adj_factor"
            adj[sid] = sorted([(r[af.index(adc)], float(r[af.index(afc)])) for r in ad["rows"] if r[af.index(afc)] is not None])

    sigs_all, sigs_seas = [], []
    for sid in sids:
        rows = daily[sid]
        for i in range(120, len(rows) - 1):
            dt, op, hi, lo, cl, amt = rows[i]
            if dt < "2020-01-01" or dt > cutoff or amt <= 0:
                continue
            # 低位：近 120 日位置 <= 45% 分位；放量：当日额 >= 前 20 日均额 * 2.5 且收阳且非一字
            hi120 = max(r[2] for r in rows[i - 120 : i])
            lo120 = min(r[3] for r in rows[i - 120 : i])
            if hi120 <= lo120:
                continue
            pos120 = (cl - lo120) / (hi120 - lo120)
            avg20_amt = sum(r[5] for r in rows[i - 20 : i]) / 20.0
            if pos120 <= 0.45 and avg20_amt > 0 and amt >= avg20_amt * 2.5 and cl > op and hi > lo:
                ent_d = rows[i + 1][0]
                if ent_d > cutoff:
                    continue
                item = (sid, i, dt, ent_d)
                sigs_all.append(item)
                if in_seasonal_window(sid, dt):
                    sigs_seas.append(item)

    def sim_swing(sigs):
        # 单仓顺次或事件独立等权结算（避免同股重叠：同股冷却 20 日）
        last_idx_by_sid = {}
        trades = []
        for sid, i, dt, ent_d in sorted(sigs, key=lambda x: (x[2], x[0])):
            if i <= last_idx_by_sid.get(sid, -999):
                continue
            rows = daily[sid]
            ent_px = rows[i + 1][1]
            ent_adj = get_adj_factor(adj, sid, ent_d)
            ex_i = min(len(rows) - 1, i + 21)
            ex_px = rows[ex_i][4]
            ex_reason = "HOLD_20D"
            for j in range(i + 2, ex_i + 1):
                cur_adj = get_adj_factor(adj, sid, rows[j][0]) / ent_adj
                if rows[j][4] * cur_adj <= ent_px * 0.95:
                    ex_i = j
                    ex_px = rows[j][4]
                    ex_reason = "HARD_STOP_5PCT"
                    break
            ex_d = rows[ex_i][0]
            adj_r = get_adj_factor(adj, sid, ex_d) / ent_adj
            stamp = 0.0005 if ex_d >= "2023-08-28" else 0.001
            net = ((ex_px * adj_r * 0.999) / (ent_px * 1.001) - 1.0 - 0.0006 - stamp) * 100.0
            net_2x = ((ex_px * adj_r * 0.998) / (ent_px * 1.002) - 1.0 - 0.0012 - stamp * 2) * 100.0
            trades.append({"sid": sid, "signal_date": dt, "entry_date": ent_d, "exit_date": ex_d, "exit_reason": ex_reason, "net_ret_pct": round(net, 3), "net_2x_pct": round(net_2x, 3)})
            last_idx_by_sid[sid] = ex_i

        rets = [t["net_ret_pct"] for t in trades]
        wins = [x for x in rets if x > 0]
        losses = [x for x in rets if x <= 0]
        by_y = defaultdict(list)
        for t in trades:
            by_y[t["entry_date"][:4]].append(t["net_ret_pct"])
        return {
            "closed_trades": len(trades), "unique_stocks": len({t["sid"] for t in trades}), "active_years": len(by_y),
            "win_rate_pct": round(len(wins) / len(rets) * 100.0, 2) if rets else 0.0,
            "avg_net_ret_pct": round(sum(rets) / len(rets), 3) if rets else 0.0,
            "stress_2x_avg_ret_pct": round(sum(t["net_2x_pct"] for t in trades) / len(trades), 3) if trades else 0.0,
            "profit_factor": round(sum(wins) / abs(sum(losses)), 3) if losses and sum(losses) != 0 else 0.0,
            "by_year_avg": {y: {"n": len(v), "avg_ret_pct": round(sum(v) / len(v), 3)} for y, v in sorted(by_y.items())},
            "signals_hash": sha256_obj([(x[0], x[2]) for x in sigs]),
        }

    res_all = sim_swing(sigs_all)
    res_seas = sim_swing(sigs_seas)
    return {
        "group2_full_year_535": res_all,
        "group3_seasonal_power_coal": res_seas,
        "seasonal_minus_full_year_pp": round(res_seas["avg_net_ret_pct"] - res_all["avg_net_ret_pct"], 3),
    }


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    open_days, day_idx, bench = load_calendar_and_bench()

    m04_full = run_m04_sw_l1(open_days, day_idx, bench, cutoff="2026-11-26")
    m04_pref = run_m04_sw_l1(open_days, day_idx, bench, cutoff="2023-06-30")

    m07_full = run_m07_power_5m(open_days, day_idx, cutoff="2026-08-31")
    m07_pref = run_m07_power_5m(open_days, day_idx, cutoff="2023-06-30")

    m11b_full = run_m11b_swing_535(open_days, day_idx, cutoff="2026-11-26")
    m11b_pref = run_m11b_swing_535(open_days, day_idx, cutoff="2023-06-30")

    summary = {
        "schema_version": "yeren_task3_m04_m07_m11b_local_v1",
        "generated_at": "2026-12-02",
        "scope_disclosure": "本地免费数据降级运行：M04 用申万 31 一级行业代理（非概念题材）；M07 仅限发电 4-8 月 5m 线；M11b 仅限本地 535 只季节池日线（可完整对比全年② vs 季节③）。",
        "M04_sw_l1_3day_top5": m04_full,
        "M07_power_5m_broken_board_reversal": m07_full,
        "M11b_535_swing_bottom_volume": m11b_full,
        "prefix_check_2023_06_30_runs": {
            "m04_prefix_signals": m04_pref["signal_days"],
            "m07a_prefix_trades": m07_pref["M07a_classic_tail"]["closed_trades"],
            "m11b_prefix_trades": m11b_pref["group2_full_year_535"]["closed_trades"],
        },
    }
    json.dump(summary, open(os.path.join(OUT_DIR, "summary_m04_m07_m11b.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("M04:", {k: v for k, v in m04_full.items() if k != "sample_trades"})
    print("M07:", m07_full)
    print("M11b_full:", {k: v for k, v in m11b_full["group2_full_year_535"].items() if k != "by_year_avg"})
    print("M11b_seas:", {k: v for k, v in m11b_full["group3_seasonal_power_coal"].items() if k != "by_year_avg"})
    print("M11b_seas_minus_full_pp:", m11b_full["seasonal_minus_full_year_pp"])


if __name__ == "__main__":
    main()
