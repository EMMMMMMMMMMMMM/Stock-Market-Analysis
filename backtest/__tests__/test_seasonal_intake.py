"""计划02 采集数据接收与独立核验单元测试（覆盖正常、异常、边界及重复转换哈希一致性）。"""

import json
import pathlib
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_intake.io_and_standardize import (
    convert_table_to_compact,
    sha256_file,
    standardize_all_packs,
    verify_pack_manifest,
)
from seasonal_intake.verify_pack_c import _check_month_end, verify_c02_weather


class TestSeasonalIntake(unittest.TestCase):
    """核验标准化转换、清单校验、边界错误识别与幂等哈希一致性。"""

    def test_convert_table_normal_dict_and_array_rows(self):
        """正常场景：对象行与数组行均无损转为紧凑数组行且携带追溯信息。"""
        tbl_dict = {
            "meta": {"dataset": "raw_daily"},
            "fields": ["exchange", "code", "date", "close"],
            "rows": [
                {"exchange": "SSE", "code": "600744", "date": "2026-11-26", "close": 5.12},
                {"exchange": "SSE", "code": "601086", "date": "2026-11-26", "close": 8.34},
            ],
        }
        out = convert_table_to_compact(tbl_dict, "pack_A/normalized/sample.json", "abc123")
        self.assertEqual(out["rows"], [["SSE", "600744", "2026-11-26", 5.12], ["SSE", "601086", "2026-11-26", 8.34]])
        self.assertEqual(out["meta"]["storage_format"], "compact_array_rows_v1")
        self.assertEqual(out["meta"]["intake_provenance"]["source_sha256"], "abc123")

        # 再次转换已为数组行的表应保持一致
        out2 = convert_table_to_compact(out, "pack_A/normalized/sample.json", "abc123")
        self.assertEqual(out2["rows"], out["rows"])

    def test_convert_table_abnormal_row_width_and_missing_keys(self):
        """异常场景：列宽不一致或缺少 fields/rows 必须显式报错，拒绝静默吞行。"""
        with self.assertRaises(ValueError):
            convert_table_to_compact({"fields": ["a", "b"], "rows": [[1]]}, "x.json", "h")
        with self.assertRaises(ValueError):
            convert_table_to_compact({"meta": {}}, "x.json", "h")

    def test_manifest_tamper_detection_and_unlisted_file(self):
        """异常与边界场景：文件被篡改或存在清单外文件时，manifest 核验必须返回 FAIL。"""
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td)
            f1 = p / "a.json"
            f1.write_text('{"fields":["x"],"rows":[[1]]}', encoding="utf-8")
            f2 = p / "extra.txt"
            f2.write_text("unlisted", encoding="utf-8")
            manifest = {
                "files": [
                    {
                        "file_path": "a.json",
                        "bytes": f1.stat().st_size,
                        "row_count": 1,
                        "sha256": "0" * 64,  # 故意篡改哈希
                    }
                ]
            }
            (p / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            res = verify_pack_manifest(p, "pack_test")
            self.assertEqual(res["status"], "FAIL")
            self.assertEqual(len(res["sha256_mismatches"]), 1)
            self.assertEqual(res["unlisted_on_disk"], ["extra.txt"])

    def test_check_month_end_boundary_leap_year_and_wrong_30th(self):
        """边界场景：校验闰年 2 月 29 日与大月误写为 30 日的识别。"""
        self.assertTrue(_check_month_end("2024-02", "2024-02-29"))
        self.assertFalse(_check_month_end("2023-02", "2023-02-29"))
        self.assertFalse(_check_month_end("2010-01", "2010-01-30"))
        self.assertTrue(_check_month_end("2010-01", "2010-01-31"))

    def test_c02_weather_rate_limit_conflict_detection(self):
        """异常场景：原始气象文件存在 API 限流报错时，核验状态必须标 CONFLICT。"""
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td)
            (p / "normalized").mkdir()
            (p / "raw").mkdir()
            c02 = {
                "meta": {"dataset": "industry_series"},
                "fields": ["series_id", "region", "period_label", "value"],
                "rows": [["C02_气温_mean", "北京", "2026-11-26", 5.0]],
            }
            (p / "normalized/C02_weather_reanalysis.json").write_text(json.dumps(c02), encoding="utf-8")
            (p / "raw/weather_北京.json").write_text('{"daily":{"time":["2026-11-26"]}}', encoding="utf-8")
            (p / "raw/weather_南京.json").write_text('{"error":true,"reason":"limit exceeded"}', encoding="utf-8")
            res = verify_c02_weather(p)
            self.assertEqual(res["status"], "CONFLICT")
            self.assertEqual(len(res["raw_rate_limited_failed_cities"]), 1)
            self.assertEqual(res["raw_rate_limited_failed_cities"][0]["city"], "南京")

    def test_standardize_repeatability_business_hash(self):
        """边界场景：对同一批数据重复执行标准化转换，两次业务哈希必须逐位一致。"""
        with tempfile.TemporaryDirectory() as td:
            raw = pathlib.Path(td) / "raw"
            (raw / "pack_A/normalized").mkdir(parents=True)
            sample = {
                "meta": {"dataset": "calendar", "source_id": "S_TEST"},
                "fields": ["exchange", "date", "is_open"],
                "rows": [{"exchange": "SSE", "date": "2026-11-26", "is_open": True}],
            }
            (raw / "pack_A/normalized/calendar.json").write_text(json.dumps(sample), encoding="utf-8")
            r1 = standardize_all_packs(raw, pathlib.Path(td) / "std1")
            r2 = standardize_all_packs(raw, pathlib.Path(td) / "std2")
            self.assertEqual(r1["business_hash"], r2["business_hash"])
            self.assertEqual(r1["conversion_errors"], [])


if __name__ == "__main__":
    unittest.main()
