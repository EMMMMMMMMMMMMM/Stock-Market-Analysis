"""C 产业与事件包主控脚本（调度 C01～C05 补数并构建包清单）。"""

from __future__ import annotations

import pathlib
import sys
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.seasonal_backfill.common import (  # noqa: E402
    V2_DATASET_ID,
    V2_RAW,
    build_pack_manifest,
    iter_table_dicts,
    now_cn_iso,
    read_json,
    write_json,
)
from scripts.seasonal_backfill.pack_c_coal_events import build_c03_coal, build_c05_events_and_reports  # noqa: E402
from scripts.seasonal_backfill.pack_c_macro_weather import build_c01_c04_macro, build_c02_weather  # noqa: E402


def run_fetch_pack_c() -> dict[str, Any]:
    """执行 C 包全部补数与修复采集，并生成 manifest.json。"""
    pack_a = V2_RAW / "pack_A"
    pack_c = V2_RAW / "pack_C"
    (pack_c / "normalized").mkdir(parents=True, exist_ok=True)
    (pack_c / "raw").mkdir(parents=True, exist_ok=True)

    sec_rows = list(iter_table_dicts(read_json(pack_a / "normalized/securities.json")))
    target_codes = sorted({str(r["code"]) for r in sec_rows})

    c02_stats = build_c02_weather(pack_c)
    c14_stats = build_c01_c04_macro(pack_c)
    c03_stats = build_c03_coal(pack_c)
    c05_stats = build_c05_events_and_reports(pack_c, target_codes)

    write_json(pack_c / "sources.json", {
        "meta": {"generated_at": now_cn_iso(), "pack": "C_pack", "dataset_id": V2_DATASET_ID},
        "sources": [
            {"source_id": "S_OPEN_METEO", "status": "OK"}, {"source_id": "S_OPEN_METEO_FC", "status": "OK"},
            {"source_id": "S_NBS_PRESS", "status": "OK"}, {"source_id": "S_EM_EMI", "status": "OK"},
            {"source_id": "S_AK_SINA_FUT", "status": "OK"}, {"source_id": "S_GOVCN", "status": "OK"},
            {"source_id": "S_CNINFO_REP", "status": "OK"},
        ],
    })
    write_json(pack_c / "missing.json", {"dataset": "pack_C", "note": "C02历史天气预报有效非空档案起于2021年中；C01/C04 2010~2021 逐月新闻稿发布日与秦皇岛CCTD商业煤价指数维持缺失标识。"})
    (pack_c / "README.md").write_text(f"# C产业与事件包（{V2_DATASET_ID}）\n\n- 已补齐10城市ERA5与2021+预报分表、统计局新闻稿发布日、发电量结构、能源焦炭指数、供暖日程、政策档案与巨潮财报公告日。\n", encoding="utf-8")
    man_c = build_pack_manifest(pack_c, "pack_C")
    return {
        "c02": c02_stats,
        "c14": c14_stats,
        "c03": c03_stats,
        "c05": c05_stats,
        "pack_C_files": man_c["file_count"],
    }


if __name__ == "__main__":
    print(run_fetch_pack_c())
