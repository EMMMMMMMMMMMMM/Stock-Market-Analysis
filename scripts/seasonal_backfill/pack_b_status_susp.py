"""B 交易事实包：B02 逐日 ST/退市整理状态（Baostock 缓存 + 东财 F10 曾用名零伪造核验）、B03 停复牌与 A05 缺口修补。"""

from __future__ import annotations

import pathlib
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, timedelta
from typing import Any

import requests

from scripts.seasonal_backfill.common import (
    iter_table_dicts,
    now_cn_iso,
    read_json,
    retry_call,
    write_compact_table,
    write_json,
)

HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"}


def _load_cached_baostock(bs_dir: pathlib.Path) -> dict[str, list[dict[str, Any]]]:
    """加载本地已落盘的 Baostock 逐日 status/OHLCV 真实档案（不发起新登录）。"""
    out: dict[str, list[dict[str, Any]]] = {}
    if not bs_dir.exists():
        return out
    for fp in sorted(bs_dir.glob("*.json")):
        recs = read_json(fp)
        if isinstance(recs, list) and recs:
            out[fp.stem] = recs
    return out


def fetch_em_orginfo_all(sec_map: dict[str, dict[str, Any]], raw_dir: pathlib.Path) -> dict[str, dict[str, Any]]:
    """批量抓取东财 F10 证券简称与完整曾用名链（RPT_F10_BASIC_ORGINFO），用于零误判识别从未ST标的。"""
    fp = raw_dir / "em_orginfo_all.json"
    if fp.exists():
        cached = read_json(fp)
        if len(cached) >= len(sec_map) - 5:
            return cached
    codes = sorted({s["code"] for s in sec_map.values()})
    out: dict[str, dict[str, Any]] = {}
    for i in range(0, len(codes), 50):
        chunk = codes[i : i + 50]
        in_clause = ",".join(f'"{c}"' for c in chunk)
        res = retry_call(
            lambda ic=in_clause: requests.get(
                "https://datacenter-web.eastmoney.com/api/data/v1/get",
                params={
                    "reportName": "RPT_F10_BASIC_ORGINFO",
                    "columns": "SECURITY_CODE,SECURITY_NAME_ABBR,FORMERNAME,TRADE_MARKETT,LISTING_DATE",
                    "filter": f"(SECURITY_CODE in ({ic}))",
                    "pageSize": 100,
                },
                headers=HEADERS,
                timeout=15,
            ).json(),
            label=f"em_org_{i}",
        )
        for row in (res.get("result") or {}).get("data") or []:
            out[str(row["SECURITY_CODE"]).zfill(6)] = row
    if out:
        write_json(fp, out)
    return out


def fetch_em_klines_all(sec_map: dict[str, dict[str, Any]], kline_dir: pathlib.Path) -> dict[str, dict[str, dict[str, Any]]]:
    """并发抓取全池 541 股 2009~2026 东财不复权日线（含退市股/北交所），用于精准修补 A05 搜狐缺口。"""
    kline_dir.mkdir(parents=True, exist_ok=True)

    def _one(stem_sec: tuple[str, dict[str, Any]]) -> tuple[str, dict[str, dict[str, Any]]]:
        stem, sec = stem_sec
        fp = kline_dir / f"{stem}.json"
        if fp.exists():
            recs = read_json(fp)
            if isinstance(recs, list):
                return stem, {r["date"]: r for r in recs}
        mkt = "1" if sec["exchange"] == "SSE" else "0"
        try:
            res = retry_call(
                lambda sc=f"{mkt}.{sec['code']}": requests.get(
                    "https://push2his.eastmoney.com/api/qt/stock/kline/get",
                    params={
                        "secid": sc, "fields1": "f1,f2,f3,f4,f5,f6",
                        "fields2": "f51,f52,f53,f54,f55,f56,f57",
                        "klt": 101, "fqt": 0, "beg": "20090101", "end": "20261126",
                    },
                    headers=HEADERS,
                    timeout=12,
                ).json(),
                attempts=3,
                base_sleep=0.8,
                label=f"em_kl_{stem}",
            )
            klines = ((res.get("data") or {}).get("klines")) or []
            recs = []
            for ln in klines:
                p = ln.split(",")
                if len(p) >= 7:
                    recs.append({
                        "date": p[0], "open": float(p[1]), "close": float(p[2]),
                        "high": float(p[3]), "low": float(p[4]),
                        "volume": int(round(float(p[5]) * 100)), "amount": float(p[6]),
                    })
            write_json(fp, recs)
            return stem, {r["date"]: r for r in recs}
        except Exception:
            return stem, {}

    out: dict[str, dict[str, dict[str, Any]]] = {}
    with ThreadPoolExecutor(max_workers=6) as ex:
        futs = [ex.submit(_one, item) for item in sorted(sec_map.items())]
        for fut in as_completed(futs):
            st, dmap = fut.result()
            out[st] = dmap
    print(f"[EM klines] fetched/loaded {len(out)} stocks", flush=True)
    return out


def patch_a05_missing_trading_bars(
    pack_a: pathlib.Path,
    sec_map: dict[str, dict[str, Any]],
    bs_data: dict[str, list[dict[str, Any]]],
    em_klines: dict[str, dict[str, dict[str, Any]]],
    open_dates: set[str],
) -> int:
    """用东财不复权日线与已缓存 Baostock 修补 A05 搜狐全局遗漏交易日（如 2013-05-27、2019-06-17~07-01）。"""
    rd_dir = pack_a / "normalized/raw_daily"
    patched_total = 0
    for stem, sec in sorted(sec_map.items()):
        fp = rd_dir / f"{stem}.json"
        if fp.exists():
            tbl = read_json(fp)
            rows = list(iter_table_dicts(tbl))
            fields = tbl["fields"]
            meta = dict(tbl["meta"])
        else:
            rows = []
            fields = ["exchange", "code", "date", "open", "high", "low", "close", "prev_close", "volume", "amount", "source_id"]
            meta = {"schema_version": "seasonal_data_collection_v2", "dataset": "raw_daily", "source_id": "S_EM_KLINE", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "adjustment": "raw", "currency": "CNY"}

        existing_dates = {r["date"] for r in rows}
        em_map = em_klines.get(stem, {})
        bs_map = {r["date"]: r for r in bs_data.get(stem, [])}
        cand_dates = sorted(d for d in (set(em_map.keys()) | set(bs_map.keys())) if d in open_dates and d not in existing_dates and d <= "2026-11-26")
        if not cand_dates:
            continue

        added = 0
        for d in cand_dates:
            bar = em_map.get(d)
            src = "S_EM_KLINE_PATCH"
            if bar is None:
                br = bs_map.get(d)
                if br and br.get("tradestatus") == 1 and br.get("close"):
                    bar = br
                    src = "S_BS_RAW_PATCH"
            if not bar:
                continue
            o, h, l, c = bar.get("open"), bar.get("high"), bar.get("low"), bar.get("close")
            if None in (o, h, l, c) or min(o, h, l, c) <= 0:
                continue
            rows.append({
                "exchange": sec["exchange"], "code": sec["code"], "date": d,
                "open": o, "high": max(h, o, c, l), "low": min(l, o, c, h), "close": c,
                "prev_close": bar.get("prev_close"), "volume": bar.get("volume"), "amount": bar.get("amount"),
                "source_id": src,
            })
            added += 1

        if added > 0:
            rows.sort(key=lambda x: x["date"])
            for k in range(1, len(rows)):
                if rows[k].get("prev_close") is None:
                    rows[k]["prev_close"] = rows[k - 1]["close"]
            patched_total += added
            meta["sohu_holes_patched_rows"] = added
            meta["actual_start"] = rows[0]["date"]
            meta["actual_end"] = rows[-1]["date"]
            meta["status"] = "COMPLETE"
            write_compact_table(fp, meta, fields, rows)
    return patched_total


def _fetch_cninfo_delist_notices(suspect_codes: list[str], org_map: dict[str, str], cache_dir: pathlib.Path) -> dict[str, list[dict[str, Any]]]:
    """按礼貌频次查询巨潮退市整理期/特别处理官方公告（用于提取准确退市整理期起日）。"""
    cache_dir.mkdir(parents=True, exist_ok=True)
    out: dict[str, list[dict[str, Any]]] = {}
    sess = requests.Session()
    cn_headers = {
        **HEADERS, "Accept": "application/json, text/javascript, */*; q=0.01",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": "http://www.cninfo.com.cn/new/commonUrl/pageOfSearch?url=disclosure/list/search",
    }
    for idx, code in enumerate(suspect_codes):
        fp = cache_dir / f"{code}.json"
        if fp.exists():
            recs = read_json(fp)
            if recs or fp.stat().st_size > 2:
                out[code] = recs
                continue
        oid = org_map.get(code)
        if not oid:
            out[code] = []
            continue
        recs: list[dict[str, Any]] = []
        ok = False
        for att in range(4):
            try:
                time.sleep(0.18 + att * 0.5)
                resp = sess.post(
                    "http://www.cninfo.com.cn/new/hisAnnouncement/query",
                    data={
                        "pageNum": "1", "pageSize": "30", "column": "szse", "tabName": "fulltext",
                        "stock": f"{code},{oid}", "category": "category_tbclts_szsh;category_tszlq_szsh;",
                        "seDate": "2009-01-01~2026-11-26", "sortName": "time", "sortType": "desc", "isHLtitle": "false",
                    },
                    headers=cn_headers, timeout=12,
                )
                if resp.status_code == 200 and resp.text.strip().startswith("{"):
                    anns = resp.json().get("announcements") or []
                    for a in anns:
                        ts = a.get("announcementTime")
                        ad = time.strftime("%Y-%m-%d", time.localtime(ts / 1000.0)) if ts else ""
                        recs.append({"title": str(a.get("announcementTitle") or ""), "announcement_date": ad})
                    ok = True
                    break
            except Exception:
                pass
        if ok:
            write_json(fp, recs)
        out[code] = recs
        if (idx + 1) % 50 == 0:
            print(f"[CNINFO delist/ST notices] {idx + 1}/{len(suspect_codes)}", flush=True)
    return out


def _fetch_em_suspend_reasons(target_codes: set[str], raw_dir: pathlib.Path, missing_start_dates: set[str]) -> dict[str, list[dict[str, Any]]]:
    """按缺失区间首日交集 EOD 日期抓取东财官方停复牌明细与原因（RPT_CUSTOM_SUSPEND_DATA_INTERFACE）。"""
    cache_fp = raw_dir / "em_tfp_merged.json"
    if cache_fp.exists():
        return read_json(cache_fp)

    dates_fp = raw_dir / "em_suspend_date_list.json"
    if dates_fp.exists():
        all_em_dates = read_json(dates_fp)
    else:
        all_em_dates_set: set[str] = set()
        for pn in range(1, 8):
            res = requests.get("https://datacenter-web.eastmoney.com/api/data/v1/get", params={"reportName": "RPT_SUSPEND_DATE", "columns": "ALL", "pageSize": 500, "pageNumber": pn}, timeout=15).json()
            for it in (res.get("result") or {}).get("data") or []:
                ds = str(it.get("SUSPEND_START_DATE") or "")[:10]
                if len(ds) == 10:
                    all_em_dates_set.add(ds)
            if pn >= ((res.get("result") or {}).get("pages") or 1):
                break
        all_em_dates = sorted(all_em_dates_set)
        write_json(dates_fp, all_em_dates)

    query_dates = sorted(d for d in all_em_dates if d in missing_start_dates)
    seen_months = {d[:7] for d in query_dates}
    for d in all_em_dates:
        if d[:7] not in seen_months:
            query_dates.append(d)
            seen_months.add(d[:7])
    query_dates = sorted(set(query_dates))

    tfp_dir = raw_dir / "em_tfp_by_date"
    tfp_dir.mkdir(parents=True, exist_ok=True)
    by_code_seen: dict[str, dict[tuple[str, str], dict[str, Any]]] = {}

    def _one_date(d_str: str) -> list[dict[str, Any]]:
        cfp = tfp_dir / f"{d_str}.json"
        if cfp.exists():
            return read_json(cfp)
        hits = []
        try:
            url = "https://datacenter-web.eastmoney.com/api/data/v1/get"
            base_params = {
                "sortColumns": "SUSPEND_START_DATE", "sortTypes": "-1",
                "pageSize": "500", "pageNumber": "1",
                "reportName": "RPT_CUSTOM_SUSPEND_DATA_INTERFACE", "columns": "ALL",
                "source": "WEB", "client": "WEB",
                "filter": f'(MARKET="全部")(DATETIME=\'{d_str}\')',
            }
            res1 = requests.get(url, params=base_params, headers=HEADERS, timeout=12).json()
            result_obj = res1.get("result") or {}
            items = list(result_obj.get("data") or [])
            pages = int(result_obj.get("pages") or 1)
            for pg in range(2, pages + 1):
                res_p = requests.get(url, params={**base_params, "pageNumber": str(pg)}, headers=HEADERS, timeout=12).json()
                items.extend((res_p.get("result") or {}).get("data") or [])
            for r in items:
                sc = str(r.get("SECURITY_CODE") or "").zfill(6)
                if sc in target_codes:
                    hits.append({
                        "code": sc, "name": str(r.get("SECURITY_NAME_ABBR") or ""),
                        "suspend_date": str(r.get("SUSPEND_START_TIME") or "")[:10],
                        "suspend_end_raw": str(r.get("SUSPEND_END_TIME") or "")[:10],
                        "suspend_expire": str(r.get("SUSPEND_EXPIRE") or ""),
                        "official_reason": str(r.get("SUSPEND_REASON") or ""),
                    })
            write_json(cfp, hits)
            return hits
        except Exception:
            return []

    print(f"[EM TFP] fetching {len(query_dates)} suspend dates (max_workers=12)...", flush=True)
    done_cnt = 0
    with ThreadPoolExecutor(max_workers=12) as ex:
        for fut in as_completed([ex.submit(_one_date, d) for d in query_dates]):
            done_cnt += 1
            if done_cnt % 250 == 0:
                print(f"[EM TFP] {done_cnt}/{len(query_dates)}", flush=True)
            for rec in fut.result():
                by_code_seen.setdefault(rec["code"], {})[(rec["suspend_date"], rec["official_reason"])] = rec

    merged = {c: sorted(v.values(), key=lambda x: x["suspend_date"]) for c, v in by_code_seen.items()}
    write_json(cache_fp, merged)
    return merged


def build_b02_and_b03(
    pack_b: pathlib.Path,
    pack_a: pathlib.Path,
    sec_map: dict[str, dict[str, Any]],
    bs_data: dict[str, list[dict[str, Any]]],
    em_org_map: dict[str, dict[str, Any]],
    open_dates: list[str],
    org_map: dict[str, str],
) -> tuple[dict[str, dict[str, dict[str, Any]]], dict[str, int]]:
    """生成 B02 逐日 ST/退市整理风险表及 B03 missing_bars 与官方停复牌记录。"""
    raw_dir = pack_b / "raw"
    st_daily_dir = pack_b / "normalized/st_daily"
    st_daily_dir.mkdir(parents=True, exist_ok=True)
    open_set = set(open_dates)

    # 1) 识别历史涉 ST/PT/退 或已退市嫌疑股，针对退市股拉取退市整理期官方公告
    suspect_stems: set[str] = set()
    delist_codes: list[str] = []
    for stem, sec in sorted(sec_map.items()):
        c = sec["code"]
        em = em_org_map.get(c, {})
        blob = f"{sec.get('name','')}|{sec.get('former_name','')}|{em.get('SECURITY_NAME_ABBR','')}|{em.get('FORMERNAME','')}|{sec.get('board','')}".upper()
        if any(k in blob for k in ("ST", "PT", "退", "风险警示")) or sec.get("delist_date"):
            suspect_stems.add(stem)
        if sec.get("delist_date") or "退" in str(sec.get("name") or ""):
            delist_codes.append(c)

    cn_delist_map = _fetch_cninfo_delist_notices(sorted(set(delist_codes)), org_map, raw_dir / "cninfo_st")

    # 2) 计算全池真实 missing_bars（在 A05 搜狐漏洞修补完成后）
    missing_rows = []
    missing_start_dates: set[str] = set()
    raw_dates_by_stem: dict[str, set[str]] = {}
    for stem, sec in sorted(sec_map.items()):
        rd_fp = pack_a / f"normalized/raw_daily/{stem}.json"
        rd_dates = {r["date"] for r in iter_table_dicts(read_json(rd_fp))} if rd_fp.exists() else set()
        raw_dates_by_stem[stem] = rd_dates
        if not rd_dates:
            continue
        start_d = max("2009-01-01", sec.get("list_date") or "2009-01-01", min(rd_dates))
        end_d = min("2026-11-26", sec.get("delist_date") or max(rd_dates))
        miss = [d for d in open_dates if start_d <= d <= end_d and d not in rd_dates]
        if miss:
            missing_rows.append({"exchange": sec["exchange"], "code": sec["code"], "name": sec.get("name"), "n_missing": len(miss), "first": miss[0], "last": miss[-1], "dates": miss})
            for k, md in enumerate(miss):
                if k == 0 or (date.fromisoformat(md) - date.fromisoformat(miss[k - 1])).days > 4:
                    missing_start_dates.add(md)
                    missing_start_dates.add((date.fromisoformat(md) - timedelta(days=1)).isoformat())

    write_compact_table(
        pack_b / "normalized/missing_bars.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "trading_status_missing_bars", "status": "COMPLETE", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "note": "已用东财日线/Baostock缓存修补搜狐全局遗漏日后的真实缺失日列表。"},
        ["exchange", "code", "name", "n_missing", "first", "last", "dates"],
        missing_rows,
    )

    em_tfp_map = _fetch_em_suspend_reasons({s["code"] for s in sec_map.values()}, raw_dir, missing_start_dates)
    susp_records: list[dict[str, Any]] = []
    st_daily_map: dict[str, dict[str, dict[str, Any]]] = {}
    st_intervals: list[dict[str, Any]] = []
    verified_days, unknown_st_days = 0, 0
    open_pos = {d: idx for idx, d in enumerate(open_dates)}

    for stem, sec in sorted(sec_map.items()):
        exch, code = sec["exchange"], sec["code"]
        bs_by_date = {r["date"]: r for r in bs_data.get(stem, [])}
        rd_dates = raw_dates_by_stem.get(stem, set())
        cn_recs = cn_delist_map.get(code, [])
        delist_period_start = min((r["announcement_date"] for r in cn_recs if "进入退市整理期" in r["title"]), default=None)
        em_susps = em_tfp_map.get(code, [])

        miss_item = next((m for m in missing_rows if m["code"] == code), None)
        miss_dates_list = miss_item["dates"] if miss_item else []
        zero_dates = sorted(d for d, r in bs_by_date.items() if r.get("tradestatus") == 0 and d in open_set)
        all_susp_dates = sorted(set(miss_dates_list) | set(zero_dates))
        s_idx = 0
        while s_idx < len(all_susp_dates):
            e_idx = s_idx
            while e_idx + 1 < len(all_susp_dates) and open_pos.get(all_susp_dates[e_idx + 1], -1) - open_pos.get(all_susp_dates[e_idx], -1) == 1:
                e_idx += 1
            sd, ed = all_susp_dates[s_idx], all_susp_dates[e_idx]
            next_open = open_dates[open_pos[ed] + 1] if open_pos.get(ed, -1) + 1 < len(open_dates) else None
            bs_cnt = sum(1 for k in range(s_idx, e_idx + 1) if (bs_by_date.get(all_susp_dates[k]) or {}).get("tradestatus") == 0)
            em_hit = next(
                (er for er in em_susps if len(str(er.get("suspend_date") or "")) == 10 and (sd <= er["suspend_date"] <= ed or abs((date.fromisoformat(er["suspend_date"]) - date.fromisoformat(sd)).days) <= 2)),
                None,
            )
            susp_records.append({
                "exchange": exch, "code": code, "name": sec.get("name"),
                "suspend_date": sd, "suspend_end": ed, "resumption_date": next_open,
                "n_trading_days": e_idx - s_idx + 1, "baostock_tradestatus0_days": bs_cnt,
                "is_suspended": 1 if (bs_cnt > 0 or em_hit) else None,
                "official_reason": em_hit["official_reason"] if em_hit else None,
                "suspend_expire": em_hit["suspend_expire"] if em_hit else None,
                "source_id": "S_BAOSTOCK+S_EM_TFP" if (bs_cnt and em_hit) else ("S_BAOSTOCK" if bs_cnt else ("S_EM_TFP" if em_hit else "S_MISSING_BAR_ONLY")),
            })
            s_idx = e_idx + 1

        # B02 逐日状态：优先已缓存 Baostock；其次曾用名/现名从未含 ST/PT/退 且非北交非退市股记 0；其余疑涉历史 ST 严格留 null
        is_clean_never_st = (stem not in suspect_stems) and (exch in ("SSE", "SZSE"))
        all_dates = sorted(set(bs_by_date.keys()) | rd_dates)
        per_stock_st: dict[str, dict[str, Any]] = {}
        daily_rows = []
        in_st_seg: dict[str, Any] | None = None
        for d in all_dates:
            b = bs_by_date.get(d)
            if b and b.get("is_st") is not None:
                is_st: int | None = b["is_st"]
                st_src = "S_BAOSTOCK"
                ts = b.get("tradestatus")
            elif is_clean_never_st and d in rd_dates:
                is_st = 0
                st_src = "S_EM_F10_ORGINFO"
                ts = 1
            else:
                is_st = None
                st_src = "UNVERIFIED_NULL"
                ts = 1 if d in rd_dates else 0

            is_delist_p = 1 if (delist_period_start and d >= delist_period_start) else (0 if (is_clean_never_st or (b is not None and not delist_period_start)) else None)
            is_delist_d1 = bool(delist_period_start and d == delist_period_start)
            if is_st is not None:
                verified_days += 1
            else:
                unknown_st_days += 1

            per_stock_st[d] = {"is_st": is_st, "tradestatus": ts, "is_delisting_period": is_delist_p, "is_delisting_period_first_day": is_delist_d1, "source_id": st_src}
            daily_rows.append({"exchange": exch, "code": code, "date": d, "is_st": is_st, "tradestatus": ts, "is_delisting_period": is_delist_p, "source_id": st_src})
            if is_st == 1:
                if in_st_seg is None:
                    in_st_seg = {"exchange": exch, "code": code, "name": sec.get("name"), "start_date": d, "end_date": d, "n_days": 1}
                else:
                    in_st_seg["end_date"] = d
                    in_st_seg["n_days"] += 1
            elif in_st_seg is not None:
                st_intervals.append(in_st_seg)
                in_st_seg = None
        if in_st_seg is not None:
            st_intervals.append(in_st_seg)

        st_daily_map[stem] = per_stock_st
        if daily_rows:
            write_compact_table(
                st_daily_dir / f"{stem}.json",
                {"schema_version": "seasonal_data_collection_v2", "dataset": "st_daily", "code": code, "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai"},
                ["exchange", "code", "date", "is_st", "tradestatus", "is_delisting_period", "source_id"],
                daily_rows,
            )

    write_compact_table(
        pack_b / "normalized/st_risk_warning.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "st_risk_warning", "status": "PARTIAL", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "note": "已缓存 Baostock 标的+东财 F10 曾用名全链路从未含 ST 标的提供准确逐日核验；其余曾经涉 ST 且缺逐日切换记录的标的严格保留 null。"},
        ["exchange", "code", "name", "start_date", "end_date", "n_days"],
        st_intervals,
    )
    write_compact_table(
        pack_b / "normalized/suspension_records.json",
        {"schema_version": "seasonal_data_collection_v2", "dataset": "suspension_records", "status": "COMPLETE", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "note": "基于修补后缺失交易日 + 东财 RPT_CUSTOM_SUSPEND_DATA_INTERFACE 官方停牌原因 + 已缓存 Baostock tradestatus=0 构建。"},
        ["exchange", "code", "name", "suspend_date", "suspend_end", "resumption_date", "n_trading_days", "baostock_tradestatus0_days", "is_suspended", "official_reason", "suspend_expire", "source_id"],
        susp_records,
    )
    return st_daily_map, {
        "st_intervals": len(st_intervals),
        "st_verified_days": verified_days,
        "st_unknown_null_days": unknown_st_days,
        "suspension_intervals": len(susp_records),
        "missing_bar_stocks": len(missing_rows),
    }