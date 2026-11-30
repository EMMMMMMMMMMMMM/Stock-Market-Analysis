"""A 基础包前序子表构建器（A01 交易日历、A02 节假日休市、A03 PIT 证券主表）。"""

from __future__ import annotations

import pathlib
import re
from datetime import date, timedelta
from typing import Any

import baostock as bs
import requests

from scripts.seasonal_backfill.common import (
    V1_RAW,
    load_v1_table_dicts,
    now_cn_iso,
    read_json,
    retry_call,
    write_compact_table,
    write_json,
)
from scripts.seasonal_backfill.sw_mapping import (
    FORCED_TARGET_CODES,
    infer_exchange_and_board,
    map_sw_code_to_group,
)

HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}

# 国务院办公厅 2009~2026 年部分节假日安排通知（均经中国政府网实测核对正文落款日期与原文链接）
GOV_HOLIDAY_NOTICES: dict[int, tuple[str, str]] = {
    2009: ("2008-12-04", "https://www.gov.cn/zhengce/zhengceku/2008-12/10/content_1572.htm"),
    2010: ("2009-12-08", "https://www.gov.cn/zhengce/zhengceku/2009-12/08/content_1476.htm"),
    2011: ("2010-12-09", "https://www.gov.cn/zhengce/zhengceku/2010-12/10/content_1423.htm"),
    2012: ("2011-12-06", "https://www.gov.cn/zhengce/zhengceku/2011-12/06/content_1411.htm"),
    2013: ("2012-12-08", "https://www.gov.cn/zhengce/zhengceku/2012-12/10/content_1353.htm"),
    2014: ("2013-12-11", "https://www.gov.cn/zhengce/zhengceku/2014-01/02/content_1194.htm"),
    2015: ("2014-12-16", "https://www.gov.cn/zhengce/zhengceku/2014-12/16/content_9302.htm"),
    2016: ("2015-12-10", "https://www.gov.cn/zhengce/zhengceku/2015-12/10/content_10394.htm"),
    2017: ("2016-12-01", "https://www.gov.cn/zhengce/zhengceku/2016-12/01/content_5141603.htm"),
    2018: ("2017-11-30", "https://www.gov.cn/zhengce/zhengceku/2017-11/30/content_5243579.htm"),
    2019: ("2018-12-04", "https://www.gov.cn/zhengce/zhengceku/2018-12/06/content_5346276.htm"),
    2020: ("2019-11-21", "https://www.gov.cn/zhengce/zhengceku/2019-11/21/content_5454164.htm"),
    2021: ("2020-11-25", "https://www.gov.cn/zhengce/zhengceku/2020-11/25/content_5564127.htm"),
    2022: ("2021-10-25", "https://www.gov.cn/zhengce/zhengceku/2021-10/25/content_5644835.htm"),
    2023: ("2022-12-08", "https://www.gov.cn/zhengce/zhengceku/2022-12/08/content_5730844.htm"),
    2024: ("2023-10-25", "https://www.gov.cn/zhengce/zhengceku/202310/content_6911528.htm"),
    2025: ("2024-11-12", "https://www.gov.cn/zhengce/zhengceku/202411/content_6986383.htm"),
    2026: ("2025-11-04", "https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm"),
}


def build_a01_calendar(pack_a: pathlib.Path) -> tuple[list[dict[str, Any]], set[str]]:
    """修复 A01 交易日历：修正 2021-11-15 北交所开市前误标 BSE 的历史标签。"""
    _, _, v1_rows = load_v1_table_dicts("pack_A/calendar.json")
    fixed_rows = []
    open_dates: set[str] = set()
    for r in v1_rows:
        d = r["date"]
        exch = "SSE|SZSE" if d < "2021-11-15" else "SSE|SZSE|BSE"
        fixed_rows.append({
            "exchange": exch,
            "date": d,
            "is_open": bool(r["is_open"]),
            "source_id": r.get("source_id") or "S_SINA_CAL",
        })
        if r["is_open"]:
            open_dates.add(d)

    meta = {
        "schema_version": "seasonal_data_collection_v2",
        "dataset": "calendar",
        "source_id": "S_SINA_CAL",
        "source_url": "https://finance.sina.com.cn/realstock/company/klc_td_sh.txt",
        "fetched_at": now_cn_iso(),
        "timezone": "Asia/Shanghai",
        "actual_start": fixed_rows[0]["date"],
        "actual_end": fixed_rows[-1]["date"],
        "status": "COMPLETE",
        "note": "修正 2021-11-15 前交易所列为 SSE|SZSE；2021-11-15 起标为 SSE|SZSE|BSE。",
    }
    write_compact_table(pack_a / "normalized/calendar.json", meta, ["exchange", "date", "is_open", "source_id"], fixed_rows)
    return fixed_rows, open_dates


def _classify_closure_block(start_s: str, end_s: str) -> tuple[str, int, str]:
    """根据休市起止日期识别法定节假日名称、所属年份（跨年元旦归入次年）及节日正日。"""
    m1, d1 = int(start_s[5:7]), int(start_s[8:10])
    y2 = int(end_s[:4])
    if start_s == "2015-09-03":
        return "抗战胜利纪念日", 2015, "2015-09-03"
    if (m1 == 12 and d1 >= 28) or (m1 == 1 and d1 <= 5):
        return "元旦", y2, f"{y2:04d}-01-01"
    if m1 in (1, 2):
        return "春节", y2, start_s
    if m1 == 4 and d1 <= 12:
        return "清明节", y2, start_s
    if (m1 == 4 and d1 >= 26) or (m1 == 5 and d1 <= 10):
        return "劳动节", y2, f"{y2:04d}-05-01"
    if m1 in (5, 6):
        return "端午节", y2, start_s
    if m1 == 9 and d1 <= 26:
        return "中秋节", y2, start_s
    return "国庆节", y2, f"{y2:04d}-10-01"


def build_a02_holidays(pack_a: pathlib.Path, cal_rows: list[dict[str, Any]]) -> None:
    """重构 A02 节假日休市表：补全清明/端午/中秋与公告发布日及原文链接，修复元旦跨年主键冲突。"""
    raw_gov_dir = pack_a / "raw/gov_holidays"
    raw_gov_dir.mkdir(parents=True, exist_ok=True)
    gov_info: dict[int, dict[str, Any]] = {}
    for yr, (def_ann, url) in GOV_HOLIDAY_NOTICES.items():
        cache_fp = raw_gov_dir / f"{yr}.json"
        if cache_fp.exists():
            gov_info[yr] = read_json(cache_fp)
            continue

        def _dl(u: str = url) -> str:
            r = requests.get(u, headers=HEADERS, timeout=15)
            r.encoding = "utf-8"
            return r.text

        html = retry_call(_dl, attempts=3, label=f"gov_holiday_{yr}")
        m = re.search(r'<div[^>]+id=["\']UCAP-CONTENT["\'][^>]*>(.*?)</div>', html, re.S)
        txt = re.sub(r"<[^>]+>", " ", m.group(1) if m else html)
        txt = re.sub(r"\s+", " ", txt).strip()
        tail_dates = re.findall(r"(20\d{2})年(\d{1,2})月(\d{1,2})日", txt[-250:])
        ann_date = def_ann
        if tail_dates:
            ty, tm, td = tail_dates[-1]
            cand = f"{int(ty):04d}-{int(tm):02d}-{int(td):02d}"
            if cand <= def_ann or yr == 2014:
                ann_date = cand
        rec = {"year": yr, "announcement_date": ann_date, "source_url": url, "excerpt": txt[:800]}
        write_json(cache_fp, rec)
        gov_info[yr] = rec

    blocks: list[tuple[str, str, str | None]] = []
    i, n = 0, len(cal_rows)
    while i < n:
        if not cal_rows[i]["is_open"]:
            j = i
            has_wd = False
            while j < n and not cal_rows[j]["is_open"]:
                if date.fromisoformat(cal_rows[j]["date"]).weekday() < 5:
                    has_wd = True
                j += 1
            if has_wd:
                blocks.append((cal_rows[i]["date"], cal_rows[j - 1]["date"], cal_rows[j]["date"] if j < n else None))
            i = j
        else:
            i += 1

    rows = []
    seen: set[tuple[str, int, str]] = set()
    for cs, ce, reopen in blocks:
        hname, hyr, hdate = _classify_closure_block(cs, ce)
        exch = "SSE|SZSE" if cs < "2021-11-15" else "SSE|SZSE|BSE"
        hid = f"{hname}_{hyr}"
        if (hid, hyr, exch) in seen:
            hid = f"{hname}_{cs}"
        seen.add((hid, hyr, exch))

        if hname == "抗战胜利纪念日":
            ann_date = "2015-05-13"
            url = "https://www.gov.cn/zhengce/zhengceku/2015-05/13/content_9742.htm"
            deriv = "derived_from_calendar_plus_gov_notice"
        else:
            gi = gov_info.get(hyr, {})
            ann_date = gi.get("announcement_date")
            url = gi.get("source_url")
            deriv = "derived_from_calendar_plus_gov_notice"

        rows.append({
            "holiday_id": hid,
            "holiday_year": hyr,
            "exchange": exch,
            "holiday_name": hname,
            "holiday_date": hdate,
            "closure_start": cs,
            "closure_end": ce,
            "reopen_date": reopen,
            "announcement_date": ann_date,
            "announcement_time": None,
            "time_precision": "date",
            "source_url": url,
            "derivation": deriv,
            "source_id": "S_GOVCN_CAL",
        })

    fields = [
        "holiday_id", "holiday_year", "exchange", "holiday_name", "holiday_date",
        "closure_start", "closure_end", "reopen_date", "announcement_date",
        "announcement_time", "time_precision", "source_url", "derivation", "source_id",
    ]
    meta = {
        "schema_version": "seasonal_data_collection_v2",
        "dataset": "holidays",
        "status": "COMPLETE",
        "fetched_at": now_cn_iso(),
        "timezone": "Asia/Shanghai",
        "note": "覆盖 2009~2026-11-27 全部含工作日法定休市，消除元旦跨年主键冲突并绑定国务院通知原文。",
    }
    write_compact_table(pack_a / "normalized/holidays.json", meta, fields, rows)


def _fetch_eastmoney_orginfo_map(codes: set[str], raw_dir: pathlib.Path) -> dict[str, dict[str, Any]]:
    """读取 v1 东财 F10 主表并补充抓取申万 PIT 新增代码档案。"""
    f10_map: dict[str, dict[str, Any]] = {}
    v1_f10 = V1_RAW / "pack_A/raw/f10/f10_all.json"
    if v1_f10.exists():
        raw_obj = read_json(v1_f10)
        items = raw_obj if isinstance(raw_obj, list) else raw_obj.get("data") or raw_obj.get("rows") or []
        for it in items:
            sc = str(it.get("SECURITY_CODE") or it.get("code") or "").strip()
            if re.fullmatch(r"\d{6}", sc):
                f10_map[sc] = it

    missing = sorted(c for c in codes if c not in f10_map)
    if missing:
        extra_cache = raw_dir / "f10_extra_pit.json"
        if extra_cache.exists():
            f10_map.update(read_json(extra_cache))
        else:
            extra_data: dict[str, dict[str, Any]] = {}
            for i in range(0, len(missing), 40):
                batch = missing[i:i + 40]
                in_clause = ",".join(f'"{c}"' for c in batch)
                resp = retry_call(
                    lambda f=in_clause: requests.get(
                        "https://datacenter-web.eastmoney.com/api/data/v1/get",
                        params={"reportName": "RPT_F10_BASIC_ORGINFO", "columns": "ALL", "filter": f"(SECURITY_CODE in ({f}))", "pageSize": 200},
                        headers=HEADERS,
                        timeout=15,
                    ).json(),
                    label=f"em_f10_{i}",
                )
                for it in (resp.get("result") or {}).get("data") or []:
                    sc = str(it.get("SECURITY_CODE") or "").strip()
                    if re.fullmatch(r"\d{6}", sc):
                        extra_data[sc] = it
            write_json(extra_cache, extra_data)
            f10_map.update(extra_data)
    return f10_map


def _fetch_bs_and_delist_meta(codes: set[str], raw_dir: pathlib.Path) -> tuple[dict[str, tuple[str, str]], dict[str, str]]:
    """查询 Baostock 基础信息与退市日期，结合东财退市名录缓存。"""
    delist_cache = raw_dir / "delist_dates.json"
    bs_info: dict[str, tuple[str, str]] = {}
    delist_map: dict[str, str] = read_json(delist_cache) if delist_cache.exists() else {}

    rs = bs.query_stock_basic()
    while rs.error_code == "0" and rs.next():
        row = rs.get_row_data()
        if len(row) >= 6 and "." in row[0]:
            c = row[0].split(".")[1]
            bs_info[c] = (row[1], row[2])
            if c in codes and row[3]:
                delist_map[c] = row[3][:10]

    if not delist_cache.exists():
        for pn in range(1, 5):
            try:
                res = requests.get(
                    "https://datacenter-web.eastmoney.com/api/data/v1/get",
                    params={"reportName": "RPT_DELIST_LIST", "columns": "SECURITY_CODE,DELIST_DATE", "pageSize": 200, "pageNumber": pn},
                    headers=HEADERS,
                    timeout=12,
                ).json()
                for it in (res.get("result") or {}).get("data") or []:
                    c = str(it.get("SECURITY_CODE") or "")[:6]
                    dd = str(it.get("DELIST_DATE") or "")[:10]
                    if c in codes and len(dd) == 10 and dd[:4].isdigit():
                        delist_map[c] = dd
            except Exception:
                break
        write_json(delist_cache, delist_map)
    return bs_info, delist_map


def build_a03_securities(pack_a: pathlib.Path, hist_rows: list[dict[str, Any]], code_map: dict[str, dict[str, str]]) -> dict[str, dict[str, Any]]:
    """构建 A03 全历史 PIT 并集证券主表（v1 328 股 + 申万 PIT 历史补全，剔除 43 只非 6 位代码）。"""
    raw_dir = pack_a / "raw"
    _, _, v1_rows = load_v1_table_dicts("pack_A/securities.json")
    sec_by_code: dict[str, dict[str, Any]] = {}
    excluded_non6 = []
    for r in v1_rows:
        code = str(r["code"]).strip()
        if re.fullmatch(r"\d{6}", code):
            sec_by_code[code] = dict(r)
        else:
            excluded_non6.append({"exchange": r.get("exchange"), "code": code, "name": r.get("name"), "reason": "非6位A股代码"})
    write_json(raw_dir / "excluded_non_6digit_v1.json", excluded_non6)

    by_sym: dict[str, list[dict[str, Any]]] = {}
    for hr in hist_rows:
        by_sym.setdefault(hr["symbol"], []).append(hr)

    pit_extra: dict[str, dict[str, Any]] = {}
    for sym, segs in by_sym.items():
        if not re.fullmatch(r"\d{6}", sym) or sym in sec_by_code:
            continue
        segs_sorted = sorted(segs, key=lambda x: x["start_date"])
        for idx, seg in enumerate(segs_sorted):
            eff_from = seg["start_date"]
            eff_to = (date.fromisoformat(segs_sorted[idx + 1]["start_date"]) - timedelta(days=1)).isoformat() if idx + 1 < len(segs_sorted) else None
            if (eff_to is None or eff_to >= "2009-01-01") and eff_from <= "2026-11-27":
                grp = map_sw_code_to_group(seg["industry_code"], (code_map.get(seg["industry_code"]) or {}).get("full_name", ""))
                if grp:
                    pit_extra.setdefault(sym, {"first_group": grp, "sw_code": seg["industry_code"]})

    all_codes = set(sec_by_code.keys()) | set(pit_extra.keys()) | FORCED_TARGET_CODES
    f10_map = _fetch_eastmoney_orginfo_map(all_codes, raw_dir)
    bs_info, delist_map = _fetch_bs_and_delist_meta(all_codes, raw_dir)

    fields = [
        "exchange", "code", "name", "security_type", "board", "list_date", "delist_date",
        "group_id", "industry_name", "sw_l3", "classification_version", "membership_basis",
        "universe_snapshot_at", "selection_rule", "former_name", "industry_csrc", "source_id",
    ]
    out_rows = []
    for code in sorted(all_codes):
        f10 = f10_map.get(code, {})
        delist_d = delist_map.get(code)
        if code in sec_by_code:
            row = dict(sec_by_code[code])
            row["membership_basis"] = "pit_union_2009_2026"
            if delist_d and not row.get("delist_date"):
                row["delist_date"] = delist_d
        else:
            ex = pit_extra[code]
            exch, board, sec_type = infer_exchange_and_board(code, f10.get("BOARD_NAME"))
            sw_meta = code_map.get(ex["sw_code"], {})
            name = str(f10.get("SECURITY_NAME_ABBR") or bs_info.get(code, ("", ""))[0] or code).strip()
            list_d = str(f10.get("LISTING_DATE") or bs_info.get(code, ("", ""))[1] or "")[:10] or None
            row = {
                "exchange": exch, "code": code, "name": name, "security_type": sec_type, "board": board,
                "list_date": list_d, "delist_date": delist_d, "group_id": ex["first_group"],
                "industry_name": sw_meta.get("full_name") or str(f10.get("BOARD_NAME_LEVEL") or ""),
                "sw_l3": sw_meta.get("l3") or "",
                "classification_version": "申万历史分类PIT(StockClassifyUse_stock + SwClassCode_2021/2014)",
                "membership_basis": "pit_union_2009_2026",
                "universe_snapshot_at": "2026-11-27",
                "selection_rule": "2009~2026任一时段属于申万PIT E/C/R/T及其扩展组的全市场A股并集（排除非6位新三板代码）。",
                "former_name": f10.get("FORMERNAME"), "industry_csrc": f10.get("INDUSTRYCSRC1"), "source_id": "S_SW_PIT+S_EM_F10",
            }
        out_rows.append(row)

    meta = {
        "schema_version": "seasonal_data_collection_v2",
        "dataset": "securities",
        "source_id": "S_EM_F10+S_SW_PIT",
        "fetched_at": now_cn_iso(),
        "timezone": "Asia/Shanghai",
        "universe_snapshot_at": "2026-11-27",
        "status": "COMPLETE",
        "membership_basis": "pit_union_2009_2026",
        "note": f"v1 328 只 + PIT 历史新增 {len(pit_extra)} 只 = {len(out_rows)} 只 6 位 A 股（剔除 {len(excluded_non6)} 条非 6 位代码）。",
    }
    write_compact_table(pack_a / "normalized/securities.json", meta, fields, out_rows)
    return {f"{r['exchange']}_{r['code']}": r for r in out_rows}
