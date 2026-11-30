"""计划03 批次组合回放辅助模块：B01 除权除息、B06 卖出校验、稳健性切片与三场景前缀不变性。"""

from __future__ import annotations

import copy
import statistics
from collections import defaultdict
from typing import Any

from seasonal_research.s3_execution_v2 import _lookup_susp_reason, calc_fee_b06
from seasonal_research.s4_robustness_v2 import PERIOD_BUCKETS
from seasonal_research.s8_joint_features import build_joint_features
from seasonality_v2.s3_ca_valuation import apply_ca_chain_to_price


def normalize_pay_date(ca: dict[str, Any], ex_date: str) -> str:
    """规范化派息日；缺失或早于除权日时默认除权日到账。"""
    pay_d = str(ca.get("pay_date") or "").strip()
    return pay_d if len(pay_d) == 10 and pay_d >= ex_date else ex_date


def apply_ca_on_position(
    pos: dict[str, Any],
    ca_list: list[dict[str, Any]],
    d: str,
    receivables: list[dict[str, Any]],
) -> tuple[float, float]:
    """处理除权日现金分红与送转股，返回 (当日到账分红现金, 当日新增计提分红)。"""
    cash_add = 0.0
    div_acc = 0.0
    for ca in ca_list:
        if ca.get("ca_type") == "RIGHTS" or ca.get("rights_ratio", 0.0) or ca.get("rights_per_10", 0.0):
            continue
        c10 = float(ca.get("cash_per_10", 0.0) or 0.0)
        b10 = float(ca.get("bonus_per_10", 0.0) or 0.0)
        s10 = float(ca.get("split_per_10", 0.0) or 0.0)
        if c10 > 0:
            amt = pos["shares"] * (c10 / 10.0)
            div_acc += amt
            pos["dividends_accrued"] += amt
            pay_d = normalize_pay_date(ca, d)
            if pay_d <= d:
                cash_add += amt
            else:
                receivables.append({"pay_date": pay_d, "amount": amt, "code": pos["code"], "ex_date": d})
        if b10 > 0 or s10 > 0:
            added = pos["shares"] * ((b10 + s10) / 10.0)
            credit_d = ca.get("shares_credit_date") or ca.get("pay_date")
            if not credit_d or credit_d <= d:
                pos["shares"] += added
            else:
                pos["pending_lots"].append({"ex_date": d, "credit_date": credit_d, "shares": added})
        if c10 > 0 or b10 > 0 or s10 > 0:
            adj_px, ok = apply_ca_chain_to_price(pos["last_known_price"], [ca])
            if ok and adj_px is not None:
                pos["last_known_price"] = adj_px
            else:
                pos["valuation_unknown"] = True
    return cash_add, div_acc


def try_sell_position(
    pos: dict[str, Any],
    d: str,
    phase: str,
    universe: dict[str, Any],
    eff_slip: float,
    cost_mult: float,
) -> tuple[str, dict[str, Any]]:
    """按 OPEN 或 CLOSE 校验 B01～B06 卖出可行性，返回 (状态, 结果字典)。"""
    code = pos["code"]
    raw_bars = universe["raw_prices"].get(code, {})
    pl_map = universe["price_limits"].get(code, {})
    sec = universe["sec_meta"][code]
    delist_d = sec.get("delist_date")
    susp_list = universe["susp_lookup"].get(code, [])

    if delist_d and d >= delist_d and d not in raw_bars:
        return "DELISTED_FROZEN", {"reason": f"{d}:DELISTED_FROZEN"}
    if d not in raw_bars:
        return "DELAY", {"reason": f"{d}:{_lookup_susp_reason(susp_list, d)}"}
    pl_d = pl_map.get(d)
    if pl_d is None:
        return "UNVERIFIABLE", {"reason": f"{d}:missing_price_limit_record"}
    ld = pl_d.get("limit_down")
    no_lim = bool(pl_d.get("no_limit", False))
    if ld is None and not no_lim:
        return "UNVERIFIABLE", {"reason": f"{d}:unknown_limit_down"}

    px_raw = float(raw_bars[d]["open" if phase == "OPEN" else "close"])
    if ld is not None and not no_lim and px_raw <= float(ld) + 1e-6:
        return "DELAY", {"reason": f"{d}:LIMIT_DOWN_{phase}"}

    sell_px = px_raw * (1.0 - eff_slip)
    notional = pos["shares"] * sell_px
    fee = calc_fee_b06(
        notional, "SELL", d, cost_mult=cost_mult,
        exchange=sec.get("exchange", "SSE"), shares=pos["shares"],
        trading_rules=universe.get("trading_rules"),
    )
    if fee is None:
        return "UNVERIFIABLE", {"reason": f"{d}:missing_exit_fee_rule"}
    return "SOLD", {"raw_px": px_raw, "sell_px": sell_px, "notional": notional, "fee": fee, "net_proceeds": notional - fee}


def close_pos_record(
    pos: dict[str, Any],
    d: str,
    phase: str,
    sell_info: dict[str, Any],
    exit_reason: str,
    still_active: list[dict[str, Any]],
) -> dict[str, Any]:
    """生成闭环交易账本记录；若有未到账送转股，拆分为独立在途子仓以保持净值精确勾稽。"""
    net_exit = sell_info["net_proceeds"]
    tot_fees = pos["total_fees"] + sell_info["fee"]
    realized_proceeds = net_exit + pos["dividends_accrued"]
    net_pnl = realized_proceeds - pos["cost_basis"]
    rec = {
        "trade_uid": pos["trade_uid"],
        "code": pos["code"],
        "signal_date": pos["signal_date"],
        "entry_date": pos["entry_date"],
        "actual_exit_date": d,
        "exit_phase": phase,
        "exit_reason": exit_reason,
        "year": int(pos["signal_date"][:4]),
        "batch_size_d1": pos["batch_size_d1"],
        "batch_obs_d3": pos.get("batch_obs_d3"),
        "added_phase2": pos["added"],
        "pilot_cost": round(pos["pilot_cost"], 4),
        "add_cost": round(pos["add_cost"], 4),
        "total_cost": round(pos["cost_basis"], 4),
        "total_fee": round(tot_fees, 4),
        "cash_dividends": round(pos["dividends_accrued"], 4),
        "net_proceeds": round(realized_proceeds, 4),
        "net_pnl": round(net_pnl, 4),
        "net_return_pct": round(100.0 * net_pnl / pos["cost_basis"], 4) if pos["cost_basis"] > 0 else 0.0,
        "delay_reasons": list(pos["exit_delay_reasons"]),
    }
    for lot in pos["pending_lots"]:
        still_active.append({
            "is_receivable_lot": True,
            "code": pos["code"],
            "entry_date": d,
            "credit_date": lot["credit_date"],
            "shares": float(lot["shares"]),
            "cost_basis": 0.0,
            "dividends_accrued": 0.0,
            "last_known_price": pos["last_known_price"],
            "last_known_date": pos["last_known_date"],
            "valuation_unknown": pos["valuation_unknown"],
            "parent_trade_rec": rec,
            "pending_lots": [],
            "d4_action": "RECEIVABLE",
        })
    return rec


def summarize_compact_account(res: dict[str, Any]) -> dict[str, Any]:
    """提取账户回放核心摘要（移除明细列表），并计算子期与前十大集中度指标。"""
    compact = {k: v for k, v in res.items() if k not in ("closed_trades", "rejected_events", "rebal_events", "daily_series")}
    trades = res["closed_trades"]
    subperiods = {}
    for sk, (y0, y1) in PERIOD_BUCKETS.items():
        sub = [t for t in trades if y0 <= t["year"] <= y1]
        pnls = [t["net_pnl"] for t in sub]
        rets = [t["net_return_pct"] for t in sub]
        subperiods[sk] = {
            "closed_trades": len(sub),
            "win_rate_pct": round(100.0 * sum(1 for p in pnls if p > 0) / len(pnls), 2) if pnls else None,
            "net_pnl": round(sum(pnls), 2),
            "mean_ret_pct": round(statistics.mean(rets), 4) if rets else None,
        }
    pnl_by_stock: dict[str, float] = defaultdict(float)
    pnl_by_year: dict[int, float] = defaultdict(float)
    for t in trades:
        pnl_by_stock[t["code"]] += float(t["net_pnl"])
        pnl_by_year[int(t["year"])] += float(t["net_pnl"])
    top_stocks = sorted(pnl_by_stock.items(), key=lambda kv: (-kv[1], kv[0]))
    top_years = sorted(pnl_by_year.items(), key=lambda kv: (-kv[1], kv[0]))
    compact["subperiods"] = subperiods
    compact["top_stocks"] = [{"code": k, "net_pnl": round(v, 2)} for k, v in top_stocks[:5]]
    compact["top_years"] = [{"year": k, "net_pnl": round(v, 2)} for k, v in top_years[:5]]
    return compact


def extract_triggers_by_sig(
    features: dict[str, list[dict[str, Any]]],
    start_date: str = "2010-01-01",
    cutoff_date: str = "2026-11-26",
) -> dict[str, list[str]]:
    """从纯因果特征字典提取季节内每日 MACD 金叉股票清单。"""
    by_sig: dict[str, list[str]] = defaultdict(list)
    for stem in sorted(features):
        for f in features[stem]:
            d = f["date"]
            if f.get("member") and f.get("season") and f.get("MACD") and start_date <= d <= cutoff_date:
                by_sig[d].append(stem)
    return dict(by_sig)


def run_batch_prefix_invariance(
    universe: dict[str, Any],
    sw801160: dict[str, dict[str, Any]],
    sample_stems: list[str],
    simulate_fn: Any,
    cutoff_date: str = "2020-06-30",
    full_end: str = "2026-11-26",
) -> dict[str, Any]:
    """验证未来改价、未来删行与硬截断三场景下，D3 排序决策与 A/B/C/D 逐日净值完全一致。"""
    mini_base = {
        "open_dates": universe["open_dates"],
        "open_idx": universe["open_idx"],
        "holiday_anchors": universe.get("holiday_anchors", {}),
        "sec_meta": {s: universe["sec_meta"][s] for s in sample_stems},
        "pit_intervals": {s: universe["pit_intervals"].get(s, []) for s in sample_stems},
        "ca_map": {s: universe["ca_map"].get(s, {}) for s in sample_stems},
        "price_limits": {s: universe["price_limits"].get(s, {}) for s in sample_stems},
        "susp_lookup": {s: universe["susp_lookup"].get(s, []) for s in sample_stems},
        "trading_rules": universe.get("trading_rules"),
    }

    def _snap(sh, sr, bm, sw, end_cut):
        u_sub = dict(mini_base, stocks_hfq=sh, raw_prices=sr, benchmarks=bm)
        feats = build_joint_features(u_sub)
        trig_map = extract_triggers_by_sig(feats, cutoff_date=end_cut)
        navs = {}
        rebal_snap = {}
        for m in ("A_BATCH_EW", "B_RANDOM_CONC", "C_RANK_CONC", "D_ELIM_NO_ADD"):
            res = simulate_fn(m, u_sub, trig_map, sw, seed=42, cutoff_date=end_cut, include_daily_series=True)
            navs[m] = [(r["date"], r["cash"], r["holdings"], r["nav"]) for r in res["daily_series"] if r["date"] <= cutoff_date]
            rebal_snap[m] = [e for e in res["rebal_events"] if e["date"] <= cutoff_date]
        return trig_map, navs, rebal_snap

    base_hfq = {s: universe["stocks_hfq"][s] for s in sample_stems}
    base_raw = {s: universe["raw_prices"][s] for s in sample_stems}
    b_tr, b_nav, b_reb = _snap(base_hfq, base_raw, universe["benchmarks"], sw801160, full_end)
    b_tr_pre = {k: v for k, v in b_tr.items() if k <= cutoff_date}

    # 场景1：未来行情价格与成交量倍增篡改
    mut_hfq, mut_raw = {}, {}
    for s in sample_stems:
        st = base_hfq[s]
        mut_hfq[s] = {
            "meta": st["meta"], "dates": list(st["dates"]), "date_to_idx": dict(st["date_to_idx"]),
            "open": [v * (2.2 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["open"])],
            "high": [v * (2.2 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["high"])],
            "low": [v * (0.6 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["low"])],
            "close": [v * (0.6 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["close"])],
            "volume": [v * (5.0 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["volume"])],
            "amount": list(st["amount"]),
        }
        mut_raw[s] = {
            d: ({**b, "open": b["open"] * 2.2, "close": b["close"] * 0.6, "volume": b["volume"] * 5.0} if d > cutoff_date else b)
            for d, b in base_raw[s].items()
        }
    mut_bm = {k: {d: ({"open": b["open"] * 1.8, "close": b["close"] * 1.8} if d > cutoff_date else b) for d, b in bm.items()} for k, bm in universe["benchmarks"].items()}
    mut_sw = {d: ({**b, "open": b["open"] * 1.8, "close": b["close"] * 1.8} if d > cutoff_date else b) for d, b in sw801160.items()}

    # 场景2：未来行情删半
    del_hfq, del_raw = {}, {}
    for s in sample_stems:
        st = base_hfq[s]
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date or i % 2 == 0]
        del_hfq[s] = {
            "meta": st["meta"], "dates": [st["dates"][i] for i in keep],
            "date_to_idx": {st["dates"][i]: j for j, i in enumerate(keep)},
            "open": [st["open"][i] for i in keep], "high": [st["high"][i] for i in keep],
            "low": [st["low"][i] for i in keep], "close": [st["close"][i] for i in keep],
            "volume": [st["volume"][i] for i in keep], "amount": [st["amount"][i] for i in keep],
        }
        del_raw[s] = {d: b for i, (d, b) in enumerate(sorted(base_raw[s].items())) if d <= cutoff_date or i % 2 == 0}

    # 场景3：硬截断至 cutoff_date
    cut_hfq = {}
    for s in sample_stems:
        st = base_hfq[s]
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff_date]
        cut_hfq[s] = {
            "meta": st["meta"], "dates": [st["dates"][i] for i in keep],
            "date_to_idx": {st["dates"][i]: j for j, i in enumerate(keep)},
            "open": [st["open"][i] for i in keep], "high": [st["high"][i] for i in keep],
            "low": [st["low"][i] for i in keep], "close": [st["close"][i] for i in keep],
            "volume": [st["volume"][i] for i in keep], "amount": [st["amount"][i] for i in keep],
        }
    cut_raw = {s: {d: b for d, b in base_raw[s].items() if d <= cutoff_date} for s in sample_stems}
    cut_bm = {k: {d: b for d, b in bm.items() if d <= cutoff_date} for k, bm in universe["benchmarks"].items()}
    cut_sw = {d: b for d, b in sw801160.items() if d <= cutoff_date}

    scenarios = {}
    for name, sh, sr, bm, sw, ec in (
        ("future_price_vol_mutated", mut_hfq, mut_raw, mut_bm, mut_sw, full_end),
        ("future_bars_deleted", del_hfq, del_raw, universe["benchmarks"], sw801160, full_end),
        ("hard_truncated_at_cutoff", cut_hfq, cut_raw, cut_bm, cut_sw, cutoff_date),
    ):
        tr_c, nav_c, reb_c = _snap(sh, sr, bm, sw, ec)
        tr_c_pre = {k: v for k, v in tr_c.items() if k <= cutoff_date}
        tr_mis = int(tr_c_pre != b_tr_pre)
        nav_mis = sum(1 for m in b_nav if nav_c[m] != b_nav[m])
        reb_mis = sum(1 for m in b_reb if reb_c[m] != b_reb[m])
        scenarios[name] = {
            "trigger_mismatch": tr_mis,
            "nav_mode_mismatch": nav_mis,
            "rebalance_mode_mismatch": reb_mis,
            "status": "PASS" if (tr_mis == 0 and nav_mis == 0 and reb_mis == 0) else "FAIL",
        }
    return {
        "cutoff_date": cutoff_date,
        "sample_stocks": sample_stems,
        "scenarios": scenarios,
        "status": "PASS" if all(v["status"] == "PASS" for v in scenarios.values()) else "FAIL",
    }
