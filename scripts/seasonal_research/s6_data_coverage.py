"""计划03 波段捕获归因（S6）：C01–C05 条件数据可用时点与字段覆盖核查（只读）。"""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path


def _table(path):
    obj = json.loads(Path(path).read_text(encoding="utf-8"))
    return obj.get("fields", []), obj.get("rows", []), obj.get("meta", {})


def audit_table(path, date_field="published_date", freq_field="frequency"):
    """统计单表发布日期覆盖、精度分布、频率与地区，判断能否作为“当时可执行条件”。"""
    if not Path(path).exists():
        return {"exists": False, "path": str(path)}
    fields, rows, meta = _table(path)
    idx = {f: i for i, f in enumerate(fields)}
    dates, years, precisions, freqs, regions = [], Counter(), Counter(), Counter(), Counter()
    null_pub = 0
    for r in rows:
        v = r[idx[date_field]] if date_field in idx else None
        v = None if v in (None, "") else str(v)
        if v is None:
            null_pub += 1
        else:
            dates.append(v)
            years[v[:4]] += 1
        if "time_precision" in idx:
            precisions[str(r[idx["time_precision"]])] += 1
        if freq_field in idx:
            freqs[str(r[idx[freq_field]])] += 1
        if "region" in idx:
            regions[str(r[idx["region"]])] += 1
    return {
        "exists": True, "path": path, "rows": len(rows), "fields": fields, "meta": meta,
        "date_field": date_field, "min_date": min(dates) if dates else None, "max_date": max(dates) if dates else None,
        "rows_without_publish_date": null_pub,
        "publish_date_null_share": round(null_pub / len(rows), 4) if rows else None,
        "year_counts": dict(sorted(years.items())),
        "time_precision": dict(precisions), "frequency": dict(freqs), "regions": dict(regions),
    }


def audit_all(std_root, calendar_path, missing_bars_path, suspension_path, caps_path, limit_path):
    """输出 pack_C 全表及 B 包制度表的可用时点清单，并给出“是否可作当时触发”。"""
    std = Path(std_root)
    out = {"pack_C": {}, "pack_B": {}}
    date_fields = {
        "C01_power_generation.json": "published_date",
        "C01_electricity_society.json": "published_date",
        "C01_electricity_by_sector.json": None,
        "C02_weather_forecasts.json": "issued_date",
        "C02_weather_reanalysis.json": None,
        "C03_coal_futures.json": None,
        "C03_coal_market_series.json": "published_date",
        "C03_heating_schedule.json": None,
        "C04_retail_sales.json": "published_date",
        "C04_travel_consumption_emi.json": "published_date",
        "C05_company_reports.json": "published_date",
        "C05_events.json": "published_date",
    }
    for name, datef in date_fields.items():
        p = std / "pack_C" / name
        if datef:
            out["pack_C"][name] = audit_table(p, datef)
        else:
            fields, rows, meta = _table(p) if p.exists() else ([], [], {})
            out["pack_C"][name] = {"exists": p.exists(), "path": str(p), "rows": len(rows), "fields": fields, "meta": meta,
                                   "trigger_usable": False, "note": "无发布日期/发布时点字段，只能作事后背景，不能作当时触发"}
    # B 包：制度与缺口
    for name, p, df in (
        ("missing_bars", missing_bars_path, None), ("suspension_records", suspension_path, "suspend_date"),
        ("capital", caps_path, None), ("price_limits", limit_path, None), ("calendar", calendar_path, None),
    ):
        if p and Path(p).exists():
            fields, rows, meta = _table(p)
            out["pack_B"][name] = {"exists": True, "rows": len(rows), "fields": fields, "meta": meta,
                                   "min_date": min((str(r[fields.index(df)]) for r in rows if df in fields and r[fields.index(df)]), default=None) if df else None}
    return out
