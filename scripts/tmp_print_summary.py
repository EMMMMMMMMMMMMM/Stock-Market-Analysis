import json

d = json.load(open("backtest/output_rotation_research/plan03_capture_attribution_20261129_v1/summary.json", encoding="utf-8"))
rs = d["direction_reason_summary"]
cols = ["捕获_覆盖峰值", "覆盖峰值但回吐亏损", "参与_但退出早于峰值", "前段假启动占名额",
        "前段名额占用", "触发过晚", "交易限制未成交", "数据不足未判定", "非当时PIT成分", "未触发"]
header = "dir".ljust(12) + "eps".rjust(6) + "".join(c.rjust(9) for c in cols)
print(header)
for k, v in rs.items():
    oc = v["outcome_counts"]
    print(k.ljust(12) + str(v["episodes"]).rjust(6) + "".join(str(oc.get(c, 0)).rjust(9) for c in cols))
print()
for k, v in d["label_coverage"].items():
    print(k, "pit=", v["episodes_pit_member"], "all=", v["episodes_all"])
    for s, x in v["onset_sensitivity"].items():
        print("   ", s, "share=", x["share"], "n=", x["episodes_with_check"])
print()
print("selections:")
for k, v in d["selections"].items():
    print(k, v)
print()
print("yearly status non-OK:")
for k, rows in d["yearly_axis_status"].items():
    for r in rows:
        if r.get("status") != "OK":
            print(k, r)
