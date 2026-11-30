"""申万行业分类（2014/2021版）映射与研究标的池口径定义。"""

from __future__ import annotations

import pathlib
from typing import Any

# 与 Plan 01 / v1 securities.json 严格一致的 SW 三级代码 -> 研究分组映射（含 SW 2014 与 SW 2021 两版代码）
SW_POWER_CODES = {
    "410101", "410102", "410103", "410104", "410105", "410106", "410107", "410108", "410109", "410110",
}
SW_COAL_CODES = {"210201", "740101", "740102"}  # 仅煤炭开采/动力煤/无烟煤，排除焦炭(210202/740201)
SW_RETAIL_CORE_CODES = {
    "450101", "450102", "450103",
    "450301", "450302", "450303", "450304",
    "450401", "450501", "450502",
    "450601", "450602", "450603", "450701",
}  # 排除一般贸易 450201 / 商业贸易-贸易 归入 R_ext
SW_TRAVEL_CORE_CODES = {
    "460101", "460102", "460201", "460301", "460401", "460901", "460902", "461002", "461003", "461004",
    "420401", "420501", "421001", "421002",
}

# 扩展对照组代码：焦炭(C_ext)、贸易(R_ext)、路桥航运港口轨交(T_ext)
SW_EXT_COAL_CODES = {"210202", "740201"}
SW_EXT_RETAIL_CODES = {"450201"}
SW_EXT_TRAVEL_CODES = {
    "420101", "420102", "420201", "420202", "420301", "420302",
    "420601", "420701", "420801", "420901", "421101",
}

# 申万一级 31 个指数官方代码与名称（截至 2021 版；用于 A04 补充完整行业指数）
SW_L1_INDICES: dict[str, str] = {
    "801010": "农林牧渔", "801030": "基础化工", "801040": "钢铁", "801050": "有色金属",
    "801080": "电子", "801110": "家用电器", "801120": "食品饮料", "801130": "纺织服饰",
    "801140": "轻工制造", "801150": "医药生物", "801160": "公用事业", "801170": "交通运输",
    "801180": "房地产", "801200": "商贸零售", "801210": "社会服务", "801230": "综合",
    "801710": "建筑材料", "801720": "建筑装饰", "801730": "电力设备", "801740": "国防军工",
    "801750": "计算机", "801760": "传媒", "801770": "通信", "801780": "银行",
    "801790": "非银金融", "801880": "汽车", "801890": "机械设备", "801950": "煤炭",
    "801960": "石油石化", "801970": "环保", "801980": "美容护理",
}

# 研究指定必含代码（Plan 01 要求无论当前行业如何必须留在全池中）
FORCED_TARGET_CODES = {"600744", "601086"}


def infer_exchange_and_board(code: str, raw_board: str | None = None) -> tuple[str, str, str]:
    """根据 A 股 6 位代码与原始板块字段推断标准 exchange、board 与 security_type。"""
    c = str(code).zfill(6)
    rb = str(raw_board or "").strip()
    if c.startswith(("600", "601", "603", "605")):
        exch, def_board, def_type = "SSE", "上交所主板", "上交所主板A股"
    elif c.startswith("688"):
        exch, def_board, def_type = "SSE", "科创板", "科创板A股"
    elif c.startswith(("000", "001", "002", "003")):
        exch, def_board, def_type = "SZSE", "深交所主板", "深交所主板A股"
    elif c.startswith("30"):
        exch, def_board, def_type = "SZSE", "创业板", "创业板A股"
    elif c.startswith(("4", "8", "92")):
        exch, def_board, def_type = "BSE", "北交所", "北交所A股"
    else:
        exch, def_board, def_type = "UNKNOWN", "未知", "A股"
    if rb and "风险警示" in rb:
        return exch, rb, f"{rb}A股" if "A股" not in rb else rb
    return exch, (rb or def_board), def_type


def map_sw_code_to_group(sw_code: str, sw_name: str = "") -> str | None:
    """将申万三级行业代码（兼容 2014 与 2021 两版）映射至研究分组 E/C/R/T。"""
    c = str(sw_code or "").strip()
    if c in SW_POWER_CODES:
        return "E"
    if c in SW_COAL_CODES:
        return "C"
    if c in SW_RETAIL_CORE_CODES:
        return "R"
    if c in SW_TRAVEL_CORE_CODES:
        return "T"
    if c in SW_EXT_COAL_CODES:
        return "C_ext"
    if c in SW_EXT_RETAIL_CODES:
        return "R_ext"
    if c in SW_EXT_TRAVEL_CODES:
        return "T_ext"
    nm = str(sw_name or "")
    if c.startswith("4101") and "发电" in nm:
        return "E"
    return None


def fetch_or_load_sw_tables(cache_dir: pathlib.Path) -> tuple[list[dict[str, Any]], dict[str, dict[str, str]]]:
    """获取或加载缓存的申万全市场 PIT 行业变更历史与 2021 申万行业代码映射表。"""
    import json
    import akshare as ak

    cache_dir.mkdir(parents=True, exist_ok=True)
    hist_cache = cache_dir / "sw_clf_hist.json"
    code_cache = cache_dir / "sw_class_codes.json"

    if hist_cache.exists() and code_cache.exists():
        hist_rows = json.loads(hist_cache.read_text(encoding="utf-8"))
        code_map = json.loads(code_cache.read_text(encoding="utf-8"))
        return hist_rows, code_map

    df_hist = ak.stock_industry_clf_hist_sw()
    hist_rows = []
    for _, row in df_hist.iterrows():
        hist_rows.append({
            "symbol": str(row.get("symbol", "")).zfill(6),
            "start_date": str(row.get("start_date", ""))[:10],
            "industry_code": str(row.get("industry_code", "")).strip(),
            "update_time": str(row.get("update_time", ""))[:10],
        })

    # 直接读取申万官方代码表（2021版 + 补齐2014旧代码名称映射）
    from akshare.stock.research.stock_industry_sw import _sw_session
    from akshare.utils.cons import headers as ak_headers
    sess = _sw_session()
    resp = sess.get("https://www.swsresearch.com/swindex/pdf/SwClass2021/SwClassCode_2021.xls", headers=ak_headers, timeout=20)
    import io
    import pandas as pd
    df_codes = pd.read_excel(io.BytesIO(resp.content), dtype=str)
    code_map: dict[str, dict[str, str]] = {}
    for _, r in df_codes.iterrows():
        c = str(r.iloc[0]).strip()
        l1 = "" if pd.isna(r.iloc[1]) else str(r.iloc[1]).strip()
        l2 = "" if pd.isna(r.iloc[2]) else str(r.iloc[2]).strip()
        l3 = "" if pd.isna(r.iloc[3]) else str(r.iloc[3]).strip()
        parts = [p for p in (l1, l2, l3) if p]
        code_map[c] = {
            "industry_code": c,
            "l1": l1,
            "l2": l2,
            "l3": l3 or l2 or l1,
            "full_name": "-".join(parts) if parts else c,
            "version": "SW2021",
        }
    # 补充 2014 版在历史变更中出现但 2021 表重编号的旧代码显示名
    legacy_names = {
        "410101": ("公用事业-电力-火电", "火电"),
        "410102": ("公用事业-电力-水电", "水电"),
        "410103": ("公用事业-电力-燃机发电", "燃机发电"),
        "410104": ("公用事业-电力-热电", "热电"),
        "410105": ("公用事业-电力-新能源发电", "新能源发电"),
        "210201": ("采掘-煤炭开采-煤炭开采", "煤炭开采"),
        "210202": ("采掘-煤炭开采-焦炭加工", "焦炭加工"),
        "450101": ("商业贸易-贸易-贸易Ⅲ", "贸易Ⅲ"),
        "450201": ("商业贸易-一般零售-一般零售(旧)", "一般零售(旧)"),
        "460101": ("休闲服务-景点-人工景区", "人工景区"),
        "460102": ("休闲服务-景点-自然景区", "自然景区"),
        "460201": ("休闲服务-酒店-酒店", "酒店"),
        "460301": ("休闲服务-餐饮-餐饮", "餐饮"),
        "460401": ("休闲服务-旅游综合-旅游综合", "旅游综合"),
    }
    for c, (full_nm, l3) in legacy_names.items():
        if c not in code_map:
            parts = full_nm.split("-")
            code_map[c] = {
                "industry_code": c,
                "l1": parts[0],
                "l2": parts[1],
                "l3": l3,
                "full_name": full_nm,
                "version": "SW2014",
            }

    hist_cache.write_text(json.dumps(hist_rows, ensure_ascii=False), encoding="utf-8")
    code_cache.write_text(json.dumps(code_map, ensure_ascii=False, indent=1), encoding="utf-8")
    return hist_rows, code_map
