"""v2 数据补数闭环专项核验模块：逐项审计 GAP-01～GAP-13 修复效果与零伪造合规性。"""

from __future__ import annotations

import json
import pathlib
from typing import Any

from scripts.seasonal_intake.verify_pack_c import _check_month_end

TEN_CITIES = ["北京", "上海", "广州", "深圳", "武汉", "重庆", "南京", "杭州", "呼和浩特", "太原"]


def _load_tbl(path: pathlib.Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """读取紧凑两段式或字典列表 JSON 表，返回 (meta, 行字典列表)。"""
    obj = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(obj, dict) and "fields" in obj and "rows" in obj:
        fields = obj["fields"]
        rows = [dict(zip(fields, r)) if isinstance(r, list) else r for r in obj["rows"]]
        return obj.get("meta") or {}, rows
    return {}, obj if isinstance(obj, list) else []


def audit_v2_pack_a(pack_a_norm: pathlib.Path, pack_a_raw: pathlib.Path) -> dict[str, Any]:
    """核验 Pack A 增量补齐项：日历北交过滤、18年节假日、541股池、31个申万一级指数及搜狐缺口修补。"""
    _, cal_rows = _load_tbl(pack_a_norm / "calendar.json")
    bse_pre_2021 = [
        r["date"] for r in cal_rows
        if r["date"] < "2021-11-15" and r.get("is_open") and "BSE" in str(r.get("exchange") or r.get("open_exchanges") or "")
    ]

    _, hol_rows = _load_tbl(pack_a_norm / "holidays.json")
    years_cov = sorted({int(r.get("holiday_year") or r.get("year")) for r in hol_rows})
    qingming_years = sorted({int(r.get("holiday_year") or r.get("year")) for r in hol_rows if "清明" in str(r.get("holiday_name") or "")})

    _, sec_rows = _load_tbl(pack_a_norm / "securities.json")
    non_6 = [r["code"] for r in sec_rows if len(str(r.get("code") or "")) != 6 or not str(r.get("code") or "").isdigit()]

    sw_files = sorted((pack_a_norm / "index_daily/sw_l1").glob("*.json")) if (pack_a_norm / "index_daily/sw_l1").exists() else []
    bm_stats = {}
    for code in ("000300", "000905", "000985"):
        fp = pack_a_norm / f"index_daily/{code}.json"
        if fp.exists():
            _, rows = _load_tbl(fp)
            amt_2025_26 = sum(1 for r in rows if r["date"] >= "2025-01-01" and r.get("amount") and float(r["amount"]) > 0)
            bm_stats[code] = {"rows": len(rows), "first": rows[0]["date"], "last": rows[-1]["date"], "amt_2025_26_rows": amt_2025_26}

    # 抽检原搜狐全局漏日（2013-05-27、2019-06-17、2019-07-01）在全池日线中的恢复覆盖数
    hole_dates = {"2013-05-27": 0, "2013-05-28": 0, "2019-06-17": 0, "2019-07-01": 0}
    rd_files = sorted((pack_a_norm / "raw_daily").glob("*.json"))
    for fp in rd_files:
        _, rows = _load_tbl(fp)
        dset = {r["date"] for r in rows}
        for hd in hole_dates:
            if hd in dset:
                hole_dates[hd] += 1

    excl_fp = pack_a_raw / "raw/excluded_non_6digit_v1.json"
    excl_obj = json.loads(excl_fp.read_text(encoding="utf-8")) if excl_fp.exists() else []
    excl_cnt = len(excl_obj) if isinstance(excl_obj, list) else len(excl_obj.get("excluded", []))

    checks = {
        "gap13_calendar_days": len(cal_rows),
        "gap13_bse_pre_2021_errors": len(bse_pre_2021),
        "gap13_holiday_years_count": len(years_cov),
        "gap13_qingming_years_count": len(qingming_years),
        "securities_count": len(sec_rows),
        "non_6digit_remaining": len(non_6),
        "excluded_non_6digit_documented": excl_cnt,
        "gap07_sw_l1_files_count": len(sw_files),
        "gap07_benchmark_stats": bm_stats,
        "raw_daily_files_count": len(rd_files),
        "gap04_sohu_hole_recovery_counts": hole_dates,
    }
    passed = (
        len(bse_pre_2021) == 0
        and len(years_cov) == 18
        and len(qingming_years) >= 17
        and len(non_6) == 0
        and len(sw_files) == 31
        and all(v > 250 for v in hole_dates.values())
    )
    checks["status"] = "PASS" if passed else "FAIL"
    return checks


def audit_v2_pack_b(pack_b_norm: pathlib.Path, pack_a_norm: pathlib.Path) -> dict[str, Any]:
    """核验 Pack B 修复项：B01 送转配股/派息日、B05 PIT 申万、B02/B04 逐日 ST 与涨跌停及 B03 停牌。"""
    # GAP-01: corporate_actions
    _, ca_rows = _load_tbl(pack_b_norm / "corporate_actions.json")
    split_bad = [r for r in ca_rows if (r.get("it_per_10_original") or 0) > 0 and float(r.get("split_ratio") or 0) <= 0]
    pay_filled = sum(1 for r in ca_rows if r.get("pay_date"))
    credit_filled = sum(1 for r in ca_rows if r.get("shares_credit_date"))
    rights_rows = [r for r in ca_rows if (r.get("rights_ratio") or 0) > 0 and (r.get("rights_price") or 0) > 0]

    # 抽检 2009 年起研究样本内配股复权因子一致性（验证 TERP 乘子已写入 adjustment_factors）
    rights_af_checked = 0
    for rr in [r for r in rights_rows if (r.get("ex_date") or "") > "2009-01-05"]:
        af_fp = pack_a_norm / f"adjustment_factors/{rr['exchange']}_{rr['code']}.json"
        rd_fp = pack_a_norm / f"raw_daily/{rr['exchange']}_{rr['code']}.json"
        if af_fp.exists() and rd_fp.exists() and rr.get("ex_date"):
            _, af_r = _load_tbl(af_fp)
            if any(x["date"] == rr["ex_date"] for x in af_r):
                rights_af_checked += 1

    # GAP-02: industry_membership PIT 重叠校验
    _, ind_rows = _load_tbl(pack_b_norm / "industry_membership.json")
    by_code: dict[str, list[dict[str, Any]]] = {}
    for r in ind_rows:
        by_code.setdefault(r["code"], []).append(r)
    ind_overlaps = 0
    for code, segs in by_code.items():
        segs_s = sorted(segs, key=lambda x: x["effective_from"])
        for i in range(len(segs_s) - 1):
            ef_next = segs_s[i + 1]["effective_from"]
            et_cur = segs_s[i].get("effective_to") or "9999-12-31"
            if et_cur >= ef_next:
                ind_overlaps += 1
    fab_ann = sum(1 for r in ind_rows if r.get("announcement_date") is not None)

    # GAP-03: price_limits & st_daily 零伪造与边界检查
    pl_files = sorted((pack_b_norm / "price_limits").glob("*.json")) if (pack_b_norm / "price_limits").exists() else []
    pl_total, pl_known, pl_null_st, fab_unknown_st_limits, close_breaches = 0, 0, 0, 0, 0
    for fp in pl_files:
        _, pl_rows = _load_tbl(fp)
        rd_fp = pack_a_norm / f"raw_daily/{fp.name}"
        close_by_d = {x["date"]: x["close"] for x in _load_tbl(rd_fp)[1]} if rd_fp.exists() else {}
        for r in pl_rows:
            pl_total += 1
            if r.get("limit_up") is not None:
                pl_known += 1
                c = close_by_d.get(r["date"])
                if c is not None and not r.get("no_limit"):
                    if c > float(r["limit_up"]) + 0.015 or c < float(r["limit_down"]) - 0.015:
                        close_breaches += 1
            elif r.get("is_st") is None and not r.get("no_limit"):
                pl_null_st += 1
            # 主板/核准制创业板未知 ST 若强行给出涨跌停则违规
            if r.get("is_st") is None and r.get("limit_pct") in (0.05, 0.10):
                fab_unknown_st_limits += 1

    # GAP-04: suspension_records & missing_bars
    _, susp_rows = _load_tbl(pack_b_norm / "suspension_records.json")
    _, mb_rows = _load_tbl(pack_b_norm / "missing_bars.json")
    em_tfp_matched = sum(1 for r in susp_rows if "S_EM_TFP" in str(r.get("source_id") or ""))

    # GAP-05 & GAP-06
    _, rule_rows = _load_tbl(pack_b_norm / "trading_rules.json")
    _, cap_rows = _load_tbl(pack_b_norm / "capital.json")
    rule_ids = {r["rule_id"] for r in rule_rows}
    cap_codes = {r["code"] for r in cap_rows}

    res = {
        "gap01_ca_rows": len(ca_rows),
        "gap01_split_ratio_errors": len(split_bad),
        "gap01_pay_date_filled": pay_filled,
        "gap01_shares_credit_date_filled": credit_filled,
        "gap01_rights_rows": len(rights_rows),
        "gap01_rights_af_verified": rights_af_checked,
        "gap02_industry_rows": len(ind_rows),
        "gap02_industry_covered_stocks": len(by_code),
        "gap02_pit_interval_overlaps": ind_overlaps,
        "gap02_fabricated_ann_dates": fab_ann,
        "gap03_price_limit_files": len(pl_files),
        "gap03_total_rows": pl_total,
        "gap03_known_limit_rows": pl_known,
        "gap03_unknown_st_null_rows": pl_null_st,
        "gap03_fabricated_unknown_st_limits": fab_unknown_st_limits,
        "gap03_close_outside_bounds": close_breaches,
        "gap04_missing_bar_stocks": len(mb_rows),
        "gap04_suspension_intervals": len(susp_rows),
        "gap04_em_tfp_official_matched": em_tfp_matched,
        "gap05_trading_rules_count": len(rule_rows),
        "gap05_has_2023_stamp_duty": "stamp_duty_2023" in rule_ids,
        "gap06_capital_stocks": len(cap_codes),
    }
    passed = (
        len(split_bad) == 0
        and pay_filled > 1000
        and len(rights_rows) > 0
        and len(by_code) >= 520
        and ind_overlaps == 0
        and fab_ann == 0
        and fab_unknown_st_limits == 0
        and len(rule_rows) >= 8
    )
    res["status"] = "PASS" if passed else "FAIL"
    return res


def audit_v2_pack_c(pack_c_norm: pathlib.Path, pack_c_raw: pathlib.Path) -> dict[str, Any]:
    """核验 Pack C 修复项：全10城再分析与预报分表、C01/C04月末日与发布日、C03煤炭扩展、C05政策与定期报告。"""
    # GAP-08: 天气分表与 10 城校验
    _, wr_rows = _load_tbl(pack_c_norm / "C02_weather_reanalysis.json")
    _, wf_rows = _load_tbl(pack_c_norm / "C02_weather_forecasts.json")
    wr_cities = sorted({r["region"] for r in wr_rows})
    wf_cities = sorted({r["region"] for r in wf_rows})
    raw_weather_errors = 0
    if (pack_c_raw / "weather").exists():
        for fp in (pack_c_raw / "weather").glob("*.json"):
            obj = json.loads(fp.read_text(encoding="utf-8"))
            if isinstance(obj, dict) and obj.get("error"):
                raw_weather_errors += 1

    # GAP-09: C01 / C04 月末日期与统计局发布日期校验
    month_end_errors = 0
    pub_matched_counts = {}
    for fn in [
        "C01_electricity_society.json",
        "C01_electricity_by_sector.json",
        "C01_power_generation.json",
        "C04_retail_sales.json",
        "C04_travel_consumption_emi.json",
    ]:
        fp = pack_c_norm / fn
        if not fp.exists():
            continue
        _, rows = _load_tbl(fp)
        pub_matched_counts[fn] = {"rows": len(rows), "with_published_date": sum(1 for r in rows if r.get("published_date"))}
        for r in rows:
            if r.get("frequency") == "monthly" and not _check_month_end(str(r.get("period_label") or ""), str(r.get("period_end") or "")):
                month_end_errors += 1

    # GAP-10: C03 煤炭扩展
    _, cm_rows = _load_tbl(pack_c_norm / "C03_coal_market_series.json")
    _, ch_rows = _load_tbl(pack_c_norm / "C03_heating_schedule.json")

    # GAP-11: C05 政策事件与公司定期报告
    _, ev_rows = _load_tbl(pack_c_norm / "C05_events.json")
    _, rep_rows = _load_tbl(pack_c_norm / "C05_company_reports.json")

    res = {
        "gap08_reanalysis_cities": wr_cities,
        "gap08_reanalysis_rows": len(wr_rows),
        "gap08_forecast_cities": wf_cities,
        "gap08_forecast_rows": len(wf_rows),
        "gap08_raw_weather_errors": raw_weather_errors,
        "gap09_month_end_errors": month_end_errors,
        "gap09_series_stats": pub_matched_counts,
        "gap10_coal_market_rows": len(cm_rows),
        "gap10_heating_cities": len(ch_rows),
        "gap11_policy_events": len(ev_rows),
        "gap11_company_reports": len(rep_rows),
        "gap11_company_report_codes": len({r["code"] for r in rep_rows}),
    }
    passed = (
        len(wr_cities) == 10
        and len(wf_cities) == 10
        and raw_weather_errors == 0
        and month_end_errors == 0
        and len(cm_rows) > 1000
        and len(ch_rows) == 10
        and len(ev_rows) >= 15
        and len(rep_rows) > 5000
    )
    res["status"] = "PASS" if passed else "FAIL"
    return res
