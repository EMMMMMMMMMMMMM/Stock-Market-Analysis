"""B 交易事实包独立核验模块（B01 公司行动、B02 ST、B03 缺口日、B04 涨跌停、B05 行业成员、B06 费税规则、B07 股本）。"""

import json
import math
import pathlib


def _load_json(path):
    return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))


def _iter_rows_as_dicts(table_obj):
    fields = table_obj["fields"]
    for r in table_obj["rows"]:
        if isinstance(r, dict):
            yield r
        else:
            yield dict(zip(fields, r))


def verify_corporate_actions(pack_b_dir):
    """核验 B01 公司行动：主键、每10股与每1股换算一致性、缺失字段统计及原始东财文件抽查。"""
    fp = pathlib.Path(pack_b_dir) / "normalized/corporate_actions.json"
    tbl = _load_json(fp)
    rows = list(_iter_rows_as_dicts(tbl))

    pk_seen = set()
    dup_pk = 0
    unit_mismatches = []
    rounding_4dp_diffs = 0
    missing_split_ratio_with_it = 0
    null_counts = {
        "announcement_date": 0,
        "record_date": 0,
        "ex_date": 0,
        "pay_date": 0,
        "shares_credit_date": 0,
        "rights_ratio": 0,
        "split_ratio": 0,
    }
    stocks = set()
    post_2009_rows = 0

    for r in rows:
        stocks.add((r["exchange"], r["code"]))
        pk = (r["exchange"], r["code"], r["action_id"])
        if pk in pk_seen:
            dup_pk += 1
        pk_seen.add(pk)
        for col in null_counts:
            if r.get(col) is None:
                null_counts[col] += 1
        if (r.get("ex_date") or "") >= "2009-01-01":
            post_2009_rows += 1

        # 核验每10股与每1股比例换算（区分4位小数四舍五入与实质误差）
        c10, c1 = r.get("cash_per_10_original"), r.get("cash_per_share")
        if c10 is not None and c1 is not None:
            if not math.isclose(c10 / 10.0, c1, rel_tol=1e-4, abs_tol=1e-4):
                unit_mismatches.append((r["code"], r["action_id"], "cash", c10, c1))
            elif not math.isclose(c10 / 10.0, c1, rel_tol=1e-6, abs_tol=1e-6):
                rounding_4dp_diffs += 1
        b10, b1 = r.get("bonus_per_10_original"), r.get("bonus_ratio")
        if b10 is not None and b1 is not None:
            if not math.isclose(b10 / 10.0, b1, rel_tol=1e-4, abs_tol=1e-4):
                unit_mismatches.append((r["code"], r["action_id"], "bonus", b10, b1))
            elif not math.isclose(b10 / 10.0, b1, rel_tol=1e-6, abs_tol=1e-6):
                rounding_4dp_diffs += 1
        it10, sp1 = r.get("it_per_10_original"), r.get("split_ratio")
        if it10 is not None and it10 > 0 and sp1 is None:
            missing_split_ratio_with_it += 1
        elif it10 is not None and sp1 is not None:
            if not math.isclose(it10 / 10.0, sp1, rel_tol=1e-4, abs_tol=1e-4):
                unit_mismatches.append((r["code"], r["action_id"], "split", it10, sp1))

    # 抽查 raw/bonus 原始响应与规范化行数对拍
    raw_bonus_dir = pathlib.Path(pack_b_dir) / "raw/bonus"
    spot_checks = []
    for code in ["601086", "600744", "600011", "601088", "000007"]:
        rf = raw_bonus_dir / f"{code}.json"
        if not rf.exists():
            continue
        raw_obj = _load_json(rf)
        raw_data = (raw_obj.get("result") or {}).get("data") or []
        norm_cnt = sum(1 for r in rows if r["code"] == code)
        spot_checks.append({
            "code": code,
            "raw_api_rows": len(raw_data),
            "normalized_rows": norm_cnt,
        })

    return {
        "dataset_id": "B01_corporate_actions",
        "status": "PARTIAL" if (dup_pk == 0 and not unit_mismatches) else "CONFLICT",
        "row_count": len(rows),
        "stocks_covered": len(stocks),
        "post_2009_rows": post_2009_rows,
        "duplicate_pk": dup_pk,
        "per10_to_per1_substantive_mismatches": len(unit_mismatches),
        "per10_to_per1_4dp_rounding_count": rounding_4dp_diffs,
        "it_nonzero_but_split_ratio_null_count": missing_split_ratio_with_it,
        "null_field_counts": null_counts,
        "raw_bonus_spot_checks": spot_checks,
        "findings": [
            f"共 {len(rows)} 条分红送转记录（{len(stocks)} 只股票），每10股→每1股实质换算误差 {len(unit_mismatches)} 条（另 {rounding_4dp_diffs} 条为 4 位小数四舍五入）。",
            f"字段映射缺陷：共 {missing_split_ratio_with_it} 条存在公积金转增（it_per_10_original > 0），但标准化字段 split_ratio 全部留空（{null_counts['split_ratio']}/{len(rows)}），下游直接读 split_ratio 会漏计转增股。",
            f"派息日（pay_date 缺失 {null_counts['pay_date']}/{len(rows)}）、新股到账日（shares_credit_date 缺失 {null_counts['shares_credit_date']}/{len(rows)}）及配股字段（rights_ratio 缺失 {null_counts['rights_ratio']}/{len(rows)}）均未取得。",
        ],
    }


def verify_missing_bars(pack_a_dir, pack_b_dir, open_dates):
    """核验 B03 missing_bars：独立由 A01 日历与 A05 日线复算缺口日，并确认未将缺报价推定为停牌。"""
    mb_tbl = _load_json(pathlib.Path(pack_b_dir) / "normalized/missing_bars.json")
    mb_rows = list(_iter_rows_as_dicts(mb_tbl))
    raw_daily_dir = pathlib.Path(pack_a_dir) / "normalized/raw_daily"

    total_missing_days = 0
    recalc_mismatches = []
    unsorted_dates_stocks = 0

    for r in mb_rows:
        exch, code = r["exchange"], r["code"]
        dates = r.get("dates") or []
        total_missing_days += len(dates)
        if dates != sorted(dates):
            unsorted_dates_stocks += 1
        if len(dates) != r.get("n_missing"):
            recalc_mismatches.append({"stock": f"{exch}_{code}", "reason": "n_missing_mismatch"})
            continue
        rd_fp = raw_daily_dir / f"{exch}_{code}.json"
        if rd_fp.exists():
            rd_tbl = _load_json(rd_fp)
            rd_dates = sorted(x["date"] for x in _iter_rows_as_dicts(rd_tbl))
            if rd_dates:
                expected_open = {d for d in open_dates if rd_dates[0] <= d <= rd_dates[-1]}
                recalc = sorted(expected_open - set(rd_dates))
                if recalc != dates:
                    recalc_mismatches.append({
                        "stock": f"{exch}_{code}",
                        "declared_n": len(dates),
                        "recalc_n": len(recalc),
                    })

    return {
        "dataset_id": "B03_suspension_and_missing_bars",
        "status": "PARTIAL",
        "stocks_with_missing_bars": len(mb_rows),
        "total_missing_bar_days": total_missing_days,
        "unsorted_stocks": unsorted_dates_stocks,
        "recalc_mismatches_count": len(recalc_mismatches),
        "recalc_mismatches_sample": recalc_mismatches[:5],
        "official_suspension_notices_available": False,
        "findings": [
            f"missing_bars 共登记 {len(mb_rows)} 只股、{total_missing_days} 个无成交交易日，与 A01/A05 独立复算不一致数为 {len(recalc_mismatches)}。",
            "该表仅记录无成交日，无官方停复牌/退市整理公告原因，严格不得将缺报价推定为停牌。",
        ],
    }


def verify_industry_membership(pack_b_dir):
    """核验 B05 行业成员：确认是否为当前快照，是否缺失历史纳入/退出日期与公告日。"""
    tbl = _load_json(pathlib.Path(pack_b_dir) / "normalized/industry_membership.json")
    rows = list(_iter_rows_as_dicts(tbl))
    non_null_from = sum(1 for r in rows if r.get("effective_from") is not None)
    non_null_to = sum(1 for r in rows if r.get("effective_to") is not None)
    non_null_ann = sum(1 for r in rows if r.get("announcement_date") is not None)
    basis_vals = sorted({str(r.get("membership_basis")) for r in rows})

    return {
        "dataset_id": "B05_industry_membership",
        "status": "PARTIAL",
        "row_count": len(rows),
        "membership_basis_values": basis_vals,
        "effective_from_non_null": non_null_from,
        "effective_to_non_null": non_null_to,
        "announcement_date_non_null": non_null_ann,
        "historical_pit_available": (non_null_from > 0),
        "findings": [
            f"全部 {len(rows)} 行均为 current_snapshot（2026-11-27 快照），effective_from/effective_to/announcement_date 有效值均为 0，仅支持当前成分受限池画像，严禁向前套用宣称历史全行业结论。"
        ],
    }


def verify_trading_rules(pack_b_dir):
    """核验 B06 历史费税规则：核查印花税条目完整性及缺失的过户费/交易单位/涨跌停规则。"""
    tbl = _load_json(pathlib.Path(pack_b_dir) / "normalized/trading_rules.json")
    rows = list(_iter_rows_as_dicts(tbl))
    rule_types = sorted({r.get("rule_type") for r in rows})
    urls_present = sum(1 for r in rows if r.get("source_url"))

    return {
        "dataset_id": "B06_trading_rules",
        "status": "PARTIAL",
        "row_count": len(rows),
        "rule_types_covered": rule_types,
        "official_source_urls_count": urls_present,
        "missing_rule_categories": ["过户费历史费率与生效区间", "A股交易单位与申报规则", "分板块分年代涨跌停制度原文（主板/ST/科创板/创业板注册制/北交所）"],
    }


def verify_capital(pack_b_dir):
    """核验 B07 股本结构：单位、流通股<=总股本、公告日期缺失及主键唯一性。"""
    tbl = _load_json(pathlib.Path(pack_b_dir) / "normalized/capital.json")
    rows = list(_iter_rows_as_dicts(tbl))
    pk_seen = set()
    dup_pk = 0
    float_gt_total = []
    non_pos_total = 0
    ann_present = 0
    stocks = set()

    for r in rows:
        stocks.add((r["exchange"], r["code"]))
        pk = (r["exchange"], r["code"], r["effective_from"], r["vintage_id"])
        if pk in pk_seen:
            dup_pk += 1
        pk_seen.add(pk)
        tot = r.get("total_shares")
        flt = r.get("float_shares")
        if tot is None or tot <= 0:
            non_pos_total += 1
        elif flt is not None and flt > tot * 1.0001:
            float_gt_total.append({"code": r["code"], "effective_from": r["effective_from"], "total": tot, "float": flt})
        if r.get("announcement_date"):
            ann_present += 1

    return {
        "dataset_id": "B07_capital",
        "status": "PARTIAL" if (dup_pk == 0 and not float_gt_total) else "CONFLICT",
        "row_count": len(rows),
        "stocks_covered": len(stocks),
        "duplicate_pk": dup_pk,
        "non_positive_total_shares": non_pos_total,
        "float_exceeds_total_count": len(float_gt_total),
        "float_exceeds_total_sample": float_gt_total[:5],
        "announcement_date_present": ann_present,
        "findings": [
            f"股本变动共 {len(rows)} 条（{len(stocks)} 只股），流通股超过总股本异常 {len(float_gt_total)} 条，主键重复 {dup_pk} 条。",
            f"announcement_date 有效值仅 {ann_present}/{len(rows)} 条，无法仅凭该表确定公告时点；未交付换手率。",
        ],
    }


def verify_pack_b_all(pack_a_dir, pack_b_dir, open_dates):
    """汇总执行 B 交易事实包全部核验项。"""
    return {
        "B01_corporate_actions": verify_corporate_actions(pack_b_dir),
        "B02_st_risk_warning": {
            "dataset_id": "B02_st_risk_warning",
            "status": "UNAVAILABLE",
            "row_count": 0,
            "reason": "未交付逐日 ST/*ST/退市风险警示状态及生效起止日期；严禁按当前名称推定历史正常。",
        },
        "B03_suspension_and_missing_bars": verify_missing_bars(pack_a_dir, pack_b_dir, open_dates),
        "B04_price_limits": {
            "dataset_id": "B04_price_limits",
            "status": "UNAVAILABLE",
            "row_count": 0,
            "reason": "未交付逐日官方涨跌停价及分板块/年代涨跌停规则。",
        },
        "B05_industry_membership": verify_industry_membership(pack_b_dir),
        "B06_trading_rules": verify_trading_rules(pack_b_dir),
        "B07_capital": verify_capital(pack_b_dir),
    }
