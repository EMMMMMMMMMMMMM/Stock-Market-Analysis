"""任务4接续审计：只读核验真实输入，并用隔离构造数据复现结算缺陷。"""

import collections
import argparse
import contextlib
import datetime as dt
import hashlib
import json
from pathlib import Path
import re
import runpy
import shutil
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "backtest/output_yeren_replay/task4_audit_20261202"
DOWNLOADS = Path.home() / "Downloads"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def save(name, value):
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / name).write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def audit_handoff():
    """原交接清单与本机文件逐项对拍，不把缺文件补为新版本。"""
    text = (ROOT / "backtest/output_yeren_replay/task4_handoff_20261202.md").read_text(encoding="utf-8")
    result = []
    pattern = r"\|[^\n]*?`(backtest/[^`]+)`\s*\|\s*(\d+)\s*\|\s*`([0-9a-f]{64})`"
    for rel, size, expected in re.findall(pattern, text):
        file = ROOT / rel
        raw = file.read_bytes() if file.exists() else None
        actual = digest(raw) if raw is not None else None
        result.append({"path": rel, "expected_bytes": int(size), "expected_sha256": expected,
                       "actual_sha256": actual, "status": "MATCH" if actual == expected else
                       "MISSING" if raw is None else "MISMATCH"})
    save("handoff_hash_audit.json", result)
    return dict(collections.Counter(r["status"] for r in result))


def audit_inventory():
    """核对库存中确有指纹的表；没有逐股指纹不能推定全部输入一致。"""
    inventory = json.loads((ROOT / "backtest/yeren_replay/task1_20261202/inventory.json").read_text(encoding="utf-8"))
    results = []

    def walk(node):
        if isinstance(node, dict):
            if "path" in node and "sha256" in node:
                p = ROOT / node["path"]
                actual = digest(p.read_bytes()) if p.is_file() else None
                results.append({"path": node["path"], "expected": node["sha256"], "actual": actual,
                                "status": "MATCH" if actual == node["sha256"] else
                                "MISSING" if actual is None else "MISMATCH"})
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(inventory)
    std = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"
    counts = {name: len(list((std / name).glob("*.json"))) for name in
              ["pack_A/raw_daily", "pack_A/adjustment_factors", "pack_B/price_limits"]}
    save("local_inventory_audit.json", {"tables": results, "counts": counts,
                                        "scope": "仅核对交接库存内明确提供的表级指纹，非全量输入认证"})
    return {"tables": dict(collections.Counter(r["status"] for r in results)), "counts": counts}


def audit_archives():
    """直接读取ZIP，核验原件及分钟包清单，不执行附件、不展开到旧目录。"""
    archive = DOWNLOADS / "归档.zip"
    outer = []
    with zipfile.ZipFile(archive) as z:
        for info in z.infolist():
            if info.is_dir() or info.filename.startswith("__MACOSX/"):
                continue
            name = info.filename
            if not info.flag_bits & 0x800:
                try:
                    name = name.encode("cp437").decode("utf-8")
                except UnicodeError:
                    pass
            local = DOWNLOADS / name
            expected = digest(z.read(info))
            outer.append({"name": name, "bytes": info.file_size, "sha256": expected,
                          "same_as_download": local.is_file() and digest(local.read_bytes()) == expected})
    minutes = DOWNLOADS / "s12_minutes_v1-2.zip"
    checks = []
    rows = days = 0
    months = set()
    first = last = None
    with zipfile.ZipFile(minutes) as z:
        manifest = json.loads(z.read("s12_minutes_v1/crawl_manifest.json"))
        for item in manifest["instruments"]:
            raw = z.read("s12_minutes_v1/" + item["file"])
            data = json.loads(raw)
            fields = data["fields"]
            di = fields.index("trade_date")
            dates = [r[di] for r in data["rows"]]
            rows += len(dates)
            days += len(set(dates))
            months.update(d[5:7] for d in dates)
            if dates:
                first = min(first or min(dates), min(dates))
                last = max(last or max(dates), max(dates))
            checks.append({"file": item["file"], "sha_match": digest(raw) == item["sha256"],
                           "rows_match": len(dates) == item["rows"], "rows": len(dates)})
    result = {"outer_sha256": digest(archive.read_bytes()), "outer_files": outer,
              "minutes_sha256": digest(minutes.read_bytes()), "minutes_files": checks,
              "rows": rows, "stock_days": days, "months": sorted(months), "first": first, "last": last,
              "scope": "字节/行数/日期范围核验；不是来源真实性、PIT与逐笔可成交性验收"}
    save("download_archive_audit.json", result)
    return {"outer_files": len(outer), "all_duplicates": all(r["same_as_download"] for r in outer),
            "minute_files": len(checks), "all_manifest_match": all(r["sha_match"] and r["rows_match"] for r in checks),
            "rows": rows, "stock_days": days, "months": sorted(months), "first": first, "last": last}


def weekdays(start, count):
    """构造隔离测试日历，不作为市场日历或研究样本。"""
    day = dt.date.fromisoformat(start)
    result = []
    while len(result) < count:
        if day.weekday() < 5:
            result.append(day.isoformat())
        day += dt.timedelta(days=1)
    return result


def audit_counterexamples():
    """源代码已核读：两个模块只导入标准库，main受保护，不联网、不访问数据库。"""
    m01 = runpy.run_path(str(ROOT / "backtest/yeren_replay/run_m01_power_5m_replay.py"), run_name="audit_only")
    m11 = runpy.run_path(str(ROOT / "backtest/yeren_replay/run_m04_m07_m11b_local_replay.py"), run_name="audit_only")

    def simulate(days, signal_dates, logged_dates, prices=None):
        logs = [{"trade_date": d, "M01_A": {"decision": "BUY_SIGNAL" if d in signal_dates else "EMPTY",
                 "target_sid": "TEST", "order_bar_idx": 0}} for d in logged_dates]
        price = prices or {}
        daily = {"TEST": {d: (10, 12, 8, price.get(d, 10), 1000, 10000) for d in days}}
        minute = {"TEST": {d: [("09:40", 10, 10, 10, 10, 1000, 10000)] for d in days}}
        return m01["simulate_orders_and_nav"](logs, "M01_A", "E_FIX5D", days,
                                               {d: i for i, d in enumerate(days)}, daily, {}, {}, minute)

    days = weekdays("2020-04-01", 12)
    cash_case = simulate(days, {days[0], days[5]}, days)
    first, second = cash_case["orders"][:2]
    reversal = first["exit_date"] == second["entry_date"] and first["exit_time"] > second["entry_time"]
    assert reversal, "未复现资金时序反例，需重新审查"
    days = weekdays("2020-08-31", 7)
    tail_case = simulate(days, {days[0]}, [days[0]], {days[5]: 12})
    order = tail_case["orders"][0]
    settled_pct = round(order["net_pnl"] / 100000 * 100, 2)
    assert tail_case["nav"][-1]["date"] < order["exit_date"]
    assert tail_case["final_cum_ret_pct"] != settled_pct

    # 用临时文件调用原M11b函数，观察截点后价格与盘中跌破是否影响裁定。
    with tempfile.TemporaryDirectory(prefix="yeren_audit_") as td:
        std = Path(td)
        for folder in ["pack_A/raw_daily", "pack_B"]:
            (std / folder).mkdir(parents=True)
        (std / "pack_B/industry_membership.json").write_text(json.dumps({
            "fields": ["exchange", "code", "group_id", "effective_from", "effective_to"],
            "rows": [["SSE", "TEST", "E", "1900-01-01", "2099-12-31"]]}), encoding="utf-8")
        dates = weekdays("2019-12-02", 160)
        records = [[d, 9.8, 11, 9, 10, 100] for d in dates]
        records[125] = [dates[125], 9.5, 10, 9.4, 9.8, 300]
        fields = ["date", "open", "high", "low", "close", "amount"]
        func = m11["run_m11b_swing_535"]
        func.__globals__["STD"] = str(std)

        def evaluate():
            (std / "pack_A/raw_daily/SSE_TEST.json").write_text(json.dumps({"fields": fields, "rows": records}), encoding="utf-8")
            return func(dates, {d: i for i, d in enumerate(dates)}, cutoff=dates[126])["group2_full_year_535"]

        base = evaluate()
        records[127][3] = 1
        intraday_break = evaluate()
        records[146][4] = 11
        future_change = evaluate()
        assert base == intraday_break
        assert base["signals_hash"] == future_change["signals_hash"]
        assert base["avg_net_ret_pct"] != future_change["avg_net_ret_pct"]
    result = {"data_class": "SYNTHETIC_COUNTEREXAMPLES_NOT_MARKET_EVIDENCE",
              "cash_time_reversal": {"confirmed": reversal, "prior_trade": first, "next_trade": second},
              "offseason_nav_omission": {"confirmed": True, "last_nav": tail_case["nav"][-1],
                                         "closed_order": order, "reported_return_pct": tail_case["final_cum_ret_pct"],
                                         "settled_return_pct": settled_pct},
              "m11b_intraday_stop_ignored": {"confirmed": True, "base": base, "low_changed_to": 1,
                                            "output_unchanged": base == intraday_break},
              "m11b_cutoff_does_not_bound_settlement": {"confirmed": True, "cutoff": dates[126],
                                                       "changed_date": dates[146], "changed": future_change,
                                                       "interpretation": "未来结算标签未隔离；不单独证明此前信号使用未来数据"}}
    save("counterexamples.json", result)
    return {key: value["confirmed"] for key, value in result.items() if isinstance(value, dict)}


def main():
    summary = {"handoff": audit_handoff(), "inventory": audit_inventory(),
               "downloads": audit_archives(), "counterexamples": audit_counterexamples()}
    save("audit_summary.json", summary)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


def replay_original(mode, run_id):
    """只替换原脚本的目录绑定，保留冻结源码与旧输出；复现不等于计算正确。"""
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", run_id):
        raise ValueError("运行编号仅允许字母、数字、下划线和短横线")
    dest = OUT / run_id
    dest.mkdir(parents=True, exist_ok=False)
    source = ROOT / "backtest/yeren_replay" / (
        "run_m01_power_5m_replay.py" if mode == "m01" else "run_m04_m07_m11b_local_replay.py")
    module = runpy.run_path(str(source), run_name="audit_replay")
    entry = module["main"]
    binding = entry.__globals__
    binding["STD"] = str(ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized")
    binding["MIN_DIR"] = str(ROOT / "backtest/data_yeren_replay/task4_audit_20261202/s12_minutes_v1")
    binding["OUT_DIR"] = str(dest)
    if mode == "others":
        # Windows的S*.json会匹配self_check_report.json；仅构建股票文件输入视图。
        stock_view = dest / "minute_stocks"
        stock_view.mkdir()
        for p in Path(binding["MIN_DIR"]).iterdir():
            if re.fullmatch(r"(?:SSE|SZSE)_\d{6}\.json", p.name):
                shutil.copyfile(p, stock_view / p.name)
        binding["MIN_DIR"] = str(stock_view)
    if mode == "m01":
        blind = dest / "isolated_blind_record"
        blind.mkdir()
        binding["BLIND_DIR"] = str(blind)
    with (dest / "execution.log").open("w", encoding="utf-8") as log, contextlib.redirect_stdout(log):
        entry()
    hashes = {str(p.relative_to(dest)): digest(p.read_bytes()) for p in dest.rglob("*.json")
              if "minute_stocks" not in p.parts}
    receipt = {"mode": mode, "source_sha256": digest(source.read_bytes()), "path_overrides": {
        k: binding[k] for k in ["STD", "MIN_DIR", "OUT_DIR"]}, "outputs_sha256": hashes,
        "scope": "原代码仅重绑定输入/输出目录，无规则修复；非新的无偏策略验证"}
    (dest / "replay_receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"run_id": run_id, "outputs_sha256": hashes}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--replay", choices=["m01", "others"])
    parser.add_argument("--run-id")
    args = parser.parse_args()
    if args.replay:
        if not args.run_id:
            parser.error("复跑必须指定新run-id，防止覆盖历史")
        replay_original(args.replay, args.run_id)
    else:
        main()
