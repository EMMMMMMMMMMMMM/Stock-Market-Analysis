"""B 交易事实包主控脚本（协调 B01～B07 采集补数与 A05 修补 / A06 复算，最后分别生成 A/B manifest）。"""

from __future__ import annotations

import pathlib
import sys
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import requests
from scripts.seasonal_backfill.common import (  # noqa: E402
    V2_DATASET_ID,
    V2_RAW,
    build_pack_manifest,
    iter_table_dicts,
    now_cn_iso,
    read_json,
    write_json,
)
from scripts.seasonal_backfill.pack_b_corp_actions import build_b01_and_a06, build_b07_capital  # noqa: E402
from scripts.seasonal_backfill.pack_b_rules import build_b04_price_limits, build_b05_industry_membership  # noqa: E402
from scripts.seasonal_backfill.pack_b_rules import build_b06_trading_rules  # noqa: E402
from scripts.seasonal_backfill.pack_b_status_susp import (  # noqa: E402
    _load_cached_baostock,
    build_b02_and_b03,
    fetch_em_klines_all,
    fetch_em_orginfo_all,
    patch_a05_missing_trading_bars,
)


def _load_cninfo_org_map(pack_b: pathlib.Path) -> dict[str, str]:
    """优先复用本地巨潮 stock orgId 映射，不存在则从巨潮官网拉取并缓存。"""
    c_fp = V2_RAW / "pack_C/raw/cninfo_szse_stock.json"
    b_fp = pack_b / "raw/cninfo_szse_stock.json"
    for fp in (c_fp, b_fp):
        if fp.exists():
            return read_json(fp)
    res = requests.get("http://www.cninfo.com.cn/new/data/szse_stock.json", timeout=15).json()
    org_map = {str(x.get("code") or "")[:6]: str(x.get("orgId") or "") for x in res.get("stockList") or [] if x.get("code")}
    write_json(b_fp, org_map)
    return org_map


def run_fetch_pack_b() -> dict[str, Any]:
    """执行 B 包全部修复与增量采集，串联修补 A05 缺口与重算 A06 复权因子，并写入 A/B 包清单。"""
    pack_a = V2_RAW / "pack_A"
    pack_b = V2_RAW / "pack_B"
    (pack_b / "normalized").mkdir(parents=True, exist_ok=True)
    (pack_b / "raw").mkdir(parents=True, exist_ok=True)

    sec_rows = list(iter_table_dicts(read_json(pack_a / "normalized/securities.json")))
    sec_map = {f"{r['exchange']}_{r['code']}": r for r in sec_rows}
    cal_rows = list(iter_table_dicts(read_json(pack_a / "normalized/calendar.json")))
    open_dates = sorted(r["date"] for r in cal_rows if r["is_open"] and r["date"] <= "2026-11-26")
    open_set = set(open_dates)

    # 1) B05 PIT 历史成分 & B06 全制度规则
    build_b05_industry_membership(pack_b, pack_a, sec_map)
    build_b06_trading_rules(pack_b)

    # 2) 加载本地 Baostock 缓存 + 东财 F10 曾用名/全市场不复权日线，修补 A05 缺口并重算 B01/A06/B07
    bs_data = _load_cached_baostock(pack_b / "raw/baostock_status")
    em_org_map = fetch_em_orginfo_all(sec_map, pack_b / "raw")
    em_klines = fetch_em_klines_all(sec_map, pack_b / "raw/em_kline")
    patched_bars = patch_a05_missing_trading_bars(pack_a, sec_map, bs_data, em_klines, open_set)
    ca_by_stock_date = build_b01_and_a06(pack_b, pack_a, sec_map)
    build_b07_capital(pack_b, sec_map)

    # 3) B02 逐日 ST 状态与 B03 官方停复牌原因
    org_map = _load_cninfo_org_map(pack_b)
    st_daily_map, b23_stats = build_b02_and_b03(pack_b, pack_a, sec_map, bs_data, em_org_map, open_dates, org_map)

    # 4) B04 逐日涨跌停价（依赖 B06 + B02 + B01 + 修补后 A05）
    b04_stats = build_b04_price_limits(pack_b, pack_a, sec_map, st_daily_map, ca_by_stock_date)

    write_json(pack_b / "sources.json", {
        "meta": {"generated_at": now_cn_iso(), "pack": "B_pack", "dataset_id": V2_DATASET_ID},
        "sources": [
            {"source_id": "S_EM_BONUS", "status": "OK"}, {"source_id": "S_CNINFO_DIV", "status": "OK"},
            {"source_id": "S_CNINFO_ALLOTMENT", "status": "OK"}, {"source_id": "S_EM_ALLOTMENT", "status": "OK"},
            {"source_id": "S_EM_F10_ORGINFO", "status": "OK"}, {"source_id": "S_EM_KLINE", "status": "OK"},
            {"source_id": "S_BAOSTOCK", "status": "PARTIAL_CACHED_28"}, {"source_id": "S_EM_TFP", "status": "OK"},
            {"source_id": "S_SW_PIT", "status": "OK"}, {"source_id": "S_COMPUTED_B04", "status": "OK"},
        ],
    })
    write_json(pack_b / "missing.json", {"dataset": "pack_B", "st_unknown_null_days": b23_stats["st_unknown_null_days"], "b04_unknown_st_null_rows": b04_stats["unknown_st_null_rows"]})
    (pack_b / "README.md").write_text(f"# B交易事实包（{V2_DATASET_ID}）\n\n- 覆盖 B01～B07 全部核心交易事实表，未知历史 ST/退市风险日期保留 null。\n", encoding="utf-8")

    # 刷新 A 与 B 清单 SHA256
    man_a = build_pack_manifest(pack_a, "pack_A")
    man_b = build_pack_manifest(pack_b, "pack_B")
    return {
        "patched_a05_bars": patched_bars,
        "b23": b23_stats,
        "b04": b04_stats,
        "pack_A_files": man_a["file_count"],
        "pack_B_files": man_b["file_count"],
    }


if __name__ == "__main__":
    print(run_fetch_pack_b())
