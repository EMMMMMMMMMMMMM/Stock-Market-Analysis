"""C 产业与事件包前序模块：C01 发电量/工业用电与月末修正、C02 全 10 城再分析+历史预报分表、C04 社零与出行消费指标。"""

from __future__ import annotations

import pathlib
import re
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import requests

from scripts.seasonal_backfill.common import (
    V1_RAW,
    V1_STD,
    iter_table_dicts,
    load_v1_table_dicts,
    month_end_iso,
    now_cn_iso,
    read_json,
    retry_call,
    write_compact_table,
    write_json,
)

HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}

CITY_COORDS: list[tuple[str, float, float]] = [
    ("北京", 39.9042, 116.4074),
    ("上海", 31.2304, 121.4737),
    ("广州", 23.1291, 113.2644),
    ("深圳", 22.5431, 114.0579),
    ("武汉", 30.5928, 114.3055),
    ("重庆", 29.4316, 106.9123),
    ("南京", 32.0603, 118.7969),
    ("杭州", 30.2741, 120.1551),
    ("呼和浩特", 40.8414, 111.7519),
    ("太原", 37.8706, 112.5489),
]


def _fetch_open_meteo_json(url: str, params: dict[str, Any], cache_fp: pathlib.Path) -> dict[str, Any]:
    """带限流重试拉取 Open-Meteo 气象 JSON（识别限流 error 字段并避让）。"""
    if cache_fp.exists():
        obj = read_json(cache_fp)
        if isinstance(obj, dict) and not obj.get("error"):
            return obj

    def _call() -> dict[str, Any]:
        resp = requests.get(url, params=params, headers=HEADERS, timeout=(8, 20))
        data = resp.json()
        if isinstance(data, dict) and data.get("error"):
            raise RuntimeError(f"open-meteo rate limit/error: {data.get('reason')}")
        return data

    data = retry_call(_call, attempts=4, base_sleep=2.0, label=cache_fp.stem)
    write_json(cache_fp, data)
    print(f"[OM] cached {cache_fp.name}", flush=True)
    return data


def build_c02_weather(pack_c: pathlib.Path) -> dict[str, int]:
    """修复 C02：补齐南京/呼和浩特/太原/杭州 4 城 ERA5 再分析，并另行采集 2021~2026 历史天气预报分表。"""
    raw_dir = pack_c / "raw/weather"
    raw_dir.mkdir(parents=True, exist_ok=True)
    reanal_rows: list[dict[str, Any]] = []
    reanal_fields = ["series_id", "region", "period_label", "value", "unit", "frequency", "data_type", "source_id"]

    # 1) 10 城 ERA5 再分析实况（若 v1 已有有效文件直接校验并复用，缺失/限流4城重新拉取）
    for city, lat, lon in CITY_COORDS:
        v1_wf = V1_RAW / f"pack_C/raw/weather_{city}.json"
        dest_wf = raw_dir / f"reanalysis_{city}.json"
        data = None
        if v1_wf.exists():
            obj = read_json(v1_wf)
            if isinstance(obj, dict) and not obj.get("error") and "daily" in obj:
                data = obj
                write_json(dest_wf, obj)
        if data is None:
            data = _fetch_open_meteo_json(
                "https://archive-api.open-meteo.com/v1/archive",
                {
                    "latitude": lat, "longitude": lon,
                    "start_date": "2010-01-01", "end_date": "2026-11-26",
                    "daily": "temperature_2m_mean,temperature_2m_max,temperature_2m_min",
                    "timezone": "Asia/Shanghai",
                },
                dest_wf,
            )
            time.sleep(1.0)
        daily = data.get("daily") or {}
        times = daily.get("time") or []
        for var, sid in [("temperature_2m_mean", "C02_气温_mean"), ("temperature_2m_max", "C02_气温_max"), ("temperature_2m_min", "C02_气温_min")]:
            vals = daily.get(var) or []
            for dt, val in zip(times, vals):
                reanal_rows.append({"series_id": sid, "region": city, "period_label": dt, "value": val, "unit": "°C", "frequency": "daily", "data_type": "reanalysis_era5", "source_id": "S_OPEN_METEO"})

    write_compact_table(
        pack_c / "normalized/C02_weather_reanalysis.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "industry_series", "series_id": "C02_气温_reanalysis", "source_id": "S_OPEN_METEO", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "COMPLETE", "note": "全 10 城 2010-01-01~2026-11-26 ERA5 再分析格点日值（补全南京/呼和浩特/太原/杭州）；仅代表再分析实况，严禁冒充事前预报。"},
        reanal_fields,
        reanal_rows,
    )

    # 2) 10 城历史天气预报归档（按 2021~2023、2024~2026 两段抓取防止 Open-Meteo 服务端超时）
    fc_fields = ["forecast_id", "region", "issued_date", "issued_time", "time_precision", "target_start", "target_end", "variable", "value", "unit", "data_type", "source_url", "source_id"]
    fc_rows: list[dict[str, Any]] = []
    for city, lat, lon in CITY_COORDS:
        for seg_label, s_d, e_d in [("p1", "2021-01-01", "2023-12-31"), ("p2", "2024-01-01", "2026-11-26")]:
            dest_fc = raw_dir / f"forecast_{city}_{seg_label}.json"
            fc_data = _fetch_open_meteo_json(
                "https://historical-forecast-api.open-meteo.com/v1/forecast",
                {
                    "latitude": lat, "longitude": lon,
                    "start_date": s_d, "end_date": e_d,
                    "daily": "temperature_2m_max,temperature_2m_min",
                    "timezone": "Asia/Shanghai",
                },
                dest_fc,
            )
            time.sleep(0.8)
            daily = fc_data.get("daily") or {}
            times = daily.get("time") or []
            for var in ("temperature_2m_max", "temperature_2m_min"):
                vals = daily.get(var) or []
                for dt, val in zip(times, vals):
                    if val is None:
                        continue
                    fc_rows.append({
                        "forecast_id": f"OM_FC_{city}_{dt}_{var}",
                        "region": city, "issued_date": dt, "issued_time": "00:00", "time_precision": "day_model_run",
                        "target_start": dt, "target_end": dt, "variable": var, "value": round(float(val), 2),
                        "unit": "°C", "data_type": "historical_forecast_archive",
                        "source_url": "https://historical-forecast-api.open-meteo.com/v1/forecast", "source_id": "S_OPEN_METEO_FC",
                    })

    write_compact_table(
        pack_c / "normalized/C02_weather_forecasts.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "weather_forecasts", "source_id": "S_OPEN_METEO_FC", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "PARTIAL", "note": "Open-Meteo 历史数值模式预报存档（10城市，有效非空档案起于 2021 年中至 2026-11-26）；2010~2021 初及中国气象局预警档案未公开，与再分析表严格分表存储。"},
        fc_fields,
        fc_rows,
    )
    return {"reanalysis_rows": len(reanal_rows), "forecast_rows": len(fc_rows)}


def _scrape_nbs_releases(cache_dir: pathlib.Path) -> list[dict[str, str]]:
    """抓取国家统计局最新发布栏目（stats.gov.cn/sj/zxfb/）2022~2026 能源生产与社零新闻稿发布日期与正文。"""
    cache_fp = cache_dir / "nbs_zxfb_releases.json"
    if cache_fp.exists():
        return read_json(cache_fp)

    matched_links: dict[str, dict[str, str]] = {}
    for idx in range(0, 68):
        url = "https://www.stats.gov.cn/sj/zxfb/index.html" if idx == 0 else f"https://www.stats.gov.cn/sj/zxfb/index_{idx}.html"
        try:
            r = requests.get(url, headers=HEADERS, timeout=12)
            if r.status_code == 404:
                break
            if r.status_code != 200:
                continue
            r.encoding = "utf-8"
            for block in re.findall(r"<li[^>]*>(.*?)</li>", r.text, re.S):
                m_a = re.search(r'<a[^>]+href=["\']([^"\']+)["\'][^>]*title=["\']([^"\']*)["\']', block) or re.search(
                    r'<a[^>]+href=["\']([^"\']+)["\'][^>]*>(.*?)</a>', block, re.S
                )
                m_d = re.search(r"(\d{4}-\d{2}-\d{2})", block)
                if not m_a or not m_d:
                    continue
                href, title = m_a.group(1), re.sub(r"<[^>]+>", "", m_a.group(2)).strip()
                pub_d = m_d.group(1)
                if any(k in title for k in ("能源生产情况", "社会消费品零售总额", "消费市场")):
                    full_url = requests.compat.urljoin(url, href)
                    matched_links[full_url] = {"title": title, "published_date": pub_d, "url": full_url}
        except Exception:
            continue

    def _fetch_body(item: dict[str, str]) -> dict[str, str]:
        try:
            resp = requests.get(item["url"], headers=HEADERS, timeout=12)
            resp.encoding = "utf-8"
            m = re.search(r'<div[^>]+class="[^"]*trs_editor[^"]*"[^>]*>(.*?)</div>', resp.text, re.S) or re.search(r"<body[^>]*>(.*?)</body>", resp.text, re.S)
            txt = re.sub(r"<[^>]+>", " ", m.group(1) if m else resp.text)
            txt = re.sub(r"\s+", " ", txt).strip()
            return dict(item, text=txt[:4500])
        except Exception:
            return dict(item, text="")

    with ThreadPoolExecutor(max_workers=6) as ex:
        results = list(ex.map(_fetch_body, sorted(matched_links.values(), key=lambda x: x["published_date"])))
    if results:
        write_json(cache_fp, results)
    print(f"[NBS] matched_links={len(matched_links)}, saved={len(results)}", flush=True)
    return results


def _fetch_em_industry_series(em_code: str, cache_dir: pathlib.Path) -> list[dict[str, Any]]:
    """拉取东方财富行业指标序列（RPT_INDUSTRY_INDEX，按 INDICATOR_ID 精确筛选）。"""
    fp = cache_dir / f"{em_code}.json"
    if fp.exists():
        cached = read_json(fp)
        if cached:
            return cached
    rows: list[dict[str, Any]] = []
    for pn in range(1, 20):
        res = retry_call(
            lambda p=pn: requests.get(
                "https://datacenter-web.eastmoney.com/api/data/v1/get",
                params={
                    "reportName": "RPT_INDUSTRY_INDEX",
                    "columns": "INDICATOR_ID,INDICATOR_NAME,REPORT_DATE,INDICATOR_VALUE,CHANGE_RATE",
                    "filter": f'(INDICATOR_ID="{em_code}")',
                    "sortColumns": "REPORT_DATE", "sortTypes": "1",
                    "pageSize": 500, "pageNumber": p,
                },
                headers=HEADERS, timeout=15,
            ).json(),
            label=f"emi_{em_code}_p{pn}",
        )
        data = (res.get("result") or {}).get("data") or []
        rows.extend(data)
        if pn >= ((res.get("result") or {}).get("pages") or 1):
            break
    if rows:
        write_json(fp, rows)
    print(f"[EMI] {em_code}: rows={len(rows)}", flush=True)
    return rows


def build_c01_c04_macro(pack_c: pathlib.Path) -> dict[str, int]:
    """修复 C01 用电量与 C04 社零的月末日期错误，从统计局新闻稿补齐发电量结构及发布日期，并引入东财消费/客运指标。"""
    raw_nbs = pack_c / "raw/nbs"
    raw_emi = pack_c / "raw/emi"
    raw_nbs.mkdir(parents=True, exist_ok=True)
    raw_emi.mkdir(parents=True, exist_ok=True)

    releases = _scrape_nbs_releases(raw_nbs)
    retail_pub_by_ym: dict[str, tuple[str, str]] = {}
    power_rows: list[dict[str, Any]] = []
    coal_prod_rows: list[dict[str, Any]] = []

    for rel in releases:
        title, pub_d, url, txt = rel["title"], rel["published_date"], rel["url"], rel.get("text", "")
        # 解析所属年月 YYYY年M月（注意统计局发布的是次月公布前月，如 2026年10月份... 发布在 2026-11-16）
        m_ym = re.search(r"(20\d{2})年\s*(\d{1,2})(?:[—\-~至]+\d{1,2})?月", title + " " + txt[:250])
        if not m_ym:
            continue
        yr = int(m_ym.group(1))
        mo = int(m_ym.group(2))
        if "1—2月" in title or "1-2月" in title or "1~2月" in title:
            mo = 2
        ym = f"{yr:04d}-{mo:02d}"
        pe = month_end_iso(ym)

        if "消费品零售" in title or "消费市场" in title:
            retail_pub_by_ym.setdefault(ym, (pub_d, url))
        if "能源生产情况" in title:
            # 抽取原煤产量、进口煤炭、规上工业发电量与火水核风光分项
            patterns = [
                ("C01_发电量_规上工业", r"发电量\s*([\d.]+)\s*亿千瓦时", "亿千瓦时", r"发电量[^。；]*?(?:同比)?(增长|下降|上涨|持平)\s*([\d.]*)%"),
                ("C01_发电量_火电", r"(?:规上工业)?火电(?:同比)?(?:增长|下降|由降转增|增速加快|增速回落)?[^。；%]*?(增长|下降)\s*([\d.]+)%", "同比%", None),
                ("C01_发电量_水电", r"(?:规上工业)?水电(?:同比)?[^。；%]*?(增长|下降)\s*([\d.]+)%", "同比%", None),
                ("C01_发电量_风电", r"(?:规上工业)?风电(?:同比)?[^。；%]*?(增长|下降)\s*([\d.]+)%", "同比%", None),
                ("C01_发电量_太阳能", r"(?:规上工业)?太阳能发电(?:同比)?[^。；%]*?(增长|下降)\s*([\d.]+)%", "同比%", None),
                ("C01_发电量_核电", r"(?:规上工业)?核电(?:同比)?[^。；%]*?(增长|下降)\s*([\d.]+)%", "同比%", None),
            ]
            for sid, pat, unit, yoy_pat in patterns:
                m_v = re.search(pat, txt)
                if not m_v:
                    continue
                if unit == "亿千瓦时":
                    val = float(m_v.group(1))
                    yoy = None
                    if yoy_pat:
                        my = re.search(yoy_pat, txt)
                        if my and my.group(2):
                            yoy = float(my.group(2)) * (-1 if my.group(1) == "下降" else 1)
                else:
                    val = float(m_v.group(2)) * (-1 if m_v.group(1) == "下降" else 1)
                    yoy = val
                power_rows.append({
                    "series_id": sid, "region": "全国", "period_start": f"{ym}-01", "period_end": pe,
                    "period_label": ym, "value": val, "yoy": yoy, "unit": unit, "frequency": "monthly",
                    "cumulative": False, "published_date": pub_d, "published_time": None,
                    "time_precision": "date", "vintage_basis": "press_release_first_value", "source_url": url, "source_id": "S_NBS_PRESS",
                })
            # 原煤产量与进口煤
            m_coal = re.search(r"生产原煤\s*([\d.]+)\s*亿吨", txt) or re.search(r"原煤产量\s*([\d.]+)\s*万吨", txt)
            if m_coal:
                raw_v = float(m_coal.group(1))
                unit_c = "亿吨" if "亿吨" in m_coal.group(0) else "万吨"
                coal_prod_rows.append({
                    "series_id": "C03_原煤产量", "region": "全国", "period_start": f"{ym}-01", "period_end": pe,
                    "period_label": ym, "value": round(raw_v * 1e4, 2) if unit_c == "亿吨" else raw_v, "yoy": None,
                    "unit": "万吨", "frequency": "monthly", "cumulative": False, "published_date": pub_d,
                    "published_time": None, "time_precision": "date", "vintage_basis": "press_release_first_value", "source_url": url, "source_id": "S_NBS_PRESS",
                })
            m_imp = re.search(r"进口煤炭\s*([\d.]+)\s*万吨", txt)
            if m_imp:
                coal_prod_rows.append({
                    "series_id": "C03_煤炭进口量", "region": "全国", "period_start": f"{ym}-01", "period_end": pe,
                    "period_label": ym, "value": float(m_imp.group(1)), "yoy": None, "unit": "万吨", "frequency": "monthly",
                    "cumulative": False, "published_date": pub_d, "published_time": None, "time_precision": "date",
                    "vintage_basis": "press_release_first_value", "source_url": url, "source_id": "S_NBS_PRESS",
                })

    # 修复 v1 C01 & C04 的全部 period_end 月末日期错误，并将 2022~2026 统计局新闻稿发布日期挂载至社零
    _, c01_soc_fields, c01_soc = load_v1_table_dicts("pack_C/C01_electricity_society.json")
    for r in c01_soc:
        r["period_end"] = month_end_iso(r["period_label"])
    write_compact_table(
        pack_c / "normalized/C01_electricity_society.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "industry_series", "series_id": "C01_全社会用电量", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "PARTIAL", "note": "全数修复 period_end 公历月末日期；仍保持 vintage_basis=latest_only 与 published_date=null（真实发布时间未逐月追溯 2010~2021）。"},
        c01_soc_fields, c01_soc,
    )

    _, c01_sec_fields, c01_sec = load_v1_table_dicts("pack_C/C01_electricity_by_sector.json")
    if "period_end" not in c01_sec_fields:
        c01_sec_fields = list(c01_sec_fields) + ["period_end"]
    for r in c01_sec:
        r["period_end"] = month_end_iso(r["period_label"])
    write_compact_table(pack_c / "normalized/C01_electricity_by_sector.json", {"schema_version": "seasonal_data_collection_v2", "dataset": "industry_series", "series_id": "C01_分产业用电量", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "PARTIAL"}, c01_sec_fields, c01_sec)

    power_fields = ["series_id", "region", "period_start", "period_end", "period_label", "value", "yoy", "unit", "frequency", "cumulative", "published_date", "published_time", "time_precision", "vintage_basis", "source_url", "source_id"]
    write_compact_table(pack_c / "normalized/C01_power_generation.json", {"schema_version": "seasonal_data_collection_v2", "dataset": "industry_series", "series_id": "C01_发电量与分电源结构", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "PARTIAL", "note": "源自国家统计局官网《能源生产情况》月度新闻稿原文（2022~2026），含准确 published_date。"}, power_fields, power_rows)

    _, c04_fields, c04_rows = load_v1_table_dicts("pack_C/C04_retail_sales.json")
    if "period_end" not in c04_fields:
        c04_fields = list(c04_fields) + ["period_end"]
    for r in c04_rows:
        ym = r["period_label"]
        r["period_end"] = month_end_iso(ym)
        if ym in retail_pub_by_ym:
            r["published_date"], r["source_url"] = retail_pub_by_ym[ym]
            r["vintage_basis"] = "press_release_verified_pubdate"
    write_compact_table(pack_c / "normalized/C04_retail_sales.json", {"schema_version": "seasonal_data_collection_v2", "dataset": "industry_series", "series_id": "C04_社会消费品零售总额", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "PARTIAL", "note": "修复全部 period_end 公历月末日期，并从统计局新闻稿补全 2022~2026 真实 published_date；2010~2021 保留 latest_only。"}, c04_fields, c04_rows)

    # 东财行业补充序列：工业用电、百家重点零售、民航/铁路/总客运、饭店ADR
    emi_defs = [
        ("EMI00011561", "C01_工业用电量_EM", "亿千瓦时", "monthly"),
        ("EMI00551421", "C04_重点大型零售企业零售额同比", "%", "monthly"),
        ("EMI00108735", "C04_民航客运量", "万人", "monthly"),
        ("EMI00106130", "C04_铁路客运量", "万人", "monthly"),
        ("EMI00105511", "C04_全国客运总计", "万人", "monthly"),
        ("EMI00780896", "C04_重点旅游饭店平均房价ADR", "元/间夜", "quarterly"),
    ]
    extra_rows: list[dict[str, Any]] = []
    for em_c, sid, unit, freq in emi_defs:
        for it in _fetch_em_industry_series(em_c, raw_emi):
            dt = str(it.get("REPORT_DATE") or "")[:10]
            if dt < "2009-01-01" or dt > "2026-11-26":
                continue
            extra_rows.append({
                "series_id": sid, "region": "全国", "period_start": f"{dt[:7]}-01",
                "period_end": month_end_iso(dt[:7]) if freq in ("monthly", "quarterly") else dt,
                "period_label": dt[:7], "value": it.get("INDICATOR_VALUE"), "yoy": it.get("CHANGE_RATE"),
                "unit": unit, "frequency": freq, "cumulative": False, "published_date": None, "published_time": None,
                "time_precision": "month", "vintage_basis": "latest_only",
                "source_url": f"https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_INDUSTRY_INDEX&filter=(INDICATOR_ID=\"{em_c}\")",
                "source_id": "S_EM_EMI",
            })
    write_compact_table(pack_c / "normalized/C04_travel_consumption_emi.json", {"schema_version": "seasonal_data_collection_v2", "dataset": "industry_series", "series_id": "C04_文旅消费客运高频代理序列", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "PARTIAL", "note": "覆盖 2010~2026 百家零售同比/民航铁路客运/饭店ADR；均为 latest_only 序列。"}, power_fields, extra_rows)

    write_json(raw_nbs / "coal_prod_cache.json", coal_prod_rows)
    return {
        "nbs_releases": len(releases),
        "power_gen_rows": len(power_rows),
        "retail_pub_matched": sum(1 for r in c04_rows if r.get("published_date")),
        "emi_extra_rows": len(extra_rows),
    }
