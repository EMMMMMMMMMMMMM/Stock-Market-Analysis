"""B 交易事实包：B05 全历史 PIT 申万成员、B06 完整费用/涨跌停规则、B04 逐日涨跌停价计算。"""

from __future__ import annotations

import pathlib
from datetime import date, timedelta
from typing import Any

from scripts.seasonal_backfill.common import (
    V2_RAW,
    iter_table_dicts,
    now_cn_iso,
    read_json,
    write_compact_table,
)
from scripts.seasonal_backfill.sw_mapping import map_sw_code_to_group


def _round_fen(val: float) -> float:
    """严格人民币分位四舍五入（避免二进制浮点偏差）。"""
    return int(val * 100.0 + 0.5 + 1e-9) / 100.0


def build_b05_industry_membership(pack_b: pathlib.Path, pack_a: pathlib.Path, sec_map: dict[str, dict[str, Any]]) -> None:
    """构建 B05 申万全历史 PIT 行业成员区间表（含转入转出、所属研究分组及有效起止日期）。"""
    hist_rows = read_json(pack_a / "raw/sw_pit/sw_clf_hist.json")
    code_map = read_json(pack_a / "raw/sw_pit/sw_class_codes.json")

    by_code: dict[str, list[dict[str, Any]]] = {}
    for hr in hist_rows:
        by_code.setdefault(hr["symbol"], []).append(hr)

    fields = [
        "classification_version", "industry_code", "industry_name", "exchange", "code", "name",
        "effective_from", "effective_to", "announcement_date", "announcement_time", "time_precision",
        "weight", "membership_basis", "snapshot_at", "group_id", "source_id",
    ]
    rows: list[dict[str, Any]] = []
    covered_codes = 0

    for stem in sorted(sec_map):
        sec = sec_map[stem]
        exch, code, name = sec["exchange"], sec["code"], sec.get("name")
        segs = sorted(by_code.get(code, []), key=lambda x: x["start_date"])
        if not segs:
            continue
        covered_codes += 1
        for i, seg in enumerate(segs):
            sw_c = seg["industry_code"]
            sw_meta = code_map.get(sw_c, {})
            eff_from = seg["start_date"]
            eff_to = (date.fromisoformat(segs[i + 1]["start_date"]) - timedelta(days=1)).isoformat() if i + 1 < len(segs) else None
            # 过滤完全早于研究起始年前的区间可保留或全保留：全保留更完整，方便回溯上市起沿革
            full_nm = sw_meta.get("full_name") or sw_c
            grp = map_sw_code_to_group(sw_c, full_nm)
            rows.append({
                "classification_version": sw_meta.get("version") or "SW_HIST",
                "industry_code": sw_c,
                "industry_name": full_nm,
                "exchange": exch,
                "code": code,
                "name": name,
                "effective_from": eff_from,
                "effective_to": eff_to,
                "announcement_date": None,  # 申万原始调整表仅提供生效日 start_date，无独立公告发布日，严禁伪造
                "announcement_time": None,
                "time_precision": "date",
                "weight": None,
                "membership_basis": "pit_sw_hist",
                "snapshot_at": "2026-11-27",
                "group_id": grp,
                "source_id": "S_SW_PIT",
            })

    meta = {
        "schema_version": "seasonal_data_collection_v2",
        "dataset": "industry_membership",
        "status": "COMPLETE" if covered_codes == len(sec_map) else "PARTIAL",
        "covered_stocks": covered_codes,
        "total_target_stocks": len(sec_map),
        "fetched_at": now_cn_iso(),
        "timezone": "Asia/Shanghai",
        "note": "源自申万宏源全市场历史分类表（StockClassifyUse_stock.xls），包含完整历史转入转出及 2014/2021 两版口径；原表无单独公告发布日故 announcement_date 保持 null。",
    }
    write_compact_table(pack_b / "normalized/industry_membership.json", meta, fields, rows)


def build_b06_trading_rules(pack_b: pathlib.Path) -> None:
    """构建 B06 交易规则与费税制度表（印花税、过户费、最小交易单位及分板块涨跌幅）。"""
    fields = [
        "rule_id", "exchange", "board", "security_type", "effective_from", "effective_to",
        "rule_type", "rule_text", "rate", "unit", "published_date", "source_url", "source_id",
    ]
    rows = [
        {
            "rule_id": "stamp_duty_2008", "exchange": "SSE|SZSE", "board": "全部A股", "security_type": "股票",
            "effective_from": "2008-09-19", "effective_to": "2023-08-27", "rule_type": "证券交易印花税",
            "rule_text": "对买卖、继承、赠与所书立的A股股权转让书据出让方(卖方)按1‰单边征收证券交易印花税。",
            "rate": 0.001, "unit": "成交金额比例(卖方单边)", "published_date": "2008-09-19",
            "source_url": "https://www.mof.gov.cn/zhengwuxinxi/caizhengxinwen/200809/t20080919_76432.htm", "source_id": "S_MOF",
        },
        {
            "rule_id": "stamp_duty_2023", "exchange": "SSE|SZSE|BSE", "board": "全部A股", "security_type": "股票",
            "effective_from": "2023-08-28", "effective_to": None, "rule_type": "证券交易印花税",
            "rule_text": "自2023年8月28日起证券交易印花税实施减半征收（由1‰降至0.5‰，卖方单边）。",
            "rate": 0.0005, "unit": "成交金额比例(卖方单边)", "published_date": "2023-08-27",
            "source_url": "https://www.gov.cn/zhengce/zhengceku/202308/content_6900443.htm", "source_id": "S_GOVCN",
        },
        {
            "rule_id": "transfer_fee_sse_pre2015", "exchange": "SSE", "board": "沪市A股", "security_type": "股票",
            "effective_from": "1990-12-19", "effective_to": "2015-07-31", "rule_type": "过户费",
            "rule_text": "2015年8月1日前沪市A股过户费按成交面值0.6‰(2012-09调降后0.3‰/面值，最低1元)双向收取（具体面值计价，金额比近似参考）。",
            "rate": 0.0003, "unit": "成交股数(面值比例,双向,最低1元)", "published_date": "2012-08-02",
            "source_url": "https://finance.caixin.com/m/2015-07-10/100827732.html", "source_id": "S_CHINACLEAR_REF",
        },
        {
            "rule_id": "transfer_fee_szse_pre2015", "exchange": "SZSE", "board": "深市A股", "security_type": "股票",
            "effective_from": "1990-12-19", "effective_to": "2015-07-31", "rule_type": "过户费",
            "rule_text": "2015年8月1日前深市A股不单独向投资者收取过户费(含在经手费口径；深市此前对应0.0255‰结算口径)。",
            "rate": 0.0, "unit": "成交金额比例(双向)", "published_date": "2015-07-09",
            "source_url": "https://finance.caixin.com/m/2015-07-10/100827732.html", "source_id": "S_CHINACLEAR_REF",
        },
        {
            "rule_id": "transfer_fee_2015_2022", "exchange": "SSE|SZSE", "board": "沪深A股", "security_type": "股票",
            "effective_from": "2015-08-01", "effective_to": "2022-04-28", "rule_type": "过户费",
            "rule_text": "沪深市场A股交易过户费统一调整为按成交金额0.02‰（即十万分之二）向买卖双方双向收取。",
            "rate": 0.00002, "unit": "成交金额比例(双向)", "published_date": "2015-07-09",
            "source_url": "https://finance.caixin.com/m/2015-07-10/100827732.html", "source_id": "S_CHINACLEAR_REF",
        },
        {
            "rule_id": "transfer_fee_2022", "exchange": "SSE|SZSE|BSE", "board": "全部A股", "security_type": "股票",
            "effective_from": "2022-04-29", "effective_to": None, "rule_type": "过户费",
            "rule_text": "沪深北交易所股票交易过户费统一下调为按照成交金额0.01‰（即十万分之一）向买卖双方双向收取。",
            "rate": 0.00001, "unit": "成交金额比例(双向)", "published_date": "2022-04-28",
            "source_url": "http://www.news.cn/fortune/2022-04/28/c_1128605983.htm", "source_id": "S_CHINACLEAR_REF",
        },
        {
            "rule_id": "lot_size_main_cyb", "exchange": "SSE|SZSE", "board": "主板|创业板|风险警示板", "security_type": "股票",
            "effective_from": "1990-12-19", "effective_to": None, "rule_type": "最小交易单位",
            "rule_text": "通过竞价交易买入股票申报数量应为100股或其整数倍；卖出余额不足100股部分应当一次性申报卖出。",
            "rate": 100, "unit": "股(买入手/卖出碎股一次清)", "published_date": "2023-02-17",
            "source_url": "https://www.sse.com.cn/lawandrules/sselawsrules2025/repeal/rules/c/c_20250612_10824490.shtml", "source_id": "S_SSE",
        },
        {
            "rule_id": "lot_size_star", "exchange": "SSE", "board": "科创板", "security_type": "股票",
            "effective_from": "2019-07-22", "effective_to": None, "rule_type": "最小交易单位",
            "rule_text": "科创板单笔限价申报买入数量应当不小于200股，且超过200股部分可以1股为单位递增；卖出不足200股应一次性申报。",
            "rate": 200, "unit": "股(首手200股,+1递增)", "published_date": "2019-03-01",
            "source_url": "https://www.sse.com.cn/lawandrules/sselawsrules2025/repeal/rules/c/c_20250612_10824490.shtml", "source_id": "S_SSE",
        },
        {
            "rule_id": "lot_size_bse", "exchange": "BSE", "board": "北交所", "security_type": "股票",
            "effective_from": "2021-11-15", "effective_to": None, "rule_type": "最小交易单位",
            "rule_text": "北交所买卖股票单笔申报数量不低于100股，可以1股为单位递增；卖出余额不足100股部分应当一次性申报卖出。",
            "rate": 100, "unit": "股(最低100股,+1递增)", "published_date": "2021-11-02",
            "source_url": "https://www.sse.com.cn/lawandrules/sselawsrules2025/repeal/rules/c/c_20250612_10824490.shtml", "source_id": "S_BSE_REF",
        },
        {
            "rule_id": "price_limit_main_normal", "exchange": "SSE|SZSE", "board": "主板", "security_type": "正常A股",
            "effective_from": "1996-12-16", "effective_to": None, "rule_type": "日涨跌幅限制",
            "rule_text": "主板正常交易股票价格涨跌幅限制比例为10%（前收盘价/除权参考价×(1±10%)四舍五入至分）；新股上市初期按各期IPO规则执行。",
            "rate": 0.10, "unit": "比例", "published_date": "2023-02-17",
            "source_url": "http://docs.static.szse.cn/www/lawrules/publicadvice/W020230201595730281095.pdf", "source_id": "S_SZSE",
        },
        {
            "rule_id": "price_limit_main_st", "exchange": "SSE|SZSE", "board": "主板风险警示板", "security_type": "ST/*ST股",
            "effective_from": "1998-04-28", "effective_to": None, "rule_type": "日涨跌幅限制",
            "rule_text": "主板风险警示（ST/*ST）股票价格涨跌幅限制比例为5%。",
            "rate": 0.05, "unit": "比例", "published_date": "2012-12-16",
            "source_url": "https://www.sse.com.cn/lawandrules/sselawsrules2025/repeal/rules/c/c_20121216_10785153.shtml", "source_id": "S_SSE",
        },
        {
            "rule_id": "price_limit_cyb_pre2020", "exchange": "SZSE", "board": "创业板", "security_type": "股票",
            "effective_from": "2009-10-30", "effective_to": "2020-08-23", "rule_type": "日涨跌幅限制",
            "rule_text": "创业板注册制实施前日常价格涨跌幅限制比例为10%。",
            "rate": 0.10, "unit": "比例", "published_date": "2009-10-30",
            "source_url": "http://docs.static.szse.cn/www/lawrules/publicadvice/W020230201595730281095.pdf", "source_id": "S_SZSE",
        },
        {
            "rule_id": "price_limit_cyb_reg", "exchange": "SZSE", "board": "创业板", "security_type": "股票(含创业板ST)",
            "effective_from": "2020-08-24", "effective_to": None, "rule_type": "日涨跌幅限制",
            "rule_text": "创业板注册制实施后（2020-08-24起）存量及增量股票涨跌幅限制为20%；IPO上市前5个交易日不设涨跌幅限制。",
            "rate": 0.20, "unit": "比例", "published_date": "2020-06-12",
            "source_url": "http://docs.static.szse.cn/www/lawrules/publicadvice/W020230201595730281095.pdf", "source_id": "S_SZSE",
        },
        {
            "rule_id": "price_limit_star", "exchange": "SSE", "board": "科创板", "security_type": "股票",
            "effective_from": "2019-07-22", "effective_to": None, "rule_type": "日涨跌幅限制",
            "rule_text": "科创板股票日常涨跌幅限制比例为20%；IPO上市前5个交易日不设价格涨跌幅限制。",
            "rate": 0.20, "unit": "比例", "published_date": "2019-03-01",
            "source_url": "https://www.sse.com.cn/lawandrules/sselawsrules2025/repeal/rules/c/c_20250612_10824490.shtml", "source_id": "S_SSE",
        },
        {
            "rule_id": "price_limit_bse", "exchange": "BSE", "board": "北交所", "security_type": "股票",
            "effective_from": "2021-11-15", "effective_to": None, "rule_type": "日涨跌幅限制",
            "rule_text": "北交所股票日常涨跌幅限制比例为30%；向不特定合格投资者公开发行上市首日及退市整理首日不设涨跌幅限制。",
            "rate": 0.30, "unit": "比例", "published_date": "2021-11-02",
            "source_url": "https://www.sse.com.cn/lawandrules/sselawsrules2025/repeal/rules/c/c_20250612_10824490.shtml", "source_id": "S_BSE_REF",
        },
        {
            "rule_id": "price_limit_delist_day1", "exchange": "SSE|SZSE", "board": "退市整理期", "security_type": "退市整理股票",
            "effective_from": "2012-12-16", "effective_to": None, "rule_type": "退市整理首日无涨跌幅",
            "rule_text": "全面注册制及修订后规则下退市整理期首日不设价格涨跌幅限制（历史上不同时期曾设10%/首日无限制）；次日起恢复10%或板块常规幅度。",
            "rate": None, "unit": "无涨跌幅限制(首日)", "published_date": "2023-02-17",
            "source_url": "https://www.sse.com.cn/lawandrules/sselawsrules2025/repeal/rules/c/c_20121216_10785153.shtml", "source_id": "S_SSE",
        },
    ]
    meta = {
        "schema_version": "seasonal_data_collection_v2",
        "dataset": "trading_rules",
        "status": "COMPLETE",
        "fetched_at": now_cn_iso(),
        "timezone": "Asia/Shanghai",
        "note": "完整覆盖印花税、沪深北过户费历史演变、分板块最小交易单位、以及各板块分时期涨跌幅制度原文与规则参数。",
    }
    write_compact_table(pack_b / "normalized/trading_rules.json", meta, fields, rows)


def _calc_ex_ref_price(prev_close: float, ca_events: list[dict[str, Any]]) -> float:
    """按 B01 除权除息日事件计算交易所标准除权除息参考价（含分红、送股、转增与配股）。"""
    price = float(prev_close)
    for ca in ca_events:
        cash = float(ca.get("cash_per_share") or 0.0)
        bonus = float(ca.get("bonus_ratio") or 0.0)
        split = float(ca.get("split_ratio") or 0.0)
        rights_r = float(ca.get("rights_ratio") or 0.0)
        rights_p = float(ca.get("rights_price") or 0.0)
        denom = 1.0 + bonus + split + rights_r
        if denom > 0:
            price = _round_fen((price - cash + rights_r * rights_p) / denom)
    return price


def build_b04_price_limits(
    pack_b: pathlib.Path,
    pack_a: pathlib.Path,
    sec_map: dict[str, dict[str, Any]],
    st_daily_map: dict[str, dict[str, dict[str, Any]]],
    ca_by_stock_date: dict[str, dict[str, list[dict[str, Any]]]],
) -> dict[str, Any]:
    """生成 B04 个股逐日涨跌停价格表（严格由 B06 规则 + B02 逐日 ST + B01 除权参考价派生，未知 ST 日保持 null）。"""
    pl_dir = pack_b / "normalized/price_limits"
    pl_dir.mkdir(parents=True, exist_ok=True)
    fields = [
        "exchange", "code", "date", "prev_close", "ex_ref_price", "is_st",
        "limit_pct", "no_limit", "limit_up", "limit_down", "derivation", "source_id",
    ]
    total_rows, known_rows, unknown_st_rows = 0, 0, 0

    for stem, sec in sorted(sec_map.items()):
        rd_fp = pack_a / f"normalized/raw_daily/{stem}.json"
        if not rd_fp.exists():
            continue
        rd_rows = list(iter_table_dicts(read_json(rd_fp)))
        if not rd_rows:
            continue
        exch, code = sec["exchange"], sec["code"]
        board = str(sec.get("board") or "")
        list_date = sec.get("list_date")
        st_map = st_daily_map.get(stem, {})
        ca_map = ca_by_stock_date.get(stem, {})

        out_rows = []
        for idx, bar in enumerate(rd_rows):
            d = bar["date"]
            # 优先取上一交易日原始收盘价，避免 Sohu/东财 bar["prev_close"] 已自带除权修正导致二次除权
            prev_c = rd_rows[idx - 1]["close"] if idx > 0 else bar.get("prev_close")
            prev_d = rd_rows[idx - 1]["date"] if idx > 0 else ""
            st_info = st_map.get(d, {})
            is_st = st_info.get("is_st")
            is_delist_first = bool(st_info.get("is_delisting_period_first_day"))

            ca_events = [
                ca for ex_d, ev_list in sorted(ca_map.items())
                if prev_d < ex_d <= d
                for ca in ev_list
            ]
            base_ref = _calc_ex_ref_price(prev_c, ca_events) if (prev_c and prev_c > 0) else None
            total_rows += 1

            # 判断板块涨跌幅与新股/退市无涨跌幅情形
            no_limit = False
            pct: float | None = None
            if is_delist_first:
                no_limit = True
            elif list_date and d == list_date and d < "2014-01-01" and exch in ("SSE", "SZSE"):
                no_limit = True
            elif list_date and d == list_date and (("2014-01-01" <= d <= "2023-04-09" and "主板" in board) or ("2014-01-01" <= d < "2020-08-24" and ("创业板" in board or code.startswith("30")))):
                # 沪深主板/创业板核准制新股首日实行首日 +44%/-36% 特殊限价，此处保守记 pct=None
                pct = None
            elif exch == "BSE" or "北交所" in board:
                if list_date and d == list_date:
                    no_limit = True
                else:
                    pct = 0.30
            elif "科创板" in board or code.startswith("688"):
                if idx < 5 and list_date and list_date >= "2019-07-22":
                    no_limit = True
                else:
                    pct = 0.20
            elif "创业板" in board or code.startswith("30"):
                if d >= "2020-08-24":
                    if idx < 5 and list_date and list_date >= "2020-08-24":
                        no_limit = True
                    else:
                        pct = 0.20
                else:
                    if is_st == 1:
                        pct = 0.05
                    elif is_st == 0:
                        pct = 0.10
            else:
                if idx < 5 and list_date and list_date >= "2023-04-10":
                    no_limit = True
                elif is_st == 1:
                    pct = 0.05
                elif is_st == 0:
                    pct = 0.10

            # 未知 ST 且该板块区分 5%/10% 时，严禁强行按正常股推算
            if is_st is None and pct is None and not no_limit:
                limit_up, limit_down = None, None
                unknown_st_rows += 1
            elif no_limit or base_ref is None or pct is None:
                limit_up, limit_down = None, None
                if no_limit:
                    known_rows += 1
                else:
                    unknown_st_rows += 1
            else:
                limit_up = _round_fen(base_ref * (1.0 + pct))
                limit_down = _round_fen(base_ref * (1.0 - pct))
                known_rows += 1

            out_rows.append({
                "exchange": exch, "code": code, "date": d, "prev_close": prev_c,
                "ex_ref_price": base_ref, "is_st": is_st, "limit_pct": pct, "no_limit": no_limit,
                "limit_up": limit_up, "limit_down": limit_down,
                "derivation": "derived_from_official_b06_rule_plus_b02_st_b01_ca", "source_id": "S_COMPUTED_B04",
            })

        meta = {
            "schema_version": "seasonal_data_collection_v2",
            "dataset": "price_limits",
            "code": code,
            "derivation": "derived_from_official_b06_rule_plus_b02_st_b01_ca",
            "fetched_at": now_cn_iso(),
            "timezone": "Asia/Shanghai",
            "note": "由 B06 制度规则 + B02 逐日 ST 状态 + B01 除权除息参考价严格派生；若历史某日 ST 状态未核实则保留 null。",
        }
        write_compact_table(pl_dir / f"{stem}.json", meta, fields, out_rows)

    return {"total_rows": total_rows, "known_limit_rows": known_rows, "unknown_st_null_rows": unknown_st_rows}
