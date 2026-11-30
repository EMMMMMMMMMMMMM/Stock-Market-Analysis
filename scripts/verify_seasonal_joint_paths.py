"""综合启动研究的持仓路径核验；只补充事后描述，不生成入场或卖出规则。"""

import bisect
import hashlib
import json
import pathlib
import statistics
import sys
from collections import defaultdict

from seasonal_research.s8_joint_features import contexts

ROOT = pathlib.Path(__file__).resolve().parents[1]
STD = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"


def rows(fp):
    obj = json.loads(fp.read_text(encoding="utf-8"))
    return [dict(zip(obj["fields"], r)) for r in obj["rows"]]


def run(run_id):
    out = ROOT / "backtest/output_rotation_research" / run_id
    target = out / "holding_path_diagnostics.json"
    if target.exists():
        raise FileExistsError(target)
    events = json.loads((out / "events.json").read_text(encoding="utf-8"))["events"]
    by_stock = defaultdict(list)
    for e in events:
        if e["status"] in ("FILLED", "FILLED_DELAYED_EXIT"):
            by_stock[e["code"]].append(e)
    buckets, examples = defaultdict(list), []
    actions = defaultdict(list)
    for r in rows(STD / "pack_B/corporate_actions.json"):
        if r.get("ex_date"):
            actions[f"{r['exchange']}_{r['code']}"].append(r["ex_date"])
    skipped_missing_factor = 0
    for s, es in by_stock.items():
        raw = rows(STD / f"pack_A/raw_daily/{s}.json")
        factor_path = STD / f"pack_A/adjustment_factors/{s}.json"
        fs = rows(factor_path) if factor_path.exists() else []
        fd = [r["date"] for r in fs]
        bars = {}
        for r in raw:
            pos = bisect.bisect_right(fd, r["date"]) - 1
            factor = float(fs[pos]["factor"]) if pos >= 0 else 1
            bars[r["date"]] = {k: float(r[k]) * factor for k in ("open", "high", "low", "close")}
        dates = sorted(bars)
        for e in es:
            ed, xd = e["entry_date"], e["actual_exit_date"]
            if ed not in bars or not xd:
                continue
            if not fs and any(ed < a <= xd for a in actions[s]):
                skipped_missing_factor += 1
                continue
            held = dates[bisect.bisect_left(dates, ed):bisect.bisect_right(dates, xd)]
            start = bars[ed]["open"]
            mfe = 100 * (max(bars[d]["high"] for d in held) / start - 1)
            mae = 100 * (min(bars[d]["low"] for d in held) / start - 1)
            r = {"code": s, "trigger": e["trigger"], "signal_date": e["signal_date"], "entry_date": ed,
                 "exit_date": xd, "net_return_pct": e["net_return_pct"], "mfe_gross_pct": mfe,
                 "mae_gross_pct": mae, "features": e["features"]}
            for c in contexts(e["features"]):
                buckets[f"{e['trigger']}|{c}"].append(r)
            if s == "SSE_600744" and e["signal_date"].startswith("2026"):
                examples.append(r)
    summaries = {}
    for k, es in buckets.items():
        win = [e for e in es if e["net_return_pct"] > 0]
        false = [e for e in es if e["net_return_pct"] <= 0 and e["mae_gross_pct"] <= -5]
        gave = [e for e in es if e["net_return_pct"] <= 0 and e["mfe_gross_pct"] >= 5]
        summaries[k] = {"n": len(es), "net_winners": len(win), "loss_with_mae_ge5": len(false),
                        "mfe_ge5_then_net_loss": len(gave),
                        "median_mfe_gross_pct": statistics.median(e["mfe_gross_pct"] for e in es),
                        "median_mae_gross_pct": statistics.median(e["mae_gross_pct"] for e in es)}
    result = {"scope": "独立撮合事件，非账户。MFE/MAE是后复权日内极值对入场开盘的毛变动，不能当可实现收益；两类亏损可能重叠。",
              "skipped_missing_factor_with_action": skipped_missing_factor,
              "summaries": summaries, "case_600744_2026": sorted(examples, key=lambda e: (e["signal_date"], e["trigger"])),
              "code_sha256": hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest()}
    target.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(summaries, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    run(sys.argv[1] if len(sys.argv) > 1 else "plan03_joint_activation_20261129_v1")
