"""综合启动研究指标时点与固定条件边界测试；无网络或数据库。"""

import copy
import math
import pathlib
import sys
import unittest
from datetime import date, timedelta

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "scripts"))
from seasonal_research.s8_joint_features import macd, cross, stock_features, contexts, build_joint_features


def sample():
    ds = []
    d = date(2019, 1, 1)
    while len(ds) < 360:
        if d.weekday() < 5:
            ds.append(d.isoformat())
        d += timedelta(days=1)
    cs = [10 + i * .015 + math.sin(i / 7) for i in range(len(ds))]
    return {"dates": ds, "date_to_idx": {d: i for i, d in enumerate(ds)}, "close": cs,
            "high": [c + .3 for c in cs], "low": [c - .3 for c in cs], "volume": [1000] * len(ds)}


class JointFeaturesTest(unittest.TestCase):
    def test_macd_constant_and_first_update(self):
        self.assertEqual(macd([10] * 100), [(0, 0)] * 100)
        dif, dea = macd([10, 11])[-1]
        self.assertAlmostEqual(dif, 2 / 13 - 2 / 27)
        self.assertAlmostEqual(dea, dif / 5)

    def test_cross_equality_and_reverse(self):
        self.assertTrue(cross(2, 1, 1, 1))
        self.assertFalse(cross(1, 1, 0, 1))
        self.assertFalse(cross(2, 1, 2, 1))

    def test_prefix_and_future_price_changes(self):
        st = sample()
        full = stock_features(st)
        n = 233
        short = {k: v[:n] if isinstance(v, list) else v for k, v in st.items()}
        self.assertEqual(stock_features(short), full[:n])
        changed = copy.deepcopy(st)
        for key in ("close", "high", "low", "volume"):
            changed[key][n:] = [v * 3 for v in changed[key][n:]]
        self.assertEqual(stock_features(changed)[:n], full[:n])
        self.assertTrue(any(f["MACD"] for f in full))
        self.assertTrue(any(f["MA5_20"] for f in full))
        self.assertTrue(any(f["KDJ"] for f in full))

    def test_week_never_uses_current_week(self):
        fs = stock_features(sample())
        for f in fs:
            if f["week_source_date"]:
                self.assertLess(date.fromisoformat(f["week_source_date"]).isocalendar()[:2], date.fromisoformat(f["date"]).isocalendar()[:2])
        self.assertIsNone(fs[20]["week_up"])
        self.assertIsNotNone(fs[-1]["week_up"])

    def test_context_missing_and_nested(self):
        f = {"season": True, "week_up": True, "dist_ma20": .03, "volume_ratio": 1,
             "rs5": .01, "rank5": .75, "breadth": .5, "breadth_chg5": .01}
        self.assertEqual(len(contexts(f)), 4)
        self.assertEqual(len(contexts({**f, "week_up": None})), 2)
        self.assertEqual(len(contexts({**f, "rank5": None})), 3)
        self.assertEqual(contexts({**f, "season": False}), ["ALL"])

    def test_pit_membership_excludes_future_member_from_rank(self):
        st = sample()
        ds = st["dates"]
        u = {"stocks_hfq": {"A": st, "B": copy.deepcopy(st)}, "open_dates": ds,
             "open_idx": {d: i for i, d in enumerate(ds)},
             "pit_intervals": {"A": [(ds[0], "9999-12-31", "E")], "B": [(ds[200], "9999-12-31", "E")]},
             "benchmarks": {"000985": {d: {"close": 10} for d in ds}}}
        fs = build_joint_features(u)
        self.assertFalse(fs["B"][199]["member"])
        self.assertNotIn("rank5", fs["B"][199])
        self.assertTrue(fs["B"][200]["member"])
        self.assertEqual(fs["A"][199]["rank5"], 1)


if __name__ == "__main__":
    unittest.main()
