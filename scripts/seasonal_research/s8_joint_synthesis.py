"""将综合研究、预设状态分层和交易路径组织为可复查结论；不新增试验。"""

import hashlib
import json
import pathlib
import statistics
from collections import Counter


def synthesize(out):
    def read(name):
        return json.loads((out / name).read_text(encoding="utf-8"))

    cells, es, paths = read("results.json"), read("events.json")["events"], read("holding_path_diagnostics.json")
    verdicts = dict(Counter(c["screen"] for c in cells.values()))
    table = {}
    for trigger in ("MACD", "MA5_20", "KDJ"):
        for stage in ("BELOW_MA20", "ABOVE_NOT_EXTENDED", "EXTENDED_10PCT"):
            row = {}
            for a, b in ((2010, 2017), (2018, 2021), (2022, 2025), (2026, 2026)):
                ts = [e for e in es if e["trigger"] == trigger and e["features"]["season"]
                      and e["features"]["stage"] == stage and a <= e["year"] <= b
                      and e["status"] in ("FILLED", "FILLED_DELAYED_EXIT")]
                row[f"{a}-{b}"] = {"n": len(ts),
                                    "mean_net_pct": round(statistics.mean(e["net_return_pct"] for e in ts), 4) if ts else None,
                                    "mean_ex_pp": round(statistics.mean(e["excess_000985_pp"] for e in ts), 4) if ts else None}
            table[f"{trigger}|{stage}"] = row
    validation = {"cells": len(cells), "account_ledger_checks": [], "prefix": read("prefix_check.json"),
                  "screen_counts": verdicts, "source_sha256": hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest()}
    for k, c in cells.items():
        ledger = read(k.replace("|", "_") + "_ledger.json")
        err = ledger["final_nav"] - ledger["initial_capital"] - sum(t["net_pnl"] for t in ledger["accepted_trades"])
        assert abs(err) < .02, (k, err)
        assert len(ledger["accepted_trades"]) == c["summary"]["account_closed_count"]
        validation["account_ledger_checks"].append({"cell": k, "nav_pnl_rounding_error": round(err, 6)})
    validation["status"] = "PASS"
    for name, obj in (("state_periods.json", table), ("validation.json", validation)):
        fp = out / name
        if fp.exists():
            raise FileExistsError(fp)
        fp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    lines = ["# 综合分析结论", "",
             f"本轮已执行12组联合对照、{len(es):,}个金叉事件。初筛分布：{verdicts}。历史已接触，所有正向结果仍属于探索。",
             "季节行情存在与金叉交易是否获利是不同层面的事实。本轮将金叉、趋势、板块位置和执行结果串联，重点检验同一信号在不同阶段的差异。", "",
             "## 账户结果", "", "|触发|全年年化%|季节年化%|季节+周趋势年化%|再加量价板块领先年化%|", "|---|---|---|---|---|"]
    for t in ("MACD", "MA5_20", "KDJ"):
        vals = [cells[f"{t}|{c}"]["summary"]["portfolio"]["cagr_pct"] for c in ("ALL", "SEASON", "SEASON_WEEK", "SEASON_WEEK_LEADER")]
        lines.append("|" + t + "|" + "|".join(f"{v:+.2f}" for v in vals) + "|")
    lines += ["", "这里各列是独立账户，不可相加；完整成本、回撤、子期与Top3剔除见《报告_综合启动分析》。",
              "", "## 金叉所处位置", "", "预先固定三类位置：低于MA20、位于MA20上方但偏离不足10%、高于MA20至少10%。以下为季节内独立撮合事件，存在同股重叠，不能当账户收益。",
              "", "|金叉/位置|2010–17净均益%|2018–21净均益%|2022–25净均益%|2026净均益%|", "|---|---|---|---|---|"]
    for key, periods in table.items():
        lines.append("|" + key.replace("|", "/") + "|" + "|".join(str(v["mean_net_pct"]) for v in periods.values()) + "|")
    lines += ["", "观察：KDJ高于MA20至少10%后的金叉，四段净均益均负；MACD低于MA20组全期超额虽高，但早两段超额为负。因此不能把低位组直接升级为交易规则，也不能把所有金叉一概视为相同事件。",
              "", "## 波动机会与收益兑现", "", "|季节内组合|执行事件数|持仓内高点涨幅中位数%|持仓内低点跌幅中位数%|曾涨5%但最终净亏事件数|", "|---|---|---|---|---|"]
    for k, v in paths["summaries"].items():
        if k.endswith("|SEASON") or k.endswith("|SEASON_WEEK_LEADER"):
            lines.append(f"|{k.replace('|', '/')}|{v['n']}|{v['median_mfe_gross_pct']:.2f}|{v['median_mae_gross_pct']:.2f}|{v['mfe_ge5_then_net_loss']}|")
    lines += ["", "极值是日内毛价格空间，不是可成交利润，不据此假设能在最高点卖出。领先组合增加了上行空间，同时也放大不利波动和回吐风险。",
              "", "## 华银电力案例", "", "仅展示预先指定股票2026年5–7月全部可撮合金叉，不择优挑日。每笔为独立撮合，重叠信号可能不能同时进入账户。",
              "", "|信号日|金叉|前一完整周多头|距MA20%|量比|10日净收益%|", "|---|---|---|---|---|---|"]
    for e in paths["case_600744_2026"]:
        if "2026-05-01" <= e["signal_date"] <= "2026-07-31":
            f = e["features"]
            lines.append(f"|{e['signal_date']}|{e['trigger']}|{f['week_up']}|{f['dist_ma20']*100:.2f}|{f['volume_ratio']:.2f}|{e['net_return_pct']:.2f}|")
    lines += ["", "5月底的强势共振也会失败，7月早期修复发生时周线尚未转强；这支持将修复与延续分开研究的工作假设，不能由单一案例认定新模式。",
              "", "## 完成范围与边界", "",
              "- 本轮完成金叉/季节/周趋势/量价板块联合分析、真实全池前缀核验、成本压力、跨期、股票/年份集中度、12账户账本对账。",
              "- 数据约三分之一触发仍因ST/限价状态不明被拒；保留拒单明细，未把缺失改成可交易。",
              "- 日线不包含可验证的盘中封板与承接；公司公告标题、同日天气档案不被冒充已结构化的产业信号。",
              "- 未根据分层结果新增过滤回测，避免继续事后选参数；本轮没有生产规则改动。"]
    (out / "结论_整体分析.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    synthesize(pathlib.Path(__file__).resolve().parents[2] / "backtest/output_rotation_research/plan03_joint_activation_20261129_v1")
