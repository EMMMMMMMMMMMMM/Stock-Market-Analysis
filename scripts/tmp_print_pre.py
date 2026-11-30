import json
import pathlib

OUT = pathlib.Path("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1")
c = json.loads((OUT / "事前状态对照.json").read_text(encoding="utf-8"))
print("counts:", c["counts"])
for g in ("success", "false_start", "no_wave", "small_move"):
    print("\n", g, "n=", c[g]["n"])
    for off in ("off20", "off10", "off5", "off0"):
        d = c[g].get(off, {})
        keys = ("dist_ma20", "vol_ratio", "rs5", "amt_ratio", "mkt_ret5", "mkt_dist_ma20", "ind_excess5", "ind_excess20")
        print("  ", off, {k: d[k]["mean"] for k in keys if k in d})
print("\ncontrol:", json.dumps(c["control_outside_season"], ensure_ascii=False, indent=1)[:900])
print("\npairs:", json.dumps(c["same_stock_year_pairs"], ensure_ascii=False, indent=1)[:800])
print("\nby_dir success (off0):")
for d, v in c["by_direction_success"].items():
    z = v.get("off0", {})
    print(" ", d, "n=", v["n"], {k: z[k]["mean"] for k in ("dist_ma20", "vol_ratio", "rs5", "amt_ratio") if k in z})
