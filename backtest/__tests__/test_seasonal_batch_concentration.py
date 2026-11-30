"""计划03 同批候选早期强弱排序与分批集中对照单元测试（纯内存合成数据，无库/网/调度副作用）。"""

from __future__ import annotations

import copy
import math
import pathlib
import sys
import unittest
from datetime import date, timedelta

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

from seasonal_research.s11_batch_portfolio_engine import simulate_batch_portfolio  # noqa: E402
from seasonal_research.s11_batch_portfolio_helpers import run_batch_prefix_invariance  # noqa: E402
from seasonal_research.s11_batch_rank_study import (  # noqa: E402
    analyze_step1_rank_predictability,
    collect_macd_batches,
)
from seasonal_research.s8_joint_features import build_joint_features, macd  # noqa: E402


def _weekdays(start: date, count: int) -> list[str]:
    ds = []
    cur = start
    while len(ds) < count:
        if cur.weekday() < 5:
            ds.append(cur.isoformat())
        cur += timedelta(days=1)
    return ds


def _build_multi_stock_env(n_stocks: int = 4, n_days: int = 160, start: date = date(2020, 1, 2)):
    ds = _weekdays(start, n_days)
    oi = {d: i for i, d in enumerate(ds)}
    # 构造在 May-2020 附近同步发生 MACD 金叉的价格轨迹
    base_closes = [
        10.0 - 0.04 * i if i < 82 else 6.72 + 0.12 * (i - 82)
        for i in range(n_days)
    ]
    stocks_hfq = {}
    raw_prices = {}
    price_limits = {}
    sec_meta = {}
    pit_intervals = {}
    ca_map = {}
    susp_lookup = {}

    for k in range(1, n_stocks + 1):
        code = f"SSE_60000{k}"
        cs = list(base_closes)
        stocks_hfq[code] = {
            "meta": {"group_id": "E", "exchange": "SSE", "code": f"60000{k}"},
            "dates": ds,
            "date_to_idx": dict(oi),
            "open": list(cs),
            "high": [c * 1.02 for c in cs],
            "low": [c * 0.98 for c in cs],
            "close": list(cs),
            "volume": [1000.0 + 50.0 * k] * n_days,
            "amount": [10000.0] * n_days,
        }
        raw_prices[code] = {
            d: {"open": cs[i], "high": cs[i] * 1.02, "low": cs[i] * 0.98, "close": cs[i], "volume": 1000.0, "amount": 10000.0}
            for i, d in enumerate(ds)
        }
        price_limits[code] = {
            d: {"is_st": 0, "limit_up": round(cs[i] * 1.25, 2), "limit_down": round(cs[i] * 0.75, 2), "no_limit": False}
            for i, d in enumerate(ds)
        }
        sec_meta[code] = {"exchange": "SSE", "code": f"60000{k}", "group_id": "E", "delist_date": None}
        pit_intervals[code] = [("2010-01-01", "9999-12-31", "E")]
        ca_map[code] = {}
        susp_lookup[code] = []

    bm = {d: {"open": 1000.0, "close": 1000.0} for d in ds}
    sw = {d: {"open": 1000.0, "high": 1010.0, "low": 990.0, "close": 1000.0, "amount": 100000.0} for d in ds}
    uni = {
        "open_dates": ds,
        "open_idx": oi,
        "holiday_anchors": {},
        "benchmarks": {"000985": copy.deepcopy(bm), "000300": copy.deepcopy(bm)},
        "sec_meta": sec_meta,
        "raw_prices": raw_prices,
        "ca_map": ca_map,
        "pit_intervals": pit_intervals,
        "price_limits": price_limits,
        "susp_lookup": susp_lookup,
        "stocks_hfq": stocks_hfq,
    }
    return uni, sw, ds


def _set_px(uni, code: str, d: str, op: float, cl: float) -> None:
    st = uni["stocks_hfq"][code]
    i = st["date_to_idx"][d]
    st["open"][i] = op
    st["close"][i] = cl
    st["high"][i] = max(op, cl) * 1.01
    st["low"][i] = min(op, cl) * 0.99
    uni["raw_prices"][code][d].update({"open": op, "close": cl, "high": st["high"][i], "low": st["low"][i]})


class TestBatchRankAndPortfolioControls(unittest.TestCase):
    """验证第一步 D3 排名辨识、共同走弱现金保护、A/B/C/D 账户规则与制度边界。"""

    def test_step1_and_abcd_mechanics_with_common_weakness_and_d4_limits(self) -> None:
        uni, sw, ds = _build_multi_stock_env(n_stocks=4, n_days=150)
        # 查找同步金叉日（确保在 2020-04~08 季节窗内）
        ms = macd(uni["stocks_hfq"]["SSE_600001"]["close"])
        sig_i = next(i for i in range(65, 115) if ms[i][0] > ms[i][1] and ms[i - 1][0] <= ms[i - 1][1])
        sig_d = ds[sig_i]
        self.assertTrue("04-01" <= sig_d[5:] <= "08-31")
        d1, d2, d3, d4, d10 = ds[sig_i + 1], ds[sig_i + 2], ds[sig_i + 3], ds[sig_i + 4], ds[sig_i + 10]

        # 设 1/2 号股在 D1..D3 领涨 (+10% / +6%)，之后 D4..D10 继续上涨；3/4 号股在 D1..D3 走弱 (-4% / -6%)，之后 D4..D10 继续跌
        p0 = uni["stocks_hfq"]["SSE_600001"]["open"][sig_i + 1]
        for code, r3, r10 in (
            ("SSE_600001", 1.10, 1.25),
            ("SSE_600002", 1.06, 1.18),
            ("SSE_600003", 0.96, 0.90),
            ("SSE_600004", 0.94, 0.85),
        ):
            for idx_off, mult in ((1, 1.0), (2, (1.0 + r3) / 2.0), (3, r3)):
                _set_px(uni, code, ds[sig_i + idx_off], p0 * mult, p0 * mult)
            for idx_off in range(4, 11):
                frac = (idx_off - 3) / 7.0
                m_px = p0 * (r3 + (r10 - r3) * frac)
                _set_px(uni, code, ds[sig_i + idx_off], m_px, m_px)
                uni["price_limits"][code][ds[sig_i + idx_off]]["limit_up"] = round(m_px * 1.4, 2)
                uni["price_limits"][code][ds[sig_i + idx_off]]["limit_down"] = round(m_px * 0.6, 2)

        # 令 2 号股在 D4 开盘一字涨停（不可追加，但原试仓必须继续持有至 D10 收盘！）
        lu_2 = round(p0 * 1.12, 2)
        _set_px(uni, "SSE_600002", d4, lu_2, lu_2)
        uni["price_limits"]["SSE_600002"][d4]["limit_up"] = lu_2

        # 令 4 号股在 D4 开盘一字跌停（淘汰单顺延至 D5 开盘卖出！）
        ld_4 = round(uni["raw_prices"]["SSE_600004"][d4]["open"], 2)
        _set_px(uni, "SSE_600004", d4, ld_4, ld_4)
        uni["price_limits"]["SSE_600004"][d4]["limit_down"] = ld_4

        # 第一步验证：D4涨停的 2 号股仍纳入 hold 延续收益，add_d4_d10 拒加，且前半组显著跑赢后半组
        feats = build_joint_features(uni)
        col = collect_macd_batches(uni, feats, sw, cutoff_date=ds[-1])
        s1 = analyze_step1_rank_predictability(col, n_boot=50)
        b_target = next(b for b in col["batches"] if b["signal_date"] == sig_d)
        self.assertEqual(b_target["obs_d3_count"], 4)
        self.assertFalse(b_target["common_weak"])
        by_c = {it["code"]: it for it in b_target["items"]}
        self.assertEqual(by_c["SSE_600002"]["d4_tradability"], "LIMIT_UP_OPEN_D4")
        self.assertEqual(by_c["SSE_600002"]["add_d4_d10_status"], "REJECT_LIMIT_UP_OPEN")
        self.assertIsNotNone(by_c["SSE_600002"]["hold_d4_d10_gross_pct"])
        self.assertGreater(s1["top_half_pool"]["hold_mean_gross_pct"], s1["bottom_half_sym_pool"]["hold_mean_gross_pct"])

        # 第二步验证 A / B / C / D 四组行为与勾稽零误差
        trig_map = {sig_d: ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"]}
        res_a = simulate_batch_portfolio("A_BATCH_EW", uni, trig_map, sw, seed=0, cutoff_date=ds[-1])
        res_b = simulate_batch_portfolio("B_RANDOM_CONC", uni, trig_map, sw, seed=7, cutoff_date=ds[-1])
        res_c = simulate_batch_portfolio("C_RANK_CONC", uni, trig_map, sw, seed=0, cutoff_date=ds[-1])
        res_d = simulate_batch_portfolio("D_ELIM_NO_ADD", uni, trig_map, sw, seed=0, cutoff_date=ds[-1])
        for r in (res_a, res_b, res_c, res_d):
            self.assertEqual(r["valuation_reliability"], "RELIABLE")
            self.assertLess(abs(r["reconcile_diff"]), 0.01)
            self.assertEqual(r["closed_trades_count"], 4)

        # C 组：1号追加成功(<=30k)，2号因D4涨停拒加仍持仓至D10，3号D4开盘淘汰，4号D4跌停顺延至D5开盘淘汰
        c_by_code = {t["code"]: t for t in res_c["closed_trades"]}
        self.assertTrue(c_by_code["SSE_600001"]["added_phase2"])
        self.assertLessEqual(c_by_code["SSE_600001"]["total_cost"], 30000.0)
        self.assertFalse(c_by_code["SSE_600002"]["added_phase2"])
        self.assertEqual(c_by_code["SSE_600002"]["actual_exit_date"], d10)
        self.assertEqual(c_by_code["SSE_600003"]["actual_exit_date"], d4)
        self.assertEqual(c_by_code["SSE_600003"]["exit_phase"], "OPEN")
        self.assertEqual(c_by_code["SSE_600004"]["actual_exit_date"], ds[sig_i + 5])
        self.assertIn("ADD_REJECT_LIMIT_UP_OPEN_D4", res_c["rebalance_breakdown"])

        # D 组：与 C 淘汰相同(3/4)，但保留组(1/2)均不追加
        d_by_code = {t["code"]: t for t in res_d["closed_trades"]}
        self.assertFalse(d_by_code["SSE_600001"]["added_phase2"])
        self.assertEqual(d_by_code["SSE_600003"]["actual_exit_date"], d4)
        self.assertGreater(res_c["total_net_pnl"], res_d["total_net_pnl"])
        self.assertGreater(res_c["total_net_pnl"], res_a["total_net_pnl"])

        # 共同走弱测试：令 SW801160 在 D1..D3 大涨 +20%，导致全部 4 股都跑输电力板块 -> B/C/D 必须在 D4 开盘全部平仓留现金
        sw_strong = copy.deepcopy(sw)
        sw_strong[d3]["close"] = 1200.0
        for m in ("B_RANDOM_CONC", "C_RANK_CONC", "D_ELIM_NO_ADD"):
            rw = simulate_batch_portfolio(m, uni, trig_map, sw_strong, seed=3, cutoff_date=ds[-1])
            self.assertEqual(rw["exit_reason_breakdown"].get("ELIMINATED_COMMON_WEAKNESS"), 4)
            self.assertEqual(rw["rebalance_breakdown"].get("ADD_FILLED", 0), 0)

        # 单票无可比对象测试：仅 1 只候选 -> 保留现金不入场
        r_single = simulate_batch_portfolio("C_RANK_CONC", uni, {sig_d: ["SSE_600001"]}, sw, cutoff_date=ds[-1])
        self.assertEqual(r_single["closed_trades_count"], 0)
        self.assertEqual(r_single["rejected_breakdown"].get("REJECT_BATCH_LT2_NO_PEER"), 1)

    def test_bonus_share_continuity_same_day_recycle_and_prefix_invariance(self) -> None:
        uni, sw, ds = _build_multi_stock_env(n_stocks=2, n_days=150)
        ms = macd(uni["stocks_hfq"]["SSE_600001"]["close"])
        sig_i = next(i for i in range(65, 115) if ms[i][0] > ms[i][1] and ms[i - 1][0] <= ms[i - 1][1])
        sig_d = ds[sig_i]
        d1, d2, d3, d4, d5 = ds[sig_i + 1], ds[sig_i + 2], ds[sig_i + 3], ds[sig_i + 4], ds[sig_i + 5]

        # 1号股走强，2号股走弱；1号股在 D2 除权 10送10（D5 到账），核查除权日净值连续与勾稽误差=0
        p0 = uni["raw_prices"]["SSE_600001"][d1]["open"]
        _set_px(uni, "SSE_600001", d2, p0 * 0.55, p0 * 0.55)
        _set_px(uni, "SSE_600001", d3, p0 * 0.56, p0 * 0.56)
        uni["stocks_hfq"]["SSE_600001"]["open"][sig_i + 2] = p0 * 1.10
        uni["stocks_hfq"]["SSE_600001"]["close"][sig_i + 2] = p0 * 1.10
        uni["stocks_hfq"]["SSE_600001"]["open"][sig_i + 3] = p0 * 1.12
        uni["stocks_hfq"]["SSE_600001"]["close"][sig_i + 3] = p0 * 1.12
        uni["ca_map"]["SSE_600001"][d2] = [{
            "ca_type": "BONUS", "cash_per_10": 0.0, "bonus_per_10": 10.0, "split_per_10": 0.0,
            "shares_credit_date": d5, "pay_date": d5,
        }]
        _set_px(uni, "SSE_600002", d3, p0 * 0.98, p0 * 0.98)

        # 验证禁止当日卖款复用：初始资金仅够两只第1批试仓（剩不足1手），D4 卖 2 号股回收约 ~9,800
        # 允许当日复用 -> 1 号股可追加；禁止当日复用 -> 1 号股因现金不足1手拒加 ADD_REJECT_INSUFFICIENT_CASH
        trig_map = {sig_d: ["SSE_600001", "SSE_600002"]}
        pilot_est_total = (int(10000.0 // (p0 * 1.001 * 100)) * 100 * p0 * 1.001 + 5.0) * 2.0
        tight_cap = round(pilot_est_total + 50.0, 2)
        r_rec = simulate_batch_portfolio(
            "C_RANK_CONC", uni, trig_map, sw, initial_capital=tight_cap,
            allow_same_day_sell_recycle=True, cutoff_date=ds[-1], include_daily_series=True,
        )
        r_norec = simulate_batch_portfolio(
            "C_RANK_CONC", uni, trig_map, sw, initial_capital=tight_cap,
            allow_same_day_sell_recycle=False, cutoff_date=ds[-1], include_daily_series=True,
        )
        self.assertLess(abs(r_rec["reconcile_diff"]), 0.001)
        self.assertLess(abs(r_norec["reconcile_diff"]), 0.001)
        self.assertEqual(r_rec["rebalance_breakdown"].get("ADD_FILLED"), 1)
        self.assertEqual(r_norec["rebalance_breakdown"].get("ADD_REJECT_INSUFFICIENT_CASH"), 1)

        # 确认除权日 D2 净值不因在途送股未到账而腰斩
        nav_d1 = next(x["nav"] for x in r_rec["daily_series"] if x["date"] == d1)
        nav_d2 = next(x["nav"] for x in r_rec["daily_series"] if x["date"] == d2)
        self.assertGreater(nav_d2, nav_d1 * 0.95)

        # 三场景全链前缀不变性检验
        pfx = run_batch_prefix_invariance(
            uni, sw, ["SSE_600001", "SSE_600002"], simulate_batch_portfolio,
            cutoff_date=ds[sig_i + 3], full_end=ds[-1],
        )
        self.assertEqual(pfx["status"], "PASS", pfx)

    def test_same_day_sell_recycle_for_new_batch_pilot(self) -> None:
        """验证旧批次 D4 开盘卖出与新批次 D1 开盘试仓同日时，严格共享可用资金限额 usable_cash。"""
        uni, sw, ds = _build_multi_stock_env(n_stocks=4, n_days=150)
        ms = macd(uni["stocks_hfq"]["SSE_600001"]["close"])
        sig_i = next(i for i in range(65, 115) if ms[i][0] > ms[i][1] and ms[i - 1][0] <= ms[i - 1][1])
        sig_d1 = ds[sig_i]
        d1_1, d3_1, d4_1 = ds[sig_i + 1], ds[sig_i + 3], ds[sig_i + 4]
        sig_d2 = ds[sig_i + 3]  # 令第 2 批入场日恰好重合于第 1 批第 4 日卖出日 d4_1

        p0 = uni["raw_prices"]["SSE_600001"][d1_1]["open"]
        # 第 1 批：1 号涨、2 号跌，确保 D4 开盘卖出 2 号回收约 ~9,500
        _set_px(uni, "SSE_600001", d3_1, p0 * 1.06, p0 * 1.06)
        _set_px(uni, "SSE_600002", d3_1, p0 * 0.96, p0 * 0.96)
        _set_px(uni, "SSE_600002", d4_1, p0 * 0.96, p0 * 0.96)
        # 为 1 号设置 D4 一字涨停，剥离 C2 追加干扰，单独检验 C1 卖出与 Step D 新批试仓的同日限制
        lu_1 = round(p0 * 1.15, 2)
        _set_px(uni, "SSE_600001", d4_1, lu_1, lu_1)
        uni["price_limits"]["SSE_600001"][d4_1]["limit_up"] = lu_1
        trig_map = {sig_d1: ["SSE_600001", "SSE_600002"], sig_d2: ["SSE_600003", "SSE_600004"]}

        # 精确测算第 1 批双股与第 2 批双股所需试仓资金（D1 当天卖 2 号可回收约 ~0.95*pilot_each）
        pilot_each = int(10000.0 // (p0 * 1.001 * 100)) * 100 * p0 * 1.001 + 5.0
        b1_total = pilot_each * 2.0
        tight_init = round(b1_total + 1.25 * pilot_each, 2)  # 余款仅够 1 股，凑齐双股必须依赖同日卖出回款
        enough_init = round(b1_total * 2.0 + 1000.0, 2)       # 原有已结算现金已足以同时覆盖第 2 批双股

        # 1) 禁止当日复用且原现金不足：新批两股因资金不足被拒，仅成交第 1 批 2 笔
        r_no = simulate_batch_portfolio(
            "C_RANK_CONC", uni, trig_map, sw, initial_capital=tight_init,
            allow_same_day_sell_recycle=False, cutoff_date=ds[-1],
        )
        self.assertEqual(r_no["closed_trades_count"], 2)
        self.assertGreaterEqual(r_no["rejected_breakdown"].get("REJECT_INSUFFICIENT_CASH", 0), 1)
        self.assertLess(abs(r_no["reconcile_diff"]), 0.001)

        # 2) 禁止当日复用但原有现金充足：新批两股正常成交，合计 4 笔且勾稽无误
        r_ok = simulate_batch_portfolio(
            "C_RANK_CONC", uni, trig_map, sw, initial_capital=enough_init,
            allow_same_day_sell_recycle=False, cutoff_date=ds[-1],
        )
        self.assertEqual(r_ok["closed_trades_count"], 4)
        self.assertEqual(sorted(t["signal_date"] for t in r_ok["closed_trades"]), [sig_d1, sig_d1, sig_d2, sig_d2])
        self.assertLess(abs(r_ok["reconcile_diff"]), 0.001)

        # 3) 开启当日复用：允许新批使用同日卖出回款正常成交，合计 4 笔
        r_yes = simulate_batch_portfolio(
            "C_RANK_CONC", uni, trig_map, sw, initial_capital=tight_init,
            allow_same_day_sell_recycle=True, cutoff_date=ds[-1],
        )
        self.assertEqual(r_yes["closed_trades_count"], 4)
        self.assertLess(abs(r_yes["reconcile_diff"]), 0.001)

        # 4) 验证 C2 追加与 Step D 新批试仓扣减同一个 usable_cash 限额：
        # 6 股环境：第 1 批为 4 股（1/2 领先、3/4 淘汰），2 号 D4 涨停拒加、1 号 D4 顺利追加 ~20,000；
        # 设原有余留现金 ~25,000：C1 卖出 3/4 回收 ~19,000（总 cash->44,000），C2 追加 1 号消耗 ~20,000；
        # 此时总 cash(~24,000) 足以买入第 2 批(5/6 合计 ~20,000)，但扣除 C2 后的 usable_cash(~5,000) 已不足
        uni6, sw6, ds6 = _build_multi_stock_env(n_stocks=6, n_days=150)
        ms6 = macd(uni6["stocks_hfq"]["SSE_600001"]["close"])
        si6 = next(i for i in range(65, 115) if ms6[i][0] > ms6[i][1] and ms6[i - 1][0] <= ms6[i - 1][1])
        sd6_1, sd6_2 = ds6[si6], ds6[si6 + 3]
        d1_6, d3_6, d4_6 = ds6[si6 + 1], ds6[si6 + 3], ds6[si6 + 4]
        p6 = uni6["raw_prices"]["SSE_600001"][d1_6]["open"]
        for c_rank, m3 in (("SSE_600001", 1.08), ("SSE_600002", 1.06), ("SSE_600003", 0.96), ("SSE_600004", 0.95)):
            _set_px(uni6, c_rank, d3_6, p6 * m3, p6 * m3)
        for c_op in ("SSE_600001", "SSE_600003", "SSE_600004"):
            _set_px(uni6, c_op, d4_6, p6 * 1.02, p6 * 1.02)
            uni6["price_limits"][c_op][d4_6]["limit_up"] = round(p6 * 1.4, 2)
            uni6["price_limits"][c_op][d4_6]["limit_down"] = round(p6 * 0.6, 2)
        lu6_2 = round(p6 * 1.15, 2)
        _set_px(uni6, "SSE_600002", d4_6, lu6_2, lu6_2)
        uni6["price_limits"]["SSE_600002"][d4_6]["limit_up"] = lu6_2
        trig6 = {sd6_1: ["SSE_600001", "SSE_600002", "SSE_600003", "SSE_600004"], sd6_2: ["SSE_600005", "SSE_600006"]}
        each6 = int(10000.0 // (p6 * 1.001 * 100)) * 100 * p6 * 1.001 + 5.0
        shared_init = round(each6 * 4.0 + 25000.0, 2)

        r_sh_no = simulate_batch_portfolio(
            "C_RANK_CONC", uni6, trig6, sw6, initial_capital=shared_init,
            allow_same_day_sell_recycle=False, cutoff_date=ds6[-1],
        )
        r_sh_yes = simulate_batch_portfolio(
            "C_RANK_CONC", uni6, trig6, sw6, initial_capital=shared_init,
            allow_same_day_sell_recycle=True, cutoff_date=ds6[-1],
        )
        self.assertEqual(r_sh_no["rebalance_breakdown"].get("ADD_FILLED"), 1)
        self.assertEqual(r_sh_no["closed_trades_count"], 4)
        self.assertEqual(r_sh_no["rejected_breakdown"].get("REJECT_INSUFFICIENT_CASH"), 2)
        self.assertEqual(r_sh_yes["closed_trades_count"], 6)
        self.assertLess(abs(r_sh_no["reconcile_diff"]), 0.001)
        self.assertLess(abs(r_sh_yes["reconcile_diff"]), 0.001)


if __name__ == "__main__":
    unittest.main()
