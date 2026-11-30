"""计划03 波段捕获归因（S6）自检：聚类、波段几何、原因码优先级与捕获比例门控。

运行：python scripts/verify_seasonal_capture_attribution.py
"""

from __future__ import annotations

import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

from seasonal_research.s2_precondition_audit import compute_causal_stock_features
from seasonal_research.s6_capture_attribution import classify_episode_reason
from seasonal_research.s6_diagnostics import build_pre_state, validate_pre_state_dates
from seasonal_research.s6_episode_axis import _cluster_days, build_episodes_for_stock


def _bars(dates, opens, closes, amounts=None):
    return {
        "dates": dates, "date_to_idx": {d: i for i, d in enumerate(dates)},
        "open": opens, "close": closes, "volume": [1.0] * len(dates),
        "amount": amounts or [100.0] * len(dates), "meta": {},
    }


def test_cluster_merge():
    q = [{"date": f"d{i}", "win_pos": p, "ret": 0.1, "excess": 0.05} for i, p in enumerate([0, 3, 12, 30])]
    cl = _cluster_days(q, 10)
    assert len(cl) == 2, cl
    assert [x["win_pos"] for x in cl[0]] == [0, 3, 12] and [x["win_pos"] for x in cl[1]] == [30]
    assert len(_cluster_days([], 10)) == 0


def test_band_geometry():
    dates = [f"2020-01-{i:02d}" for i in range(1, 21)]
    closes = [10, 10, 10, 10, 10, 11, 12, 13, 12, 11, 10, 9, 10, 11, 12, 13, 14, 13, 12, 11]
    st = _bars(dates, [10] * 20, closes)
    bench = {d: {"open": 100, "close": 100} for d in dates}
    open_idx = {d: i for i, d in enumerate(dates)}
    # 窗口 d0..d4，只有 d0 合格（d0+1 开盘到 d0+10 收盘涨 >=5%）
    w = dates[:5]
    ep = build_episodes_for_stock("X", st, bench, dates, open_idx, w, horizon=10, abs_min=-1.0, excess_min=-1.0)
    assert ep["episodes"], ep
    e0 = ep["episodes"][0]
    assert e0["band_start_date"] == dates[1], e0
    assert e0["band_end_date"] == dates[14], e0
    assert e0["label_span_days"] == 5, e0
    assert e0["band_duration_td"] == 14, e0
    assert e0["band_to_peak_td"] == 7, e0
    assert e0["band_peak_offset_td"] == 6, e0
    assert e0["band_peak_close"] == 13, e0
    assert round(e0["band_ret_to_peak"], 4) == round(13 / 10 - 1, 4), e0


def test_pre_state_negative_offsets_and_same_pool():
    # 构造 55 个交易日：window_start 为第 40 日；窗口前跌/平稳、窗口后暴涨，检验无行情样本必须取窗口前而非窗口后
    dates = [f"2020-01-{i:02d}" for i in range(1, 32)] + [f"2020-02-{i:02d}" for i in range(1, 25)]
    open_idx = {d: i for i, d in enumerate(dates)}
    closes = [10.0] * 35 + [9.5, 9.4, 9.3, 9.2, 9.1, 9.0] + [15.0] * (len(dates) - 41)
    vols = [100.0] * 41 + [900.0] * (len(dates) - 41)
    amts = [1000.0] * 41 + [9000.0] * (len(dates) - 41)
    st = {
        "dates": dates, "date_to_idx": dict(open_idx),
        "open": list(closes), "close": closes, "volume": vols, "amount": amts, "meta": {},
    }
    bench = {d: {"open": 100.0, "close": 100.0 if i <= 40 else 150.0, "amount": 1000.0} for i, d in enumerate(dates)}
    sw = {d: {"open": 100.0, "close": 100.0 if i <= 40 else 180.0, "amount": 1000.0 if i <= 40 else 9000.0} for i, d in enumerate(dates)}
    ft = compute_causal_stock_features(st, bench)
    cal = {"open_dates": dates, "open_idx": open_idx}
    uni = {"stocks_hfq": {"S1": st}}
    feat_map = {"S1": ft}
    ctx = {
        "bench": bench, "bench_dates": dates, "bench_idx": dict(open_idx),
        "sw": {"E": sw}, "sw_dates": {"E": dates}, "sw_idx": {"E": dict(open_idx)},
        "group_of": {"E_power": "E"},
    }
    d0 = dates[40]
    axes = {"E_power": {
        "yearly": [{"year": 2020, "window_start": d0}],
        "no_wave_samples": [
            {"stock": "S1", "year": 2020, "type": "no_wave", "max_ret": 0.01},
            {"stock": "S1", "year": 2020, "type": "small_move", "max_ret": 0.03},
        ],
    }}
    attributions = [{
        "direction": "E_power",
        "episode_rows": [{
            "stock": "S1", "year": 2020, "onset_date": dates[35], "outcome": "捕获_覆盖峰值",
            "pre_20d_date": dates[15], "pre_10d_date": dates[25], "pre_5d_date": dates[30], "pre_0d_date": dates[35],
            "pre_20d": {"dist_ma20": 0.0}, "pre_10d": {"dist_ma20": 0.0}, "pre_5d": {"dist_ma20": 0.0}, "pre_0d": {"dist_ma20": 0.0},
            "pre_20d_mkt": {}, "pre_10d_mkt": {}, "pre_5d_mkt": {}, "pre_0d_mkt": {},
            "pre_20d_ind": {}, "pre_10d_ind": {}, "pre_5d_ind": {}, "pre_0d_ind": {},
        }],
        "template_detail": [
            {"episode_id": f"S1|{dates[35]}", "template": "T1A", "signal_date": dates[38], "reason": "R0_持仓覆盖峰值"},
        ],
    }]
    ledger_all = {
        ("S1", 2020, "T1A", "E_power"): {
            "stock": "S1", "year": 2020, "template": "T1A", "signal_date": dates[38],
            "filled": True, "net_return_pct": 6.0, "mae": -0.01, "label_qualifies": True,
        },
        ("S1", 2020, "T2A", "E_power"): {
            "stock": "S1", "year": 2020, "template": "T2A", "signal_date": dates[39],
            "filled": True, "net_return_pct": -7.0, "mae": -0.08, "label_qualifies": False,
        },
    }
    pre = build_pre_state(attributions, axes, ledger_all, uni, feat_map, cal, ctx)
    res = validate_pre_state_dates(pre, open_idx)
    assert res["status"] == "PASS"

    # 1. 无行情与小波动必须严格取 window_start 之前日期，且不受窗口后暴涨（dates[41..]）污染
    for grp_name in ("no_wave", "small_move"):
        item = pre[grp_name][0]
        assert item["ref_date"] == d0
        assert item["pre_dates"] == {20: dates[20], 10: dates[30], 5: dates[35], 0: dates[40]}, item["pre_dates"]
        assert item["pre"][0]["dist_ma20"] < 0 and item["ind"][0]["amt_ratio"] == 1.0, item

    # 2. 同一触发池内成功（win/r0）与失败（false_start）均必须以各自 signal_date 为参考时点，绝不混用 onset_date
    sp = pre["same_pool_at_signal_date"]
    assert len(sp["trigger_win"]) == 1 and sp["trigger_win"][0]["ref_date"] == dates[38]
    assert len(sp["trigger_r0"]) == 1 and sp["trigger_r0"][0]["ref_date"] == dates[38]
    assert len(sp["trigger_false_start"]) == 1 and sp["trigger_false_start"][0]["ref_date"] == dates[39]

    # 3. 负向断言：若存在未来日期泄露，validate_pre_state_dates 必须报错
    bad = {"no_wave": [{"ref_date": dates[20], "pre_dates": {20: dates[0], 10: dates[10], 5: dates[25], 0: dates[20]}}]}
    try:
        validate_pre_state_dates(bad, open_idx)
        raise RuntimeError("expected validate_pre_state_dates to fail on future pre_date")
    except AssertionError as exc:
        assert "晚于参考日" in str(exc)


def _ep(**kw):
    base = {"member_on_onset": True, "band_start_date": "2020-03-02", "band_peak_date": "2020-03-20", "band_end_date": "2020-03-31"}
    base.update(kw)
    return base


def _rec(status="FILLED", entry="2020-03-03", exit="2020-03-19", net=8.0):
    return {"filled": status in ("FILLED", "FILLED_DELAYED_EXIT"), "trade_status": status, "entry_date": entry,
            "exit_date": exit, "net_return_pct": net}


def test_reason_priority():
    assert classify_episode_reason(_ep(member_on_onset=False), {"date": "2020-03-03"}, _rec()) == "R4_非当时PIT成分"
    assert classify_episode_reason(_ep(), {"date": "2020-03-03"}, _rec(status="REJECT_UNVERIFIABLE_LIMIT_STATUS")).startswith("R7")
    assert classify_episode_reason(_ep(), {"date": "2020-03-03"}, _rec(status="REJECT_ST_EXCLUDED")).startswith("R5")
    assert classify_episode_reason(_ep(), {"date": "2020-03-23"}, _rec(entry="2020-03-24", exit="2020-04-07")) == "R2_触发晚于峰值"
    assert classify_episode_reason(_ep(), {"date": "2020-04-02"}, _rec(entry="2020-04-03", exit="2020-04-17")) == "R2_触发晚于本段结束"
    assert classify_episode_reason(_ep(), {"date": "2020-03-03"}, _rec(entry="2020-03-03", exit="2020-03-20", net=5.0)) == "R0_持仓覆盖峰值"
    assert classify_episode_reason(_ep(), {"date": "2020-03-03"}, _rec(entry="2020-03-03", exit="2020-03-20", net=-5.0)) == "R8_覆盖峰值但回吐亏损"
    assert classify_episode_reason(_ep(), {"date": "2020-03-03"}, _rec(entry="2020-03-03", exit="2020-03-10")) == "R6_退出早于峰值"
    assert classify_episode_reason(_ep(), {"date": "2020-02-03"}, _rec(entry="2020-02-04", exit="2020-02-18", net=-3.0)) == "R3a_假启动占名额"
    assert classify_episode_reason(_ep(), {"date": "2020-02-03"}, _rec(entry="2020-02-04", exit="2020-02-18", net=4.0)) == "R3b_前段真实波段占名额"
    assert classify_episode_reason(_ep(), None, None) == "R1_未触发"


if __name__ == "__main__":
    fails = []
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"PASS {name}")
            except AssertionError as e:
                fails.append((name, e))
                print(f"FAIL {name}: {e}")
    print("RESULT", "PASS" if not fails else f"FAIL {len(fails)}")
    sys.exit(0 if not fails else 1)
