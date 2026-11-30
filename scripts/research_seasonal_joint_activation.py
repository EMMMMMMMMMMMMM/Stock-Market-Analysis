"""计划03：固定十二格金叉、趋势、季节和板块状态综合研究，仅写新研究目录。"""

import argparse
import hashlib
import json
import pathlib
import statistics
from collections import defaultdict

from seasonal_research.s3_loader_v2 import load_v2_universe
from seasonal_research.s3_execution_v2 import execute_signal_v2
from seasonal_research.s4_robustness_v2 import compute_bh_fdr
from seasonal_research.s7_power_quota_engine import summarize_power_cell
from seasonal_research.s7_power_attribution_and_stats import evaluate_cell_robustness, classify_power_verdict, _is_filled, _cluster_boot_ci
from seasonal_research.s8_joint_features import TRIGGERS, CONTEXTS, build_joint_features, contexts

ROOT = pathlib.Path(__file__).resolve().parents[1]
STD = ROOT / "backtest/data_seasonal_activation/ds_20261128_v2/standardized"
CUTOFF = "2026-11-26"


def write(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")


def stats(ts):
    """仅描述独立撮合记录，账户重叠与资金约束另报，不把事件数当独立样本数。"""
    fs = [t for t in ts if _is_filled(t)]
    if not fs:
        return {"n": 0, "win_pct": None, "mean_net_pct": None, "mean_ex_pp": None}
    return {"n": len(fs), "stockN": len({t["code"] for t in fs}),
            "yearN": len({t["year"] for t in fs}),
            "win_pct": round(100 * sum(t["net_return_pct"] > 0 for t in fs) / len(fs), 2),
            "mean_net_pct": round(statistics.mean(t["net_return_pct"] for t in fs), 4),
            "mean_ex_pp": round(statistics.mean(t["excess_000985_pp"] for t in fs), 4)}


def state_diagnostics(events):
    """预先指定分层，只有描述用途；不从最高收益分层反向选规则。"""
    out = {}
    for trigger in TRIGGERS:
        ts = [e for e in events if e["trigger"] == trigger and e["features"]["season"]]
        layers = {}
        for field in ("stage", "week_up", "dif_positive"):
            groups = defaultdict(list)
            for t in ts:
                groups[str(t["features"][field])].append(t)
            layers[field] = {g: stats(v) for g, v in sorted(groups.items())}
        for label, predicate in (
            ("sector_expanding", lambda f: (f.get("breadth_chg5") or 0) > 0),
            ("relative_leader", lambda f: (f.get("rank5") or 0) >= .75),
            ("volume_ge_1", lambda f: (f.get("volume_ratio") or 0) >= 1),
        ):
            layers[label] = {str(v): stats([t for t in ts if predicate(t["features"]) == v]) for v in (True, False)}
        out[trigger] = layers
    return out


def season_controls(events):
    """同股同年同周线状态/同均线位置配对，季节内外均值差只作增量描述。"""
    out = {}
    for trigger in TRIGGERS:
        groups = defaultdict(lambda: {True: [], False: []})
        for t in events:
            if t["trigger"] != trigger or not _is_filled(t):
                continue
            f = t["features"]
            groups[(t["code"], t["year"], f["week_up"], f["stage"])][f["season"]].append(t["excess_000985_pp"])
        diffs = [(k, statistics.mean(v[True]) - statistics.mean(v[False])) for k, v in groups.items() if v[True] and v[False]]
        out[trigger] = {"matched_cells": len(diffs), "unmatched_cells": len(groups) - len(diffs),
                        "mean_diff_pp": statistics.mean(v for _, v in diffs) if diffs else None,
                        "year_ci": _cluster_boot_ci([(k[1], v) for k, v in diffs], n_boot=2000),
                        "stock_ci": _cluster_boot_ci([(k[0], v) for k, v in diffs], n_boot=2000)}
    return out


def verify_prefix(u, features):
    """真实电力全池截断，比较截止日前所有指标、排名和选组结果。"""
    cut = "2020-06-30"
    mini = dict(u)
    mini["stocks_hfq"] = {}
    for s in features:
        st = u["stocks_hfq"][s]
        n = sum(d <= cut for d in st["dates"])
        if not n:
            continue
        c = {k: v[:n] if isinstance(v, list) else v for k, v in st.items()}
        c["date_to_idx"] = {d: i for i, d in enumerate(c["dates"])}
        mini["stocks_hfq"][s] = c
    partial = build_joint_features(mini)
    bad = [s for s, fs in partial.items() if fs != [f for f in features[s] if f["date"] <= cut]]
    return {"cutoff": cut, "stocks": len(partial), "mismatches": bad, "status": "PASS" if not bad else "FAIL"}


def run(run_id):
    out = ROOT / "backtest/output_rotation_research" / run_id
    out.mkdir(exist_ok=False)
    ready = json.loads((ROOT / "backtest/output_rotation_research/data_intake_20261128_v2/research_readiness.json").read_text(encoding="utf-8"))
    assert ready["s3_s5_unlocked"]
    protocol = {"dataset": "ds_20261128_v2", "cutoff": CUTOFF, "triggers": TRIGGERS, "contexts": CONTEXTS,
                "horizon": 10, "budget": 30000, "capital": 300000, "slippage_bps": 10,
                "historical_contact": "全部历史已接触；仅探索，不是样本外或生产采纳",
                "signal_censor": "截止日仍不足后续10个交易日的触发单列排除",
                "definitions": (ROOT / "scripts/seasonal_research/s8_joint_features.py").read_text(encoding="utf-8")}
    write(out / "protocol.json", protocol)
    print("协议已冻结，加载现有数据", flush=True)
    u = load_v2_universe(STD)
    features = build_joint_features(u)
    print(f"完成{len(features)}只历史电力成分指标", flush=True)
    manifest = {}
    for fp in sorted(STD.rglob("*.json")):
        if "pack_A" in fp.parts or "pack_B" in fp.parts:
            manifest[str(fp.relative_to(STD))] = hashlib.sha256(fp.read_bytes()).hexdigest()
    for fp in [ROOT / "scripts/research_seasonal_joint_activation.py", *sorted((ROOT / "scripts/seasonal_research").glob("*.py")), *sorted((ROOT / "scripts/seasonality_v2").glob("*.py"))]:
        manifest[str(fp.relative_to(ROOT))] = hashlib.sha256(fp.read_bytes()).hexdigest()
    write(out / "input_code_hashes.json", manifest)
    prefix = verify_prefix(u, features)
    write(out / "prefix_check.json", prefix)
    assert prefix["status"] == "PASS", prefix
    buckets = {f"{t}|{c}": [] for t in TRIGGERS for c in CONTEXTS}
    stress = {k: [] for k in buckets}
    events, censored = [], 0
    ci = u["open_idx"][CUTOFF]
    for s, fs in features.items():
        for f in fs:
            d = f["date"]
            hits = [t for t in TRIGGERS if f[t]]
            if not f["member"] or not hits or not "2010-01-01" <= d <= CUTOFF:
                continue
            if u["open_idx"][d] + 10 > ci:
                censored += len(hits)
                continue
            tr = execute_signal_v2(s, d, 10, u, cutoff_date=CUTOFF)
            tr2 = execute_signal_v2(s, d, 10, u, cost_mult=2.0, cutoff_date=CUTOFF)
            for t in hits:
                meta = {"trade_uid": f"{s}|{d}|{t}", "year": int(d[:4]), "season_year": int(d[:4]), "trigger": t, "features": f}
                ev = {**tr, **meta}
                events.append(ev)
                for c in contexts(f):
                    buckets[f"{t}|{c}"].append(ev)
                    stress[f"{t}|{c}"].append({**tr2, **meta})
    write(out / "events.json", {"censored": censored, "events": events})
    write(out / "case_600744_2026_daily.json", [f for f in features.get("SSE_600744", []) if f["date"].startswith("2026")])
    print(f"撮合完成：{len(events)}个金叉事件，开始十二组账户与集中度回放", flush=True)
    cells, ps = {}, []
    for key, ts in buckets.items():
        sm = summarize_power_cell(ts, u, "A0")
        sm2 = summarize_power_cell(stress[key], u, "A0")
        rob = evaluate_cell_robustness(ts, sm, u, "A0", n_boot=2000)
        p = rob["filled_year_cluster_one_sided_p"]
        if p is not None:
            ps.append((key, p))
        ledger = sm.pop("_replay_full")
        sm2.pop("_replay_full")
        cells[key] = {"summary": sm, "stress": sm2, "robustness": rob}
        write(out / (key.replace("|", "_") + "_ledger.json"), ledger)
        print(key, sm["filled_count"], sm["portfolio"]["cagr_pct"], flush=True)
    qs = compute_bh_fdr(ps)
    for key, c in cells.items():
        c["q"] = qs.get(key)
        c["screen"] = classify_power_verdict(c["summary"], c["robustness"], qs.get(key), c["stress"])
    controls = season_controls(events)
    write(out / "results.json", cells)
    write(out / "state_diagnostics.json", state_diagnostics(events))
    write(out / "season_matched_controls.json", controls)
    render(out, cells, controls, prefix, censored)
    print(str(out), flush=True)


def render(out, cells, controls, prefix, censored):
    lines = ["# 电力季节行情：金叉、趋势与板块状态综合分析", "",
             "固定十二组，全量披露。2010—2026均为已接触历史，screen仅沿用S7初筛标准，不代表策略采纳。",
             "PIT电力成分；收盘确认，次日开盘，固定10交易日；30万元、每笔3万元、10bp滑点、原费用/企业行动。账户按入场日/代码排序，同股重叠拒单；执行层事件允许重叠。",
             "周趋势采用前一完整周MACD多头状态；LEADER为周趋势叠加MA20、量比、相对收益、板块内排名及宽度。",
             "", "|组合|触发/执行/账户|账户胜率%|单笔净均益%/超额pp|年化%|回撤%|2倍成本年化%|年簇CI超额pp|q|初筛|", "|---|---|---|---|---|---|---|---|---|---|"]
    for k, c in cells.items():
        s, p, r = c["summary"], c["summary"]["portfolio"], c["robustness"]
        lines.append(f"|{k.replace('|', '/')}|{s['total_triggers']}/{s['filled_count']}/{s['account_closed_count']}|{s['account_win_rate_pct']}|{s['mean_net_ret_pct']}/{s['mean_excess_985_pp']}|{p['cagr_pct']}|{p['max_drawdown_pct']}|{c['stress']['portfolio']['cagr_pct']}|{r['filled_year_cluster_ci95_pp']}|{c['q']}|{c['screen']}|")
    lines += ["", "## 跨期与集中度", "", "|组合|2010–17/2018–21/2022–25/2026单笔超额pp|去Top3股年化%|去Top3年年化%|", "|---|---|---|---|"]
    for k, c in cells.items():
        r = c["robustness"]
        vals = [v["filled_mean_ex_pp"] for v in r["subperiods"].values()]
        lines.append(f"|{k.replace('|', '/')}|{vals}|{r['account_drop_top3_stocks']['cagr_pct']}|{r['account_drop_top3_years']['cagr_pct']}|")
    lines += ["", "## 季节内外匹配", "同股票、同年、同周线状态及均线位置的单元均值差；不是账户增量，控制不代表因果识别。"]
    for k, c in controls.items():
        lines.append(f"- {k}：{c['matched_cells']}个匹配单元，季节内−外超额差 {c['mean_diff_pp']:.4f}pp；年簇CI {c['year_ci'][:2]}；股簇CI {c['stock_ci'][:2]}。")
    lines += ["", f"真实全池前缀：{prefix}；尾部不足10日排除事件{censored}。",
              "状态分层见state_diagnostics.json；所有触发及拒单见events.json；逐账户明细见ledger。行情已存在不等于每个金叉都可交易；本轮只回答冻结的联合条件表现。",
              "日线无法证明盘中承接或资金身份。天气档案全部为同日目标、用电量缺发布时点、部分煤价仅代理，故未伪装成可执行触发。"]
    (out / "报告_综合启动分析.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-id", default="plan03_joint_activation_20261129_v1")
    run(ap.parse_args().run_id)
