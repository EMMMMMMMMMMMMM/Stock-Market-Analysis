import csv
import pathlib
from collections import Counter, defaultdict

OUT = pathlib.Path("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1")
st = defaultdict(Counter)
for p in OUT.glob("template_detail_*.csv"):
    with open(p, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            t = r["template"]
            st[t]["rows"] += 1
            st[t]["triggered"] += 1 if r["signal_date"] else 0
            st[t][r["reason"]] += 1
for t, c in sorted(st.items()):
    print(t, "rows", c["rows"], "triggered", c["triggered"], "R0", c["R0_持仓覆盖峰值"],
          "R7", sum(v for k, v in c.items() if k.startswith("R7")), "R1", c["R1_未触发"],
          "R3a", c["R3a_假启动占名额"], "R6", c["R6_退出早于峰值"], "R2", sum(v for k, v in c.items() if k.startswith("R2")))
print()
# 600744 delay
case = list(csv.DictReader(open(OUT / "template_detail_E_power.csv", encoding="utf-8-sig")))
for r in case:
    if r["episode_id"] == "SSE_600744|2026-04-03" and r["template"] == "T2A_RS5Lead":
        print(r["template"], r["signal_date"], r["entry_date"], "delay", r["delay_entry_td"], "reason", r["reason"], "cap", r["capture_ratio"])
