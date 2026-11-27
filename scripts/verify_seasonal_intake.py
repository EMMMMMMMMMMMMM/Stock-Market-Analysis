#!/usr/bin/env python3
"""计划02｜采集数据接收、标准化与独立核验 CLI 入口。

仅执行接收回执、清单校验、两段式紧凑 JSON 标准化、独立质量核验与交付物生成，
不执行附件自带脚本，不覆盖旧研究数据，不修改生产配置，不进入计划03研究或回测。
"""

import json
import pathlib
import sys
import tempfile

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_intake.io_and_standardize import (
    build_receipt,
    standardize_all_packs,
    verify_pack_manifest,
)
from seasonal_intake.verify_pack_a import (
    verify_adjustment_factors,
    verify_calendar,
    verify_holidays,
    verify_index_daily,
    verify_raw_daily,
    verify_securities,
)
from seasonal_intake.verify_pack_b import verify_pack_b_all
from seasonal_intake.verify_pack_c import verify_pack_c_all
from seasonal_intake.report_builder import write_all_deliverables


def run_intake_pipeline(
    dataset_id="ds_20261127_v1",
    run_id="data_intake_20261127_v1",
    downloads_dir="/Users/guowei/Downloads",
):
    """执行完整接收、标准化、独立核验、重复转换哈希一致性校验与报告生成。"""
    batch_root = REPO_ROOT / "backtest/data_seasonal_activation" / dataset_id
    raw_root = batch_root / "raw_received"
    std_root = batch_root / "standardized"
    out_dir = REPO_ROOT / "backtest/output_rotation_research" / run_id
    dl = pathlib.Path(downloads_dir)

    archive_specs = [
        {
            "pack_id": "pack_A",
            "source_path": dl / "A股季节数据_A基础包_20261127_v1.zip",
            "copied_path": raw_root / "archives/A股季节数据_A基础包_20261127_v1.zip",
            "preserved_relpath": f"backtest/data_seasonal_activation/{dataset_id}/raw_received/archives/A股季节数据_A基础包_20261127_v1.zip",
            "extracted_relpath": f"backtest/data_seasonal_activation/{dataset_id}/raw_received/pack_A",
        },
        {
            "pack_id": "pack_B",
            "source_path": dl / "A股季节数据_B交易事实包_20261127_v1.zip",
            "copied_path": raw_root / "archives/A股季节数据_B交易事实包_20261127_v1.zip",
            "preserved_relpath": f"backtest/data_seasonal_activation/{dataset_id}/raw_received/archives/A股季节数据_B交易事实包_20261127_v1.zip",
            "extracted_relpath": f"backtest/data_seasonal_activation/{dataset_id}/raw_received/pack_B",
        },
        {
            "pack_id": "pack_C",
            "source_path": dl / "A股季节数据_C产业事件包_20261127_v1.zip",
            "copied_path": raw_root / "archives/A股季节数据_C产业事件包_20261127_v1.zip",
            "preserved_relpath": f"backtest/data_seasonal_activation/{dataset_id}/raw_received/archives/A股季节数据_C产业事件包_20261127_v1.zip",
            "extracted_relpath": f"backtest/data_seasonal_activation/{dataset_id}/raw_received/pack_C",
        },
    ]

    # 1. 接收回执
    receipt = build_receipt(archive_specs, dataset_id)

    # 2. 逐文件清单核对
    manifest_audits = {
        pid: verify_pack_manifest(raw_root / pid, pid)
        for pid in ["pack_A", "pack_B", "pack_C"]
    }

    # 3. 首次标准化 + 临时目录二次转换校验业务哈希一致
    std_run1 = standardize_all_packs(raw_root, std_root)
    with tempfile.TemporaryDirectory(prefix="seasonal_intake_repeat_") as tmp_dir:
        std_run2 = standardize_all_packs(raw_root, tmp_dir)
    repeatability = {
        "run1_business_hash": std_run1["business_hash"],
        "run2_business_hash": std_run2["business_hash"],
        "identical": (std_run1["business_hash"] == std_run2["business_hash"]),
    }

    # 4. 独立数据核验（A / B / C）
    pack_a_dir = raw_root / "pack_A"
    pack_b_dir = raw_root / "pack_B"
    pack_c_dir = raw_root / "pack_C"

    a01 = verify_calendar(pack_a_dir)
    open_dates = a01["_open_dates_set"]
    a02 = verify_holidays(pack_a_dir, open_dates)
    a03 = verify_securities(pack_a_dir)
    a04 = verify_index_daily(pack_a_dir, open_dates)
    a05 = verify_raw_daily(pack_a_dir, open_dates, a03["_six_digit_map"])
    a06 = verify_adjustment_factors(pack_a_dir, pack_b_dir)

    qa = {
        "A01_calendar": a01,
        "A02_holidays": a02,
        "A03_securities": a03,
        "A04_index_daily": a04,
        "A05_raw_daily": a05,
        "A06_adjustment_factors": a06,
    }
    qb = verify_pack_b_all(pack_a_dir, pack_b_dir, open_dates)
    qc = verify_pack_c_all(pack_c_dir)

    # 5. 生成 8 项交付产物
    delivery = write_all_deliverables(
        out_dir, dataset_id, run_id, receipt, manifest_audits,
        std_run1, qa, qb, qc, repeatability,
    )

    summary = {
        "dataset_id": dataset_id,
        "run_id": run_id,
        "manifest_statuses": {k: v["status"] for k, v in manifest_audits.items()},
        "standardized_files": std_run1["standardized_files_count"],
        "conversion_errors": len(std_run1["conversion_errors"]),
        "repeatability_identical": repeatability["identical"],
        "business_hash": std_run1["business_hash"],
        "output_dir": delivery["output_dir"],
        "files_written": delivery["files_written"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return summary


if __name__ == "__main__":
    run_intake_pipeline()
