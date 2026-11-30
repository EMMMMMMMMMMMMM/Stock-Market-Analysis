"""A 基础包主控脚本（调用 A01～A03 构建器并采集 A04 指数与 A05 个股未复权日线）。"""

from __future__ import annotations

import pathlib
import sys
import time
from typing import Any

import akshare as ak
import baostock as bs
import requests

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.seasonal_backfill.common import (  # noqa: E402
    V1_STD,
    V2_DATASET_ID,
    V2_RAW,
    V8_PRICES,
    iter_table_dicts,
    now_cn_iso,
    read_json,
    retry_call,
    write_compact_table,
    write_json,
)
from scripts.seasonal_backfill.pack_a_builders import (  # noqa: E402
    HEADERS,
    build_a01_calendar,
    build_a02_holidays,
    build_a03_securities,
)
from scripts.seasonal_backfill.sw_mapping import SW_L1_INDICES, fetch_or_load_sw_tables  # noqa: E402


def build_a04_indices(pack_a: pathlib.Path, open_dates: set[str]) -> None:
    """补齐 A04 指数日线：中证官网补全 000300/000905/000985 2025~2026 成交额 + 补齐 31 个申万一级行业指数。"""
    idx_dir = pack_a / "normalized/index_daily"
    raw_cs_dir = pack_a / "raw/csindex"
    raw_sw_dir = pack_a / "raw/sw_index"
    idx_dir.mkdir(parents=True, exist_ok=True)
    raw_cs_dir.mkdir(parents=True, exist_ok=True)
    raw_sw_dir.mkdir(parents=True, exist_ok=True)

    bench_fields = [
        "provider", "index_code", "date", "index_name", "open", "high", "low",
        "close", "volume", "amount", "index_type", "classification_version", "source_id",
    ]
    for code, iname in [("000300", "沪深300"), ("000905", "中证500"), ("000985", "中证全指")]:
        v1_tbl = read_json(V1_STD / f"pack_A/index_daily/{code}.json")
        old_rows = [r for r in iter_table_dicts(v1_tbl) if r["date"] <= "2024-12-31"]
        cs_cache = raw_cs_dir / f"{code}_2024_2026.json"
        if cs_cache.exists():
            cs_data = read_json(cs_cache)
        else:
            cs_data = retry_call(
                lambda c=code: requests.get(
                    "https://www.csindex.com.cn/csindex-home/perf/index-perf",
                    params={"indexCode": c, "startDate": "20241201", "endDate": "20261126"},
                    headers=HEADERS,
                    timeout=15,
                ).json(),
                label=f"csindex_{code}",
            )
            write_json(cs_cache, cs_data)

        by_date = {r["date"]: r for r in old_rows}
        for it in cs_data.get("data") or []:
            td = str(it.get("tradeDate") or "")
            if len(td) != 8:
                continue
            d_iso = f"{td[:4]}-{td[4:6]}-{td[6:8]}"
            if d_iso <= "2024-12-31" or d_iso not in open_dates:
                continue
            tv, vol = it.get("tradingValue"), it.get("tradingVol")
            c = float(it.get("close"))
            o = float(it.get("open") or c)
            h = max(float(it.get("high") or c), o, c)
            l = min(float(it.get("low") or c), o, c)
            by_date[d_iso] = {
                "provider": "中证指数有限公司", "index_code": code, "date": d_iso, "index_name": iname,
                "open": o, "high": h, "low": l, "close": c,
                "volume": float(vol) if vol is not None else None,
                "amount": round(float(tv) * 1e8, 2) if tv is not None else None,
                "index_type": "price_index", "classification_version": None, "source_id": "S_CSINDEX",
            }
        merged = [by_date[d] for d in sorted(by_date)]
        meta = {
            "schema_version": "seasonal_data_collection_v2", "dataset": "index_daily",
            "provider": "中证指数有限公司", "index_code": code, "index_name": iname, "index_type": "price_index",
            "source_ids": ["S_CSINDEX"], "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai",
            "units": {"open": "point", "high": "point", "low": "point", "close": "point", "volume": "share", "amount": "CNY"},
            "actual_start": merged[0]["date"], "actual_end": merged[-1]["date"], "status": "COMPLETE",
            "note": "全段均源自中证指数官网（含 2025~2026 成交额 亿元×1e8）。",
        }
        write_compact_table(idx_dir / f"{code}.json", meta, bench_fields, merged)

    sw_dir = idx_dir / "sw_l1"
    sw_dir.mkdir(parents=True, exist_ok=True)
    for sw_code, sw_name in sorted(SW_L1_INDICES.items()):
        cache_fp = raw_sw_dir / f"{sw_code}.json"
        if cache_fp.exists():
            raw_recs = read_json(cache_fp)
        else:
            df = retry_call(lambda c=sw_code: ak.index_hist_sw(symbol=c, period="day"), attempts=3, label=f"sw_idx_{sw_code}")
            raw_recs = df.to_dict(orient="records")
            for r in raw_recs:
                r["日期"] = str(r["日期"])[:10]
            write_json(cache_fp, raw_recs)
            time.sleep(0.12)

        v8_fp = V8_PRICES / f"sectors/SW{sw_code}.json"
        v8_close = {str(it["bargaindate"])[:10]: float(it["closeindex"]) for it in (read_json(v8_fp) if v8_fp.exists() else []) if it.get("bargaindate") and it.get("closeindex") is not None}

        rows, max_diff = [], 0.0
        for it in raw_recs:
            d = str(it["日期"])[:10]
            if d < "2009-01-01" or d > "2026-11-26" or d not in open_dates:
                continue
            c = float(it["收盘"])
            o = float(it["开盘"] or c)
            h = max(float(it["最高"] or c), o, c)
            l = min(float(it["最低"] or c), o, c)
            vol, amt = it.get("成交量"), it.get("成交额")
            if d in v8_close and v8_close[d] > 0:
                max_diff = max(max_diff, abs(c - v8_close[d]) / v8_close[d])
            rows.append({
                "provider": "申万宏源研究", "index_code": sw_code, "date": d, "index_name": sw_name,
                "open": o, "high": h, "low": l, "close": c,
                "volume": round(float(vol) * 1e8, 2) if vol is not None else None,
                "amount": round(float(amt) * 1e8, 2) if amt is not None else None,
                "index_type": "sw_level1_price_index", "classification_version": "SW2021", "source_id": "S_SW_INDEX",
            })
        rows.sort(key=lambda x: x["date"])
        meta = {
            "schema_version": "seasonal_data_collection_v2", "dataset": "index_daily_sw_l1",
            "provider": "申万宏源研究", "index_code": sw_code, "index_name": sw_name, "index_type": "sw_level1_price_index",
            "source_id": "S_SW_INDEX", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai",
            "units": {"open": "point", "high": "point", "low": "point", "close": "point", "volume": "share", "amount": "CNY"},
            "actual_start": rows[0]["date"] if rows else None, "actual_end": rows[-1]["date"] if rows else None,
            "v8_overlap_max_rel_diff": round(max_diff, 8), "status": "COMPLETE" if rows else "UNAVAILABLE",
        }
        write_compact_table(sw_dir / f"{sw_code}.json", meta, bench_fields, rows)


def _fetch_em_kline_raw(exch: str, code: str) -> list[dict[str, Any]]:
    """从东财 push2his 拉取全历史不复权个股日线（覆盖退市股票）。"""
    secid = f"1.{code}" if exch == "SSE" else f"0.{code}"
    resp = requests.get(
        "https://push2his.eastmoney.com/api/qt/stock/kline/get",
        params={"secid": secid, "fields1": "f1,f2,f3,f4,f5,f6", "fields2": "f51,f52,f53,f54,f55,f56,f57,f58", "klt": "101", "fqt": "0", "beg": "20090101", "end": "20261126"},
        headers=HEADERS,
        timeout=15,
    ).json()
    klines = (resp.get("data") or {}).get("klines") or []
    pre_c = (resp.get("data") or {}).get("prePrice")
    prev_close = float(pre_c) if pre_c else None
    out = []
    for line in klines:
        parts = line.split(",")
        if len(parts) < 7:
            continue
        o, c, h, l = float(parts[1]), float(parts[2]), float(parts[3]), float(parts[4])
        if min(o, h, l, c) <= 0:
            continue
        out.append({
            "exchange": exch, "code": code, "date": parts[0][:10],
            "open": o, "high": max(h, o, c, l), "low": min(l, o, c, h), "close": c,
            "prev_close": prev_close, "volume": round(float(parts[5]) * 100.0, 2), "amount": round(float(parts[6]), 2),
            "source_id": "S_EM_KLINE_RAW",
        })
        prev_close = c
    return out


def build_a05_raw_daily(pack_a: pathlib.Path, sec_map: dict[str, dict[str, Any]], open_dates: set[str]) -> list[dict[str, Any]]:
    """补齐 A05 个股未复权日线：复用 v1 324 只 + 采集 65 只新增 PIT 标的。"""
    rd_dir = pack_a / "normalized/raw_daily"
    raw_em_dir = pack_a / "raw/eastmoney_kline"
    rd_dir.mkdir(parents=True, exist_ok=True)
    raw_em_dir.mkdir(parents=True, exist_ok=True)
    fields = ["exchange", "code", "date", "open", "high", "low", "close", "prev_close", "volume", "amount", "source_id"]
    unavailable = []

    for stem, sec in sorted(sec_map.items()):
        exch, code, list_d = sec["exchange"], sec["code"], sec.get("list_date")
        out_fp = rd_dir / f"{stem}.json"
        if out_fp.exists():
            continue
        v1_fp = V1_STD / f"pack_A/raw_daily/{stem}.json"
        if v1_fp.exists():
            tbl = read_json(v1_fp)
            rows = [r for r in iter_table_dicts(tbl) if r["date"] in open_dates and r["date"] <= "2026-11-26"]
            meta = dict(tbl["meta"])
            meta["schema_version"] = "seasonal_data_collection_v2"
            write_compact_table(out_fp, meta, fields, rows)
            continue

        cache_fp = raw_em_dir / f"{stem}.json"
        raw_rows = read_json(cache_fp) if cache_fp.exists() else retry_call(lambda e=exch, c=code: _fetch_em_kline_raw(e, c), attempts=3, label=f"em_kline_{stem}")
        if not cache_fp.exists():
            write_json(cache_fp, raw_rows)
            time.sleep(0.08)

        rows = [r for r in raw_rows if r["date"] in open_dates and r["date"] <= "2026-11-26" and (not list_d or r["date"] >= list_d)]
        if not rows:
            unavailable.append({"exchange": exch, "code": code, "name": sec.get("name"), "delist_date": sec.get("delist_date"), "reason": "2009年前已退市/无日线"})
            continue
        meta = {
            "schema_version": "seasonal_data_collection_v2", "dataset": "raw_daily", "source_id": "S_EM_KLINE_RAW",
            "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "adjustment": "raw", "currency": "CNY",
            "units": {"open": "CNY/share", "high": "CNY/share", "low": "CNY/share", "close": "CNY/share", "prev_close": "CNY/share", "volume": "share", "amount": "CNY"},
            "actual_start": rows[0]["date"], "actual_end": rows[-1]["date"], "status": "COMPLETE",
        }
        write_compact_table(out_fp, meta, fields, rows)
    return unavailable


def run_fetch_pack_a() -> dict[str, Any]:
    """执行 A 基础包修复与补数采集（A01～A05），返回统计摘要。"""
    pack_a = V2_RAW / "pack_A"
    (pack_a / "normalized").mkdir(parents=True, exist_ok=True)
    (pack_a / "raw").mkdir(parents=True, exist_ok=True)

    lg = bs.login()
    if lg.error_code != "0":
        raise RuntimeError(f"baostock login failed: {lg.error_msg}")
    try:
        cal_rows, open_dates = build_a01_calendar(pack_a)
        build_a02_holidays(pack_a, cal_rows)
        hist_rows, code_map = fetch_or_load_sw_tables(pack_a / "raw/sw_pit")
        sec_map = build_a03_securities(pack_a, hist_rows, code_map)
        build_a04_indices(pack_a, open_dates)
        unavail = build_a05_raw_daily(pack_a, sec_map, open_dates)
    finally:
        bs.logout()

    write_json(pack_a / "missing.json", {"dataset": "pack_A", "unavailable_raw_daily": unavail})
    write_json(pack_a / "sources.json", {
        "meta": {"generated_at": now_cn_iso(), "pack": "A_pack", "dataset_id": V2_DATASET_ID},
        "sources": [
            {"source_id": "S_SINA_CAL", "status": "OK"}, {"source_id": "S_GOVCN_CAL", "status": "OK"},
            {"source_id": "S_SW_PIT", "status": "OK"}, {"source_id": "S_CSINDEX", "status": "OK"},
            {"source_id": "S_SOHU", "status": "OK"}, {"source_id": "S_EM_KLINE_RAW", "status": "OK"},
        ],
    })
    (pack_a / "README.md").write_text(f"# A基础包（{V2_DATASET_ID}）\n\n- A01～A05 已补齐，A06 在 B 包完成后重算。\n", encoding="utf-8")
    return {
        "calendar_days": len(cal_rows),
        "securities_count": len(sec_map),
        "raw_daily_files": len(list((pack_a / "normalized/raw_daily").glob("*.json"))),
        "sw_l1_files": len(list((pack_a / "normalized/index_daily/sw_l1").glob("*.json"))),
        "unavailable_raw_daily": len(unavail),
    }


if __name__ == "__main__":
    print(run_fetch_pack_a())
