import json
import pathlib

OUT = pathlib.Path("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1")
v = json.loads((OUT / "验证回执.json").read_text(encoding="utf-8"))
print("prefix:", json.dumps(v["prefix_invariance"], ensure_ascii=False, indent=1)[:900])
print("spots keys:", {k: len(x) for k, x in v["spot_checks"].items()})
for k, xs in v["spot_checks"].items():
    for x in xs[:1]:
        print(" ", k, x)
print()
c = json.loads((OUT / "事前状态对照.json").read_text(encoding="utf-8"))
print("counts:", c["counts"])
for g in ("success", "false_start", "no_wave", "small_move"):
    print(g, "n=", c[g]["n"])
    for off in ("off20", "off10", "off5", "off0"):
        d = c[g].get(off, {})
        print("  ", off, {k: d[k]["mean"] for k in ("dist_ma20", "vol_ratio", "rs5", "amt_ratio", "mkt_ret5", "ind_excess5") if k in d})
print()
print("control:", json.dumps(c["control_outside_season"], ensure_ascii=False)[:1200])
print()
cov = json.loads((OUT / "数据覆盖与补数单.json").read_text(encoding="utf-8"))
print("price_limits_gap:", cov["pack_B"]["price_limits_gap"])
print("amount_gap:", cov["pack_A"]["amount_gap"])
for name, t in cov["pack_C"].items():
    print(name, "rows=", t.get("rows"), "min=", t.get("min_date"), "max=", t.get("max_date"), "null_pub=", t.get("publish_date_null_share"), "prec=", t.get("time_precision"))
for p in OUT.iterdir():
    print(p.name, round(p.stat().st_size / 1024, 1), "KB")
