# -*- coding: utf-8 -*-
"""M01 R2 修复前后逐笔差异归因：核查 29 次资金倒流与 2 笔跨窗退出。"""

from typing import Any


def build_diff_attribution(
    branch_key: str,
    orig_orders: list[dict[str, Any]],
    orig_nav: list[dict[str, Any]],
    fixed_result: dict[str, Any],
) -> dict[str, Any]:
    """将修复后订单、拒单、全日历 NAV 与原代码基线逐笔对账。"""
    fixed_orders = fixed_result["orders"]
    fixed_rejections = fixed_result["rejections"]
    fixed_nav_by_date = {n["date"]: n for n in fixed_result["nav"]}
    orig_nav_by_date = {n["date"]: n for n in orig_nav}

    fixed_order_by_entry = {(o["entry_date"], o["sid"]): o for o in fixed_orders}
    fixed_order_by_date = {o["entry_date"]: o for o in fixed_orders}
    fixed_rej_by_date = {r["trade_date"]: r for r in fixed_rejections}

    reversal_cases = []
    for i in range(1, len(orig_orders)):
        prev_o, next_o = orig_orders[i - 1], orig_orders[i]
        if prev_o["exit_date"] == next_o["entry_date"] and prev_o["exit_time"] > next_o["entry_time"]:
            ed = next_o["entry_date"]
            sid = next_o["sid"]
            if (ed, sid) in fixed_order_by_entry:
                fo = fixed_order_by_entry[(ed, sid)]
                disposition = "STILL_EXECUTED_AFTER_PATH_SHIFT"
                detail = fo
            elif ed in fixed_order_by_date:
                fo = fixed_order_by_date[ed]
                disposition = "REPLACED_OTHER_ORDER"
                detail = fo
            elif ed in fixed_rej_by_date:
                rj = fixed_rej_by_date[ed]
                disposition = rj["reason"]
                detail = rj
            else:
                disposition = "NO_SIGNAL_OR_UNREACHED"
                detail = None

            reversal_cases.append({
                "date": ed,
                "orig_prev_order": {
                    "sid": prev_o["sid"],
                    "entry_date": prev_o["entry_date"],
                    "exit_time": prev_o["exit_time"],
                    "exit_reason": prev_o["exit_reason"],
                },
                "orig_reentered_order": {
                    "sid": sid,
                    "entry_time": next_o["entry_time"],
                    "exit_date": next_o["exit_date"],
                    "net_pnl": next_o["net_pnl"],
                    "net_ret_pct": next_o["net_ret_pct"],
                },
                "fixed_disposition": disposition,
                "fixed_detail": detail,
            })

    offseason_cases = []
    for o in orig_orders:
        if o["exit_date"] not in orig_nav_by_date:
            ed = o["exit_date"]
            fn = fixed_nav_by_date.get(ed)
            fo = fixed_order_by_entry.get((o["entry_date"], o["sid"]))
            if fo is not None:
                status = "SETTLED_ON_EXIT_DAY" if (fn is not None and not fn["in_pos"]) else "OPEN_OR_DEFERRED"
            elif o["entry_date"] in fixed_rej_by_date:
                status = f"ENTRY_REJECTED_BY_F01 ({fixed_rej_by_date[o['entry_date']]['reason']})"
            else:
                status = "NOT_ENTERED_AFTER_PATH_SHIFT"
            offseason_cases.append({
                "entry_date": o["entry_date"],
                "exit_date": ed,
                "sid": o["sid"],
                "orig_net_pnl": o["net_pnl"],
                "orig_had_exit_day_nav": False,
                "fixed_exit_day_has_nav": fn is not None,
                "fixed_exit_day_nav": fn,
                "fixed_matching_order": fo,
                "fixed_status": status,
            })

    orig_keys = {(o["entry_date"], o["sid"]): o for o in orig_orders}
    fixed_keys = {(o["entry_date"], o["sid"]): o for o in fixed_orders}
    removed_orders = [orig_keys[k] for k in sorted(set(orig_keys) - set(fixed_keys))]
    added_orders = [fixed_keys[k] for k in sorted(set(fixed_keys) - set(orig_keys))]
    same_key_diffs = []
    for k in sorted(set(orig_keys) & set(fixed_keys)):
        oo, fo = orig_keys[k], fixed_keys[k]
        if oo["shares"] != fo["shares"] or abs(oo["net_pnl"] - fo["net_pnl"]) > 0.01:
            same_key_diffs.append({
                "entry_date": k[0],
                "sid": k[1],
                "orig_shares": oo["shares"],
                "fixed_shares": fo["shares"],
                "orig_net_pnl": oo["net_pnl"],
                "fixed_net_pnl": fo["net_pnl"],
            })

    disp_counts = {}
    for rc in reversal_cases:
        d = rc["fixed_disposition"]
        disp_counts[d] = disp_counts.get(d, 0) + 1

    return {
        "branch": branch_key,
        "orig_orders_count": len(orig_orders),
        "fixed_orders_count": len(fixed_orders),
        "orig_nav_days": len(orig_nav),
        "fixed_nav_days": len(fixed_result["nav"]),
        "reversals_audited": len(reversal_cases),
        "reversal_disposition_counts": disp_counts,
        "reversal_cases": reversal_cases,
        "offseason_exit_nav_audited": len(offseason_cases),
        "offseason_cases": offseason_cases,
        "removed_from_original_count": len(removed_orders),
        "removed_from_original": removed_orders,
        "added_vs_original_count": len(added_orders),
        "added_vs_original": added_orders,
        "same_entry_shares_or_pnl_changed_count": len(same_key_diffs),
        "same_entry_shares_or_pnl_changed": same_key_diffs,
    }
