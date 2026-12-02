# -*- coding: utf-8 -*-
"""M01 R2 账户结算修复引擎：修复 F01（事件时序现金流）与 F02（全日历逐日净值/暴露/勾稽）。"""

from collections import defaultdict
import random
from typing import Any

from .metrics import summarize_simulation_metrics


def bar_close_minute(bar_label: str) -> int:
    """将 5 分钟区间结束标签 HH:MM 转为当日分钟数。"""
    hh, mm = bar_label.split(":")
    return int(hh) * 60 + int(mm)


def bar_open_minute(bar_label: str) -> int:
    """将 5 分钟区间结束标签转为该 bar 实际开盘分钟数。"""
    return bar_close_minute(bar_label) - 5


def infer_order_open_minute(order_bar_idx: int) -> int:
    """在缺少分钟 bar 时按标准 A 股 5 分钟序列推算开盘分钟数。"""
    if order_bar_idx < 24:
        return 570 + order_bar_idx * 5
    return 780 + (order_bar_idx - 24) * 5


def format_minute(minutes: int) -> str:
    """将当日分钟数格式化为 HH:MM。"""
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def get_adj_factor(adj_map, sid: str, dt: str) -> float:
    """获取截至 dt 最近生效的复权因子。"""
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


def _select_branch_signal(rec: dict[str, Any] | None, branch_key: str) -> dict[str, Any] | None:
    if rec is None:
        return None
    if branch_key == "M01_AB":
        if rec["M01_A"]["decision"] == "BUY_SIGNAL":
            return {**rec["M01_A"], "sub_branch": "M01_A"}
        if rec["M01_B"]["decision"] == "BUY_SIGNAL":
            return {**rec["M01_B"], "sub_branch": "M01_B"}
        return None
    if rec[branch_key]["decision"] == "BUY_SIGNAL":
        return {**rec[branch_key], "sub_branch": branch_key}
    return None


def _evaluate_exit_event(
    pos: dict[str, Any],
    dt: str,
    exit_mode: str,
    open_days: list[str],
    day_idx: dict[str, int],
    daily: dict[str, Any],
    plim: dict[str, Any],
    mins: dict[str, Any],
) -> dict[str, Any] | None:
    """仅依据 pos 与当日 dt 可用数据计算当日盘中/收盘退出触发时刻，不涉及新开仓。"""
    sid = pos["sid"]
    bars = mins.get(sid, {}).get(dt)
    drow = daily.get(sid, {}).get(dt)
    dl = plim.get(sid, {}).get(dt, (None, None))[1]

    if not drow or drow[4] <= 0:
        return None

    di = day_idx[dt]
    prev_c = pos["last_known_close"]
    if di > 0:
        prev_day = open_days[di - 1]
        if prev_day in daily.get(sid, {}):
            prev_c = daily[sid][prev_day][3]

    if exit_mode == "E_MODE":
        if pos["hold_days"] == 1:
            open_p = bars[0][1] if bars else drow[0]
            if open_p < prev_c * 0.99 and (dl is None or open_p > dl + 0.005):
                bar_lbl = bars[0][0] if bars else "09:30"
                exec_min = bar_open_minute(bars[0][0]) if bars else 570
                return {
                    "exec_min": exec_min,
                    "bar_label": bar_lbl,
                    "exit_px": open_p,
                    "reason": "T1_OPEN_WEAK_STOP",
                    "data_mode": "5M" if bars else "DAILY_ONLY_OFFSEASON",
                }
        if bars:
            for bi, b in enumerate(bars):
                gain = b[2] / pos["entry_px"] - 1.0
                if gain > pos["max_gain_pct"]:
                    pos["max_gain_pct"] = gain
                if pos["max_gain_pct"] >= 0.025 and b[4] <= pos["entry_px"] and bi + 1 < len(bars):
                    nxt = bars[bi + 1]
                    if dl is None or nxt[1] > dl + 0.005:
                        return {
                            "exec_min": bar_open_minute(nxt[0]),
                            "bar_label": nxt[0],
                            "exit_px": nxt[1],
                            "reason": "BREAKEVEN_STOP",
                            "data_mode": "5M",
                        }
                if (
                    pos["hold_days"] == 1
                    and b[0] == "10:30"
                    and b[4] < pos["entry_px"]
                    and b[4] < prev_c
                    and bi + 1 < len(bars)
                ):
                    nxt = bars[bi + 1]
                    if dl is None or nxt[1] > dl + 0.005:
                        return {
                            "exec_min": bar_open_minute(nxt[0]),
                            "bar_label": nxt[0],
                            "exit_px": nxt[1],
                            "reason": "T1_1030_UNDERWATER_STOP",
                            "data_mode": "5M",
                        }

    if pos["hold_days"] >= 5 and (dl is None or drow[3] > dl + 0.005):
        return {
            "exec_min": 900,
            "bar_label": "15:00",
            "exit_px": drow[3],
            "reason": "MAX_5D_CLOSE",
            "data_mode": "5M" if bars else "DAILY_ONLY_OFFSEASON",
        }
    return None


def simulate_orders_and_nav_r2(
    logs: list[dict[str, Any]],
    branch_key: str,
    exit_mode: str,
    open_days: list[str],
    day_idx: dict[str, int],
    daily: dict[str, Any],
    plim: dict[str, Any],
    adj: dict[str, Any],
    mins: dict[str, Any],
    cost_mult: float = 1.0,
    random_ctrl: bool = False,
    seed: int = 20261202,
    start_date: str = "2020-04-01",
    end_date: str = "2026-09-15",
    initial_capital: float = 100000.0,
    include_details: bool = True,
) -> dict[str, Any]:
    """按真实事件时刻与完整市场日历执行账户结算与逐日估值。"""
    rng = random.Random(seed)
    cash = float(initial_capital)
    pos = None
    orders = []
    rejections = []
    cash_ledger = []
    nav_series = []
    exact_closed_pnl = 0.0
    unfillable_count = 0

    log_by_date = {r["trade_date"]: r for r in logs}
    all_dates = [d for d in open_days if start_date <= d <= end_date]

    def stamp_rate(dt: str) -> float:
        return 0.0005 if dt >= "2023-08-28" else 0.001

    def comm_fee(amt: float) -> float:
        return max(5.0, amt * 0.0003) * cost_mult

    def slip_buy(px: float) -> float:
        return px * (1.0 + 0.001 * cost_mult)

    def slip_sell(px: float) -> float:
        return px * (1.0 - 0.001 * cost_mult)

    def execute_sell(dt: str, exit_ev: dict[str, Any]):
        nonlocal cash, pos, exact_closed_pnl
        sid = pos["sid"]
        adj_ratio = get_adj_factor(adj, sid, dt) / pos["entry_adj"]
        exec_px = slip_sell(exit_ev["exit_px"]) * adj_ratio
        gross = exec_px * pos["shares"]
        fee = comm_fee(gross) + gross * stamp_rate(dt) * cost_mult
        net_proceeds = gross - fee
        pnl = net_proceeds - pos["entry_cost"]
        ret_pct = pnl / pos["entry_cost"] * 100.0
        cash_before = cash
        cash += net_proceeds
        exact_closed_pnl += pnl

        order_id = len(orders) + 1
        orders.append({
            "order_id": order_id,
            "entry_date": pos["entry_date"],
            "exit_date": dt,
            "sid": sid,
            "sub_branch": pos["sub_branch"],
            "entry_time": pos["entry_time"],
            "entry_exec_min": pos["entry_exec_min"],
            "exit_time": exit_ev["bar_label"],
            "exit_exec_min": exit_ev["exec_min"],
            "exit_exec_clock": format_minute(exit_ev["exec_min"]),
            "entry_px": round(pos["entry_px"], 4),
            "exit_px": round(exec_px, 4),
            "shares": pos["shares"],
            "hold_days": pos["hold_days"],
            "exit_reason": exit_ev["reason"],
            "exit_data_mode": exit_ev["data_mode"],
            "same_day_rebuy_after_sell": pos["same_day_rebuy_after_sell"],
            "net_pnl": round(pnl, 2),
            "net_ret_pct": round(ret_pct, 3),
        })
        if include_details:
            cash_ledger.append({
                "seq": len(cash_ledger) + 1,
                "trade_date": dt,
                "exec_min": exit_ev["exec_min"],
                "exec_clock": format_minute(exit_ev["exec_min"]),
                "bar_label": exit_ev["bar_label"],
                "action": "SELL",
                "sid": sid,
                "shares": pos["shares"],
                "exec_px": round(exec_px, 4),
                "gross_amount": round(gross, 2),
                "fee": round(fee, 2),
                "cash_delta": round(net_proceeds, 2),
                "cash_before": round(cash_before, 2),
                "cash_after": round(cash, 2),
                "reason": exit_ev["reason"],
                "order_id": order_id,
            })
        pos = None

    def add_rejection(dt: str, exec_min: int, bar_lbl: str, sig: dict[str, Any], target_sid: str | None, reason: str, extra=None):
        if not include_details:
            return
        entry = {
            "trade_date": dt,
            "exec_min": exec_min,
            "exec_clock": format_minute(exec_min),
            "bar_label": bar_lbl,
            "sub_branch": sig["sub_branch"],
            "target_sid": target_sid,
            "reason": reason,
            "cash_at_order_time": round(cash, 2),
        }
        if extra:
            entry.update(extra)
        rejections.append(entry)

    def try_buy(dt: str, sig: dict[str, Any], buy_exec_min: int, buy_bar_lbl: str, same_day_sold: bool):
        nonlocal cash, pos, unfillable_count
        t_sid = sig["target_sid"]
        obi = sig["order_bar_idx"]
        if random_ctrl:
            avail = [
                s for s in sorted(mins)
                if dt in mins[s] and len(mins[s][dt]) > obi and mins[s][dt][obi][5] > 0
            ]
            t_sid = rng.choice(avail) if avail else None
            if t_sid is None:
                unfillable_count += 1
                add_rejection(dt, buy_exec_min, buy_bar_lbl, sig, None, "REJECT_NO_RANDOM_CANDIDATE")
                return

        if not t_sid or dt not in mins.get(t_sid, {}) or len(mins[t_sid][dt]) <= obi:
            unfillable_count += 1
            add_rejection(dt, buy_exec_min, buy_bar_lbl, sig, t_sid, "REJECT_MISSING_MINUTE_BAR")
            return

        ob = mins[t_sid][dt][obi]
        ul = plim.get(t_sid, {}).get(dt, (None, None))[0]
        if ob[5] <= 0 or (ul is not None and ob[1] >= ul - 0.005):
            unfillable_count += 1
            rej = "REJECT_UNFILLABLE_ZERO_VOL" if ob[5] <= 0 else "REJECT_UNFILLABLE_LIMIT_UP"
            add_rejection(dt, buy_exec_min, ob[0], sig, t_sid, rej)
            return

        exec_px = slip_buy(ob[1])
        budget = cash * 0.98
        shares = int(budget // (exec_px * 100.0)) * 100
        if shares < 100:
            add_rejection(dt, buy_exec_min, ob[0], sig, t_sid, "REJECT_INSUFFICIENT_CASH_FOR_LOT")
            return

        gross = exec_px * shares
        fee = comm_fee(gross)
        total_cost = gross + fee
        if total_cost > cash:
            add_rejection(dt, buy_exec_min, ob[0], sig, t_sid, "REJECT_INSUFFICIENT_CASH_WITH_FEE")
            return

        cash_before = cash
        cash -= total_cost
        entry_adj = get_adj_factor(adj, t_sid, dt)
        pos = {
            "sid": t_sid,
            "sub_branch": sig["sub_branch"],
            "shares": shares,
            "entry_date": dt,
            "entry_time": ob[0],
            "entry_exec_min": bar_open_minute(ob[0]),
            "entry_px": exec_px,
            "entry_cost": total_cost,
            "hold_days": 0,
            "max_gain_pct": 0.0,
            "entry_adj": entry_adj,
            "last_known_close": exec_px,
            "last_known_adj": entry_adj,
            "same_day_rebuy_after_sell": same_day_sold,
        }
        if include_details:
            cash_ledger.append({
                "seq": len(cash_ledger) + 1,
                "trade_date": dt,
                "exec_min": pos["entry_exec_min"],
                "exec_clock": format_minute(pos["entry_exec_min"]),
                "bar_label": ob[0],
                "action": "BUY",
                "sid": t_sid,
                "shares": shares,
                "exec_px": round(exec_px, 4),
                "gross_amount": round(gross, 2),
                "fee": round(fee, 2),
                "cash_delta": round(-total_cost, 2),
                "cash_before": round(cash_before, 2),
                "cash_after": round(cash, 2),
                "reason": sig["sub_branch"],
                "order_id": len(orders) + 1,
            })

    for dt in all_dates:
        exit_ev = None
        if pos is not None and dt > pos["entry_date"]:
            pos["hold_days"] += 1
            exit_ev = _evaluate_exit_event(pos, dt, exit_mode, open_days, day_idx, daily, plim, mins)

        sig = _select_branch_signal(log_by_date.get(dt), branch_key)
        same_day_sold = False

        if sig is not None:
            obi = sig["order_bar_idx"]
            t_bars = mins.get(sig["target_sid"], {}).get(dt) if sig["target_sid"] else None
            if t_bars and len(t_bars) > obi:
                buy_bar_lbl = t_bars[obi][0]
                buy_exec_min = bar_open_minute(buy_bar_lbl)
            else:
                buy_exec_min = infer_order_open_minute(obi)
                buy_bar_lbl = format_minute(buy_exec_min + 5)

            if pos is None:
                try_buy(dt, sig, buy_exec_min, buy_bar_lbl, same_day_sold=False)
            elif exit_ev is not None and exit_ev["exec_min"] < buy_exec_min:
                # 严格先卖后买：退出先结算释放现金，随后新开仓使用实时可用现金
                execute_sell(dt, exit_ev)
                exit_ev = None
                same_day_sold = True
                try_buy(dt, sig, buy_exec_min, buy_bar_lbl, same_day_sold=same_day_sold)
            else:
                # 买点早于或等于退出时刻，或当日无退出：买点到达时持仓与现金仍锁定，必须拒单
                if exit_ev is None:
                    rej_reason = "REJECT_POSITION_OCCUPIED"
                elif buy_exec_min == exit_ev["exec_min"]:
                    rej_reason = "REJECT_SAME_TIMESTAMP_CONFLICT"
                else:
                    rej_reason = "REJECT_POSITION_OCCUPIED_CASH_LOCKED"
                add_rejection(
                    dt, buy_exec_min, buy_bar_lbl, sig, sig["target_sid"], rej_reason,
                    extra={
                        "blocking_pos_sid": pos["sid"],
                        "blocking_exit_date": dt if exit_ev else None,
                        "blocking_exit_time": exit_ev["bar_label"] if exit_ev else None,
                        "blocking_exit_exec_min": exit_ev["exec_min"] if exit_ev else None,
                        "blocking_exit_reason": exit_ev["reason"] if exit_ev else None,
                    },
                )

        if pos is not None and exit_ev is not None:
            execute_sell(dt, exit_ev)

        # F02：完整市场日历逐日估值（严禁在窗外日期 continue 跳过）
        position_value = 0.0
        mtm_source = "NONE"
        if pos is not None:
            drow = daily.get(pos["sid"], {}).get(dt)
            if drow is not None and drow[3] is not None and drow[3] > 0:
                cpx = drow[3]
                cur_adj = get_adj_factor(adj, pos["sid"], dt)
                pos["last_known_close"] = cpx
                pos["last_known_adj"] = cur_adj
                mtm_source = "DAILY_CLOSE" if drow[4] > 0 else "DAILY_CLOSE_ZERO_VOL"
            else:
                cpx = pos["last_known_close"]
                cur_adj = pos["last_known_adj"]
                mtm_source = "CARRIED_FORWARD_SUSPENDED" if pos["entry_date"] < dt else "ENTRY_FALLBACK"
            position_value = cpx * (cur_adj / pos["entry_adj"]) * pos["shares"]

        equity = cash + position_value
        nav_series.append({
            "date": dt,
            "in_season": 4 <= int(dt[5:7]) <= 8,
            "cash": round(cash, 6),
            "position_value": round(position_value, 6),
            "equity": round(equity, 6),
            "nav": round(equity / initial_capital, 5),
            "in_pos": pos is not None,
            "pos_sid": pos["sid"] if pos is not None else None,
            "pos_shares": pos["shares"] if pos is not None else 0,
            "mtm_source": mtm_source,
        })

    return summarize_simulation_metrics(
        initial_capital=initial_capital,
        cash=cash,
        pos=pos,
        exact_closed_pnl=exact_closed_pnl,
        unfillable_count=unfillable_count,
        orders=orders,
        rejections=rejections,
        cash_ledger=cash_ledger,
        nav_series=nav_series,
        include_details=include_details,
    )
