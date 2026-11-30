import json
import pathlib
from collections import Counter, defaultdict

OUT = pathlib.Path("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1")
summary = json.loads((OUT / "summary.json").read_text(encoding="utf-8"))
rows = []
for p in OUT.glob("episodes_*.json"):
    rows.extend(json.loads(p.read_text(encoding="utf-8")))

member = [r for r in rows if r["member_on_onset"]]
print("episodes total", len(rows), "member", len(member))
oc = Counter(r["outcome"] for r in member)
print("member outcomes:", dict(oc))
den = len(member) - oc.get("数据不足未判定", 0)
print("den excluding data-insufficient", den)
for k in ("捕获_覆盖峰值", "覆盖峰值但回吐亏损", "参与_但退出早于峰值", "前段假启动占名额", "前段名额占用", "触发过晚", "交易限制未成交", "未触发"):
    print(k, oc.get(k, 0), round(oc.get(k, 0) / den, 4) if den else None)

# 年度数据不足占比
by_year = defaultdict(Counter)
for r in member:
    by_year[r["year"]][r["outcome"]] += 1
print("\nyear  n  data_insuf  captured  false_block")
for y in sorted(by_year):
    c = by_year[y]
    n = sum(c.values())
    print(y, n, c.get("数据不足未判定", 0), c.get("捕获_覆盖峰值", 0), c.get("前段假启动占名额", 0))

# 模板级
tpl = Counter()
tpl_ep = defaultdict(Counter)
for p in OUT.glob("template_detail_*.csv"):
    import csv
    with open(p, encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            tpl[r["reason"]] += 1
            tpl_ep[r["template"]][r["reason"]] += 1
print("\ntemplate totals", sum(tpl.values()))
print(json.dumps(dict(tpl), ensure_ascii=False, indent=1))
for t in tpl_ep:
    tot = sum(tpl_ep[t].values())
    print(t, tot, {k: v for k, v in tpl_ep[t].most_common(4)})

# 各方向剔除数据不足后的捕获率
print("\ndir capture share (excl data-insufficient)")
for d, v in summary["direction_reason_summary"].items():
    c = v["outcome_counts"]
    n = v["episodes"]
    print(d, n, round(c.get("捕获_覆盖峰值", 0) / (n - c.get("数据不足未判定", 0)), 4), "false", round(c.get("前段假启动占名额", 0) / (n - c.get("数据不足未判定", 0)), 4))

# 平均捕获比例
cr = [r["best_capture_ratio"] for r in member if r.get("best_capture_ratio") is not None and r["outcome"] == "捕获_覆盖峰值"]
print("\ncaptured capture_ratio mean/median", round(sum(cr) / len(cr), 4), sorted(cr)[len(cr) // 2], len(cr))

# 事件跨度
import statistics
print("span median", statistics.median([r["span_days"] for r in member]), "band ret median", statistics.median([r["band_ret_to_peak"] for r in member]))
