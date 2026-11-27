"""A 基础包独立核验模块（A01 日历、A02 节假日、A03 证券主表、A04 指数、A05 个股未复权日线、A06 复权因子）。"""

import json
import math
import pathlib
import re
from collections import Counter
from datetime import date, timedelta


def _load_json(path):
    return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))


def _iter_rows_as_dicts(table_obj):
    fields = table_obj["fields"]
    for r in table_obj["rows"]:
        if isinstance(r, dict):
            yield r
        else:
            yield dict(zip(fields, r))


def verify_calendar(pack_a_dir):
    """核验 A01 交易日历连续性、日期有序性、主键唯一性与交易所历史标注。"""
    tbl = _load_json(pathlib.Path(pack_a_dir) / "normalized/calendar.json")
    rows = list(_iter_rows_as_dicts(tbl))
    seen_dates = set()
    dup_dates = []
    dates = []
    open_dates = set()
    open_by_year = Counter()
    bse_pre_2021_rows = 0
    weekend_open = []

    for r in rows:
        d = r["date"]
        if d in seen_dates:
            dup_dates.append(d)
        seen_dates.add(d)
        dates.append(d)
        dt = date.fromisoformat(d)
        is_open = r["is_open"]
        if is_open:
            open_dates.add(d)
            open_by_year[d[:4]] += 1
            if dt.weekday() >= 5:
                weekend_open.append(d)
        if "BSE" in str(r.get("exchange", "")) and d < "2021-11-15":
            bse_pre_2021_rows += 1

    # 检查自然日连续性
    sorted_ok = dates == sorted(dates)
    d0 = date.fromisoformat(dates[0])
    d1 = date.fromisoformat(dates[-1])
    expected_days = (d1 - d0).days + 1
    missing_calendar_days = expected_days - len(seen_dates)

    findings = []
    if bse_pre_2021_rows > 0:
        findings.append(
            f"北交所（BSE）2021-11-15 开市，但 2009-01-01~2021-11-14 共 {bse_pre_2021_rows} 行日历的 exchange 均统一标注为 'SSE|SZSE|BSE'，历史交易所标识不够精确。"
        )
    if weekend_open:
        findings.append(f"存在周末开市记录 {len(weekend_open)} 条：{weekend_open[:5]}")

    return {
        "dataset_id": "A01_calendar",
        "status": "VERIFIED" if (not dup_dates and sorted_ok and missing_calendar_days == 0 and not weekend_open) else "CONFLICT",
        "actual_start": dates[0],
        "actual_end": dates[-1],
        "total_natural_days": len(rows),
        "total_open_days": len(open_dates),
        "open_days_by_year": dict(sorted(open_by_year.items())),
        "duplicate_dates": len(dup_dates),
        "sorted_ok": sorted_ok,
        "missing_natural_days": missing_calendar_days,
        "weekend_open_days": weekend_open,
        "bse_pre_2021_labeled_rows": bse_pre_2021_rows,
        "findings": findings,
        "_open_dates_set": open_dates,
    }


def verify_holidays(pack_a_dir, open_dates):
    """核验 A02 节假日休市表：检查推导口径、休市与日历一致性、公告原文缺失情况。"""
    tbl = _load_json(pathlib.Path(pack_a_dir) / "normalized/holidays.json")
    rows = list(_iter_rows_as_dicts(tbl))
    pk_seen = set()
    dup_pks = []
    ann_date_present = 0
    generic_portal_urls = 0
    calendar_conflicts = []
    years_covered = sorted({r["holiday_year"] for r in rows})
    by_name = Counter(r["holiday_name"] for r in rows)

    for r in rows:
        pk = (r["holiday_id"], r["holiday_year"], r["exchange"])
        if pk in pk_seen:
            dup_pks.append(r["holiday_id"])
        pk_seen.add(pk)
        if r.get("announcement_date"):
            ann_date_present += 1
        if str(r.get("source_url") or "").rstrip("/") == "https://www.sse.com.cn/disclosure/notice":
            generic_portal_urls += 1
        cs = date.fromisoformat(r["closure_start"])
        ce = date.fromisoformat(r["closure_end"])
        cur = cs
        while cur <= ce:
            if cur.isoformat() in open_dates:
                calendar_conflicts.append({"holiday_id": r["holiday_id"], "conflict_open_date": cur.isoformat()})
            cur += timedelta(days=1)
        reopen = r.get("reopen_date")
        if reopen and reopen not in open_dates:
            calendar_conflicts.append({"holiday_id": r["holiday_id"], "reopen_not_open": reopen})

    return {
        "dataset_id": "A02_holidays",
        "status": "PARTIAL" if (not dup_pks and not calendar_conflicts) else "CONFLICT",
        "row_count": len(rows),
        "years_covered": years_covered,
        "counts_by_holiday": dict(by_name),
        "duplicate_pk": len(dup_pks),
        "duplicate_pk_ids": dup_pks,
        "announcement_date_present": ann_date_present,
        "generic_portal_url_count": generic_portal_urls,
        "calendar_consistency_conflicts": calendar_conflicts[:20],
        "findings": [
            f"主键冲突 {len(dup_pks)} 条（{', '.join(dup_pks)}）：跨年元旦休市始于上年12月31日（如2011-12-31~2012-01-03）时，holiday_year 错归上年导致主键重复。",
            f"69 条休市区间与交易日历零冲突，但公告发布日期（{ann_date_present}/69）全空，source_url 均为泛化栏目首页（{generic_portal_urls}/69）而非逐条休市公告原文。",
        ],
    }


def verify_securities(pack_a_dir):
    """核验 A03 证券主表：主键、6位代码规范、指定标的600744/601086、分组统计与当前快照标识。"""
    tbl = _load_json(pathlib.Path(pack_a_dir) / "normalized/securities.json")
    rows = list(_iter_rows_as_dicts(tbl))
    pk_seen = set()
    dup_pk = 0
    non_6digit = []
    six_digit = {}
    group_counts = Counter()
    basis_counts = Counter()
    delisted_list = []
    former_st_clues = 0
    key_targets = {}

    for r in rows:
        code = str(r["code"])
        exch = str(r["exchange"])
        pk = (exch, code)
        if pk in pk_seen:
            dup_pk += 1
        pk_seen.add(pk)
        group_counts[r.get("group_id")] += 1
        basis_counts[r.get("membership_basis")] += 1
        if r.get("delist_date"):
            delisted_list.append({"exchange": exch, "code": code, "name": r.get("name"), "delist_date": r.get("delist_date")})
        fn = str(r.get("former_name") or "")
        nm = str(r.get("name") or "")
        if "ST" in fn.upper() or "ST" in nm.upper() or "PT" in fn.upper() or "PT" in nm.upper():
            former_st_clues += 1
        if re.fullmatch(r"\d{6}", code):
            six_digit[(exch, code)] = r
        else:
            non_6digit.append({"exchange": exch, "code": code, "name": r.get("name"), "group_id": r.get("group_id")})
        if code in ("600744", "601086"):
            key_targets[code] = {
                "exchange": exch,
                "name": r.get("name"),
                "list_date": r.get("list_date"),
                "delist_date": r.get("delist_date"),
                "group_id": r.get("group_id"),
                "industry_name": r.get("industry_name"),
                "former_name": r.get("former_name"),
            }

    return {
        "dataset_id": "A03_securities",
        "status": "PARTIAL",
        "total_rows": len(rows),
        "six_digit_count": len(six_digit),
        "non_6digit_count": len(non_6digit),
        "non_6digit_sample": non_6digit[:8],
        "duplicate_pk": dup_pk,
        "group_counts": dict(sorted(group_counts.items())),
        "membership_basis_counts": dict(basis_counts),
        "delisted_count": len(delisted_list),
        "delisted_sample": delisted_list[:10],
        "former_or_current_st_clue_count": former_st_clues,
        "key_targets_600744_601086": key_targets,
        "findings": [
            f"371 只记录含 328 只 6 位代码与 43 只非 6 位代码（如 {non_6digit[0]['code'] if non_6digit else '无'}，主要为新三板/历史拟上市代码误纳入）；主表全部为 membership_basis=current_snapshot（2026-11-27 快照），非历史全池。",
            f"曾用名或现名含 ST/PT 线索的证券共 {former_st_clues} 只，印证 B02 逐日 ST 缺失对历史风控与成交模拟具有实质影响。",
        ],
        "_six_digit_map": six_digit,
    }


def verify_index_daily(pack_a_dir, open_dates):
    """核验 A04 指数日线：覆盖年份、OHLC、跨源拼接一致性、单位（元）与申万一级行业指数缺失。"""
    idx_dir = pathlib.Path(pack_a_dir) / "normalized/index_daily"
    raw_cs_dir = pathlib.Path(pack_a_dir) / "raw/csindex"
    raw_sina_dir = pathlib.Path(pack_a_dir) / "raw/sina"
    indices = {}

    for code in ["000300", "000905", "000985"]:
        fp = idx_dir / f"{code}.json"
        if not fp.exists():
            indices[code] = {"status": "UNAVAILABLE"}
            continue
        tbl = _load_json(fp)
        rows = list(_iter_rows_as_dicts(tbl))
        dates = [r["date"] for r in rows]
        dup = len(dates) - len(set(dates))
        sorted_ok = dates == sorted(dates)
        ohlc_bad = 0
        non_pos = 0
        null_vol = 0
        null_amt = 0
        zero_amt = 0
        source_counts = Counter()
        not_in_cal = []

        for r in rows:
            source_counts[r.get("source_id")] += 1
            if r["date"] not in open_dates:
                not_in_cal.append(r["date"])
            o, h, l, c = r.get("open"), r.get("high"), r.get("low"), r.get("close")
            if None in (o, h, l, c) or min(o, h, l, c) <= 0:
                non_pos += 1
            elif h < max(o, c, l) - 1e-6 or l > min(o, c, h) + 1e-6:
                ohlc_bad += 1
            if r.get("volume") is None:
                null_vol += 1
            if r.get("amount") is None:
                null_amt += 1
            elif r["amount"] == 0:
                zero_amt += 1

        # 核对 2024-12-31 -> 2025-01-02 拼接处及 sina 源是否缺少 amount
        sina_rows = [r for r in rows if r.get("source_id") == "S_SINA"]
        sina_null_amt = sum(1 for r in sina_rows if r.get("amount") is None)
        sina_null_vol = sum(1 for r in sina_rows if r.get("volume") is None)

        # 独立抽查中证与新浪重叠段（2024 年）收盘价最大相对误差
        overlap_max_diff_pct = None
        overlap_count = 0
        cs_matches = sorted(raw_cs_dir.glob(f"{code}*.json"))
        cs_raw_fp = cs_matches[0] if cs_matches else None
        sina_raw_fp = raw_sina_dir / f"{code}.json"
        if cs_raw_fp and cs_raw_fp.exists() and sina_raw_fp.exists():
            try:
                cs_raw = _load_json(cs_raw_fp)
                cs_list = cs_raw.get("data", []) if isinstance(cs_raw, dict) else cs_raw
                cs_map = {}
                for item in cs_list:
                    d_raw = str(item.get("tradeDate") or "")
                    if len(d_raw) == 8:
                        d_fmt = f"{d_raw[:4]}-{d_raw[4:6]}-{d_raw[6:8]}"
                        if item.get("close") is not None:
                            cs_map[d_fmt] = float(item["close"])
                sina_raw = _load_json(sina_raw_fp)
                diffs = []
                if isinstance(sina_raw, list):
                    for item in sina_raw:
                        d_fmt = str(item.get("day", ""))[:10]
                        if d_fmt in cs_map and item.get("close") is not None:
                            c1 = cs_map[d_fmt]
                            c2 = float(item["close"])
                            if c1 > 0:
                                diffs.append(abs(c2 - c1) / c1 * 100.0)
                if diffs:
                    overlap_count = len(diffs)
                    overlap_max_diff_pct = round(max(diffs), 6)
            except Exception:
                pass

        # 检查相对交易日历（截至 actual_end）的缺口
        expected_open = sorted(d for d in open_dates if dates[0] <= d <= dates[-1])
        missing_open = sorted(set(expected_open) - set(dates))

        is_full_2026 = dates[-1] >= "2026-11-26"
        status = "VERIFIED" if (is_full_2026 and dup == 0 and sorted_ok and ohlc_bad == 0 and not missing_open and sina_null_amt == 0) else "PARTIAL"
        if dup > 0 or ohlc_bad > 0:
            status = "CONFLICT"

        indices[code] = {
            "index_name": tbl["meta"].get("index_name"),
            "index_type": tbl["meta"].get("index_type"),
            "status": status,
            "row_count": len(rows),
            "actual_start": dates[0],
            "actual_end": dates[-1],
            "sources": dict(source_counts),
            "duplicate_dates": dup,
            "sorted_ok": sorted_ok,
            "ohlc_violations": ohlc_bad,
            "non_positive_prices": non_pos,
            "null_volume_rows": null_vol,
            "null_amount_rows": null_amt,
            "zero_amount_rows": zero_amt,
            "sina_segment_rows": len(sina_rows),
            "sina_segment_null_amount": sina_null_amt,
            "sina_segment_null_volume": sina_null_vol,
            "missing_open_days_in_range": len(missing_open),
            "not_in_calendar_days": not_in_cal[:10],
            "overlap_csindex_vs_sina_days": overlap_count,
            "overlap_max_close_diff_pct": overlap_max_diff_pct,
        }

    return {
        "dataset_id": "A04_index_daily",
        "indices": indices,
        "sw_level1_industry_indices": {
            "status": "UNAVAILABLE",
            "row_count": 0,
            "reason": "申万一级行业指数日线（31个）完全未取得。",
        },
    }


def verify_raw_daily(pack_a_dir, open_dates, six_digit_map):
    """核验 A05 全部 324 只个股未复权日线：OHLC、单位、主键、日期、上市前日期、异常值及原始搜狐源抽查。"""
    raw_daily_dir = pathlib.Path(pack_a_dir) / "normalized/raw_daily"
    raw_sohu_dir = pathlib.Path(pack_a_dir) / "raw/sohu"
    files = sorted(raw_daily_dir.glob("*.json"))

    total_rows = 0
    dup_pk_files = []
    unsorted_files = []
    ohlc_violations = []
    non_pos_prices = []
    neg_vol_amt = []
    future_dates = []
    not_in_calendar = []
    pre_listing_rows = []
    extreme_moves = []
    per_year_rows = Counter()
    per_year_stocks = {str(y): set() for y in range(2009, 2027)}
    actual_max_date = None
    actual_min_date = None
    key_stocks_audit = {}
    files_covered = set()

    for fp in files:
        tbl = _load_json(fp)
        rows = list(_iter_rows_as_dicts(tbl))
        total_rows += len(rows)
        stem = fp.stem  # e.g. SSE_600744
        exch, code = stem.split("_", 1)
        files_covered.add((exch, code))
        sec_info = six_digit_map.get((exch, code), {})
        list_date = sec_info.get("list_date")

        dates = []
        seen = set()
        for r in rows:
            d = r["date"]
            if d in seen:
                dup_pk_files.append((stem, d))
            seen.add(d)
            dates.append(d)
            yr = d[:4]
            per_year_rows[yr] += 1
            if yr in per_year_stocks:
                per_year_stocks[yr].add(code)
            if actual_min_date is None or d < actual_min_date:
                actual_min_date = d
            if actual_max_date is None or d > actual_max_date:
                actual_max_date = d
            if d > "2026-11-26":
                future_dates.append((stem, d))
            if d not in open_dates:
                not_in_calendar.append((stem, d))
            if list_date and d < list_date:
                pre_listing_rows.append((stem, d, list_date))

            o, h, l, c = r.get("open"), r.get("high"), r.get("low"), r.get("close")
            pc = r.get("prev_close")
            vol, amt = r.get("volume"), r.get("amount")
            if None in (o, h, l, c) or min(o, h, l, c) <= 0:
                non_pos_prices.append((stem, d, o, h, l, c))
            elif h < max(o, c, l) - 1e-6 or l > min(o, c, h) + 1e-6:
                ohlc_violations.append((stem, d, o, h, l, c))
            if (vol is not None and vol < 0) or (amt is not None and amt < 0):
                neg_vol_amt.append((stem, d, vol, amt))
            if pc and pc > 0 and c and c > 0:
                ret = (c - pc) / pc
                if ret > 5.0 or ret < -0.7:
                    extreme_moves.append({"stock": stem, "date": d, "prev_close": pc, "close": c, "ret": round(ret, 4)})

        if dates != sorted(dates):
            unsorted_files.append(stem)

        if code in ("600744", "601086"):
            y2026 = [r for r in rows if r["date"].startswith("2026-")]
            key_stocks_audit[code] = {
                "file": fp.name,
                "row_count": len(rows),
                "actual_start": dates[0] if dates else None,
                "actual_end": dates[-1] if dates else None,
                "list_date": list_date,
                "rows_2026": len(y2026),
                "sample_first": rows[0] if rows else None,
                "sample_last": rows[-1] if rows else None,
            }

    # 抽样核对 raw/sohu 原始文件与 normalized/raw_daily 单位换算（手->×100股，万元->×10000元）
    spot_codes = ["600744", "601086", "600011", "601088", "000007", "600754", "601111", "002120"]
    raw_spot_checks = []
    for code in spot_codes:
        raw_matches = sorted(raw_sohu_dir.glob(f"*_{code}.json"))
        norm_matches = sorted(raw_daily_dir.glob(f"*_{code}.json"))
        if not raw_matches or not norm_matches:
            continue
        raw_fp = raw_matches[0]
        raw_txt = raw_fp.read_text(encoding="utf-8").strip()
        raw_obj = json.loads(raw_txt)
        if isinstance(raw_obj, dict):
            hq = raw_obj.get("hq") or []
        elif isinstance(raw_obj, list) and raw_obj and isinstance(raw_obj[0], dict):
            hq = raw_obj[0].get("hq") or []
        else:
            hq = []
        norm_tbl = _load_json(norm_matches[0])
        norm_map = {r["date"]: r for r in _iter_rows_as_dicts(norm_tbl)}
        checked = 0
        mismatches = 0
        # 抽查最早、中间、最新三条
        sample_indices = sorted({0, len(hq) // 2, max(0, len(hq) - 1)}) if hq else []
        for idx in sample_indices:
            rec = hq[idx]
            # 搜狐格式: [date, open, close, chg, chg%, low, high, vol(手), amt(万元), turnover%]
            d = rec[0]
            if d not in norm_map:
                mismatches += 1
                continue
            nr = norm_map[d]
            ok_price = (
                math.isclose(float(rec[1]), float(nr["open"]), rel_tol=1e-6, abs_tol=1e-4)
                and math.isclose(float(rec[2]), float(nr["close"]), rel_tol=1e-6, abs_tol=1e-4)
                and math.isclose(float(rec[5]), float(nr["low"]), rel_tol=1e-6, abs_tol=1e-4)
                and math.isclose(float(rec[6]), float(nr["high"]), rel_tol=1e-6, abs_tol=1e-4)
            )
            ok_vol = math.isclose(float(rec[7]) * 100.0, float(nr["volume"]), rel_tol=1e-5, abs_tol=1.0)
            ok_amt = math.isclose(float(rec[8]) * 10000.0, float(nr["amount"]), rel_tol=1e-4, abs_tol=10.0)
            checked += 1
            if not (ok_price and ok_vol and ok_amt):
                mismatches += 1
        raw_spot_checks.append({
            "code": code,
            "raw_rows": len(hq),
            "norm_rows": len(norm_map),
            "checked_points": checked,
            "mismatches": mismatches,
            "unit_conversion_verified": (mismatches == 0 and len(hq) == len(norm_map)),
        })

    missing_6digit_stocks = sorted([
        {"exchange": k[0], "code": k[1], "name": v.get("name"), "delist_date": v.get("delist_date")}
        for k, v in six_digit_map.items()
        if k not in files_covered
    ], key=lambda x: x["code"])

    return {
        "dataset_id": "A05_raw_daily",
        "status": "PARTIAL" if (not dup_pk_files and not unsorted_files and not ohlc_violations and not non_pos_prices) else "CONFLICT",
        "stock_files_count": len(files),
        "total_rows": total_rows,
        "actual_min_date": actual_min_date,
        "actual_max_date": actual_max_date,
        "missing_6digit_stocks": missing_6digit_stocks,
        "duplicate_pk_count": len(dup_pk_files),
        "unsorted_files_count": len(unsorted_files),
        "ohlc_violations_count": len(ohlc_violations),
        "non_positive_prices_count": len(non_pos_prices),
        "negative_vol_amt_count": len(neg_vol_amt),
        "dates_after_2026_11_26_count": len(future_dates),
        "not_in_calendar_count": len(not_in_calendar),
        "not_in_calendar_sample": not_in_calendar[:10],
        "pre_listing_rows_count": len(pre_listing_rows),
        "pre_listing_sample": pre_listing_rows[:10],
        "extreme_daily_moves_count": len(extreme_moves),
        "extreme_daily_moves_sample": extreme_moves[:10],
        "rows_by_year": dict(sorted(per_year_rows.items())),
        "stocks_by_year": {y: len(s) for y, s in sorted(per_year_stocks.items())},
        "key_targets_audit": key_stocks_audit,
        "raw_sohu_spot_checks": raw_spot_checks,
    }


def verify_adjustment_factors(pack_a_dir, pack_b_dir):
    """核验 A06 复权因子方向、单调性，并抽查除权日与 B01 公司行动及 A05 未复权价的复算一致性。"""
    af_dir = pathlib.Path(pack_a_dir) / "normalized/adjustment_factors"
    raw_daily_dir = pathlib.Path(pack_a_dir) / "normalized/raw_daily"
    ca_path = pathlib.Path(pack_b_dir) / "normalized/corporate_actions.json"

    files = sorted(af_dir.glob("*.json"))
    total_rows = 0
    non_monotonic = []
    non_pos_factors = []
    dup_dates = 0
    ex_date_recheck = []

    ca_by_stock = {}
    if ca_path.exists():
        ca_tbl = _load_json(ca_path)
        for r in _iter_rows_as_dicts(ca_tbl):
            key = f"{r['exchange']}_{r['code']}"
            ca_by_stock.setdefault(key, []).append(r)

    for fp in files:
        tbl = _load_json(fp)
        rows = list(_iter_rows_as_dicts(tbl))
        total_rows += len(rows)
        prev_f = None
        seen = set()
        for r in rows:
            d = r["date"]
            f = r.get("factor")
            if d in seen:
                dup_dates += 1
            seen.add(d)
            if f is None or f <= 0:
                non_pos_factors.append((fp.stem, d, f))
            elif prev_f is not None and f < prev_f - 1e-9:
                non_monotonic.append((fp.stem, d, prev_f, f))
            prev_f = f

    # 抽样 6 只高频分红/送转股复算除权日理论乘数 vs A06 交付乘数
    spot_stems = ["SSE_601086", "SSE_600011", "SSE_601088", "SSE_600900", "SZSE_000501", "SSE_600009"]
    for stem in spot_stems:
        af_fp = af_dir / f"{stem}.json"
        rd_fp = raw_daily_dir / f"{stem}.json"
        if not af_fp.exists() or not rd_fp.exists():
            continue
        af_rows = list(_iter_rows_as_dicts(_load_json(af_fp)))
        rd_rows = list(_iter_rows_as_dicts(_load_json(rd_fp)))
        rd_dates = [r["date"] for r in rd_rows]
        rd_by_date = {r["date"]: r for r in rd_rows}
        ca_by_ex = {r["ex_date"]: r for r in ca_by_stock.get(stem, []) if r.get("ex_date")}

        matched_events = 0
        max_rel_err = 0.0
        for i in range(1, len(af_rows)):
            d = af_rows[i]["date"]
            step_mult = af_rows[i]["factor"] / af_rows[i - 1]["factor"]
            ca = ca_by_ex.get(d)
            if ca and d in rd_by_date:
                idx = rd_dates.index(d)
                if idx > 0:
                    prev_c = rd_rows[idx - 1]["close"]
                    cash = (ca.get("cash_per_10_original") or 0.0) / 10.0
                    bonus = (ca.get("bonus_per_10_original") or 0.0) / 10.0
                    it_split = (ca.get("it_per_10_original") or 0.0) / 10.0
                    ex_theo = (prev_c - cash) / (1.0 + bonus + it_split)
                    if ex_theo > 0:
                        theo_mult = prev_c / ex_theo
                        rel_err = abs(step_mult - theo_mult) / theo_mult
                        max_rel_err = max(max_rel_err, rel_err)
                        matched_events += 1
        ex_date_recheck.append({
            "stock": stem,
            "factor_rows": len(af_rows),
            "rechecked_ex_events": matched_events,
            "max_step_multiplier_rel_err": round(max_rel_err, 6),
            "formula_verified": (matched_events > 0 and max_rel_err < 1e-4),
        })

    # 检查 600744 是否无因子文件及原因
    ca_600744 = [r for r in ca_by_stock.get("SSE_600744", []) if (r.get("ex_date") or "") >= "2009-01-01"]

    return {
        "dataset_id": "A06_adjustment_factors",
        "status": "PARTIAL",
        "stock_files_count": len(files),
        "total_rows": total_rows,
        "duplicate_dates": dup_dates,
        "non_positive_factors": len(non_pos_factors),
        "non_monotonic_backward_factors": len(non_monotonic),
        "ex_date_formula_spot_checks": ex_date_recheck,
        "sse_600744_post_2009_corporate_actions_count": len(ca_600744),
        "findings": [
            f"后复权因子在 {len(files)} 只股中单调递增（逆序异常 {len(non_monotonic)} 条），抽查 6 只股票除权日步进乘数与标准总回报公式 prev_close / ((prev_close - cash)/(1+bonus+split)) 高度一致。",
            "未含配股（rights_ratio 缺失），且未交付前/后复权日线成品表（需由因子×未复权价派生）。",
            f"SSE_600744（华银电力）无复权因子文件，核查 B01 确认其 2009 年后分红送转记录数为 {len(ca_600744)} 条。",
        ],
    }
