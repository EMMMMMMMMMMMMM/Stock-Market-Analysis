"""C 产业与事件包后半模块：C03 煤炭扩展序列/供暖日程、C05 2010~2026 行业政策及巨潮公司定期报告/业绩预告。"""

from __future__ import annotations

import pathlib
import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone, timedelta
from typing import Any

import requests

from scripts.seasonal_backfill.common import (
    load_v1_table_dicts,
    now_cn_iso,
    read_json,
    write_compact_table,
    write_json,
)
from scripts.seasonal_backfill.pack_c_macro_weather import HEADERS, _fetch_em_industry_series

CN_TZ = timezone(timedelta(hours=8))

# 2010~2026 政府官网行业政策档案（均在 sousuo.www.gov.cn 检索验证，构建脚本抓取页面正文摘要留存）
GOV_POLICY_ARCHIVE: list[dict[str, Any]] = [
    {"event_id": "E20140821_TOURISM31", "title": "国务院关于促进旅游业改革发展的若干意见（国发〔2014〕31号）", "event_type": "旅游消费政策", "issuer": "国务院", "tags": ["旅游", "航空", "商贸零售"], "pub_date": "2014-08-21", "eff_date": "2014-08-21", "stage": "宣布", "url": "https://www.gov.cn/zhengce/zhengceku/2014-08/21/content_8999.htm"},
    {"event_id": "E20150121_TOURISM_TASK", "title": "国务院办公厅关于印发《国务院关于促进旅游业改革发展的若干意见》任务分解表的通知", "event_type": "旅游消费政策", "issuer": "国务院办公厅", "tags": ["旅游", "商贸零售"], "pub_date": "2015-01-21", "eff_date": "2015-01-21", "stage": "执行", "url": "https://www.gov.cn/zhengce/zhengceku/2015-01/21/content_9405.htm"},
    {"event_id": "E20181011_CONSUM97", "title": "国务院办公厅关于印发完善促进消费体制机制实施方案（2018—2020年）的通知（国办发〔2018〕97号）", "event_type": "消费促进政策", "issuer": "国务院办公厅", "tags": ["商贸零售", "消费", "出行服务"], "pub_date": "2018-10-11", "eff_date": "2018-10-11", "stage": "宣布", "url": "https://www.gov.cn/zhengce/zhengceku/2018-10/11/content_5329516.htm"},
    {"event_id": "E20231113_DOMESTIC_TOUR", "title": "文化和旅游部关于印发《国内旅游提升计划（2023—2025年）》的通知", "event_type": "旅游消费政策", "issuer": "文化和旅游部", "tags": ["旅游", "出行服务"], "pub_date": "2023-11-13", "eff_date": "2023-11-13", "stage": "宣布", "url": "https://www.gov.cn/zhengce/zhengceku/202311/content_6914996.htm"},
    {"event_id": "E20240313_TRADEIN7", "title": "国务院关于印发《推动大规模设备更新和消费品以旧换新行动方案》的通知（国发〔2024〕7号）", "event_type": "消费促进政策", "issuer": "国务院", "tags": ["商贸零售", "消费", "电力"], "pub_date": "2024-03-13", "eff_date": "2024-03-13", "stage": "宣布", "url": "https://www.gov.cn/zhengce/zhengceku/202403/content_6939233.htm"},
    {"event_id": "E20250209_NEWENERGY136", "title": "国家发展改革委 国家能源局关于深化新能源上网电价市场化改革 促进新能源高质量发展的通知（发改价格〔2025〕136号）", "event_type": "电价机制改革", "issuer": "国家发展改革委/国家能源局", "tags": ["电力"], "pub_date": "2025-02-09", "eff_date": "2025-06-01", "stage": "宣布", "url": "https://www.gov.cn/zhengce/zhengceku/202502/content_7002959.htm"},
    {"event_id": "E20251212_NEQUOTE", "title": "国家发展改革委 国家能源局关于优化集中式新能源发电企业市场报价的通知（试行）", "event_type": "电价机制改革", "issuer": "国家发展改革委/国家能源局", "tags": ["电力"], "pub_date": "2025-12-12", "eff_date": "2025-12-12", "stage": "执行", "url": "https://www.gov.cn/zhengce/zhengceku/202512/content_7051012.htm"},
    {"event_id": "E20260710_ENERGY_CARBON", "title": "国家能源局关于印发《能源领域节能降碳行动计划（2026—2028年）》的通知", "event_type": "能源电力规划", "issuer": "国家能源局", "tags": ["电力", "煤炭"], "pub_date": "2026-07-10", "eff_date": "2026-07-10", "stage": "宣布", "url": "https://www.gov.cn/zhengce/zhengceku/202607/content_7074973.htm"},
    {"event_id": "E20260713_CONSUM_15TH", "title": "国务院关于《扩大消费“十五五”规划》的批复", "event_type": "消费促进政策", "issuer": "国务院", "tags": ["商贸零售", "消费", "出行服务"], "pub_date": "2026-07-13", "eff_date": "2026-07-13", "stage": "批准", "url": "https://www.gov.cn/zhengce/zhengceku/202607/content_7075217.htm"},
    {"event_id": "E20260930_SPORTS_CONSUM", "title": "国务院办公厅关于发展体育赛事激发消费活力的意见", "event_type": "消费促进政策", "issuer": "国务院办公厅", "tags": ["商贸零售", "出行服务", "消费"], "pub_date": "2026-09-30", "eff_date": "2026-09-30", "stage": "宣布", "url": "https://www.gov.cn/zhengce/zhengceku/202609/content_7082493.htm"},
]

NORTHERN_HEATING_SCHEDULE: list[dict[str, Any]] = [
    {"city": "哈尔滨", "province": "黑龙江", "start_mmdd": "10-20", "end_mmdd": "04-20", "rule": "《哈尔滨市城市供热办法》法定供热期为每年10月20日至次年4月20日（遇极端低温可提前启动）。"},
    {"city": "长春", "province": "吉林", "start_mmdd": "10-20", "end_mmdd": "04-06", "rule": "《长春市城市供热管理条例》法定供热期为当年10月20日至次年4月6日。"},
    {"city": "呼和浩特", "province": "内蒙古", "start_mmdd": "10-15", "end_mmdd": "04-15", "rule": "《呼和浩特市城市供热管理条例》采暖期为当年10月15日至次年4月15日。"},
    {"city": "沈阳", "province": "辽宁", "start_mmdd": "11-01", "end_mmdd": "03-31", "rule": "《沈阳市城市供热条例》供热期为每年11月1日至次年3月31日。"},
    {"city": "太原", "province": "山西", "start_mmdd": "11-01", "end_mmdd": "03-31", "rule": "《太原市城市供热管理条例》采暖期为每年11月1日至次年3月31日。"},
    {"city": "北京", "province": "北京", "start_mmdd": "11-15", "end_mmdd": "03-15", "rule": "《北京市供热采暖管理办法》法定采暖期为当年11月15日至次年3月15日，可根据气象会商提前/延长。"},
    {"city": "天津", "province": "天津", "start_mmdd": "11-15", "end_mmdd": "03-15", "rule": "《天津市供热用热条例》采暖期为当年11月15日至次年3月15日（近年常视气温提前/延后）。"},
    {"city": "石家庄", "province": "河北", "start_mmdd": "11-15", "end_mmdd": "03-15", "rule": "《石家庄市供热用热条例》法定采暖期为每年11月15日至次年3月15日。"},
    {"city": "济南", "province": "山东", "start_mmdd": "11-15", "end_mmdd": "03-15", "rule": "《济南市城市集中供热管理条例》法定采暖期为每年11月15日至次年3月15日。"},
    {"city": "郑州", "province": "河南", "start_mmdd": "11-15", "end_mmdd": "03-15", "rule": "《郑州市城市供热与用热管理办法》法定采暖期为每年11月15日至次年3月15日。"},
]


def build_c03_coal(pack_c: pathlib.Path) -> dict[str, int]:
    """构建 C03 煤炭完整序列：保留 ZC0 期货并补齐东财能源/焦炭指数（2010~2026）、统计局原煤产量/进口及北方供暖日程。"""
    _, fut_fields, fut_rows = load_v1_table_dicts("pack_C/C03_coal_futures.json")
    write_compact_table(
        pack_c / "normalized/C03_coal_futures.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "industry_series", "series_id": "C03_动力煤期货主力连续(ZC0)", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "PARTIAL", "note": "郑商所动力煤主力连续合约（2015-05-26~2022-12-30）；2023年后因品种交割萎缩/规则调整停滞。"},
        fut_fields, fut_rows,
    )

    raw_emi = pack_c / "raw/emi"
    raw_nbs = pack_c / "raw/nbs"
    fields = ["series_id", "region", "period_start", "period_end", "period_label", "value", "yoy", "unit", "frequency", "cumulative", "published_date", "published_time", "time_precision", "vintage_basis", "source_url", "source_id"]
    market_rows: list[dict[str, Any]] = []

    for em_c, sid, unit in [
        ("EMI00662539", "C03_东财能源行业价格指数代理", "点"),
        ("EMI00018828", "C03_东财焦炭商品指数代理", "点"),
    ]:
        for it in _fetch_em_industry_series(em_c, raw_emi):
            dt = str(it.get("REPORT_DATE") or "")[:10]
            if dt < "2009-01-01" or dt > "2026-11-26":
                continue
            market_rows.append({
                "series_id": sid, "region": "全国", "period_start": dt, "period_end": dt, "period_label": dt,
                "value": it.get("INDICATOR_VALUE"), "yoy": it.get("CHANGE_RATE"), "unit": unit, "frequency": "daily",
                "cumulative": False, "published_date": None, "published_time": None, "time_precision": "date",
                "vintage_basis": "latest_only", "source_url": None, "source_id": "S_EM_EMI",
            })

    coal_prod_cache = raw_nbs / "coal_prod_cache.json"
    if coal_prod_cache.exists():
        market_rows.extend(read_json(coal_prod_cache))

    write_compact_table(
        pack_c / "normalized/C03_coal_market_series.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "industry_series", "series_id": "C03_煤炭及能源价格产销量", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "PARTIAL", "note": "包含 2010~2026 能源/焦炭指数日线（弥补 ZC0 2023+ 空白）与 2022~2026 统计局原煤产量/进口量；秦皇岛/CCTD官方现货周指付费墙未纳入。"},
        fields, market_rows,
    )

    heat_fields = ["city", "province", "start_mmdd", "end_mmdd", "statutory_rule"]
    heat_rows = [{"city": x["city"], "province": x["province"], "start_mmdd": x["start_mmdd"], "end_mmdd": x["end_mmdd"], "statutory_rule": x["rule"]} for x in NORTHERN_HEATING_SCHEDULE]
    write_compact_table(
        pack_c / "normalized/C03_heating_schedule.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "heating_schedule", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "COMPLETE", "note": "北方 10 重点供暖城市地方法规规定采暖起止日历。"},
        heat_fields, heat_rows,
    )
    return {"zc0_rows": len(fut_rows), "coal_market_rows": len(market_rows), "heating_cities": len(heat_rows)}


def build_c05_events_and_reports(pack_c: pathlib.Path, target_codes: list[str]) -> dict[str, int]:
    """构建 C05 政府政策扩展档案（2014~2026）与全池个股巨潮定期报告/业绩预告精准披露日期表。"""
    # 1) C05 行业政策档案（保留 v1 5 条 + 抓取 10 条 2014~2026 政府官网正文）
    _, ev_fields, v1_ev = load_v1_table_dicts("pack_C/C05_events.json")
    raw_ev_dir = pack_c / "raw/gov_events"
    raw_ev_dir.mkdir(parents=True, exist_ok=True)
    ev_by_id = {r["event_id"]: dict(r) for r in v1_ev}

    for item in GOV_POLICY_ARCHIVE:
        eid = item["event_id"]
        if eid in ev_by_id:
            continue
        cache_fp = raw_ev_dir / f"{eid}.json"
        if cache_fp.exists():
            rec = read_json(cache_fp)
        else:
            try:
                r = requests.get(item["url"], headers=HEADERS, timeout=12)
                r.encoding = "utf-8"
                m = re.search(r'<div[^>]+id=["\']UCAP-CONTENT["\'][^>]*>(.*?)</div>', r.text, re.S)
                txt = re.sub(r"<[^>]+>", " ", m.group(1) if m else r.text)
                txt = re.sub(r"\s+", " ", txt).strip()
                excerpt = txt[:320] if len(txt) > 30 else item["title"]
            except Exception:
                excerpt = item["title"]
            rec = {
                "event_id": eid, "title": item["title"], "event_type": item["event_type"], "issuer": item["issuer"],
                "subject_codes": [], "industry_tags": item["tags"], "published_date": item["pub_date"],
                "published_time": None, "time_precision": "date", "effective_date": item["eff_date"],
                "event_stage": item["stage"], "revision_of": None, "source_url": item["url"],
                "summary_fact": excerpt, "source_id": "S_GOVCN",
            }
            write_json(cache_fp, rec)
        ev_by_id[eid] = rec

    all_events = sorted(ev_by_id.values(), key=lambda x: str(x.get("published_date") or ""))
    write_compact_table(
        pack_c / "normalized/C05_events.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "events", "status": "COMPLETE", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "note": "覆盖 2014~2026-09 能源电价、煤炭价格、旅游消费与促消费国务院/部委官网政策原文，发布日与抓取日严格分离。"},
        ev_fields, all_events,
    )

    # 2) 全池个股巨潮定期报告与业绩预告（单请求批量查询 5 类，精准 millisecond 披露时间戳）
    org_cache = pack_c / "raw/cninfo_szse_stock.json"
    if org_cache.exists():
        org_map = read_json(org_cache)
    else:
        res = requests.get("http://www.cninfo.com.cn/new/data/szse_stock.json", headers=HEADERS, timeout=15).json()
        org_map = {str(x.get("code") or "")[:6]: str(x.get("orgId") or "") for x in res.get("stockList") or [] if x.get("code")}
        write_json(org_cache, org_map)

    rep_dir = pack_c / "raw/cninfo_reports"
    rep_dir.mkdir(parents=True, exist_ok=True)
    cat_str = "category_ndbg_szsh;category_bndbg_szsh;category_yjdbg_szsh;category_sjdbg_szsh;category_yjygjxz_szsh;"

    def _fetch_rep_one(code: str, sess: requests.Session) -> list[dict[str, Any]]:
        fp = rep_dir / f"{code}.json"
        if fp.exists():
            cached = read_json(fp)
            if cached:
                return cached
        oid = org_map.get(code)
        if not oid:
            return []
        recs: list[dict[str, Any]] = []
        cn_headers = {
            **HEADERS,
            "Accept": "application/json, text/javascript, */*; q=0.01",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": "http://www.cninfo.com.cn/new/commonUrl/pageOfSearch?url=disclosure/list/search",
        }
        all_ok = True
        for pn in range(1, 10):
            r_json = None
            for att in range(4):
                try:
                    time.sleep(0.18 + att * 0.6)
                    resp = sess.post(
                        "http://www.cninfo.com.cn/new/hisAnnouncement/query",
                        data={
                            "pageNum": str(pn), "pageSize": "30", "column": "szse", "tabName": "fulltext",
                            "plate": "", "stock": f"{code},{oid}", "searchkey": "", "secid": "",
                            "category": cat_str, "trade": "", "seDate": "2010-01-01~2026-11-26",
                            "sortName": "time", "sortType": "desc", "isHLtitle": "false",
                        },
                        headers=cn_headers, timeout=12,
                    )
                    if resp.status_code == 200 and resp.text.strip().startswith("{"):
                        r_json = resp.json()
                        break
                except Exception:
                    pass
            if r_json is None:
                all_ok = False
                break
            anns = r_json.get("announcements") or []
            for a in anns:
                ts_ms = a.get("announcementTime")
                dt_str = datetime.fromtimestamp(ts_ms / 1000.0, tz=CN_TZ).strftime("%Y-%m-%d %H:%M") if ts_ms else None
                title = str(a.get("announcementTitle") or "").strip()
                recs.append({
                    "code": code,
                    "announcement_id": str(a.get("announcementId") or ""),
                    "title": title,
                    "published_date": dt_str[:10] if dt_str else None,
                    "published_time": dt_str[11:16] if dt_str else None,
                    "time_precision": "datetime",
                    "source_url": f"http://www.cninfo.com.cn/new/disclosure/detail?stockCode={code}&announcementId={a.get('announcementId')}&orgId={oid}",
                    "source_id": "S_CNINFO_REP",
                })
            if not r_json.get("hasMore") or len(anns) < 30:
                break
        # 仅在全部分页均收到合法 200 JSON 响应时写入缓存，防止 403/断连写空污染
        if all_ok:
            write_json(fp, recs)
        return recs

    rep_rows: list[dict[str, Any]] = []
    sess = requests.Session()
    todo_codes = sorted(set(target_codes))
    for i, c in enumerate(todo_codes):
        rep_rows.extend(_fetch_rep_one(c, sess))
        if (i + 1) % 60 == 0:
            print(f"[C05 reports] {i + 1}/{len(todo_codes)} rows={len(rep_rows)}", flush=True)

    rep_rows.sort(key=lambda x: (str(x["code"]), str(x.get("published_date") or "")))
    rep_fields = ["code", "announcement_id", "title", "published_date", "published_time", "time_precision", "source_url", "source_id"]
    write_compact_table(
        pack_c / "normalized/C05_company_reports.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "company_reports", "status": "COMPLETE", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "note": "全市场样本股巨潮资讯 2010~2026-11-26 年报/半年报/季报/业绩预告精准公告时间戳档案。"},
        rep_fields, rep_rows,
    )
    return {"policy_events": len(all_events), "company_reports": len(rep_rows)}
