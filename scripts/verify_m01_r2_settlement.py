#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""M01 R2 账户结算修复定向验收：构造正反边界单测、真数据前缀截断扰动与独立双跑。"""

import datetime as dt
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backtest.yeren_replay.m01_r2.loader import SID_FILE_RE
from backtest.yeren_replay.m01_r2.settlement import simulate_orders_and_nav_r2
from backtest.yeren_replay.run_m01_r2_fixed import run_m01_r2

STD_REAL = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"
MIN_REAL = ROOT / "backtest/data_yeren_replay/task4_audit_20261202/s12_minutes_v1"
BLIND_REAL = ROOT / "backtest/yeren_replay/m01_blind_protocol_20261202"
ORIG_REAL = ROOT / "backtest/output_yeren_replay/task4_audit_20261202/m01_original_a"


def _weekdays(start: str, count: int) -> list[str]:
    day = dt.date.fromisoformat(start)
    out = []
    while len(out) < count:
        if day.weekday() < 5:
            out.append(day.isoformat())
        day += dt.timedelta(days=1)
    return out


def _make_bars(dt_str: str, default_open: float = 10.0, default_close: float = 10.0, overrides=None):
    """生成完整 48 根 5m 隔离测试 bar。"""
    overrides = overrides or {}
    bars = []
    times = []
    for m in range(575, 695, 5):
        times.append(f"{m // 60:02d}:{m % 60:02d}")
    for m in range(785, 905, 5):
        times.append(f"{m // 60:02d}:{m % 60:02d}")
    for idx, t in enumerate(times):
        o = default_open
        c = default_close
        h = max(o, c)
        l = min(o, c)
        v = 1000.0
        a = o * v
        if idx in overrides:
            o, h, l, c, v, a = overrides[idx]
        bars.append((t, o, h, l, c, v, a))
    return bars


def _run_synthetic(days, signal_specs, daily, mins, plim=None, adj=None, start_date=None, end_date=None, exit_mode="E_MODE"):
    logs = []
    for d in days:
        spec = signal_specs.get(d)
        if spec:
            sid, obi = spec
            logs.append({
                "trade_date": d,
                "M01_A": {"decision": "BUY_SIGNAL", "target_sid": sid, "order_bar_idx": obi},
                "M01_B": {"decision": "EMPTY_NO_LEADER", "target_sid": None, "order_bar_idx": None},
            })
        else:
            logs.append({
                "trade_date": d,
                "M01_A": {"decision": "EMPTY_NO_LEADER", "target_sid": None, "order_bar_idx": None},
                "M01_B": {"decision": "EMPTY_NO_LEADER", "target_sid": None, "order_bar_idx": None},
            })
    return simulate_orders_and_nav_r2(
        logs=logs,
        branch_key="M01_A",
        exit_mode=exit_mode,
        open_days=days,
        day_idx={d: i for i, d in enumerate(days)},
        daily=daily,
        plim=plim or {},
        adj=adj or {},
        mins=mins,
        start_date=start_date or days[0],
        end_date=end_date or days[-1],
    )


def test_f01_early_buy_late_sell_rejected():
    """F01 异常：当日 15:00 才卖出，09:40 买点必须拒绝而非提前透支现金。"""
    days = _weekdays("2020-04-01", 12)
    daily = {"TEST": {d: (10.0, 10.5, 9.5, 10.0, 10000.0, 100000.0) for d in days}}
    mins = {"TEST": {d: _make_bars(d) for d in days}}
    res = _run_synthetic(days, {days[0]: ("TEST", 1), days[5]: ("TEST", 1)}, daily, mins, exit_mode="E_FIX5D")
    assert res["closed_trades"] == 1
    assert res["orders"][0]["entry_date"] == days[0]
    assert res["orders"][0]["exit_date"] == days[5]
    assert res["rejected_signals"] == 1
    assert res["rejection_counts"]["REJECT_POSITION_OCCUPIED_CASH_LOCKED"] == 1


def test_f01_sell_then_buy_and_same_stock_t1():
    """F01 正常与同股 T+1 边界：09:30 开盘弱走释放现金后，09:40 可买回同股，且新买股不可当日卖出。"""
    days = _weekdays("2020-04-01", 8)
    daily = {"TEST": {d: (10.0, 10.2, 9.5, 10.0, 10000.0, 100000.0) for d in days}}
    daily["TEST"][days[1]] = (9.5, 10.0, 9.4, 9.8, 10000.0, 98000.0)
    mins = {"TEST": {d: _make_bars(d) for d in days}}
    # days[1] 首 bar 开盘 9.5 < 昨收 10.0*0.99 -> 触发 T1_OPEN_WEAK_STOP (09:30)
    mins["TEST"][days[1]] = _make_bars(days[1], overrides={0: (9.5, 9.6, 9.4, 9.5, 1000.0, 9500.0)})
    res = _run_synthetic(days, {days[0]: ("TEST", 1), days[1]: ("TEST", 1)}, daily, mins, exit_mode="E_MODE")
    assert res["closed_trades"] == 2
    o1, o2 = res["orders"]
    assert o1["exit_date"] == days[1] and o1["exit_reason"] == "T1_OPEN_WEAK_STOP"
    assert o1["exit_exec_min"] < o2["entry_exec_min"]
    assert o2["entry_date"] == days[1] and o2["exit_date"] > days[1]
    assert o2["same_day_rebuy_after_sell"] is True


def test_f01_same_timestamp_and_lunch_boundary():
    """F01 边界：同刻事件拒绝同时换仓；午休前 11:30 确认 -> 13:00 退出 -> 13:05 可买入，11:25 买入被拒。"""
    days = _weekdays("2020-04-01", 8)
    daily = {
        "A": {d: (10.0, 10.5, 9.8, 10.0, 10000.0, 100000.0) for d in days},
        "B": {d: (10.0, 10.5, 9.8, 10.0, 10000.0, 100000.0) for d in days},
    }
    # A 在 days[1] 盘中先冲高 >= +2.5% (10.4) 并保持在成本 10.01 之上，随后在 11:30 bar (bi=23) 收跌至 9.9 -> 在 bi=24 (13:05 标签，13:00 开盘) 退出
    bars_a_d1 = _make_bars(
        days[1],
        default_open=10.05,
        default_close=10.05,
        overrides={
            2: (10.1, 10.4, 10.05, 10.3, 1000.0, 10300.0),
            23: (10.05, 10.05, 9.85, 9.9, 1000.0, 9900.0),
        },
    )
    mins = {
        "A": {d: _make_bars(d) for d in days},
        "B": {d: _make_bars(d) for d in days},
    }
    mins["A"][days[1]] = bars_a_d1

    # 同刻：bi=24 ("13:05" 开盘即 13:00) 必须被拒绝
    res_same = _run_synthetic(days, {days[0]: ("A", 1), days[1]: ("B", 24)}, daily, mins)
    assert res_same["rejection_counts"].get("REJECT_SAME_TIMESTAMP_CONFLICT") == 1
    assert res_same["closed_trades"] == 1

    # 跨午休后：bi=25 ("13:10" 开盘即 13:05 > 13:00) 允许买入
    res_after = _run_synthetic(days, {days[0]: ("A", 1), days[1]: ("B", 25)}, daily, mins)
    assert res_after["closed_trades"] == 2
    assert res_after["orders"][0]["exit_exec_min"] == 780
    assert res_after["orders"][1]["entry_exec_min"] == 785


def test_f01_insufficient_cash_for_lot():
    """F01 边界：资金不足一手（含最低 5 元佣金）必须拒单且现金保持非负。"""
    days = _weekdays("2020-04-01", 4)
    daily = {"EXP": {d: (1500.0, 1500.0, 1500.0, 1500.0, 1000.0, 1500000.0) for d in days}}
    mins = {"EXP": {d: _make_bars(d, 1500.0, 1500.0) for d in days}}
    res = _run_synthetic(days, {days[0]: ("EXP", 1)}, daily, mins)
    assert res["closed_trades"] == 0
    assert res["rejection_counts"].get("REJECT_INSUFFICIENT_CASH_FOR_LOT") == 1
    assert res["final_cash"] == 100000.0


def test_f02_offseason_nav_cross_year_suspension_and_open_at_end():
    """F02 全覆盖：8月底买9月初卖、跨年日历、持仓停牌缺日线不抹单、终点未平仓估值及暴露分母。"""
    days = _weekdays("2021-08-30", 10) + _weekdays("2021-12-30", 5)
    daily = {"TEST": {d: (10.0, 10.5, 9.8, 10.0, 10000.0, 100000.0) for d in days}}
    # 9月初大涨至 12，且第 2 天 (days[2]) 停牌缺失日线
    daily["TEST"].pop(days[2])
    daily["TEST"][days[5]] = (12.0, 12.2, 11.8, 12.0, 10000.0, 120000.0)
    # 末尾跨年继续开仓并在期末未平仓
    daily["TEST"][days[-1]] = (11.0, 11.2, 10.9, 11.0, 10000.0, 110000.0)
    mins = {"TEST": {d: _make_bars(d) for d in days if d <= "2021-08-31" or d >= "2021-12-30"}}

    res = _run_synthetic(days, {days[0]: ("TEST", 1), days[-2]: ("TEST", 1)}, daily, mins, exit_mode="E_FIX5D")
    assert len(res["nav"]) == len(days)
    # 停牌日沿用最近收盘价估值，未回退抹单
    assert res["nav"][2]["mtm_source"] == "CARRIED_FORWARD_SUSPENDED"
    assert res["nav"][2]["in_pos"] is True
    # 9月初退出当日 nav 完整记录且收益接近 +19%
    assert res["nav"][5]["date"] == days[5] and res["nav"][5]["in_pos"] is False
    assert res["closed_trades"] == 1
    assert res["orders"][0]["net_ret_pct"] > 18.0
    # 期末未平仓保留在账本与净值中
    assert res["open_at_end"] is True
    assert res["open_position"] is not None
    assert abs(res["final_cash"] + res["final_position_value"] - res["final_equity"]) < 1e-4
    # 含窗外分母的时间暴露 < 仅 8 月窗内暴露
    assert res["time_exposure_pct"] < res["in_season_time_exposure_pct"]


def test_real_data_cutoff_perturbation_and_dual_run():
    """真数据验证：两截点物理删除/改写未来日线与分钟线零前缀差异，且独立双跑逐字节一致。"""
    with tempfile.TemporaryDirectory(prefix="m01_r2_verify_") as td:
        tmp = Path(td)
        out_a = tmp / "run_a"
        out_b = tmp / "run_b"
        rep_a = run_m01_r2(STD_REAL, MIN_REAL, BLIND_REAL, out_a, ORIG_REAL, include_random=False)
        rep_b = run_m01_r2(STD_REAL, MIN_REAL, BLIND_REAL, out_b, ORIG_REAL, include_random=False)

        core_files = [
            "r2_freeze_manifest.json", "decision_log.json",
            "orders_M01_A.json", "orders_M01_B.json", "orders_M01_AB.json",
            "rejections_M01_A.json", "rejections_M01_B.json", "rejections_M01_AB.json",
            "cash_ledger_M01_AB.json", "nav_M01_A.json", "nav_M01_B.json", "nav_M01_AB.json",
            "diff_attribution.json", "comparisons.json", "r2_m01_settlement_report.json",
        ]
        for fname in core_files:
            ha = hashlib.sha256((out_a / fname).read_bytes()).hexdigest()
            hb = hashlib.sha256((out_b / fname).read_bytes()).hexdigest()
            assert ha == hb, f"双跑字节不一致: {fname}"

        # F08：禁止覆盖已有目录
        try:
            run_m01_r2(STD_REAL, MIN_REAL, BLIND_REAL, out_a, ORIG_REAL, include_random=False)
            raise AssertionError("应拒绝覆盖已存在的输出目录")
        except FileExistsError:
            pass

        # 对两个真实截点做物理删改未来数据对照
        for cutoff in ("2023-06-30", "2025-08-29"):
            cut_orig = tmp / f"cut_orig_{cutoff}"
            run_m01_r2(STD_REAL, MIN_REAL, BLIND_REAL, cut_orig, ORIG_REAL, cutoff_date=cutoff, include_random=False)

            mut_std = tmp / f"mut_std_{cutoff}"
            mut_min = tmp / f"mut_min_{cutoff}"
            shutil.copytree(STD_REAL, mut_std)
            shutil.copytree(MIN_REAL, mut_min)

            # 物理删除截点之后全部日历与行情行，并对股票行做未来价格大幅扰动
            for folder_rel in ("pack_A/raw_daily", "pack_B/price_limits", "pack_A/adjustment_factors"):
                for p in (mut_std / folder_rel).glob("*.json"):
                    data = json.loads(p.read_text(encoding="utf-8"))
                    f = data["fields"]
                    dc = next(c for c in ("ex_date", "trade_date", "date") if c in f)
                    di = f.index(dc)
                    new_rows = []
                    for row in data["rows"]:
                        if row[di] <= cutoff:
                            new_rows.append(row)
                        elif folder_rel == "pack_A/raw_daily" and row[di] <= "2026-09-15":
                            # 保留部分未来行但篡改收盘价为 9999.0，检验结算层是否误读
                            mod_row = list(row)
                            mod_row[f.index("close")] = 9999.0
                            new_rows.append(mod_row)
                    data["rows"] = new_rows
                    p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

            for p in mut_min.glob("*.json"):
                if not SID_FILE_RE.fullmatch(p.name):
                    continue
                data = json.loads(p.read_text(encoding="utf-8"))
                f = data["fields"]
                dc = "trade_date" if "trade_date" in f else "date"
                di = f.index(dc)
                data["rows"] = [r for r in data["rows"] if r[di] <= cutoff]
                p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

            cut_mut = tmp / f"cut_mut_{cutoff}"
            run_m01_r2(mut_std, mut_min, BLIND_REAL, cut_mut, ORIG_REAL, cutoff_date=cutoff, include_random=False)

            for fname in (
                "decision_log.json",
                "orders_M01_AB.json",
                "rejections_M01_AB.json",
                "cash_ledger_M01_AB.json",
                "nav_M01_AB.json",
                "comparisons.json",
            ):
                assert (cut_orig / fname).read_bytes() == (cut_mut / fname).read_bytes(), (
                    f"截点 {cutoff} 未来删改后前缀出现差异: {fname}"
                )

    return rep_a


def main():
    tests = [
        test_f01_early_buy_late_sell_rejected,
        test_f01_sell_then_buy_and_same_stock_t1,
        test_f01_same_timestamp_and_lunch_boundary,
        test_f01_insufficient_cash_for_lot,
        test_f02_offseason_nav_cross_year_suspension_and_open_at_end,
    ]
    for fn in tests:
        fn()
        print("PASS:", fn.__name__)
    rep = test_real_data_cutoff_perturbation_and_dual_run()
    print("PASS: test_real_data_cutoff_perturbation_and_dual_run")
    print(json.dumps(rep, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
