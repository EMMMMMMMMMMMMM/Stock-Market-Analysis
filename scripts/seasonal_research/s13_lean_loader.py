"""S13 低内存精简数据加载器：仅加载 E/C/R/T 核心行业证券，跳过扩展股与重复副本。"""

from __future__ import annotations

import bisect
import gc
import pathlib
from typing import Any

from seasonal_research.s0_protocol_and_data import load_compact_table


def _tbl_dicts_lean(path: pathlib.Path) -> list[dict[str, Any]]:
    _, fields, rows = load_compact_table(path)
    return [dict(zip(fields, r)) if isinstance(r, list) else r for r in rows]


def load_lean_universe(
    std_root: pathlib.Path,
    target_groups: tuple[str, ...] = ("E", "C", "R", "T"),
) -> dict[str, Any]:
    """低内存精准加载器：仅加载 E/C/R/T 核心行业证券，跳过 193 只扩展股与 stocks_hfq 副本。"""
    pack_a, pack_b = std_root / "pack_A", std_root / "pack_B"
    target_set = set(target_groups)

    cal_rows = _tbl_dicts_lean(pack_a / "calendar.json")
    open_dates = sorted(r["date"] for r in cal_rows if r["is_open"])
    open_set = set(open_dates)
    open_idx = {d: i for i, d in enumerate(open_dates)}

    anchors: dict[str, dict[int, dict[str, Any]]] = {"春节": {}, "劳动节": {}, "国庆节": {}}
    for r in _tbl_dicts_lean(pack_a / "holidays.json"):
        hn, cs, reop, yr = r["holiday_name"], r["closure_start"], r["reopen_date"], int(r["holiday_year"])
        if hn == "元旦" and str(cs).endswith("-12-31"):
            continue
        if hn in anchors:
            pos = bisect.bisect_left(open_dates, cs) - 1
            if 0 <= pos < len(open_dates):
                anchors[hn][yr] = {
                    "last_td": open_dates[pos],
                    "last_td_idx": pos,
                    "closure_start": cs,
                    "reopen_date": reop,
                }

    benchmarks: dict[str, dict[str, dict[str, Any]]] = {}
    for bcode in ("000300", "000905", "000985"):
        benchmarks[bcode] = {
            r["date"]: {
                "open": float(r["open"]),
                "close": float(r["close"]),
                "amount": float(r.get("amount") or 0.0),
            }
            for r in _tbl_dicts_lean(pack_a / f"index_daily/{bcode}.json")
            if r["date"] in open_set
        }

    pit_intervals: dict[str, list[tuple[str, str, str | None]]] = {}
    needed_stems: set[str] = set()
    for r in _tbl_dicts_lean(pack_b / "industry_membership.json"):
        stem = f"{r['exchange']}_{r['code']}"
        gid = r.get("group_id")
        pit_intervals.setdefault(stem, []).append(
            (r["effective_from"], r.get("effective_to") or "9999-12-31", gid)
        )
        if gid in target_set:
            needed_stems.add(stem)
    for lst in pit_intervals.values():
        lst.sort(key=lambda x: x[0])

    sec_meta = {
        f"{r['exchange']}_{r['code']}": r
        for r in _tbl_dicts_lean(pack_a / "securities.json")
        if f"{r['exchange']}_{r['code']}" in needed_stems or r.get("group_id") in target_set
    }
    needed_stems |= set(sec_meta.keys())

    factors_by_stock: dict[str, list[tuple[str, float]]] = {}
    for fp in sorted((pack_a / "adjustment_factors").glob("*.json")):
        if fp.stem in needed_stems:
            factors_by_stock[fp.stem] = [(r["date"], float(r["factor"])) for r in _tbl_dicts_lean(fp)]

    raw_prices: dict[str, dict[str, dict[str, Any]]] = {}
    hfq_bars_map: dict[str, dict[str, dict[str, Any]]] = {}
    for fp in sorted((pack_a / "raw_daily").glob("*.json")):
        stem = fp.stem
        if stem not in needed_stems:
            continue
        fac_list = factors_by_stock.get(stem, [])
        fac_dates = [x[0] for x in fac_list]
        rb_dict, hb_dict = {}, {}
        for r in _tbl_dicts_lean(fp):
            d = r["date"]
            if d not in open_set:
                continue
            ro, rh, rl, rc = float(r["open"]), float(r["high"]), float(r["low"]), float(r["close"])
            if rc <= 0 or ro <= 0:
                continue
            pos = bisect.bisect_right(fac_dates, d) - 1
            fac = fac_list[pos][1] if pos >= 0 else 1.0
            rb_dict[d] = {
                "open": ro, "high": rh, "low": rl, "close": rc,
                "amount": float(r.get("amount") or 0.0),
            }
            hb_dict[d] = {"open": ro * fac, "close": rc * fac}
        if rb_dict:
            raw_prices[stem] = rb_dict
            hfq_bars_map[stem] = hb_dict
    del factors_by_stock

    ca_map: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for r in _tbl_dicts_lean(pack_b / "corporate_actions.json"):
        stem = f"{r['exchange']}_{r['code']}"
        if stem not in needed_stems:
            continue
        ex_d = r.get("ex_date")
        if not ex_d:
            continue
        if "实施" not in str(r.get("status") or "") and r.get("action_type") != "配股":
            continue
        c10 = float(r.get("cash_per_10_original") if r.get("cash_per_10_original") is not None else float(r.get("cash_per_share") or 0.0) * 10.0)
        b10 = float(r.get("bonus_per_10_original") if r.get("bonus_per_10_original") is not None else float(r.get("bonus_ratio") or 0.0) * 10.0)
        s10 = float(r.get("it_per_10_original") if r.get("it_per_10_original") is not None else float(r.get("split_ratio") or 0.0) * 10.0)
        ca_map.setdefault(stem, {}).setdefault(ex_d, []).append({
            "ex_date": ex_d, "pay_date": r.get("pay_date"), "shares_credit_date": r.get("shares_credit_date"),
            "cash_per_10": c10, "bonus_per_10": b10, "split_per_10": s10,
            "rights_ratio": float(r.get("rights_ratio") or 0.0), "rights_price": float(r.get("rights_price") or 0.0),
        })

    price_limits: dict[str, dict[str, dict[str, Any]]] = {}
    if (pack_b / "price_limits").exists():
        for fp in (pack_b / "price_limits").glob("*.json"):
            if fp.stem not in needed_stems:
                continue
            price_limits[fp.stem] = {
                r["date"]: {
                    "is_st": r.get("is_st"), "no_limit": r.get("no_limit"),
                    "limit_up": r.get("limit_up"), "limit_down": r.get("limit_down"),
                }
                for r in _tbl_dicts_lean(fp)
            }

    susp_lookup: dict[str, list[dict[str, Any]]] = {}
    if (pack_b / "suspension_records.json").exists():
        for r in _tbl_dicts_lean(pack_b / "suspension_records.json"):
            stem = f"{r['exchange']}_{r['code']}"
            if stem in needed_stems:
                susp_lookup.setdefault(stem, []).append(r)

    trading_rules = _tbl_dicts_lean(pack_b / "trading_rules.json") if (pack_b / "trading_rules.json").exists() else []
    gc.collect()
    return {
        "open_dates": open_dates, "open_idx": open_idx, "holiday_anchors": anchors,
        "benchmarks": benchmarks, "sec_meta": sec_meta,
        "raw_prices": raw_prices, "hfq_bars_map": hfq_bars_map, "ca_map": ca_map,
        "pit_intervals": pit_intervals, "price_limits": price_limits, "susp_lookup": susp_lookup,
        "trading_rules": trading_rules,
    }
