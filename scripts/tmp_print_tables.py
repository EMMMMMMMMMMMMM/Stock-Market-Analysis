import json
import pathlib

OUT = pathlib.Path("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1")
m = json.loads((OUT / "报告指标.json").read_text(encoding="utf-8"))
cols = ["捕获_覆盖峰值", "覆盖峰值但回吐亏损", "参与_但退出早于峰值", "前段假启动占名额", "前段名额占用",
        "触发过晚", "交易限制未成交", "数据不足未判定", "未触发"]
print("dir|member|" + "|".join(cols) + "|cap%|cls%")
for d, v in m["directions"].items():
    print(d, v["member"], *[v["outcomes"][c] for c in cols], v["capture_share_member"], v["capture_share_classifiable"], sep="|")
print()
print("year|n|data_ins|cap|false|ins%")
for y, v in m["year_table"].items():
    print(y, v["n"], v["data_insufficient"], v["captured"], v["false_block"], v["insufficient_share"], sep="|")
print()
print("tpl|total|r0|r7|top")
for t, v in m["template_reasons"].items():
    print(t, v["total"], v["r0"], v["r7"], v["top"], sep="|")
print()
print("alt coverage summary")
for d, v in m["alt_coverage"]["by_direction"].items():
    print(d, "h5 uncov", v["h5_5_2"]["uncovered_share"], "ret", v["h5_5_2"]["uncovered_median_ret"], "| h15", v["h15_5_2"]["uncovered_share"], v["h15_5_2"]["uncovered_median_ret"])
