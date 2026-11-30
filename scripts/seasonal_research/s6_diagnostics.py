"""计划03 波段捕获归因（S6）：逐段对照表、事前状态对照、前缀不变性与抽查的只读实现。"""

from __future__ import annotations

import json
import statistics
from collections import Counter, defaultdict

from seasonal_research.s1_yearly_paths import get_window_dates_for_year
from seasonal_research.s2_precondition_audit import compute_bench_regime_map, compute_causal_stock_features
from seasonal_research.s3_execution_v2 import select_v2_triggers_and_controls
from seasonal_research.s6_episode_axis import _feature_at

SEG_COLS = ["direction", "stock", "name", "year", "onset_date", "band_start_date", "band_peak_date",
            "band_end_date", "span_days", "label_span_days", "band_duration_td", "band_to_peak_td",
            "band_ret_to_peak", "outcome", "signal_template", "signal_date",
            "entry_date", "exit_date", "net_return_pct", "capture_ratio", "top_reason"]


def segment_table(attributions, uni):
    """生成逐段对照行：实际波段—首次信号—成交—退出—漏判原因。"""
    rows = []
    for a in attributions:
        for r in a["episode_rows"]:
            sig = r.get("segment_signal") or {}
            reasons = [x for x in r["reason_counts"].items()]
            top = max(reasons, key=lambda kv: kv[1])[0] if reasons else None
            rows.append({
                "direction": a["direction"], "stock": r["stock"],
                "name": uni["sec_meta"][r["stock"]].get("name"), "year": r["year"],
                "onset_date": r["onset_date"], "band_start_date": r["band_start_date"],
                "band_peak_date": r["band_peak_date"], "band_end_date": r["band_end_date"],
                "span_days": r["span_days"],
                "label_span_days": r.get("label_span_days", r["span_days"]),
                "band_duration_td": r.get("band_duration_td"),
                "band_to_peak_td": r.get("band_to_peak_td"),
                "band_ret_to_peak": r["band_ret_to_peak"],
                "outcome": r["outcome"], "signal_template": sig.get("template"),
                "signal_date": sig.get("signal_date"), "entry_date": sig.get("entry_date"),
                "exit_date": sig.get("exit_date"), "net_return_pct": sig.get("net_return_pct"),
                "capture_ratio": r.get("best_capture_ratio"), "top_reason": top,
            })
    return rows


def _shift(cal, idx, date, off):
    i = idx.get(date)
    if i is None:
        return None
    j = i + off
    return cal[j] if 0 <= j < len(cal) else None


def _snap(st, ft, d):
    f = _feature_at(st, ft, d)
    return f or {}


def _ctx(ctx, direction, date):
    """取指定日的市场与行业状态（仅用当日及以前数据）。"""
    if not date:
        return {}, {}
    from seasonal_research.s6_episode_axis import front_features
    bench, bench_dates = ctx["bench"], ctx["bench_dates"]
    i = bench_dates.index(date) if date in ctx["bench_idx"] else None
    m = front_features(bench, bench_dates, i) if i is not None else {}
    group = ctx["group_of"][direction]
    sw, sw_dates = ctx["sw"][group], ctx["sw_dates"][group]
    j = sw_dates.index(date) if date in ctx["sw_idx"][group] else None
    ind = front_features(sw, sw_dates, j) if j is not None else {}
    if ind.get("ret5") is not None and m.get("ret5") is not None:
        ind["excess5"] = ind["ret5"] - m["ret5"]
    if ind.get("ret20") is not None and m.get("ret20") is not None:
        ind["excess20"] = ind["ret20"] - m["ret20"]
    return ({k: m.get(k) for k in ("ret5", "ret20", "dist_ma20")},
            {k: ind.get(k) for k in ("ret5", "ret20", "dist_ma20", "amt_ratio", "excess5", "excess20")})


def _build_pre_item(direction, stock, year, ref_date, st, ft, cal, ctx, extra=None):
    """按参考日负向偏移（-20/-10/-5/0 日）提取个股、市场与行业事前状态，并记录各偏移对应日期。"""
    pre, mkt, ind, pre_dates = {}, {}, {}, {}
    for o in (20, 10, 5, 0):
        d_ref = _shift(cal["open_dates"], cal["open_idx"], ref_date, -o)
        pre_dates[o] = d_ref
        pre[o] = _snap(st, ft, d_ref) if d_ref else {}
        mkt[o], ind[o] = _ctx(ctx, direction, d_ref)
    item = {
        "direction": direction, "stock": stock, "year": year,
        "ref_date": ref_date, "pre_dates": pre_dates,
        "pre": pre, "mkt": mkt, "ind": ind,
    }
    if extra:
        item.update(extra)
    return item


def validate_pre_state_dates(pre_state, open_idx=None):
    """断言所有前置特征日期均不晚于各自参考日，且非零偏移严格早于参考日。"""
    groups = {}
    for k in ("hindsight_onset_success", "no_wave", "small_move"):
        if k in pre_state:
            groups[k] = pre_state[k]
    for k, rows in (pre_state.get("same_pool_at_signal_date") or {}).items():
        groups[f"same_pool.{k}"] = rows

    checked_items, checked_offsets = 0, 0
    for gname, rows in groups.items():
        for idx, item in enumerate(rows):
            ref_d = item.get("ref_date")
            assert ref_d, f"{gname}[{idx}] 缺少 ref_date"
            pre_dates = item.get("pre_dates") or {}
            checked_items += 1
            for o in (20, 10, 5, 0):
                d_o = pre_dates.get(o)
                if d_o is None:
                    continue
                checked_offsets += 1
                assert d_o <= ref_d, f"{gname}[{idx}] offset={o} 日期 {d_o} 晚于参考日 {ref_d}"
                if o > 0:
                    assert d_o < ref_d, f"{gname}[{idx}] offset={o} 日期 {d_o} 未严格早于参考日 {ref_d}"
                if open_idx is not None and ref_d in open_idx and d_o in open_idx:
                    assert open_idx[d_o] == open_idx[ref_d] - o, (
                        f"{gname}[{idx}] offset={o} 索引偏移错误: {open_idx[d_o]} != {open_idx[ref_d]} - {o}"
                    )
    return {
        "status": "PASS",
        "checked_groups": len(groups),
        "checked_items": checked_items,
        "checked_offsets": checked_offsets,
    }


def build_pre_state(attributions, axes, ledger_all, uni, feat_map, cal, ctx):
    """构建同触发池同参考时点（signal_date）成功/失败对照、无行情/小波动负偏移状态及事后波段起点描述。"""
    r0_sig_keys = set()
    for a in attributions:
        for d in a["template_detail"]:
            if d["reason"] == "R0_持仓覆盖峰值" and d.get("signal_date"):
                r0_sig_keys.add((d["episode_id"].split("|")[0], d["template"], d["signal_date"]))

    hindsight_onset_success = []
    for a in attributions:
        for r in a["episode_rows"]:
            if r["outcome"] != "捕获_覆盖峰值":
                continue
            hindsight_onset_success.append({
                "direction": a["direction"], "stock": r["stock"], "year": r["year"],
                "onset": r["onset_date"], "ref_date": r["onset_date"],
                "pre_dates": {o: r.get(f"pre_{o}d_date") for o in (20, 10, 5, 0)},
                "pre": {o: r.get(f"pre_{o}d") for o in (20, 10, 5, 0)},
                "mkt": {o: r.get(f"pre_{o}d_mkt") for o in (20, 10, 5, 0)},
                "ind": {o: r.get(f"pre_{o}d_ind") for o in (20, 10, 5, 0)},
            })

    # 同一触发池（所有已成交 G11 触发，按股票/模板/信号日去重）与同一参考时点（signal_date）
    seen = set()
    pool_all, trigger_win, trigger_loss, trigger_false_start = [], [], [], []
    trigger_r0, trigger_non_r0_false = [], []
    trigger_label_qual, trigger_label_nonqual = [], []
    for key, rec in ledger_all.items():
        if not rec["filled"] or rec["net_return_pct"] is None:
            continue
        sig_key = (rec["stock"], rec["template"], rec["signal_date"])
        if sig_key in seen:
            continue
        seen.add(sig_key)
        st, ft = uni["stocks_hfq"][rec["stock"]], feat_map[rec["stock"]]
        is_false = rec["net_return_pct"] <= 0 and rec["mae"] is not None and rec["mae"] <= -0.05
        is_r0 = sig_key in r0_sig_keys
        item = _build_pre_item(
            key[3], rec["stock"], rec["year"], rec["signal_date"], st, ft, cal, ctx,
            extra={
                "template": rec["template"], "signal_date": rec["signal_date"],
                "net_return_pct": rec["net_return_pct"], "mae": rec["mae"],
                "label_qualifies": rec["label_qualifies"],
                "is_win": rec["net_return_pct"] > 0,
                "is_false_start": is_false,
                "is_r0": is_r0,
            },
        )
        pool_all.append(item)
        if rec["net_return_pct"] > 0:
            trigger_win.append(item)
        else:
            trigger_loss.append(item)
            if is_false:
                trigger_false_start.append(item)
        if is_r0:
            trigger_r0.append(item)
        elif is_false:
            trigger_non_r0_false.append(item)
        if rec["label_qualifies"] is True:
            trigger_label_qual.append(item)
        elif rec["label_qualifies"] is False:
            trigger_label_nonqual.append(item)

    no_wave, small_move = [], []
    for a in attributions:
        yearly = {r["year"]: r for r in axes[a["direction"]]["yearly"]}
        for s in axes[a["direction"]]["no_wave_samples"]:
            st, ft = uni["stocks_hfq"].get(s["stock"]), feat_map.get(s["stock"])
            if st is None:
                continue
            d0 = yearly.get(s["year"], {}).get("window_start")
            if not d0:
                continue
            # 无行情与小波动均从窗口首日 d0 严格向过去偏移（-20/-10/-5/0）
            item = _build_pre_item(
                a["direction"], s["stock"], s["year"], d0, st, ft, cal, ctx,
                extra={"window_start": d0, "max_ret": s["max_ret"]},
            )
            (no_wave if s["type"] == "no_wave" else small_move).append(item)

    out = {
        "same_pool_at_signal_date": {
            "all_filled": pool_all,
            "trigger_win": trigger_win,
            "trigger_loss": trigger_loss,
            "trigger_false_start": trigger_false_start,
            "trigger_r0": trigger_r0,
            "trigger_non_r0_false": trigger_non_r0_false,
            "trigger_label_qual": trigger_label_qual,
            "trigger_label_nonqual": trigger_label_nonqual,
        },
        "hindsight_onset_success": hindsight_onset_success,
        "no_wave": no_wave,
        "small_move": small_move,
    }
    validate_pre_state_dates(out, cal["open_idx"])
    return out


def summarize_group(rows):
    """按 -20/-10/-5/0 日汇总个股与市场/行业状态（等权，缺值不计入）。"""
    out = {"n": len(rows)}
    for off in (20, 10, 5, 0):
        acc = defaultdict(list)
        for r in rows:
            f = (r.get("pre") or {}).get(off) or {}
            for k in ("dist_ma20", "vol_ratio", "rs5", "amt_ratio", "std20", "ret5"):
                if f.get(k) is not None:
                    acc[k].append(f[k])
            m = (r.get("mkt") or {}).get(off) or {}
            for k in ("ret5", "ret20", "dist_ma20"):
                if m.get(k) is not None:
                    acc["mkt_" + k].append(m[k])
            ind = (r.get("ind") or {}).get(off) or {}
            for k in ("excess5", "excess20"):
                if ind.get(k) is not None:
                    acc["ind_" + k].append(ind[k])
        out[f"off{off}"] = {
            k: {"mean": round(statistics.mean(v), 4), "median": round(statistics.median(v), 4), "n": len(v)}
            for k, v in acc.items()
        }
    return out


def state_control_table(uni, feat_map, regime, season_days):
    """为每只股票按（市场状态, 个股状态）计算非季节窗口的全年均值，供同状态对照。"""
    table = {}
    for stem, st in uni["stocks_hfq"].items():
        ft = feat_map[stem]
        buckets = defaultdict(lambda: defaultdict(list))
        for i, d in enumerate(st["dates"]):
            if d in season_days:
                continue
            key = (regime.get(d), "above_ma20" if (ft["ma20"][i] and st["close"][i] > ft["ma20"][i]) else "below_ma20")
            c, m20 = st["close"][i], ft["ma20"][i]
            if m20:
                buckets[key]["dist_ma20"].append((c - m20) / m20)
            if ft["vol20_avg"][i]:
                buckets[key]["vol_ratio"].append(st["volume"][i] / ft["vol20_avg"][i])
            if ft["rs5"][i] is not None:
                buckets[key]["rs5"].append(ft["rs5"][i])
            if ft["std20"][i] is not None:
                buckets[key]["std20"].append(ft["std20"][i])
            if i >= 20 and sum(st["amount"][i - 20:i]) > 0:
                buckets[key]["amt_ratio"].append(st["amount"][i] / (sum(st["amount"][i - 20:i]) / 20.0))
        table[stem] = {k: {f: statistics.mean(v) for f, v in fields.items() if v} for k, fields in buckets.items()}
    return table


def control_summary(rows, table, uni, feat_map, regime, ref_key):
    """取样本日对应的（市场状态, 个股状态）桶，汇总全年同状态窗口的均值。"""
    acc = defaultdict(list)
    for r in rows:
        stem, d = r["stock"], r.get(ref_key)
        if not d:
            continue
        st = uni["stocks_hfq"].get(stem)
        i = st["date_to_idx"].get(d) if st else None
        if i is None:
            continue
        key = (regime.get(d), "above_ma20" if (feat_map[stem]["ma20"][i] and st["close"][i] > feat_map[stem]["ma20"][i]) else "below_ma20")
        b = table.get(stem, {}).get(key)
        if not b:
            continue
        for k, v in b.items():
            acc[k].append(v)
    return {k: {"mean": round(statistics.mean(v), 4), "median": round(statistics.median(v), 4), "n": len(v)}
            for k, v in acc.items()}


def prefix_invariance(uni, feat_map, cal, win_id, spec, sample_stems, cutoff="2020-06-30"):
    """在受限股票池上直接调用生产选样函数，验证未来改价/删行/截断不影响过去特征与信号。"""
    mini = {
        "stocks_hfq": {s: uni["stocks_hfq"][s] for s in sample_stems},
        "sec_meta": {s: uni["sec_meta"][s] for s in sample_stems},
        "pit_intervals": {s: uni["pit_intervals"].get(s, []) for s in sample_stems},
        "open_dates": uni["open_dates"], "open_idx": uni["open_idx"],
        "holiday_anchors": cal["holiday_anchors"],
    }
    bench = uni["benchmarks"]["000985"]

    def snap(stocks, bm, od):
        feats = {s: compute_causal_stock_features(stocks[s], bm) for s in sample_stems}
        reg = compute_bench_regime_map(bm, od)
        u2 = dict(mini, stocks_hfq=stocks)
        sel = select_v2_triggers_and_controls(win_id, spec, u2, feats, reg, mode="pit")
        fsnap = {}
        for s in sample_stems:
            ft = feats[s]
            for i, d in enumerate(stocks[s]["dates"]):
                if d > cutoff:
                    break
                fsnap[(s, d)] = (ft["ma20"][i], ft["vol20_avg"][i], ft["ret5"][i], ft["rs5"][i],
                                 ft["std20"][i], ft["max_close_prev20"][i], ft["max_above_ma20_prev10"][i])
        trig = sorted((tid, r["stock"], r["date"], r["year"]) for tid, recs in sel["g11_selected"].items()
                      for r in recs if r["date"] <= cutoff)
        return fsnap, trig

    base_f, base_t = snap(mini["stocks_hfq"], bench, uni["open_dates"])
    scaled = {s: {"meta": st["meta"], "dates": list(st["dates"]), "date_to_idx": dict(st["date_to_idx"]),
                  "open": [v * (2.718 if d > cutoff else 1.0) for d, v in zip(st["dates"], st["open"])],
                  "close": [v * (3.141 if d > cutoff else 1.0) for d, v in zip(st["dates"], st["close"])],
                  "volume": [v * (9.99 if d > cutoff else 1.0) for d, v in zip(st["dates"], st["volume"])],
                  "amount": list(st["amount"])} for s, st in mini["stocks_hfq"].items()}
    bm_scaled = {d: ({"open": b["open"] * 2.5, "close": b["close"] * 2.5} if d > cutoff else b) for d, b in bench.items()}
    deleted = {}
    for s, st in mini["stocks_hfq"].items():
        keep = [i for i, d in enumerate(st["dates"]) if d <= cutoff or i % 2 == 0]
        deleted[s] = {"meta": st["meta"], "dates": [st["dates"][i] for i in keep],
                      "date_to_idx": {st["dates"][i]: j for j, i in enumerate(keep)},
                      "open": [st["open"][i] for i in keep], "close": [st["close"][i] for i in keep],
                      "volume": [st["volume"][i] for i in keep], "amount": [st["amount"][i] for i in keep]}
    out = {}
    for name, st_map, bm in (("future_price_vol_mutated", scaled, bm_scaled), ("future_bars_deleted", deleted, bench)):
        cf, ct = snap(st_map, bm, uni["open_dates"])
        out[name] = {"feature_mismatch": sum(1 for k, v in base_f.items() if cf.get(k) != v),
                     "signal_mismatch": len(set(ct) ^ set(base_t)),
                     "status": "PASS" if all(cf.get(k) == v for k, v in base_f.items()) and ct == base_t else "FAIL"}
    return {"cutoff": cutoff, "stocks": sample_stems, "checked_stock_days": len(base_f),
            "checked_signals": len(base_t), "scenarios": out,
            "status": "PASS" if all(v["status"] == "PASS" for v in out.values()) else "FAIL"}


def same_stock_year_pairs(attributions):
    """同方向同股同季节内“捕获 vs 未捕获”事件对在各自波段起点（onset_date）的启动前差异。"""
    by_key = defaultdict(list)
    for a in attributions:
        for r in a["episode_rows"]:
            if r["member_on_onset"]:
                by_key[(a["direction"], r["stock"], r["year"])].append(r)
    diffs = defaultdict(list)
    pairs = 0
    for rows in by_key.values():
        ok = [r for r in rows if r["outcome"] == "捕获_覆盖峰值"]
        bad = [r for r in rows if r["outcome"] != "捕获_覆盖峰值"]
        if not ok or not bad:
            continue
        pairs += 1
        for o in (20, 10, 5, 0):
            f_ok = (ok[0].get(f"pre_{o}d") or {})
            f_bad = (bad[0].get(f"pre_{o}d") or {})
            for k in ("dist_ma20", "vol_ratio", "rs5", "amt_ratio", "std20"):
                if f_ok.get(k) is not None and f_bad.get(k) is not None:
                    diffs[f"off{o}_{k}"].append(f_ok[k] - f_bad[k])
    return {"pairs": pairs, "mean_diff": {k: round(statistics.mean(v), 4) for k, v in diffs.items()},
            "median_diff": {k: round(statistics.median(v), 4) for k, v in diffs.items()}}


def spot_checks(attributions, axes, ledger_all):
    """按类别各抽 2 例（成功/漏判/假启动/无行情/数据不足），供人工复核。"""
    picked = defaultdict(list)
    for a in attributions:
        for r in a["episode_rows"]:
            kind = {"捕获_覆盖峰值": "success", "前段假启动占名额": "false_start_block",
                    "数据不足未判定": "data_insufficient", "触发过晚": "late"}.get(r["outcome"])
            if kind and len(picked[kind]) < 2:
                picked[kind].append({"direction": a["direction"], "stock": r["stock"], "year": r["year"],
                                     "onset": r["onset_date"], "outcome": r["outcome"],
                                     "reasons": r["reasons"], "segment_signal": r.get("segment_signal"),
                                     "band_ret_to_peak": r["band_ret_to_peak"]})
    for a in attributions:
        for s in axes[a["direction"]]["no_wave_samples"]:
            if s["type"] == "no_wave" and len(picked["no_wave"]) < 2:
                picked["no_wave"].append({"direction": a["direction"], "stock": s["stock"], "year": s["year"], "max_ret": s["max_ret"]})
    return dict(picked)
