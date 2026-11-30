import json
import pathlib
import statistics
from collections import Counter, defaultdict

OUT = pathlib.Path("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1")
summary = json.loads((OUT / "summary.json").read_text(encoding="utf-8"))
rows = []
for p in OUT.glob("episodes_*.json"):
    rows.extend(json.loads(p.read_text(encoding="utf-8")))

cols = ["捕获_覆盖峰值", "覆盖峰值但回吐亏损", "参与_但退出早于峰值", "前段假启动占名额",
        "前段名额占用", "触发过晚", "交易限制未成交", "数据不足未判定", "未触发", "非当时PIT成分"]

per_dir = {}
for d in summary["direction_reason_summary"]:
    rs = [r for r in rows if r["direction"] == d]
    mem = [r for r in rs if r["member_on_onset"]]
    oc = Counter(r["outcome"] for r in mem)
    n = len(mem)
    cls = n - oc.get("数据不足未判定", 0)
    per_dir[d] = {
        "episodes_all": len(rs), "member": n, "non_member": len(rs) - n,
        "outcomes": {c: oc.get(c, 0) for c in cols},
        "capture_share_member": round(oc.get("捕获_覆盖峰值", 0) / n, 4),
        "capture_share_classifiable": round(oc.get("捕获_覆盖峰值", 0) / cls, 4) if cls else None,
        "false_block_share_classifiable": round(oc.get("前段假启动占名额", 0) / cls, 4) if cls else None,
        "median_span_days": statistics.median([r["span_days"] for r in mem]),
        "median_band_ret_to_peak": round(statistics.median([r["band_ret_to_peak"] for r in mem if r["band_ret_to_peak"] is not None]), 4),
    }

tot = Counter()
for d in per_dir:
    for c, v in per_dir[d]["outcomes"].items():
        tot[c] += v
mem_total = sum(per_dir[d]["member"] for d in per_dir)
cls_total = mem_total - tot["数据不足未判定"]
totals = {"member": mem_total, "classifiable": cls_total,
          "outcomes": dict(tot),
          "capture_share_member": round(tot["捕获_覆盖峰值"] / mem_total, 4),
          "capture_share_classifiable": round(tot["捕获_覆盖峰值"] / cls_total, 4)}

# 模板原因
tpl = defaultdict(Counter)
for p in OUT.glob("template_detail_*.csv"):
    import csv
    with open(p, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            tpl[r["template"]][r["reason"]] += 1
tpl_sum = {t: {"total": sum(v.values()), "top": v.most_common(5),
               "r0": v.get("R0_持仓覆盖峰值", 0), "r7": sum(x for k, x in v.items() if k.startswith("R7"))} for t, v in tpl.items()}

# 年度
by_year = defaultdict(Counter)
for r in rows:
    if r["member_on_onset"]:
        by_year[r["year"]][r["outcome"]] += 1
year_tab = {y: {"n": sum(c.values()), "data_insufficient": c.get("数据不足未判定", 0),
                "captured": c.get("捕获_覆盖峰值", 0), "false_block": c.get("前段假启动占名额", 0),
                "insufficient_share": round(c.get("数据不足未判定", 0) / sum(c.values()), 4)} for y, c in by_year.items()}

# 捕获比例
cap = [r["best_capture_ratio"] for r in rows if r["member_on_onset"] and r["outcome"] == "捕获_覆盖峰值" and r.get("best_capture_ratio") is not None]
metrics = {
    "directions": per_dir, "totals": totals, "template_reasons": tpl_sum,
    "year_table": year_tab,
    "captured_ratio": {"n": len(cap), "mean": round(statistics.mean(cap), 4), "median": round(statistics.median(cap), 4)},
    "label_coverage": summary["label_coverage"],
    "alt_coverage": json.loads((OUT / "标签覆盖敏感性.json").read_text(encoding="utf-8")),
}
(OUT / "报告指标.json").write_text(json.dumps(metrics, ensure_ascii=False, indent=1), encoding="utf-8")
print(json.dumps({"totals": totals, "captured_ratio": metrics["captured_ratio"], "per_dir": {d: {k: per_dir[d][k] for k in ("member", "capture_share_member", "capture_share_classifiable", "false_block_share_classifiable")} for d in per_dir}}, ensure_ascii=False, indent=1))
