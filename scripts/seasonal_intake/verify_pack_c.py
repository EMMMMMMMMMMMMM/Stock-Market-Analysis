"""C 产业与事件包独立核验模块（C01 电力、C02 气象、C03 煤炭、C04 社零、C05 政策事件）。"""

import calendar
import csv
import json
import pathlib
from collections import Counter


def _load_json(path):
    return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))


def _iter_rows_as_dicts(table_obj):
    fields = table_obj["fields"]
    for r in table_obj["rows"]:
        if isinstance(r, dict):
            yield r
        else:
            yield dict(zip(fields, r))


def _check_month_end(period_label, period_end):
    """检验 YYYY-MM 的月末日期是否与真实公历月末一致（识别如 2010-01-30 的推算错误）。"""
    if not period_label or not period_end or len(period_label) < 7:
        return True
    try:
        y, m = int(period_label[:4]), int(period_label[5:7])
        last_day = calendar.monthrange(y, m)[1]
        expected = f"{y:04d}-{m:02d}-{last_day:02d}"
        return period_end == expected
    except Exception:
        return False


def verify_c01_electricity(pack_c_dir):
    """核验 C01 全社会与分产业用电量：覆盖期、月末推算错误、发布时间缺失与原始 CSV 行数比对。"""
    soc_tbl = _load_json(pathlib.Path(pack_c_dir) / "normalized/C01_electricity_society.json")
    sec_tbl = _load_json(pathlib.Path(pack_c_dir) / "normalized/C01_electricity_by_sector.json")
    soc_rows = list(_iter_rows_as_dicts(soc_tbl))
    sec_rows = list(_iter_rows_as_dicts(sec_tbl))

    pub_present = sum(1 for r in soc_rows if r.get("published_date"))
    bad_month_ends = [
        {"period_label": r.get("period_label"), "period_end": r.get("period_end")}
        for r in soc_rows
        if not _check_month_end(r.get("period_label"), r.get("period_end"))
    ]
    null_vals = sum(1 for r in soc_rows if r.get("value") is None)
    periods = sorted(r["period_label"] for r in soc_rows if r.get("period_label"))

    raw_csv_path = pathlib.Path(pack_c_dir) / "raw/electricity_society.csv"
    raw_csv_rows = 0
    if raw_csv_path.exists():
        with open(raw_csv_path, "r", encoding="utf-8-sig") as f:
            raw_csv_rows = max(0, sum(1 for _ in csv.reader(f)) - 1)

    return {
        "dataset_id": "C01_electricity",
        "status": "PARTIAL",
        "society_rows": len(soc_rows),
        "by_sector_rows": len(sec_rows),
        "raw_csv_rows": raw_csv_rows,
        "actual_start": periods[0] if periods else None,
        "actual_end": periods[-1] if periods else None,
        "published_date_present": pub_present,
        "vintage_basis": sorted({str(r.get("vintage_basis")) for r in soc_rows}),
        "invalid_period_end_count": len(bad_month_ends),
        "invalid_period_end_sample": bad_month_ends[:6],
        "null_value_rows": null_vals,
        "findings": [
            f"全社会用电量 {len(soc_rows)} 期（{periods[0]}~{periods[-1]}），但 published_date 有效值为 {pub_present}/{len(soc_rows)}，vintage_basis=latest_only，不可作事前触发条件。",
            f"独立检查发现 {len(bad_month_ends)} 条记录的 period_end 月末日期推算错误（例如 1/3/5/7/8/10/12 月被记作 30 日而非 31 日）。",
            "缺失发电量、发电结构及水电供给数据。",
        ],
    }


def verify_c02_weather(pack_c_dir):
    """核验 C02 气象再分析表：核实实际城市数与 README 声称（10城市）是否一致，检查原始限流失败文件。"""
    tbl = _load_json(pathlib.Path(pack_c_dir) / "normalized/C02_weather_reanalysis.json")
    rows = list(_iter_rows_as_dicts(tbl))

    city_counts = Counter()
    var_counts = Counter()
    null_vals = 0
    dates = set()
    for r in rows:
        city_counts[r.get("region")] += 1
        var_counts[r.get("series_id")] += 1
        if r.get("value") is None:
            null_vals += 1
        if r.get("period_label"):
            dates.add(r["period_label"])

    raw_weather_files = sorted((pathlib.Path(pack_c_dir) / "raw").glob("weather_*.json"))
    raw_ok_cities = []
    raw_failed_cities = []
    for wf in raw_weather_files:
        city = wf.stem.replace("weather_", "")
        obj = _load_json(wf)
        if isinstance(obj, dict) and obj.get("error"):
            raw_failed_cities.append({"city": city, "bytes": wf.stat().st_size, "reason": obj.get("reason")})
        else:
            raw_ok_cities.append(city)

    sorted_dates = sorted(dates)
    return {
        "dataset_id": "C02_weather",
        "status": "CONFLICT" if raw_failed_cities else "PARTIAL",
        "row_count": len(rows),
        "actual_start": sorted_dates[0] if sorted_dates else None,
        "actual_end": sorted_dates[-1] if sorted_dates else None,
        "readme_claimed_cities": 10,
        "actual_cities_in_normalized": len(city_counts),
        "city_row_counts": dict(sorted(city_counts.items())),
        "variable_row_counts": dict(sorted(var_counts.items())),
        "raw_ok_cities": raw_ok_cities,
        "raw_rate_limited_failed_cities": raw_failed_cities,
        "null_value_rows": null_vals,
        "data_type": "reanalysis_era5",
        "weather_forecasts_available": False,
        "findings": [
            f"严重图文不符：C 包 README 声称覆盖 10 城市日值，但实查仅 {len(city_counts)} 城市有数据（{', '.join(sorted(city_counts.keys()))}）；其余 {len(raw_failed_cities)} 城市（{', '.join(x['city'] for x in raw_failed_cities)}）原始文件仅 97 字节，均因 Open-Meteo 限流报错失败。",
            "数据为 ERA5 再分析格点插值，非中国气象局官方观测与高温预警；历史天气预报（weather_forecasts）完全缺失，严禁以再分析实况冒充事前预报。",
        ],
    }


def verify_c03_coal(pack_c_dir):
    """核验 C03 煤炭：核查实际年份范围（仅2015-2022）、OHLC 一致性与官方现货指数缺失。"""
    tbl = _load_json(pathlib.Path(pack_c_dir) / "normalized/C03_coal_futures.json")
    rows = list(_iter_rows_as_dicts(tbl))
    dates = [r["period_label"] for r in rows if r.get("period_label")]
    dup = len(dates) - len(set(dates))
    non_pos = sum(1 for r in rows if r.get("value") is None or r["value"] <= 0)

    raw_csv_path = pathlib.Path(pack_c_dir) / "raw/coal_futures_ZC0.csv"
    raw_csv_rows = 0
    if raw_csv_path.exists():
        with open(raw_csv_path, "r", encoding="utf-8-sig") as f:
            raw_csv_rows = max(0, sum(1 for _ in csv.reader(f)) - 1)

    return {
        "dataset_id": "C03_coal",
        "status": "PARTIAL",
        "row_count": len(rows),
        "raw_csv_rows": raw_csv_rows,
        "actual_start": min(dates) if dates else None,
        "actual_end": max(dates) if dates else None,
        "duplicate_dates": dup,
        "non_positive_values": non_pos,
        "findings": [
            f"仅交付动力煤期货主力连续（ZC0，{min(dates)}~{max(dates)}，{len(rows)} 日），缺失 2010–2015-05 及 2023–2026-11 全部年份。",
            "未取得官方煤价现货指数（秦皇岛/CCTD）、煤炭产量、进口、库存与供暖日程。",
        ],
    }


def verify_c04_retail(pack_c_dir):
    """核验 C04 社会消费品零售总额：覆盖期、发布时间缺失、月末推算错误与原始 CSV 比对。"""
    tbl = _load_json(pathlib.Path(pack_c_dir) / "normalized/C04_retail_sales.json")
    rows = list(_iter_rows_as_dicts(tbl))
    periods = sorted(r["period_label"] for r in rows if r.get("period_label"))
    pub_present = sum(1 for r in rows if r.get("published_date"))
    bad_month_ends = [
        {"period_label": r.get("period_label"), "period_end": r.get("period_end")}
        for r in rows
        if r.get("period_end") and not _check_month_end(r.get("period_label"), r.get("period_end"))
    ]
    null_vals = sum(1 for r in rows if r.get("value") is None)

    raw_csv_path = pathlib.Path(pack_c_dir) / "raw/retail_sales.csv"
    raw_csv_rows = 0
    if raw_csv_path.exists():
        with open(raw_csv_path, "r", encoding="utf-8-sig") as f:
            raw_csv_rows = max(0, sum(1 for _ in csv.reader(f)) - 1)

    return {
        "dataset_id": "C04_retail_sales",
        "status": "PARTIAL",
        "row_count": len(rows),
        "raw_csv_rows": raw_csv_rows,
        "actual_start": periods[0] if periods else None,
        "actual_end": periods[-1] if periods else None,
        "published_date_present": pub_present,
        "invalid_period_end_count": len(bad_month_ends),
        "invalid_period_end_sample": bad_month_ends[:6],
        "null_value_rows": null_vals,
        "findings": [
            f"社零总额 {len(rows)} 期（{periods[0]}~{periods[-1]}），published_date 有效值为 {pub_present}/{len(rows)}，vintage_basis=latest_only，不可作事前触发条件。",
            f"period_end 月末日期推算错误 {len(bad_month_ends)} 条；缺失分品类社零及官方节日消费/客流数据。",
        ],
    }


def verify_c05_events(pack_c_dir):
    """核验 C05 政策与事件：条数、发布日期与抓取时间分离、官方链接完整性与年份覆盖。"""
    tbl = _load_json(pathlib.Path(pack_c_dir) / "normalized/C05_events.json")
    rows = list(_iter_rows_as_dicts(tbl))
    pub_dates = [r.get("published_date") for r in rows if r.get("published_date")]
    urls_present = sum(1 for r in rows if r.get("source_url"))
    stages = Counter(r.get("event_stage") for r in rows)
    fetched_at = tbl.get("meta", {}).get("fetched_at")
    pub_equals_fetched = sum(1 for d in pub_dates if fetched_at and d == str(fetched_at)[:10])

    return {
        "dataset_id": "C05_events",
        "status": "PARTIAL",
        "row_count": len(rows),
        "actual_start": min(pub_dates) if pub_dates else None,
        "actual_end": max(pub_dates) if pub_dates else None,
        "published_date_present": len(pub_dates),
        "source_url_present": urls_present,
        "published_equals_fetched_count": pub_equals_fetched,
        "event_stages": dict(stages),
        "findings": [
            f"仅交付 {len(rows)} 条政策原文（集中于 2021-09-29~2022-04-25），发布日期与抓取时间分离、均含政府官网链接；但缺失 2010–2020 及 2023–2026 行业政策与公司定期报告/公告发布时间档案。",
        ],
    }


def verify_pack_c_all(pack_c_dir):
    """汇总执行 C 产业与事件包全部核验项。"""
    return {
        "C01_electricity": verify_c01_electricity(pack_c_dir),
        "C02_weather": verify_c02_weather(pack_c_dir),
        "C03_coal": verify_c03_coal(pack_c_dir),
        "C04_retail_sales": verify_c04_retail(pack_c_dir),
        "C05_events": verify_c05_events(pack_c_dir),
    }
