"""计划03 S3（v2）标准化数据加载器：读取 ds_20261128_v2 全量 541 股与 B01～B06 制度表。"""

from __future__ import annotations

import bisect
import pathlib
from typing import Any

from seasonal_research.s0_protocol_and_data import load_compact_table


def _tbl_dicts(path: pathlib.Path) -> list[dict[str, Any]]:
    """读取紧凑 JSON 表并展开为字典列表。"""
    _, fields, rows = load_compact_table(path)
    return [dict(zip(fields, r)) if isinstance(r, list) else r for r in rows]


def load_v2_universe(std_root: pathlib.Path) -> dict[str, Any]:
    """加载 ds_20261128_v2 标准化全库（541 股原始/后复权日线 + B01～B06 制度表）。"""
    pack_a, pack_b = std_root / "pack_A", std_root / "pack_B"

    cal_rows = _tbl_dicts(pack_a / "calendar.json")
    open_dates = sorted(r["date"] for r in cal_rows if r["is_open"])
    open_set = set(open_dates)
    open_idx = {d: i for i, d in enumerate(open_dates)}

    # 提取 2009~2026 春节/五一/国庆节前最后开市日锚点（沿用 S0 逻辑）
    anchors: dict[str, dict[int, dict[str, Any]]] = {"春节": {}, "劳动节": {}, "国庆节": {}}
    for r in _tbl_dicts(pack_a / "holidays.json"):
        hn, cs, reop, yr = r["holiday_name"], r["closure_start"], r["reopen_date"], int(r["holiday_year"])
        if hn == "元旦" and str(cs).endswith("-12-31"):
            continue
        if hn in anchors:
            pos = bisect.bisect_left(open_dates, cs) - 1
            if 0 <= pos < len(open_dates):
                anchors[hn][yr] = {"last_td": open_dates[pos], "last_td_idx": pos, "closure_start": cs, "reopen_date": reop}

    benchmarks: dict[str, dict[str, dict[str, Any]]] = {}
    for bcode in ("000300", "000905", "000985"):
        benchmarks[bcode] = {
            r["date"]: {
                "open": float(r["open"]), "high": float(r["high"]), "low": float(r["low"]),
                "close": float(r["close"]), "volume": float(r.get("volume") or 0.0), "amount": float(r.get("amount") or 0.0),
            }
            for r in _tbl_dicts(pack_a / f"index_daily/{bcode}.json")
            if r["date"] in open_set
        }

    sec_meta = {f"{r['exchange']}_{r['code']}": r for r in _tbl_dicts(pack_a / "securities.json")}

    factors_by_stock: dict[str, list[tuple[str, float]]] = {}
    for fp in sorted((pack_a / "adjustment_factors").glob("*.json")):
        factors_by_stock[fp.stem] = [(r["date"], float(r["factor"])) for r in _tbl_dicts(fp)]

    raw_prices: dict[str, dict[str, dict[str, Any]]] = {}
    raw_dates_map: dict[str, list[str]] = {}
    hfq_bars_map: dict[str, dict[str, dict[str, Any]]] = {}
    stocks_hfq: dict[str, dict[str, Any]] = {}

    for fp in sorted((pack_a / "raw_daily").glob("*.json")):
        stem = fp.stem
        if stem not in sec_meta:
            continue
        fac_list = factors_by_stock.get(stem, [])
        fac_dates = [x[0] for x in fac_list]
        dates, opens, highs, lows, closes, vols, amts = [], [], [], [], [], [], []
        rb_dict, hb_dict = {}, {}
        for r in _tbl_dicts(fp):
            d = r["date"]
            if d not in open_set:
                continue
            ro, rh, rl, rc = float(r["open"]), float(r["high"]), float(r["low"]), float(r["close"])
            if rc <= 0 or ro <= 0:
                continue
            pos = bisect.bisect_right(fac_dates, d) - 1
            fac = fac_list[pos][1] if pos >= 0 else 1.0
            rb_dict[d] = {"open": ro, "high": rh, "low": rl, "close": rc, "volume": float(r.get("volume") or 0.0), "amount": float(r.get("amount") or 0.0)}
            hb = {"open": ro * fac, "high": rh * fac, "low": rl * fac, "close": rc * fac}
            hb_dict[d] = hb
            dates.append(d)
            opens.append(hb["open"])
            highs.append(hb["high"])
            lows.append(hb["low"])
            closes.append(hb["close"])
            vols.append(float(r.get("volume") or 0.0))
            amts.append(float(r.get("amount") or 0.0))
        if dates:
            raw_prices[stem] = rb_dict
            raw_dates_map[stem] = dates
            hfq_bars_map[stem] = hb_dict
            stocks_hfq[stem] = {
                "meta": sec_meta[stem], "dates": dates, "date_to_idx": {d: i for i, d in enumerate(dates)},
                "open": opens, "high": highs, "low": lows, "close": closes, "volume": vols, "amount": amts,
            }

    ca_map: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for r in _tbl_dicts(pack_b / "corporate_actions.json"):
        stem = f"{r['exchange']}_{r['code']}"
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

    pit_intervals: dict[str, list[tuple[str, str, str | None]]] = {}
    for r in _tbl_dicts(pack_b / "industry_membership.json"):
        stem = f"{r['exchange']}_{r['code']}"
        pit_intervals.setdefault(stem, []).append((r["effective_from"], r.get("effective_to") or "9999-12-31", r.get("group_id")))
    for lst in pit_intervals.values():
        lst.sort(key=lambda x: x[0])

    price_limits: dict[str, dict[str, dict[str, Any]]] = {}
    if (pack_b / "price_limits").exists():
        for fp in (pack_b / "price_limits").glob("*.json"):
            price_limits[fp.stem] = {r["date"]: r for r in _tbl_dicts(fp)}

    susp_lookup: dict[str, list[dict[str, Any]]] = {}
    if (pack_b / "suspension_records.json").exists():
        for r in _tbl_dicts(pack_b / "suspension_records.json"):
            susp_lookup.setdefault(f"{r['exchange']}_{r['code']}", []).append(r)

    trading_rules: list[dict[str, Any]] = []
    if (pack_b / "trading_rules.json").exists():
        trading_rules = _tbl_dicts(pack_b / "trading_rules.json")

    return {
        "open_dates": open_dates, "open_idx": open_idx, "holiday_anchors": anchors,
        "benchmarks": benchmarks, "sec_meta": sec_meta,
        "stocks_hfq": stocks_hfq, "raw_prices": raw_prices, "raw_dates_map": raw_dates_map,
        "hfq_bars_map": hfq_bars_map, "ca_map": ca_map,
        "pit_intervals": pit_intervals, "price_limits": price_limits, "susp_lookup": susp_lookup,
        "trading_rules": trading_rules,
    }
