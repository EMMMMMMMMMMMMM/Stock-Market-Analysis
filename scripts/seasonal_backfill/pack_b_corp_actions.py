"""B 交易事实包：B01 公司行动（修复 split_ratio + 补齐派息日/到账日 + 补齐配股）、B07 股本变更与 A06 复权因子重算。"""

from __future__ import annotations

import math
import pathlib
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any

from scripts.seasonal_backfill.common import (
    iter_table_dicts,
    load_v1_table_dicts,
    now_cn_iso,
    read_json,
    retry_call,
    write_compact_table,
    write_json,
)

HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
_CNINFO_V8_LOCK = threading.Lock()
_CNINFO_V8_VM = None


def _get_cninfo_mcode() -> str:
    """线程安全单例 V8 上下文生成巨潮 webapi 鉴权 Accept-Enckey（避免多线程初始化 MiniRacer 崩溃）。"""
    global _CNINFO_V8_VM
    with _CNINFO_V8_LOCK:
        if _CNINFO_V8_VM is None:
            import py_mini_racer
            from akshare.stock.finance.stock_allotment_cninfo import _get_file_content_cninfo
            _CNINFO_V8_VM = py_mini_racer.MiniRacer()
            _CNINFO_V8_VM.eval(_get_file_content_cninfo("cninfo.js"))
        return str(_CNINFO_V8_VM.call("getResCode1"))


def _cninfo_post(url: str, params: dict[str, str]) -> list[dict[str, Any]]:
    """调用巨潮 webapi POST 并返回 records 列表。"""
    import requests
    headers = {
        "Accept": "*/*", "Accept-Enckey": _get_cninfo_mcode(), "Content-Length": "0",
        "Host": "webapi.cninfo.com.cn", "Origin": "https://webapi.cninfo.com.cn",
        "Referer": "https://webapi.cninfo.com.cn/", "X-Requested-With": "XMLHttpRequest",
        "User-Agent": HEADERS["User-Agent"],
    }
    r = requests.post(url, params=params, headers=headers, timeout=12)
    return r.json().get("records") or []


def _to_date_str(v: Any) -> str | None:
    """将各种日期/NaT 值转为 YYYY-MM-DD 或 None。"""
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return None
    s = str(v).strip()
    if not s or s.lower() in ("nan", "nat", "none", "null", "-"):
        return None
    if len(s) >= 10 and s[:4].isdigit() and s[4] == "-":
        return s[:10]
    return None


def _parse_rights_per_10(v: Any) -> float | None:
    """解析配股比例（兼容数字 2.5 或文本 '10配2.5'，统一返回每10股配股数）。"""
    import re
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return None
    f = _to_float(v)
    if f is not None:
        return f
    m = re.search(r"10配([\d.]+)", str(v))
    return float(m.group(1)) if m else None


def _to_float(v: Any) -> float | None:
    """安全转浮点数，无效值返回 None。"""
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return None
    try:
        return float(v)
    except Exception:
        return None


def _fetch_cninfo_div_one(code: str, cache_dir: pathlib.Path) -> tuple[str, list[dict[str, Any]]]:
    """按证券代码查询并缓存巨潮分红派息明细（单 V8 鉴权 + 并发 HTTP POST，含派息日与股份到账日）。"""
    fp = cache_dir / f"{code}.json"
    if fp.exists():
        return code, read_json(fp)
    try:
        records = _cninfo_post("https://webapi.cninfo.com.cn/api/sysapi/p_sysapi1139", {"scode": code})
        recs = [{
            "announcement_date": _to_date_str(row.get("F006D")),
            "div_type": str(row.get("F044V") or ""),
            "bonus_10": _to_float(row.get("F010N")),
            "split_10": _to_float(row.get("F011N")),
            "cash_10": _to_float(row.get("F012N")),
            "record_date": _to_date_str(row.get("F018D")),
            "ex_date": _to_date_str(row.get("F020D")),
            "pay_date": _to_date_str(row.get("F023D")),
            "shares_credit_date": _to_date_str(row.get("F025D")),
            "plan_profile": str(row.get("F007V") or ""),
            "report_time": str(row.get("F001V") or ""),
        } for row in records]
        write_json(fp, recs)
        return code, recs
    except Exception:
        return code, []


def _fetch_em_bonus_for_new(exch: str, code: str, cache_dir: pathlib.Path) -> list[dict[str, Any]]:
    """为新增 PIT 标的拉取东财分红送配明细（RPT_SHAREBONUS_DET）。"""
    import requests
    fp = cache_dir / f"{code}.json"
    if fp.exists():
        return read_json(fp)
    data = retry_call(
        lambda c=code: requests.get(
            "https://datacenter-web.eastmoney.com/api/data/v1/get",
            params={"reportName": "RPT_SHAREBONUS_DET", "columns": "ALL", "filter": f'(SECURITY_CODE="{c}")', "pageSize": 200},
            headers=HEADERS,
            timeout=15,
        ).json(),
        label=f"em_bonus_{code}",
    )
    rows = (data.get("result") or {}).get("data") or []
    out = []
    for it in rows:
        ex_d = _to_date_str(it.get("EX_DIVIDEND_DATE"))
        rep_d = _to_date_str(it.get("REPORT_DATE"))
        cash10 = _to_float(it.get("PRETAX_BONUS_RMB"))
        bon10 = _to_float(it.get("BONUS_IT_RATIO"))
        send10 = _to_float(it.get("BONUS_RATIO"))
        it10 = _to_float(it.get("IT_RATIO"))
        # RPT_SHAREBONUS_DET: BONUS_RATIO=送股, IT_RATIO=转增
        if send10 is None and it10 is None and bon10 is not None:
            send10, it10 = bon10, 0.0
        out.append({
            "exchange": exch, "code": code,
            "action_id": f"{ex_d or rep_d or 'NA'}_{rep_d or 'NA'}",
            "announcement_date": _to_date_str(it.get("IMPL_PLAN_PROFILE_DATE") or it.get("NOTICE_DATE")),
            "announcement_time": None, "time_precision": "date",
            "record_date": _to_date_str(it.get("EQUITY_RECORD_DATE")),
            "ex_date": ex_d, "pay_date": _to_date_str(it.get("PAY_CASH_DATE")),
            "shares_credit_date": None,
            "cash_per_share": round(cash10 / 10.0, 6) if cash10 is not None else None,
            "bonus_ratio": round(send10 / 10.0, 6) if send10 is not None else 0.0,
            "split_ratio": round(it10 / 10.0, 6) if it10 is not None else 0.0,
            "rights_ratio": None, "rights_price": None,
            "cash_per_10_original": cash10, "bonus_per_10_original": send10 or 0.0, "it_per_10_original": it10 or 0.0,
            "plan_profile": it.get("IMPL_PLAN_PROFILE"),
            "status": it.get("ASSIGN_PROGRESS"),
            "report_date": rep_d, "source_url": None, "source_id": "S_EM_BONUS",
        })
    write_json(fp, out)
    return out


def _fetch_allotment_rows(sec_map: dict[str, dict[str, Any]], raw_dir: pathlib.Path) -> list[dict[str, Any]]:
    """从东财配股总表与巨潮配股明细抓取目标池全部配股事件（补齐 rights_ratio / rights_price）。"""
    em_pg_fp = raw_dir / "em_allotment_all.json"
    if em_pg_fp.exists():
        em_pg_recs = read_json(em_pg_fp)
    else:
        import akshare as ak
        import pandas as pd
        df_pg = retry_call(ak.stock_pg_em, label="stock_pg_em")
        em_pg_recs = []
        for _, r in df_pg.iterrows():
            em_pg_recs.append({
                k: (None if pd.isna(v) else str(v) if ("日期" in k or "日" in k or "代码" in k or "简称" in k or "比例" in k) else _to_float(v))
                for k, v in r.items()
            })
        write_json(em_pg_fp, em_pg_recs)

    target_codes = {s["code"]: s["exchange"] for s in sec_map.values()}
    matched_codes = sorted({str(r["股票代码"]).zfill(6) for r in em_pg_recs if str(r.get("股票代码", "")).zfill(6) in target_codes})
    cn_allot_dir = raw_dir / "cninfo_allotment"
    cn_allot_dir.mkdir(parents=True, exist_ok=True)

    cn_by_code: dict[str, list[dict[str, Any]]] = {}
    for code in matched_codes:
        fp = cn_allot_dir / f"{code}.json"
        if fp.exists():
            cn_by_code[code] = read_json(fp)
            continue
        try:
            records = _cninfo_post(
                "https://webapi.cninfo.com.cn/api/stock/p_stock2232",
                {"scode": code, "sdate": "1970-01-01", "edate": "2222-02-22"},
            )
            recs = [{
                "announcement_date": _to_date_str(row.get("DECLAREDATE")),
                "record_date": _to_date_str(row.get("F011D")),
                "ex_date": _to_date_str(row.get("F012D")),
                "shares_credit_date": _to_date_str(row.get("F038D")),
                "rights_price": _to_float(row.get("F005N")),
                "rights_per_10": _parse_rights_per_10(row.get("F004N")),
            } for row in records]
            write_json(fp, recs)
            cn_by_code[code] = recs
            time.sleep(0.08)
        except Exception:
            cn_by_code[code] = []

    out_rows = []
    seen_keys: set[tuple[str, str]] = set()
    # 先吸收巨潮明细（带精准除权基准日），再用东财配股总表兜底补全
    for code, recs in cn_by_code.items():
        exch = target_codes[code]
        for rec in recs:
            ex_d = rec.get("ex_date") or rec.get("record_date")
            r10 = rec.get("rights_per_10")
            rp = rec.get("rights_price")
            if not ex_d or r10 is None or rp is None:
                continue
            rr = round(r10 / 10.0, 6)
            pk = (code, ex_d)
            if pk in seen_keys:
                continue
            seen_keys.add(pk)
            out_rows.append({
                "exchange": exch, "code": code, "action_id": f"RIGHTS_{ex_d}",
                "announcement_date": rec.get("announcement_date"), "announcement_time": None, "time_precision": "date",
                "record_date": rec.get("record_date"), "ex_date": ex_d, "pay_date": None,
                "shares_credit_date": rec.get("shares_credit_date"),
                "cash_per_share": None, "bonus_ratio": None, "split_ratio": None,
                "rights_ratio": rr, "rights_price": rp,
                "cash_per_10_original": None, "bonus_per_10_original": None, "it_per_10_original": None,
                "plan_profile": f"10配{r10:.2f}股(每股配股价{rp:.2f}元)",
                "status": "实施配股", "report_date": None, "source_url": None,
                "source_id": "S_CNINFO_ALLOTMENT", "action_type": "配股",
            })

    for it in em_pg_recs:
        code = str(it.get("股票代码", "")).zfill(6)
        if code not in target_codes:
            continue
        rec_d = _to_date_str(it.get("股权登记日"))
        pay_end = _to_date_str(it.get("缴款截止日期"))
        # 若巨潮未覆盖且同年度无重叠，用东财兜底补全
        if rec_d and any(c == code and ed[:4] == rec_d[:4] for c, ed in seen_keys):
            continue
        r10 = _parse_rights_per_10(it.get("配股比例"))
        rp = _to_float(it.get("配股价"))
        if r10 is None or rp is None or not rec_d:
            continue
        rr = round(r10 / 10.0, 6)
        out_rows.append({
            "exchange": target_codes[code], "code": code, "action_id": f"RIGHTS_EM_{rec_d}",
            "announcement_date": None, "announcement_time": None, "time_precision": "date",
            "record_date": rec_d, "ex_date": _to_date_str(it.get("上市日")) or pay_end or rec_d,
            "pay_date": None, "shares_credit_date": _to_date_str(it.get("上市日")),
            "cash_per_share": None, "bonus_ratio": None, "split_ratio": None,
            "rights_ratio": rr, "rights_price": rp,
            "cash_per_10_original": None, "bonus_per_10_original": None, "it_per_10_original": None,
            "plan_profile": f"10配{r10:.2f}股(每股配股价{rp:.2f}元,东财)",
            "status": "实施配股", "report_date": None, "source_url": None,
            "source_id": "S_EM_ALLOTMENT", "action_type": "配股",
        })
    return out_rows


def build_b01_and_a06(pack_b: pathlib.Path, pack_a: pathlib.Path, sec_map: dict[str, dict[str, Any]]) -> dict[str, dict[str, list[dict[str, Any]]]]:
    """重构 B01 公司行动总表（修复 split_ratio + 补派息日/到账日 + 补配股）并重算 A06 后复权因子。"""
    raw_dir = pack_b / "raw"
    _, _, v1_ca = load_v1_table_dicts("pack_B/corporate_actions.json")
    v1_codes = {str(r["code"]) for r in v1_ca}

    all_ca = [dict(r, action_type="分红送转") for r in v1_ca]
    em_bonus_dir = raw_dir / "em_bonus"
    for stem, sec in sorted(sec_map.items()):
        if sec["code"] not in v1_codes:
            for r in _fetch_em_bonus_for_new(sec["exchange"], sec["code"], em_bonus_dir):
                all_ca.append(dict(r, action_type="分红送转"))

    # 并发采集巨潮分红派息日/股份到账日
    cn_div_dir = raw_dir / "cninfo_dividend"
    cn_div_dir.mkdir(parents=True, exist_ok=True)
    codes_list = sorted({s["code"] for s in sec_map.values()})
    cn_div_map: dict[str, list[dict[str, Any]]] = {}
    with ThreadPoolExecutor(max_workers=4) as ex:
        futs = [ex.submit(_fetch_cninfo_div_one, c, cn_div_dir) for c in codes_list]
        for fut in as_completed(futs):
            c, recs = fut.result()
            cn_div_map[c] = recs

    # 修复 split_ratio / bonus_ratio 并由巨潮回填 pay_date & shares_credit_date
    for r in all_ca:
        it10 = _to_float(r.get("it_per_10_original"))
        b10 = _to_float(r.get("bonus_per_10_original"))
        if it10 is not None:
            r["split_ratio"] = round(it10 / 10.0, 6)
        elif r.get("split_ratio") is None:
            r["split_ratio"] = 0.0
        if b10 is not None:
            r["bonus_ratio"] = round(b10 / 10.0, 6)
        elif r.get("bonus_ratio") is None:
            r["bonus_ratio"] = 0.0
        c_recs = cn_div_map.get(str(r["code"]), [])
        matched = None
        for cr in c_recs:
            if (r.get("ex_date") and cr.get("ex_date") == r["ex_date"]) or (r.get("record_date") and cr.get("record_date") == r["record_date"]):
                matched = cr
                break
        if matched:
            if not r.get("pay_date") and matched.get("pay_date"):
                r["pay_date"] = matched["pay_date"]
            if not r.get("shares_credit_date") and matched.get("shares_credit_date"):
                r["shares_credit_date"] = matched["shares_credit_date"]
            if "S_CNINFO" not in str(r.get("source_id") or ""):
                r["source_id"] = f"{r.get('source_id')}+S_CNINFO_DIV"

    allot_rows = _fetch_allotment_rows(sec_map, raw_dir)
    all_ca.extend(allot_rows)
    all_ca.sort(key=lambda x: (str(x["code"]), str(x.get("ex_date") or x.get("announcement_date") or ""), str(x["action_id"])))

    fields = [
        "exchange", "code", "action_id", "action_type", "announcement_date", "announcement_time", "time_precision",
        "record_date", "ex_date", "pay_date", "shares_credit_date", "cash_per_share", "bonus_ratio",
        "split_ratio", "rights_ratio", "rights_price", "cash_per_10_original", "bonus_per_10_original",
        "it_per_10_original", "plan_profile", "status", "report_date", "source_url", "source_id",
    ]
    meta = {
        "schema_version": "seasonal_data_collection_v2",
        "dataset": "corporate_actions",
        "status": "COMPLETE",
        "fetched_at": now_cn_iso(),
        "timezone": "Asia/Shanghai",
        "allotment_rows_added": len(allot_rows),
        "note": "全面修复 split_ratio（按每10股转增除以10补全），由巨潮分红明细回填派息日(pay_date)与股份到账日(shares_credit_date)，并合并配股（rights_ratio/rights_price）与新增65只PIT标的分红。",
    }
    write_compact_table(pack_b / "normalized/corporate_actions.json", meta, fields, all_ca)

    # 按股票与 ex_date 建立索引并重算 A06 后复权因子（包含送转与配股）
    ca_by_stock_date: dict[str, dict[str, list[dict[str, Any]]]] = {}
    for r in all_ca:
        stem = f"{r['exchange']}_{r['code']}"
        ex_d = r.get("ex_date")
        if ex_d and ("实施" in str(r.get("status") or "") or r.get("action_type") == "配股"):
            ca_by_stock_date.setdefault(stem, {}).setdefault(ex_d, []).append(r)

    af_dir = pack_a / "normalized/adjustment_factors"
    af_dir.mkdir(parents=True, exist_ok=True)
    af_fields = ["exchange", "code", "date", "vintage_id", "factor", "method", "base_date", "source_id"]
    for stem, sec in sorted(sec_map.items()):
        rd_fp = pack_a / f"normalized/raw_daily/{stem}.json"
        if not rd_fp.exists():
            continue
        rd_rows = list(iter_table_dicts(read_json(rd_fp)))
        if not rd_rows:
            continue
        base_date = rd_rows[0]["date"]
        ex_map = ca_by_stock_date.get(stem, {})
        valid_ex = sorted(d for d in ex_map if d > base_date and d <= rd_rows[-1]["date"])
        if not valid_ex:
            continue
        rd_dates = [x["date"] for x in rd_rows]
        rd_idx = {d: i for i, d in enumerate(rd_dates)}
        factor = 1.0
        af_rows = [{"exchange": sec["exchange"], "code": sec["code"], "date": base_date, "vintage_id": "v20261128", "factor": 1.0, "method": "cumulative_backward_adjustment", "base_date": base_date, "source_id": "S_COMPUTED_B01_V2"}]
        for ex_d in valid_ex:
            i = rd_idx.get(ex_d)
            if i is None or i == 0:
                continue
            prev_c = rd_rows[i - 1]["close"]
            if not prev_c or prev_c <= 0:
                continue
            cur_p = float(prev_c)
            for ca in ex_map[ex_d]:
                cash = float(ca.get("cash_per_share") or 0.0)
                bon = float(ca.get("bonus_ratio") or 0.0)
                spl = float(ca.get("split_ratio") or 0.0)
                rr = float(ca.get("rights_ratio") or 0.0)
                rp = float(ca.get("rights_price") or 0.0)
                denom = 1.0 + bon + spl + rr
                ex_theo = (cur_p - cash + rr * rp) / denom if denom > 0 else 0.0
                if ex_theo > 0 and cur_p > 0:
                    factor *= (cur_p / ex_theo)
                    cur_p = ex_theo
            af_rows.append({"exchange": sec["exchange"], "code": sec["code"], "date": ex_d, "vintage_id": "v20261128", "factor": round(factor, 6), "method": "cumulative_backward_adjustment", "base_date": base_date, "source_id": "S_COMPUTED_B01_V2"})
        if len(af_rows) > 1:
            af_meta = {
                "schema_version": "seasonal_data_collection_v2", "dataset": "adjustment_factors",
                "code": sec["code"], "adjustment": "backward(后复权)", "base_date": base_date,
                "vintage_id": "v20261128", "method": "cumulative_backward_adjustment",
                "formula": "对每个除权日 t：R=(P_pre - D + rights_ratio*rights_price)/(1 + bonus_ratio + split_ratio + rights_ratio)，因子乘子=P_pre/R，含配股与分红送转。",
                "source_id": "S_COMPUTED_B01_V2", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai", "status": "COMPLETE",
            }
            write_compact_table(af_dir / f"{stem}.json", af_meta, af_fields, af_rows)
    return ca_by_stock_date


def build_b07_capital(pack_b: pathlib.Path, sec_map: dict[str, dict[str, Any]]) -> None:
    """补齐 B07 股本变动表：继承 v1 328 股并补充新增 65 只 PIT 标的 RPT_F10_EH_EQUITY。"""
    _, fields, v1_cap = load_v1_table_dicts("pack_B/capital.json")
    v1_codes = {str(r["code"]) for r in v1_cap}
    cap_rows = list(v1_cap)
    eq_dir = pack_b / "raw/em_equity"
    eq_dir.mkdir(parents=True, exist_ok=True)
    for stem, sec in sorted(sec_map.items()):
        code, exch = sec["code"], sec["exchange"]
        if code in v1_codes:
            continue
        fp = eq_dir / f"{code}.json"
        if fp.exists():
            recs = read_json(fp)
        else:
            import requests
            suf = "SH" if exch == "SSE" else ("BJ" if exch == "BSE" else "SZ")
            res = retry_call(
                lambda sc=f"{code}.{suf}": requests.get(
                    "https://datacenter-web.eastmoney.com/api/data/v1/get",
                    params={"reportName": "RPT_F10_EH_EQUITY", "columns": "ALL", "filter": f'(SECUCODE="{sc}")', "pageSize": 200},
                    headers=HEADERS, timeout=15,
                ).json(),
                label=f"em_eq_{code}",
            )
            recs = (res.get("result") or {}).get("data") or []
            write_json(fp, recs)
        recs_sorted = sorted([x for x in recs if _to_date_str(x.get("END_DATE"))], key=lambda x: str(x["END_DATE"]))
        for i, it in enumerate(recs_sorted):
            ef = _to_date_str(it.get("END_DATE"))
            et = _to_date_str(recs_sorted[i + 1].get("END_DATE")) if i + 1 < len(recs_sorted) else None
            cap_rows.append({
                "exchange": exch, "code": code, "effective_from": ef, "effective_to": et,
                "vintage_id": "v20261128", "total_shares": _to_float(it.get("TOTAL_SHARES")),
                "float_shares": _to_float(it.get("LISTED_A_SHARES") or it.get("UNLIMITED_SHARES")),
                "limited_shares": _to_float(it.get("LIMITED_SHARES")),
                "announcement_date": _to_date_str(it.get("NOTICE_DATE")),
                "change_reason": it.get("CHANGE_REASON"), "field_map_note": "TOTAL_SHARES / LISTED_A_SHARES", "source_id": "S_EM_EQUITY",
            })
    meta = {"schema_version": "seasonal_data_collection_v2", "dataset": "capital", "status": "COMPLETE", "fetched_at": now_cn_iso(), "timezone": "Asia/Shanghai"}
    write_compact_table(pack_b / "normalized/capital.json", meta, fields, cap_rows)
