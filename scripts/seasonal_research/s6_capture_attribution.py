"""计划03 波段捕获归因（S6）：逐段判定模板信号是否参与目标波段，并按冻结原因码归因。

原因码优先级（先命中先归类，全部为客观条件，不设收益阈值）：
R4 非当时PIT成分 → R5 交易限制 → R2 触发晚于峰值/本段结束 →
R0 覆盖峰值 → R6 退出早于峰值 → R3a 前段假启动占名额 → R3b 前段真实波段占名额 → R1 未触发。
"""

from __future__ import annotations

import bisect
from collections import Counter, defaultdict

from seasonal_research.s1_yearly_paths import compute_forward_label


def _max_drawdown_between(st, entry_d, exit_d):
    """计算持仓区间内（不复权后复权一致链）的最低收盘相对入场开盘的最大回撤。"""
    i0, i1 = st["date_to_idx"].get(entry_d), st["date_to_idx"].get(exit_d)
    if i0 is None or i1 is None or i1 < i0:
        return None
    lo = min(st["close"][i0:i1 + 1])
    base = st["open"][i0]
    return round(lo / base - 1.0, 6) if base > 0 else None


def build_trade_ledger(triggers_by_tpl, trade_fn, universe, horizon=10, bench=None, calendar=None, open_idx=None):
    """把每个模板的首次触发记录转换为含成交结果、标签与 MAE 的台账（每股票每年每模板一条）。"""
    ledger = {}
    for tid, trigs in triggers_by_tpl.items():
        for tr in trigs:
            key = (tr["stock"], tr["year"], tid)
            trade = trade_fn(tr["stock"], tr["date"])
            lbl = compute_forward_label(universe["stocks_hfq"][tr["stock"]], tr["date"], horizon, calendar, open_idx, bench, 0.05, 0.02) if bench else {}
            mae = None
            if trade.get("status") in ("FILLED", "FILLED_DELAYED_EXIT"):
                mae = _max_drawdown_between(universe["stocks_hfq"][tr["stock"]], trade["entry_date"], trade["actual_exit_date"])
            ledger[key] = {
                "stock": tr["stock"], "year": tr["year"], "template": tid,
                "signal_date": tr["date"], "mkt_regime": tr.get("mkt_regime"), "stock_state": tr.get("stock_state"),
                "trade": trade, "filled": trade.get("status") in ("FILLED", "FILLED_DELAYED_EXIT"),
                "entry_date": trade.get("entry_date"), "exit_date": trade.get("actual_exit_date") or trade.get("scheduled_exit_date"),
                "net_return_pct": trade.get("net_return_pct"), "excess_000985_pp": trade.get("excess_000985_pp"),
                "mae": mae, "label_qualifies": lbl.get("qualifies"), "label_ret": lbl.get("ret"), "label_status": lbl.get("status"),
                "trade_status": trade.get("status"),
            }
    return ledger


def classify_episode_reason(ep, trig, trade_rec):
    """对单个（波段, 模板）给出唯一原因码；不读取未来收益来决定分类。"""
    if not ep.get("member_on_onset"):
        return "R4_非当时PIT成分"
    if trig is None or trade_rec is None:
        return "R1_未触发"
    status = str(trade_rec.get("trade_status") or "UNKNOWN")
    if status.startswith("RIGHT_CENSORED") or status in (
        "OPEN_MTM_AT_END", "OPEN_UNVERIFIABLE_EXIT", "REJECT_UNVERIFIABLE_LIMIT_STATUS",
        "REJECT_MISSING_BAR_ENTRY", "REJECT_MISSING_FEE_RULE",
    ):
        return "R7_数据不足:" + status
    if not trade_rec["filled"]:
        return "R5_交易限制:" + status
    entry, exit_d = trade_rec["entry_date"], trade_rec["exit_date"]
    peak, bstart, bend = ep["band_peak_date"], ep["band_start_date"], ep["band_end_date"]
    if entry > peak:
        return "R2_触发晚于峰值" if entry <= bend else "R2_触发晚于本段结束"
    if exit_d and exit_d >= bstart and entry <= peak:
        if exit_d < peak:
            return "R6_退出早于峰值"
        return "R0_持仓覆盖峰值" if (trade_rec["net_return_pct"] or 0.0) > 0 else "R8_覆盖峰值但回吐亏损"
    if exit_d and exit_d < bstart:
        return "R3a_假启动占名额" if (trade_rec["net_return_pct"] or 0.0) <= 0 else "R3b_前段真实波段占名额"
    return "R2_触发晚于本段结束"


def attribute_axis(direction, axis, triggers_by_tpl, ledger, calendar, open_idx):
    """对单方向全部事件簇×模板执行归因，并生成逐段明细与原因计数。"""
    ep_by_key = defaultdict(list)  # (stock, year) -> episodes
    for ep in axis["episodes"]:
        ep_by_key[(ep["stock"], ep["year"])].append(ep)
    tpl_ids = sorted(triggers_by_tpl.keys())

    detail, ep_rows = [], []
    for (stem, yr), eps in ep_by_key.items():
        tr_by_tpl = {}
        for tid in tpl_ids:
            tr_by_tpl[tid] = next((x for x in triggers_by_tpl[tid] if x["stock"] == stem and x["year"] == yr), None)
        for ep in sorted(eps, key=lambda x: x["onset_date"]):
            row = {k: ep[k] for k in ("episode_id", "stock", "year", "onset_date", "end_date", "span_days",
                                      "label_span_days", "band_duration_td", "band_to_peak_td",
                                      "band_peak_offset_td", "band_end_offset_td",
                                      "band_start_date", "band_peak_date", "band_end_date",
                                      "band_ret_to_peak", "band_ret_to_end", "best_member_ret", "member_on_onset")}
            row.update({k: v for k, v in ep.items() if k.startswith("pre_")})
            reasons = {}
            capture_ratio_best, capture_tpl = None, None
            for tid in tpl_ids:
                trig = tr_by_tpl[tid]
                rec = ledger.get((stem, yr, tid)) if trig else None
                reason = classify_episode_reason(ep, trig, rec)
                reasons[tid] = reason
                d = {
                    "direction": direction, "episode_id": ep["episode_id"], "template": tid,
                    "signal_date": rec["signal_date"] if rec else None,
                    "entry_date": rec["entry_date"] if rec else None,
                    "exit_date": rec["exit_date"] if rec else None,
                    "filled": rec["filled"] if rec else False,
                    "net_return_pct": rec["net_return_pct"] if rec else None,
                    "mae": rec["mae"] if rec else None,
                    "label_qualifies": rec["label_qualifies"] if rec else None,
                    "reason": reason, "band_peak_date": ep["band_peak_date"], "band_start_date": ep["band_start_date"],
                }
                if rec and rec["filled"] and rec["entry_date"] and rec["exit_date"]:
                    i_bs = open_idx.get(ep["band_start_date"])
                    i_en = open_idx.get(rec["entry_date"])
                    i_pk = open_idx.get(ep["band_peak_date"])
                    i_be = open_idx.get(ep["band_end_date"])
                    d["delay_entry_td"] = (i_en - i_bs) if (i_en is not None and i_bs is not None) else None
                    d["remaining_td_to_peak"] = (i_pk - i_en) if (i_pk is not None and i_en is not None) else None
                    d["remaining_td_to_end"] = (i_be - i_en) if (i_be is not None and i_en is not None) else None
                    d["capture_ratio"] = None
                    overlaps = rec["entry_date"] <= ep["band_peak_date"] and rec["exit_date"] >= ep["band_start_date"]
                    if overlaps and ep["band_ret_to_peak"] and ep["band_ret_to_peak"] > 0:
                        # 仅为描述：以成交价近似持仓区间涨跌，除以波段起点到峰值的涨幅
                        tr_px = rec["trade"].get("sell_fill_price"), rec["trade"].get("buy_fill_price")
                        if tr_px[0] and tr_px[1]:
                            d["capture_ratio"] = round((tr_px[0] / tr_px[1] - 1.0) / ep["band_ret_to_peak"], 4)
                            if capture_ratio_best is None or d["capture_ratio"] > capture_ratio_best:
                                capture_ratio_best, capture_tpl = d["capture_ratio"], tid
                    d["signal_in_band"] = bool(ep["band_start_date"] <= rec["signal_date"] <= ep["band_end_date"])
                detail.append(d)
            row["reasons"] = reasons
            row["reason_counts"] = dict(Counter(reasons.values()))
            row["captured_templates"] = [t for t, r in reasons.items() if r == "R0_持仓覆盖峰值"]
            row["partial_templates"] = [t for t, r in reasons.items() if r == "R6_退出早于峰值"]
            row["giveback_templates"] = [t for t, r in reasons.items() if r == "R8_覆盖峰值但回吐亏损"]
            # 首次相关信号：优先取段内信号，否则取段前最近一次（名额相关）
            in_band = [tr_by_tpl[t] for t in tpl_ids if tr_by_tpl[t] and ep["band_start_date"] <= tr_by_tpl[t]["date"] <= ep["band_end_date"]]
            before = [tr_by_tpl[t] for t in tpl_ids if tr_by_tpl[t] and tr_by_tpl[t]["date"] < ep["band_start_date"]]
            # 段内首次信号：优先取段内信号，否则取段前最近一次（名额相关），并带出成交/退出
            in_band_tpls = [t for t in tpl_ids if tr_by_tpl[t] and ep["band_start_date"] <= tr_by_tpl[t]["date"] <= ep["band_end_date"]]
            before_tpls = [t for t in tpl_ids if tr_by_tpl[t] and tr_by_tpl[t]["date"] < ep["band_start_date"]]
            pick = min(in_band_tpls, key=lambda t: tr_by_tpl[t]["date"], default=None)
            if pick is None and before_tpls:
                pick = max(before_tpls, key=lambda t: tr_by_tpl[t]["date"])
            if pick:
                rec_pick = ledger.get((stem, yr, pick)) or {}
                row["segment_signal"] = {
                    "template": pick, "signal_date": tr_by_tpl[pick]["date"],
                    "in_band": pick in in_band_tpls,
                    "entry_date": rec_pick.get("entry_date"), "exit_date": rec_pick.get("exit_date"),
                    "net_return_pct": rec_pick.get("net_return_pct"), "status": rec_pick.get("trade_status"),
                }
            else:
                row["segment_signal"] = None
            # 当年第一次尝试（跨模板最早触发）：供“首次信号—成交—退出”对照
            first_tid = min((t for t in tpl_ids if tr_by_tpl[t]), key=lambda t: tr_by_tpl[t]["date"], default=None)
            if first_tid:
                fr = ledger.get((stem, yr, first_tid))
                row["first_trade"] = {
                    "template": first_tid, "signal_date": tr_by_tpl[first_tid]["date"],
                    "entry_date": fr["entry_date"] if fr else None, "exit_date": fr["exit_date"] if fr else None,
                    "net_return_pct": fr["net_return_pct"] if fr else None,
                    "status": fr["trade_status"] if fr else None,
                    "mae": fr["mae"] if fr else None,
                }
            row["best_capture_ratio"] = capture_ratio_best
            row["best_capture_template"] = capture_tpl
            # 段级结论（按优先级）
            if row["captured_templates"]:
                row["outcome"] = "捕获_覆盖峰值"
            elif row["giveback_templates"]:
                row["outcome"] = "覆盖峰值但回吐亏损"
            elif row["partial_templates"]:
                row["outcome"] = "参与_但退出早于峰值"
            elif any(r.startswith("R5") for r in reasons.values()):
                row["outcome"] = "交易限制未成交"
            elif any(r.startswith("R2") for r in reasons.values()):
                row["outcome"] = "触发过晚"
            elif any(r == "R3a_假启动占名额" for r in reasons.values()):
                row["outcome"] = "前段假启动占名额"
            elif any(r == "R3b_前段真实波段占名额" for r in reasons.values()):
                row["outcome"] = "前段名额占用"
            elif any(r.startswith("R7") for r in reasons.values()):
                row["outcome"] = "数据不足未判定"
            elif not ep["member_on_onset"]:
                row["outcome"] = "非当时PIT成分"
            else:
                row["outcome"] = "未触发"
            ep_rows.append(row)
    return {"direction": direction, "episode_rows": ep_rows, "template_detail": detail}


def summarize_reasons(attribution_list):
    """汇总各方向段级结论与模板级原因码分布。"""
    out = {}
    for a in attribution_list:
        dir_name = a["direction"]
        ep_counter = Counter(r["outcome"] for r in a["episode_rows"])
        tpl_counter = Counter(d["reason"] for d in a["template_detail"])
        out[dir_name] = {
            "episodes": len(a["episode_rows"]),
            "outcome_counts": dict(ep_counter),
            "template_reason_counts": dict(tpl_counter),
            "captured_share": round(ep_counter.get("捕获_覆盖峰值", 0) / len(a["episode_rows"]), 4) if a["episode_rows"] else None,
        }
    return out
