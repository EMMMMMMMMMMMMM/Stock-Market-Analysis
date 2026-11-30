"""计划03 阶段与退出对照核心引擎：共同基线 B、候选 R/T、动态死叉退出 E1 与三场景前缀不变性。"""

from __future__ import annotations

import copy
import random
from typing import Any

from seasonal_research.s3_execution_v2 import (
    _lookup_susp_reason,
    _make_unverifiable_exit_v2,
    _pit_group_at,
    _prepare_entry_v2,
    _settle_exit_v2,
    execute_signal_v2,
)
from seasonal_research.s7_power_quota_engine import summarize_power_cell
from seasonal_research.s8_joint_features import build_joint_features, macd
from seasonal_research.s9_stage_attribution import compute_trade_mfe_mae
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

CANDIDATE_KEYS = ("B_MACD_SEASON", "R_REPAIR", "T_CONTINUATION")
EXIT_MODES = ("E0", "E1")


def classify_macd_candidates_at_bar(
    st_hfq: dict[str, Any],
    idx: int,
    feat_row: dict[str, Any],
) -> dict[str, bool]:
    """严格基于截至 idx 日收盘信息判定是否命中基线 B、候选 R（修复）或候选 T（延续）。"""
    is_b = bool(feat_row.get("member") and feat_row.get("season") and feat_row.get("MACD"))
    if not is_b or idx < 19:
        return {"B_MACD_SEASON": False, "R_REPAIR": False, "T_CONTINUATION": False}
    cs = st_hfq["close"]
    c = float(cs[idx])
    ma20 = sum(cs[idx - 19 : idx + 1]) / 20.0
    is_r = c <= ma20
    is_t = (ma20 < c < ma20 * 1.10) and (feat_row.get("week_up") is True)
    return {
        "B_MACD_SEASON": True,
        "R_REPAIR": bool(is_r),
        "T_CONTINUATION": bool(is_t),
    }


def execute_signal_e1(
    stem: str,
    signal_date: str,
    universe: dict[str, Any],
    macd_series: list[tuple[float, float]] | None = None,
    max_horizon: int = 15,
    notional_budget: float = 30000.0,
    slippage_bps: float = 10.0,
    cost_mult: float = 1.0,
    exclude_st: bool = True,
    cutoff_date: str = "2026-11-26",
) -> dict[str, Any]:
    """执行 E1：入场后首次日线 DIF 下穿 DEA 收盘确认→次交易日开盘卖出；否则最迟第15交易日收盘退出。"""
    ok, ctx = _prepare_entry_v2(
        stem, signal_date, universe, notional_budget=notional_budget,
        slippage_bps=slippage_bps, cost_mult=cost_mult, exclude_st=exclude_st, cutoff_date=cutoff_date,
    )
    if not ok:
        return ctx

    cal, eff_len = ctx["cal"], ctx["eff_len"]
    entry_i = ctx["entry_i"]
    raw_bars, pl_map = ctx["raw_bars"], ctx["pl_map"]
    delist_d, susp_list = ctx["delist_d"], ctx["susp_list"]

    st_hfq = universe["stocks_hfq"][stem]
    ms = macd_series if macd_series is not None else macd(st_hfq["close"])
    max_exit_i = entry_i + max_horizon - 1  # 第15交易日索引（入场日为第1交易日）

    death_cross_i: int | None = None
    death_cross_date: str | None = None
    # 检查入场日（第1日）至第14日收盘是否首次出现 DIF 严格下穿 DEA
    scan_end = min(max_exit_i - 1, eff_len - 1)
    for k in range(entry_i, scan_end + 1):
        d = cal[k]
        si = st_hfq["date_to_idx"].get(d)
        if si is not None and si >= 1:
            dif, dea = ms[si]
            pdif, pdea = ms[si - 1]
            if dif < dea and pdif >= pdea:
                death_cross_i = k
                death_cross_date = d
                break

    if death_cross_i is not None:
        sched_exit_i = death_cross_i + 1
        sched_exit_phase = "OPEN"
        exit_trigger_reason = "DEATH_CROSS_NEXT_OPEN"
    else:
        sched_exit_i = max_exit_i
        sched_exit_phase = "CLOSE"
        exit_trigger_reason = "MAX_HOLD_15D_CLOSE"

    act_exit_i = sched_exit_i
    delay_reasons: list[str] = []
    if sched_exit_i < eff_len:
        while act_exit_i < eff_len:
            d = cal[act_exit_i]
            if delist_d and d >= delist_d and d not in raw_bars:
                act_exit_i = eff_len
                delay_reasons.append(f"{d}:DELISTED_FROZEN")
                break
            if d not in raw_bars:
                delay_reasons.append(f"{d}:{_lookup_susp_reason(susp_list, d)}")
                act_exit_i += 1
                continue
            pl_d = pl_map.get(d)
            if pl_d is None:
                res = _make_unverifiable_exit_v2(ctx, sched_exit_i, d, max_horizon, delay_reasons, "missing_price_limit_record")
                res.update({"exit_phase": sched_exit_phase, "exit_trigger_reason": exit_trigger_reason, "death_cross_date": death_cross_date})
                return res
            ld = pl_d.get("limit_down")
            no_lim = bool(pl_d.get("no_limit", False))
            if ld is None and not no_lim:
                res = _make_unverifiable_exit_v2(ctx, sched_exit_i, d, max_horizon, delay_reasons, "unknown_limit_down")
                res.update({"exit_phase": sched_exit_phase, "exit_trigger_reason": exit_trigger_reason, "death_cross_date": death_cross_date})
                return res
            bar_d = raw_bars[d]
            if sched_exit_phase == "OPEN":
                if ld is not None and not no_lim and float(bar_d["open"]) <= float(ld) + 1e-6:
                    delay_reasons.append(f"{d}:LIMIT_DOWN_OPEN")
                    act_exit_i += 1
                    continue
            else:
                if ld is not None and not no_lim and float(bar_d["close"]) <= float(ld) + 1e-6:
                    delay_reasons.append(f"{d}:LIMIT_DOWN_CLOSE")
                    act_exit_i += 1
                    continue
            break

    res = _settle_exit_v2(
        ctx, act_exit_i, sched_exit_i, max_horizon, delay_reasons,
        universe, cost_mult=cost_mult, cutoff_date=cutoff_date, exit_phase=sched_exit_phase,
    )
    res.update({
        "exit_phase": sched_exit_phase,
        "exit_trigger_reason": exit_trigger_reason,
        "death_cross_date": death_cross_date,
    })
    return res


def _attach_trade_mfe_mae(st_hfq: dict[str, Any], trade: dict[str, Any]) -> None:
    """按交易实际退出阶段为已成交记录补充持仓期毛 MFE/MAE。"""
    if trade.get("status") in ("FILLED", "FILLED_DELAYED_EXIT"):
        mfe, mae = compute_trade_mfe_mae(
            st_hfq, trade.get("entry_date"), trade.get("actual_exit_date"),
            exit_phase=trade.get("exit_phase", "CLOSE"),
        )
        trade["mfe_gross_pct"], trade["mae_gross_pct"] = mfe, mae


def collect_phase_exit_events(
    universe: dict[str, Any],
    features: dict[str, list[dict[str, Any]]],
    cutoff_date: str = "2026-11-26",
    start_date: str = "2010-01-01",
) -> dict[str, Any]:
    """生成季节内全部三类金叉事件（供阶段归因）及 B/R/T × E0/E1 正常与2x成本成交记录。"""
    stocks = universe["stocks_hfq"]
    all_season_events: list[dict[str, Any]] = []
    macd_season_pairs: list[dict[str, Any]] = []
    buckets: dict[str, list[dict[str, Any]]] = {f"{c}|{e}": [] for c in CANDIDATE_KEYS for e in EXIT_MODES}
    stress_buckets: dict[str, list[dict[str, Any]]] = {k: [] for k in buckets}

    for stem in sorted(features):
        st = stocks[stem]
        ms = macd(st["close"])
        for idx, f in enumerate(features[stem]):
            d = f["date"]
            if not f.get("member") or not f.get("season") or not (start_date <= d <= cutoff_date):
                continue
            hits = [t for t in ("MACD", "MA5_20", "KDJ") if f.get(t)]
            if not hits:
                continue

            tr_e0 = execute_signal_v2(stem, d, 10, universe, cost_mult=1.0, cutoff_date=cutoff_date)
            for t in hits:
                uid = f"{stem}|{d}|{t}"
                meta = {"trade_uid": uid, "year": int(d[:4]), "season_year": int(d[:4]), "trigger": t, "features": f}
                ev = {**tr_e0, **meta}
                _attach_trade_mfe_mae(st, ev)
                all_season_events.append(ev)

            if f.get("MACD"):
                cand_flags = classify_macd_candidates_at_bar(st, idx, f)
                tr_e0_s = execute_signal_v2(stem, d, 10, universe, cost_mult=2.0, cutoff_date=cutoff_date)
                tr_e1 = execute_signal_e1(stem, d, universe, macd_series=ms, max_horizon=15, cost_mult=1.0, cutoff_date=cutoff_date)
                tr_e1_s = execute_signal_e1(stem, d, universe, macd_series=ms, max_horizon=15, cost_mult=2.0, cutoff_date=cutoff_date)
                _attach_trade_mfe_mae(st, tr_e1)
                uid = f"{stem}|{d}|MACD"
                meta_m = {
                    "trade_uid": uid, "year": int(d[:4]), "season_year": int(d[:4]),
                    "trigger": "MACD", "features": f, "candidates": cand_flags,
                }
                ev0 = {**tr_e0, **meta_m}
                _attach_trade_mfe_mae(st, ev0)
                ev1 = {**tr_e1, **meta_m}
                ev0_s = {**tr_e0_s, **meta_m}
                ev1_s = {**tr_e1_s, **meta_m}
                macd_season_pairs.append({"uid": uid, "candidates": cand_flags, "e0": ev0, "e1": ev1})
                for ck in CANDIDATE_KEYS:
                    if cand_flags[ck]:
                        buckets[f"{ck}|E0"].append(ev0)
                        buckets[f"{ck}|E1"].append(ev1)
                        stress_buckets[f"{ck}|E0"].append(ev0_s)
                        stress_buckets[f"{ck}|E1"].append(ev1_s)

    return {
        "all_season_events": all_season_events,
        "macd_season_pairs": macd_season_pairs,
        "buckets": buckets,
        "stress_buckets": stress_buckets,
    }


def collect_nonseason_macd_controls(
    universe: dict[str, Any],
    features: dict[str, list[dict[str, Any]]],
    cutoff_date: str = "2026-11-26",
    start_date: str = "2010-01-01",
) -> list[dict[str, Any]]:
    """收集季节外同股 MACD 金叉在 E0/E1 下的对照成交，供同股同年同状态配对。"""
    stocks = universe["stocks_hfq"]
    controls: list[dict[str, Any]] = []
    for stem in sorted(features):
        st = stocks[stem]
        ms = macd(st["close"])
        for idx, f in enumerate(features[stem]):
            d = f["date"]
            if not f.get("member") or f.get("season") or not f.get("MACD") or not (start_date <= d <= cutoff_date):
                continue
            cs = st["close"]
            ma20 = sum(cs[idx - 19 : idx + 1]) / 20.0 if idx >= 19 else None
            c = float(cs[idx])
            is_r = bool(ma20 is not None and c <= ma20)
            is_t = bool(ma20 is not None and ma20 < c < ma20 * 1.10 and f.get("week_up") is True)
            e0 = execute_signal_v2(stem, d, 10, universe, cost_mult=1.0, cutoff_date=cutoff_date)
            e1 = execute_signal_e1(stem, d, universe, macd_series=ms, max_horizon=15, cost_mult=1.0, cutoff_date=cutoff_date)
            controls.append({
                "code": stem, "date": d, "year": int(d[:4]),
                "stage": f["stage"], "week_up": f.get("week_up"),
                "candidates": {"B_MACD_SEASON": True, "R_REPAIR": is_r, "T_CONTINUATION": is_t},
                "e0": e0, "e1": e1,
            })
    return controls


def run_phase_exit_prefix_invariance(
    universe: dict[str, Any],
    sample_stems: list[str],
    cutoff_date: str = "2020-06-30",
    full_end: str = "2026-11-26",
) -> dict[str, Any]:
    """验证三场景下全部特征、B/R/T 信号、E0/E1 退出决策及6个模拟账户逐日净值完全不变。"""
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

    def _snapshot(stocks_hfq, raw_prices, benchmarks, end_cut):
        u_sub = dict(mini_base, stocks_hfq=stocks_hfq, raw_prices=raw_prices, benchmarks=benchmarks)
        feats = build_joint_features(u_sub)
        feat_snap = {
            (s, f["date"]): (
                f["MACD"], f["MA5_20"], f["KDJ"], f["week_up"], f["stage"],
                f["dist_ma20"], f["volume_ratio"], f["rs5"], f.get("breadth"), f.get("breadth_chg5"),
            )
            for s, fs in feats.items()
            for f in fs if f["date"] <= cutoff_date
        }
        collected = collect_phase_exit_events(u_sub, feats, cutoff_date=end_cut)
        trig_snap = {}
        nav_snap = {}
        for ck in CANDIDATE_KEYS:
            for em in EXIT_MODES:
                cell_k = f"{ck}|{em}"
                trds = collected["buckets"][cell_k]
                trig_snap[cell_k] = [
                    (
                        t["code"],
                        t["signal_date"],
                        t.get("entry_date") if (t.get("entry_date") or "9999-99-99") <= cutoff_date else None,
                        t.get("death_cross_date") if (t.get("death_cross_date") or "9999-99-99") <= cutoff_date else None,
                        t.get("actual_exit_date") if (t.get("actual_exit_date") or "9999-99-99") <= cutoff_date else None,
                        (
                            t.get("exit_trigger_reason")
                            if (
                                (t.get("death_cross_date") and t["death_cross_date"] <= cutoff_date)
                                or (t.get("actual_exit_date") and t["actual_exit_date"] <= cutoff_date)
                            )
                            else "PENDING_POST_CUTOFF"
                        ),
                    )
                    for t in trds if t["signal_date"] <= cutoff_date
                ]
                rep = simulate_portfolio_account(
                    trds, universe["open_dates"], initial_capital=300000.0,
                    raw_prices=raw_prices, corp_actions_map=mini_base["ca_map"],
                    cutoff_date=end_cut, include_daily_series=True,
                )
                nav_snap[cell_k] = [
                    (r["date"], r["cash"], r["holdings_count"], r["nav"])
                    for r in rep["daily_nav_series"] if r["date"] <= cutoff_date
                ]
        return feat_snap, trig_snap, nav_snap

    base_hfq = {s: universe["stocks_hfq"][s] for s in sample_stems}
    base_raw = {s: universe["raw_prices"][s] for s in sample_stems}
    base_f, base_t, base_n = _snapshot(base_hfq, base_raw, universe["benchmarks"], full_end)

    # 场景1：未来价格与成交量倍增篡改
    mut_hfq, mut_raw = {}, {}
    for s in sample_stems:
        st = base_hfq[s]
        mut_hfq[s] = {
            "meta": st["meta"], "dates": list(st["dates"]), "date_to_idx": dict(st["date_to_idx"]),
            "open": [v * (2.5 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["open"])],
            "high": [v * (2.5 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["high"])],
            "low": [v * (2.5 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["low"])],
            "close": [v * (0.45 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["close"])],
            "volume": [v * (7.0 if d > cutoff_date else 1.0) for d, v in zip(st["dates"], st["volume"])],
            "amount": list(st["amount"]),
        }
        mut_raw[s] = {
            d: ({**b, "open": b["open"] * 2.5, "close": b["close"] * 0.45, "volume": b["volume"] * 7.0} if d > cutoff_date else b)
            for d, b in base_raw[s].items()
        }
    mut_bm = {
        k: {d: ({"open": b["open"] * 1.9, "close": b["close"] * 1.9} if d > cutoff_date else b) for d, b in bm.items()}
        for k, bm in universe["benchmarks"].items()
    }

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

    # 场景3：截止日硬截断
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

    scenarios = {}
    for sname, sh, sr, bm, ec in (
        ("future_price_vol_mutated", mut_hfq, mut_raw, mut_bm, full_end),
        ("future_bars_deleted", del_hfq, del_raw, universe["benchmarks"], full_end),
        ("hard_truncated_at_cutoff", cut_hfq, cut_raw, cut_bm, cutoff_date),
    ):
        cf, ct, cn = _snapshot(sh, sr, bm, ec)
        f_mis = sum(1 for k, v in base_f.items() if cf.get(k) != v)
        t_mis = sum(1 for k in base_t if ct.get(k) != base_t[k])
        n_mis = sum(1 for k in base_n if cn.get(k) != base_n[k])
        scenarios[sname] = {
            "feature_mismatches": f_mis,
            "trigger_exit_mismatches": t_mis,
            "account_nav_mismatches": n_mis,
            "status": "PASS" if (f_mis == 0 and t_mis == 0 and n_mis == 0) else "FAIL",
        }
    return {
        "cutoff_date": cutoff_date,
        "sample_stocks": sample_stems,
        "checked_feature_days": len(base_f),
        "scenarios": scenarios,
        "status": "PASS" if all(v["status"] == "PASS" for v in scenarios.values()) else "FAIL",
    }
