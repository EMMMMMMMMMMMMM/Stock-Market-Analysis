"""临时只读探针：核对华银电力 600744 在 2026 年 6~7 月的价格路径、事件簇与冻结模板触发/成交。"""
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))

from seasonal_research.s0_protocol_and_data import build_frozen_protocol
from seasonal_research.s1_yearly_paths import compute_forward_label
from seasonal_research.s2_precondition_audit import compute_bench_regime_map, compute_causal_stock_features
from seasonal_research.s3_loader_v2 import load_v2_universe
from seasonal_research.s3_execution_v2 import execute_signal_v2, select_v2_triggers_and_controls

STD = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"
uni = load_v2_universe(STD)
stem = "SSE_600744"
st = uni["stocks_hfq"][stem]
bench = uni["benchmarks"]["000985"]
feat_map = {k: compute_causal_stock_features(v, bench) for k, v in uni["stocks_hfq"].items()}
regime = compute_bench_regime_map(bench, uni["open_dates"])
feat = feat_map[stem]

print("stock meta:", uni["sec_meta"][stem])
print("date range:", st["dates"][0], st["dates"][-1], "bars", len(st["dates"]))

for i, d in enumerate(st["dates"]):
    if "2026-05-20" <= d <= "2026-08-31":
        lbl = compute_forward_label(st, d, 10, uni["open_dates"], uni["open_idx"], bench, 0.05, 0.02)
        print(d, "close=", round(st["close"][i], 2), "ret10=", None if lbl["ret"] is None else round(lbl["ret"] * 100, 2),
              "ex=", None if lbl["excess"] is None else round(lbl["excess"] * 100, 2), "q=", lbl["qualifies"], lbl["status"])

win = build_frozen_protocol(dataset_id="ds_20261128_v2", run_id="probe")["observation_windows"]["E_power"]
sel = select_v2_triggers_and_controls("E_power", win, uni, feat_map, regime, mode="pit")
for tid, lst in sel["g11_selected"].items():
    hits = [x for x in lst if x["stock"] == stem and x["year"] == 2026]
    print("G11", tid, hits)
    for h in hits:
        print("   trade", tid, h["date"], execute_signal_v2(stem, h["date"], 10, uni))
for tid, lst in sel["g01_selected"].items():
    hits = [x for x in lst if x["stock"] == stem and x["year"] == 2026]
    if hits:
        print("G01", tid, hits)
