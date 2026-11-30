import json
import pathlib

OUT = pathlib.Path("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1")
a = json.loads((OUT / "标签覆盖敏感性.json").read_text(encoding="utf-8"))
print("years:", a["years"], "covered_td:", a["covered_td"])
for d, v in a["by_direction"].items():
    print(d, json.dumps(v, ensure_ascii=False))
print()
case = json.loads((OUT / "案例_600744_2026.json").read_text(encoding="utf-8"))
for r in case:
    print({k: r[k] for k in ("onset_date", "band_start_date", "band_peak_date", "band_end_date", "band_ret_to_peak", "outcome", "signal_template", "signal_date", "entry_date", "exit_date", "net_return_pct", "capture_ratio", "top_reason")})
print()
cov = json.loads((OUT / "数据覆盖与补数单.json").read_text(encoding="utf-8"))
for n, t in cov["pack_C"].items():
    print(n, t.get("rows"), t.get("min_date"), t.get("max_date"), "pub_null=", t.get("publish_date_null_share"), t.get("time_precision"))
print("B:", {k: (v.get("rows"), v.get("min_date")) for k, v in cov["pack_B"].items() if isinstance(v, dict)})
