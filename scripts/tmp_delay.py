import csv
import json
import pathlib
import statistics

OUT = pathlib.Path("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1")
delays = {"R0_持仓覆盖峰值": [], "R6_退出早于峰值": []}
cr = {"R0_持仓覆盖峰值": [], "R6_退出早于峰值": []}
for p in OUT.glob("template_detail_*.csv"):
    with open(p, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            if r["reason"] in delays and r.get("delay_entry_td"):
                delays[r["reason"]].append(int(r["delay_entry_td"]))
            if r["reason"] in cr and r.get("capture_ratio"):
                cr[r["reason"]].append(float(r["capture_ratio"]))
for k in delays:
    d = delays[k]
    print(k, "n=", len(d), "mean delay", round(statistics.mean(d), 2), "median", statistics.median(d),
          "<=0:", sum(1 for x in d if x <= 0), "1-3:", sum(1 for x in d if 1 <= x <= 3), ">5:", sum(1 for x in d if x > 5))
    if cr[k]:
        print("   capture ratio mean", round(statistics.mean(cr[k]), 4), "median", round(statistics.median(cr[k]), 4))
