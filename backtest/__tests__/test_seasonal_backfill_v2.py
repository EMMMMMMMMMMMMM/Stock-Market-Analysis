"""v2 补数规则、零伪造涨跌停派生、PIT 行业沿革与紧凑表序列化单元测试。"""

from __future__ import annotations

import json
import pathlib
import tempfile
import unittest

from scripts.seasonal_backfill.common import iter_table_dicts, write_compact_table
from scripts.seasonal_backfill.pack_b_corp_actions import _parse_rights_per_10
from scripts.seasonal_backfill.pack_b_rules import _calc_ex_ref_price, _round_fen, build_b04_price_limits, build_b05_industry_membership
from scripts.seasonal_backfill.sw_mapping import map_sw_code_to_group
from scripts.seasonal_intake.verify_v2_checks import audit_v2_pack_b


class TestSeasonalBackfillV2(unittest.TestCase):
    """覆盖 B01～B06 规则精度、B04 零伪造护栏及紧凑结构往返核验。"""

    def test_round_fen_and_terp_with_rights(self) -> None:
        self.assertEqual(_round_fen(10.005), 10.01)
        self.assertEqual(_round_fen(10.004), 10.00)
        # 除权除息参考价含现金分红+转增+配股: (10.0 - 0.5 + 0.3 * 5.0) / (1 + 0.2 + 0.3) = 11.0 / 1.5 = 7.33
        ex_ref = _calc_ex_ref_price(
            10.0,
            [{"cash_per_share": 0.5, "bonus_ratio": 0.0, "split_ratio": 0.2, "rights_ratio": 0.3, "rights_price": 5.0}],
        )
        self.assertEqual(ex_ref, 7.33)
        self.assertEqual(_parse_rights_per_10("10配2.5"), 2.5)
        self.assertEqual(_parse_rights_per_10(3.2), 3.2)

    def test_b04_zero_fabrication_and_board_rules(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            pa, pb = root / "pack_A", root / "pack_B"
            (pa / "normalized/raw_daily").mkdir(parents=True)
            (pb / "normalized").mkdir(parents=True)

            fields = ["exchange", "code", "date", "open", "high", "low", "close", "prev_close", "volume", "amount", "source_id"]
            # 1) 主板标的 600001：首日 unknown ST -> limit 必须 null；次日 ST=1 -> 5%；第三日 ST=0 -> 10%
            write_compact_table(
                pa / "normalized/raw_daily/SSE_600001.json",
                {"dataset": "raw_daily"},
                fields,
                [
                    {"exchange": "SSE", "code": "600001", "date": "2020-01-02", "open": 10.0, "high": 10.2, "low": 9.8, "close": 10.0, "prev_close": 10.0, "volume": 1000, "amount": 10000.0, "source_id": "T"},
                    {"exchange": "SSE", "code": "600001", "date": "2020-01-03", "open": 10.0, "high": 10.5, "low": 9.5, "close": 10.5, "prev_close": 10.0, "volume": 1000, "amount": 10000.0, "source_id": "T"},
                    {"exchange": "SSE", "code": "600001", "date": "2020-01-06", "open": 10.5, "high": 11.0, "low": 10.0, "close": 10.6, "prev_close": 10.5, "volume": 1000, "amount": 10000.0, "source_id": "T"},
                ],
            )
            # 2) 北交所 920065：首日无限制，次日 30%（即使 is_st=None 也不依赖 ST）
            write_compact_table(
                pa / "normalized/raw_daily/BSE_920065.json",
                {"dataset": "raw_daily"},
                fields,
                [
                    {"exchange": "BSE", "code": "920065", "date": "2026-07-29", "open": 10.0, "high": 15.0, "low": 9.5, "close": 14.0, "prev_close": 10.0, "volume": 1000, "amount": 10000.0, "source_id": "T"},
                    {"exchange": "BSE", "code": "920065", "date": "2026-07-30", "open": 14.0, "high": 15.0, "low": 13.0, "close": 14.5, "prev_close": 14.0, "volume": 1000, "amount": 10000.0, "source_id": "T"},
                ],
            )
            sec_map = {
                "SSE_600001": {"exchange": "SSE", "code": "600001", "board": "上交所主板", "list_date": "2000-01-01"},
                "BSE_920065": {"exchange": "BSE", "code": "920065", "board": "北交所", "list_date": "2026-07-29"},
            }
            st_map = {
                "SSE_600001": {
                    "2020-01-02": {"is_st": None, "is_delisting_period_first_day": False},
                    "2020-01-03": {"is_st": 1, "is_delisting_period_first_day": False},
                    "2020-01-06": {"is_st": 0, "is_delisting_period_first_day": False},
                },
                "BSE_920065": {
                    "2026-07-29": {"is_st": None, "is_delisting_period_first_day": False},
                    "2026-07-30": {"is_st": None, "is_delisting_period_first_day": False},
                },
            }
            stats = build_b04_price_limits(pb, pa, sec_map, st_map, {})
            self.assertEqual(stats["unknown_st_null_rows"], 1)

            tbl_sse = json.loads((pb / "normalized/price_limits/SSE_600001.json").read_text(encoding="utf-8"))
            r_sse = list(iter_table_dicts(tbl_sse))
            self.assertIsNone(r_sse[0]["limit_up"])
            self.assertIsNone(r_sse[0]["limit_down"])
            self.assertEqual((r_sse[1]["limit_up"], r_sse[1]["limit_down"]), (10.50, 9.50))
            self.assertEqual((r_sse[2]["limit_up"], r_sse[2]["limit_down"]), (11.55, 9.45))

            tbl_bse = json.loads((pb / "normalized/price_limits/BSE_920065.json").read_text(encoding="utf-8"))
            r_bse = list(iter_table_dicts(tbl_bse))
            self.assertTrue(r_bse[0]["no_limit"])
            self.assertIsNone(r_bse[0]["limit_up"])
            self.assertEqual((r_bse[1]["limit_up"], r_bse[1]["limit_down"]), (18.20, 9.80))

    def test_b05_pit_non_overlapping_and_group_mapping(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            pa, pb = root / "pack_A", root / "pack_B"
            (pa / "raw/sw_pit").mkdir(parents=True)
            (pb / "normalized").mkdir(parents=True)
            (pa / "raw/sw_pit/sw_clf_hist.json").write_text(
                json.dumps([
                    {"symbol": "600001", "industry_code": "740101", "start_date": "2010-01-01"},
                    {"symbol": "600001", "industry_code": "410101", "start_date": "2021-12-13"},
                ]),
                encoding="utf-8",
            )
            (pa / "raw/sw_pit/sw_class_codes.json").write_text(
                json.dumps({
                    "740101": {"version": "SW2021", "full_name": "煤炭-煤炭开采-动力煤"},
                    "410101": {"version": "SW2014", "full_name": "公用事业-电力-火电"},
                }),
                encoding="utf-8",
            )
            build_b05_industry_membership(pb, pa, {"SSE_600001": {"exchange": "SSE", "code": "600001", "name": "测试"}})
            tbl = json.loads((pb / "normalized/industry_membership.json").read_text(encoding="utf-8"))
            rows = list(iter_table_dicts(tbl))
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0]["effective_to"], "2021-12-12")
            self.assertEqual(rows[0]["group_id"], "C")
            self.assertEqual(rows[1]["group_id"], "E")
            self.assertIsNone(rows[0]["announcement_date"])
            self.assertEqual(map_sw_code_to_group("410101", "火电"), "E")
            self.assertEqual(map_sw_code_to_group("460101", "人工景区"), "T")
            self.assertEqual(map_sw_code_to_group("450101", "商业贸易"), "R")
            self.assertIsNone(map_sw_code_to_group("801950", "煤炭"))

    def test_compact_table_roundtrip_and_audit_rejects_fabricated_st(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            pa, pb = root / "pa", root / "pb"
            (pa / "raw_daily").mkdir(parents=True)
            (pa / "adjustment_factors").mkdir(parents=True)
            (pb / "price_limits").mkdir(parents=True)
            write_compact_table(pb / "corporate_actions.json", {"dataset": "ca"}, ["exchange", "code", "ex_date", "it_per_10_original", "split_ratio", "pay_date", "shares_credit_date", "rights_ratio", "rights_price"], [])
            write_compact_table(pb / "industry_membership.json", {"dataset": "ind"}, ["code", "effective_from", "effective_to", "announcement_date"], [])
            write_compact_table(pb / "suspension_records.json", {"dataset": "susp"}, ["code", "source_id"], [])
            write_compact_table(pb / "missing_bars.json", {"dataset": "mb"}, ["code"], [])
            write_compact_table(pb / "trading_rules.json", {"dataset": "tr"}, ["rule_id"], [{"rule_id": "stamp_duty_2023"}])
            write_compact_table(pb / "capital.json", {"dataset": "cap"}, ["code"], [])
            # 故意写入一条 is_st=None 却给了 pct=0.10 限价的违规数据，核验审计器必须抓出
            write_compact_table(
                pb / "price_limits/SSE_600001.json",
                {"dataset": "pl"},
                ["date", "is_st", "limit_pct", "no_limit", "limit_up", "limit_down"],
                [{"date": "2020-01-02", "is_st": None, "limit_pct": 0.10, "no_limit": False, "limit_up": 11.0, "limit_down": 9.0}],
            )
            res = audit_v2_pack_b(pb, pa)
            self.assertEqual(res["gap03_fabricated_unknown_st_limits"], 1)
            self.assertEqual(res["status"], "FAIL")


if __name__ == "__main__":
    unittest.main()
