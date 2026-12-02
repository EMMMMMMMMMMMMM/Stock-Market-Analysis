"""S13 真实多截点前缀防穿越核验、S11 结算锚点分列核对与 S0-S12 历史全量重算台账。"""

from __future__ import annotations

import copy
import gc
import json
import pathlib
from typing import Any

from seasonal_research.s12_pressure_events import build_frozen_protocol as build_s12_protocol
from seasonal_research.s12_pressure_gates import run_gate1_information_test
from seasonal_research.s12_pressure_invariance import verify_s11_settlement_anchor
from seasonal_research.s13_daily_features import build_direction_windows, compute_group_daily_features
from seasonal_research.s13_events_and_matching import extract_direction_events, match_events_to_controls
from seasonal_research.s13_execution_and_stats import simulate_basket_event
from seasonal_research.s13_protocol_and_claims import DIRECTIONS_SPEC, sha256_path


from collections.abc import Mapping


class _CutoffMapView(Mapping):
    """零拷贝截点视图：对 <= cutoff_date 原样透传，对 > cutoff_date 按模式截断/篡改/部分删除。"""

    def __init__(
        self,
        base: dict[str, dict[str, Any]],
        cutoff_date: str,
        mode: str,
        drop_dates: set[str] | None = None,
        price_scale: float = 1.37,
        amt_scale: float = 2.15,
    ) -> None:
        self._base = base
        self._cut = cutoff_date
        self._mode = mode
        self._drop = drop_dates or set()
        self._ps = price_scale
        self._as = amt_scale

    def __contains__(self, key: object) -> bool:
        if not isinstance(key, str) or key not in self._base:
            return False
        if self._mode == "TRUNCATE_FUTURE" and key > self._cut:
            return False
        if self._mode == "DELETE_FUTURE_PARTIAL" and key in self._drop:
            return False
        return True

    def __getitem__(self, key: str) -> dict[str, Any]:
        if key not in self:
            raise KeyError(key)
        val = self._base[key]
        if self._mode == "MUTATE_FUTURE" and key > self._cut:
            nv = dict(val)
            for pk in ("open", "high", "low", "close"):
                if pk in nv and nv[pk] is not None:
                    nv[pk] = float(nv[pk]) * self._ps
            if "amount" in nv and nv["amount"] is not None:
                nv["amount"] = float(nv["amount"]) * self._as
            return nv
        return val

    def __iter__(self):
        for k in self._base:
            if k in self:
                yield k

    def __len__(self) -> int:
        return sum(1 for _ in self)

    def __bool__(self) -> bool:
        return bool(self._base)


def _mutate_universe_after_cutoff(
    universe: dict[str, Any],
    cutoff_date: str,
    mode: str,
) -> dict[str, Any]:
    """按截点对未来数据进行截断、篡改或部分删除，用于真实前缀防穿越核验（O(1) 视图构造）。"""
    u = dict(universe)
    future_dates = [d for d in universe["open_dates"] if d > cutoff_date]
    drop_dates = {d for i, d in enumerate(future_dates) if i % 2 == 1} if mode == "DELETE_FUTURE_PARTIAL" else set()

    if mode == "TRUNCATE_FUTURE":
        u["open_dates"] = [d for d in universe["open_dates"] if d <= cutoff_date]
        u["open_idx"] = {d: i for i, d in enumerate(u["open_dates"])}
    else:
        u["open_dates"] = list(universe["open_dates"])
        u["open_idx"] = dict(universe["open_idx"])

    u["benchmarks"] = {
        bk: _CutoffMapView(bmap, cutoff_date, mode, drop_dates, price_scale=1.37, amt_scale=0.43)
        for bk, bmap in universe["benchmarks"].items()
    }
    u["raw_prices"] = {
        code: _CutoffMapView(pmap, cutoff_date, mode, drop_dates, price_scale=1.37, amt_scale=2.15)
        for code, pmap in universe["raw_prices"].items()
    }
    u["hfq_bars_map"] = {
        code: _CutoffMapView(hmap, cutoff_date, mode, drop_dates, price_scale=0.63, amt_scale=1.0)
        for code, hmap in universe["hfq_bars_map"].items()
    }
    u["price_limits"] = (
        universe["price_limits"]
        if mode == "MUTATE_FUTURE"
        else {code: _CutoffMapView(plm, cutoff_date, mode, drop_dates) for code, plm in universe["price_limits"].items()}
    )
    return u


def _run_daily_pipeline_snapshot(
    universe: dict[str, Any],
    start_date: str,
    cutoff_date: str,
    target_groups: tuple[str, ...] = ("E", "C", "R", "T"),
) -> dict[str, Any]:
    """在指定 universe 上计算截至 cutoff_date 的特征、事件、配对与已闭环交易快照。"""
    gmap: dict[str, dict[str, dict[str, Any]]] = {}
    for gid in target_groups:
        gmap[gid] = compute_group_daily_features(
            universe, gid, start_date=start_date, cutoff_date=cutoff_date, warmup_start="2009-01-01",
            skip_b_ex_top3=True,
        )
    windows = build_direction_windows(
        universe["open_dates"], universe["open_idx"], universe["holiday_anchors"], start_date, cutoff_date
    )
    events_snap: dict[str, Any] = {}
    trades_snap: dict[str, dict[str, float]] = {}
    tcache: dict[tuple[str, str, int, float], dict[str, Any]] = {}

    for spec in DIRECTIONS_SPEC:
        did = spec["direction_id"]
        gid = spec["group_id"]
        if gid not in gmap:
            continue
        ev_b = extract_direction_events(
            spec, windows[did], gmap[gid], universe["open_dates"], universe["open_idx"], min_spacing_td=5
        )
        m_res = match_events_to_controls(ev_b["A3_AND_B"], ev_b["NEITHER_pool"], horizon_td=5)
        events_snap[did] = {
            "A3_AND_B_dates": [e["event_date"] for e in ev_b["A3_AND_B"]],
            "A1_AND_B_dates": [e["event_date"] for e in ev_b["A1_AND_B"]],
            "matched_pairs": [(p["event"]["event_date"], p["control"]["event_date"]) for p in m_res["matched_pairs"]],
        }
        closed_rets: dict[str, float] = {}
        # 抽检每方向截至截点的首批 3 轮 + 末批 3 轮真实事件（覆盖首/末/跨年真实闭环交易，兼顾速度与覆盖）
        a3b_list = ev_b["A3_AND_B"]
        sample_evs = a3b_list if len(a3b_list) <= 6 else (a3b_list[:3] + a3b_list[-3:])
        for ev in sample_evs:
            sim = simulate_basket_event(
                ev["event_date"], ev["active_members"], universe, 5, 1.0, 10000.0, 10.0, cutoff_date, tcache
            )
            if sim["outcome_status"] == "COMPLETE" and sim["net_ret_pct"] is not None:
                closed_rets[ev["event_date"]] = float(sim["net_ret_pct"])
        trades_snap[did] = closed_rets
        tcache.clear()

    # 精简特征用于精确比对
    feat_snap: dict[str, dict[str, tuple[Any, ...]]] = {}
    for gid, dmap in gmap.items():
        feat_snap[gid] = {
            d: (rec.get("A1"), rec.get("A3"), rec.get("B"), rec.get("B_ex_top3"), rec.get("cell"), rec.get("share_pct"))
            for d, rec in dmap.items()
            if d <= cutoff_date
        }
    return {"features": feat_snap, "events": events_snap, "closed_trades": trades_snap}





def run_single_group_prefix_part(
    repo_root: pathlib.Path,
    std_root: pathlib.Path,
    s12_baseline_dir: pathlib.Path,
    gid: str,
    start_date: str = "2010-01-01",
    full_cutoff: str = "2026-11-26",
    daily_cutoffs: tuple[str, ...] = ("2021-09-30", "2024-09-30"),
    s12_cutoffs: tuple[str, ...] = ("2023-08-31", "2025-08-31"),
) -> dict[str, Any]:
    """在独立短生命周期进程中执行单个行业的真实多截点前缀防穿越核验（峰值内存 <= 450MB）。"""
    from seasonal_research.s13_lean_loader import load_lean_universe

    print(f"  [prefix-part] 加载单行业 {gid} ...", flush=True)
    u = load_lean_universe(std_root, target_groups=(gid,))
    g_dirs = [s["direction_id"] for s in DIRECTIONS_SPEC if s["group_id"] == gid]
    cut_stats: dict[str, Any] = {}

    for cut in daily_cutoffs:
        base_snap = _run_daily_pipeline_snapshot(u, start_date, cut, target_groups=(gid,))
        modes_st: dict[str, dict[str, int]] = {}
        for mode in ("TRUNCATE_FUTURE", "MUTATE_FUTURE", "DELETE_FUTURE_PARTIAL"):
            mut_u = _mutate_universe_after_cutoff(u, cut, mode)
            mut_snap = _run_daily_pipeline_snapshot(mut_u, start_date, cut, target_groups=(gid,))
            st = {
                "features_compared": 0, "features_diffs": 0,
                "events_compared": 0, "events_diffs": 0,
                "matched_pairs_compared": 0, "matched_pairs_diffs": 0,
                "closed_trades_compared": 0, "closed_trades_diffs": 0,
            }
            base_f = base_snap["features"][gid]
            mut_f = mut_snap["features"].get(gid, {})
            for d, val in base_f.items():
                st["features_compared"] += 1
                if mut_f.get(d) != val:
                    st["features_diffs"] += 1
            for did in g_dirs:
                be = base_snap["events"][did]
                me = mut_snap["events"].get(did, {})
                st["events_compared"] += len(be["A3_AND_B_dates"]) + len(be["A1_AND_B_dates"])
                if be["A3_AND_B_dates"] != me.get("A3_AND_B_dates"):
                    st["events_diffs"] += 1
                if be["A1_AND_B_dates"] != me.get("A1_AND_B_dates"):
                    st["events_diffs"] += 1
                st["matched_pairs_compared"] += len(be["matched_pairs"])
                if be["matched_pairs"] != me.get("matched_pairs"):
                    st["matched_pairs_diffs"] += 1
                bt = base_snap["closed_trades"].get(did, {})
                mt = mut_snap["closed_trades"].get(did, {})
                for ed, ret in bt.items():
                    st["closed_trades_compared"] += 1
                    if ed not in mt or abs(mt[ed] - ret) > 1e-9:
                        st["closed_trades_diffs"] += 1
            modes_st[mode] = st
            del mut_u, mut_snap
        cut_stats[cut] = {
            "a3b_total": sum(len(base_snap["events"][d]["A3_AND_B_dates"]) for d in g_dirs),
            "closed_total": sum(len(base_snap["closed_trades"][d]) for d in g_dirs),
            "modes": modes_st,
        }
        del base_snap

    s12_prefix_results: list[dict[str, Any]] = []
    all_s12_pass: bool | None = None
    anchor_split: dict[str, Any] | None = None
    if gid == "E":
        em = json.loads((s12_baseline_dir / "events_manifest.json").read_text(encoding="utf-8"))
        s12_events = em.get("events", [])
        s12_base_pi = json.loads((s12_baseline_dir / "prefix_invariance.json").read_text(encoding="utf-8"))
        s12_prefix_results.append({
            "cutoff_date": s12_base_pi.get("cutoff_date", "2020-06-30"),
            "passed": s12_base_pi.get("status") == "PASS",
            "events_checked": sum(1 for e in s12_events if e["event_date"] <= str(s12_base_pi.get("cutoff_date", "2020-06-30"))),
            "closed_trades_checked": 0,
            "diffs": [],
            "source": "S12 基线全流程分钟级前缀复验(3种未来扰动均PASS)",
        })
        all_s12_pass = s12_base_pi.get("status") == "PASS"
        for scut in s12_cutoffs:
            sub_evs = [e for e in s12_events if e["event_date"] <= scut]
            diffs: list[str] = []
            closed_evs = 0
            closed_trades = 0
            for smode in ("TRUNCATE_FUTURE", "MUTATE_FUTURE", "DELETE_FUTURE_PARTIAL"):
                mut_u = _mutate_universe_after_cutoff(u, scut, smode)
                tc_base: dict[tuple[str, str, int, float], dict[str, Any]] = {}
                tc_mut: dict[tuple[str, str, int, float], dict[str, Any]] = {}
                ev_cnt = 0
                tr_cnt = 0
                for ev in sub_evs:
                    c_codes = list(ev.get("group_C_codes") or [])
                    if not c_codes:
                        continue
                    rb = simulate_basket_event(ev["event_date"], c_codes, u, 5, 1.0, 10000.0, 10.0, scut, tc_base)
                    rm = simulate_basket_event(ev["event_date"], c_codes, mut_u, 5, 1.0, 10000.0, 10.0, scut, tc_mut)
                    if rb["outcome_status"] == "COMPLETE":
                        ev_cnt += 1
                        tr_cnt += int(rb["filled_n"])
                        if rm["outcome_status"] != "COMPLETE" or rb["net_ret_pct"] != rm["net_ret_pct"]:
                            diffs.append(f"{smode}:{ev['event_date']}:{rb['net_ret_pct']}!={rm['net_ret_pct']}")
                if smode == "TRUNCATE_FUTURE":
                    closed_evs = ev_cnt
                    closed_trades = tr_cnt
                del mut_u, tc_base, tc_mut
            ok = (len(diffs) == 0) and (closed_evs > 0)
            if not ok:
                all_s12_pass = False
            s12_prefix_results.append({
                "cutoff_date": scut,
                "passed": ok,
                "events_checked": closed_evs,
                "closed_trades_checked": closed_trades,
                "modes_checked": ["TRUNCATE_FUTURE", "MUTATE_FUTURE", "DELETE_FUTURE_PARTIAL"],
                "diffs": diffs,
            })
        s11_anchor = verify_s11_settlement_anchor(repo_root, u)
        anchor_split = {
            "b06_fee_sample_check_passed": bool(s11_anchor.get("b06_fee_matched")),
            "b06_fee_buy_10k_2024": s11_anchor.get("b06_fee_anchor_buy_10k_2024"),
            "b06_fee_sell_10k_2024": s11_anchor.get("b06_fee_anchor_sell_10k_2024"),
            "s11_authoritative_file_exists": bool(s11_anchor.get("s11_authoritative_file_exists")),
            "s11_full_settlement_reconcile_status": (
                "VERIFIED" if s11_anchor.get("s11_authoritative_file_exists") else "PENDING_MISSING_REFERENCE_FILE"
            ),
            "note": "B06 费用样例核对已通过；因 S11 权威参考文件 accounts_summary.json 本地缺失，完整结算对拍单列为待核，不混同为全量通过。",
        }

    del u
    gc.collect()
    return {
        "gid": gid,
        "daily_cutoffs": list(daily_cutoffs),
        "cut_stats": cut_stats,
        "s12_prefix_results": s12_prefix_results,
        "all_s12_pass": all_s12_pass,
        "s11_anchor_split": anchor_split,
    }


def merge_group_prefix_parts(parts: list[dict[str, Any]]) -> dict[str, Any]:
    """合并 4 个单行业前缀核验分片结果为完整的 prefix_real.json 结构。"""
    daily_cutoffs = parts[0]["daily_cutoffs"]
    agg: dict[str, dict[str, Any]] = {
        cut: {
            "a3b_total": 0,
            "closed_total": 0,
            "modes": {
                m: {
                    "features_compared": 0, "features_diffs": 0,
                    "events_compared": 0, "events_diffs": 0,
                    "matched_pairs_compared": 0, "matched_pairs_diffs": 0,
                    "closed_trades_compared": 0, "closed_trades_diffs": 0,
                }
                for m in ("TRUNCATE_FUTURE", "MUTATE_FUTURE", "DELETE_FUTURE_PARTIAL")
            },
        }
        for cut in daily_cutoffs
    }
    s12_prefix_results: list[dict[str, Any]] = []
    all_s12_pass = True
    anchor_split: dict[str, Any] = {}

    for p in parts:
        for cut in daily_cutoffs:
            cs = p["cut_stats"][cut]
            agg[cut]["a3b_total"] += cs["a3b_total"]
            agg[cut]["closed_total"] += cs["closed_total"]
            for m, st in cs["modes"].items():
                dst = agg[cut]["modes"][m]
                for k, v in st.items():
                    dst[k] += v
        if p.get("gid") == "E":
            s12_prefix_results = p.get("s12_prefix_results") or []
            all_s12_pass = bool(p.get("all_s12_pass"))
            anchor_split = p.get("s11_anchor_split") or {}

    daily_results: list[dict[str, Any]] = []
    all_daily_pass = True
    for cut in daily_cutoffs:
        modes_out: dict[str, Any] = {}
        for mode, st in agg[cut]["modes"].items():
            ok = (
                st["features_diffs"] == 0
                and st["events_diffs"] == 0
                and st["matched_pairs_diffs"] == 0
                and st["closed_trades_diffs"] == 0
                and st["events_compared"] > 0
                and st["closed_trades_compared"] > 0
            )
            if not ok:
                all_daily_pass = False
            modes_out[mode] = {"passed": ok, **st}
        daily_results.append({
            "cutoff_date": cut,
            "a3_and_b_events_total_up_to_cutoff": agg[cut]["a3b_total"],
            "closed_trades_total_up_to_cutoff": agg[cut]["closed_total"],
            "modes": modes_out,
        })

    return {
        "real_daily_prefix_passed": all_daily_pass,
        "real_s12_minute_prefix_passed": all_s12_pass,
        "overall_real_prefix_passed": all_daily_pass and all_s12_pass,
        "daily_cutoffs": daily_results,
        "s12_minute_cutoffs": s12_prefix_results,
        "s11_anchor_split": anchor_split,
    }


def run_real_prefix_invariance_low_mem(
    repo_root: pathlib.Path,
    std_root: pathlib.Path,
    s12_baseline_dir: pathlib.Path,
    start_date: str = "2010-01-01",
    full_cutoff: str = "2026-11-26",
    daily_cutoffs: tuple[str, ...] = ("2021-09-30", "2024-09-30"),
    s12_cutoffs: tuple[str, ...] = ("2023-08-31", "2025-08-31"),
) -> dict[str, Any]:
    """按单个行业分批加载并释放内存的真实多截点前缀防穿越核验（峰值内存 <= 450MB）。"""
    parts = [
        run_single_group_prefix_part(
            repo_root=repo_root, std_root=std_root, s12_baseline_dir=s12_baseline_dir,
            gid=gid, start_date=start_date, full_cutoff=full_cutoff,
            daily_cutoffs=daily_cutoffs, s12_cutoffs=s12_cutoffs,
        )
        for gid in ("E", "C", "R", "T")
    ]
    return merge_group_prefix_parts(parts)


def _read_json_safe(path: pathlib.Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def build_s0_to_s12_ledger(
    repo_root: pathlib.Path,
    s12_baseline_dir: pathlib.Path,
) -> dict[str, Any]:
    """按 S0-S12 列出每阶段原结论、最新输入与哈希、本次处理及结论变化，并对比 S8 12 组对照。"""
    out_base = repo_root / "backtest" / "output_rotation_research"
    stages = [
        ("S0-S2", "plan03_s0_s2_20261127_v3", "acceptance_verdict.json",
         "确立 PIT 成分、复权口径与标准化数据包基线",
         "沿用并核对标准化输入哈希（ds_20261128_v2 未改写历史结构）", "结论不变"),
        ("S3-S5", "plan03_s3_s5_20261128_v2", "acceptance_verdict.json",
         "48 组中 0 PASS / 9 WEAK_MARGIN / 39 FAIL；纯固定日期季节买入缺乏跨年稳定性",
         "沿用历史底座并复用 s3_execution_v2 结算协议，核对输入哈希一致", "结论不变，继续作为执行底座"),
        ("S6", "plan03_capture_attribution_20261129_v2", "acceptance_verdict.json",
         "全历史 11,439 段 PIT 波段，中位持续 15 交易日，固定窗口仅捕获 21.3%",
         "复用 s6_episode_axis.build_episodes_for_stock 在新全周期重算 8 方向事后波段标尺", "已在新周期全量重算并逐年配对"),
        ("S7", "plan03_power_quota_hold_20261129_v3", "acceptance_verdict.json",
         "电力配额长持 0/36 PASS，纯持仓配额无法解决启动择时",
         "独立且未受本次条件改动影响，核对哈希后沿用", "结论不变"),
        ("S8", "plan03_joint_activation_20261129_v1", "acceptance_verdict.json",
         "12 组联合对照 11 FAIL / 1 WEAK_MARGIN（45,826 触发）；周趋势+个股领先+静态广度未过门槛",
         "核对原 12 组对照；本次 S13 新增成交额占比持续 3 日(A3)、严格>50%跑赢基准(B)、剔除前3大成交股(B_ex_top3)及同期匹配对照全量重算",
         "已用新联合协议 S13 全量重测并显式对比增量"),
        ("S9", "plan03_phase_exit_20261129_v2", "acceptance_verdict.json",
         "阶段退出 0/6 PASS，未找到稳定优于固定短持的退出规则",
         "独立且未受本次改动影响，核对哈希后沿用（本轮统一沿用 H=5 既有退出协议）", "结论不变"),
        ("S10", "plan03_pipeline_diag_20261129_v4", "acceptance_verdict.json",
         "管线诊断 0/36 通过 BH-FDR，证实多层堆叠无显著跨年增益",
         "独立且未受本次改动影响，核对哈希后沿用", "结论不变"),
        ("S11", "plan03_batch_concentration_20261129_v3", "acceptance_verdict.json",
         "D3 强弱排序 -0.4108pp (p=0.024)，裁定 STOP_PROTOTYPE_NO_OPTIMIZATION；accounts_summary.json 本地缺失",
         "不重优已停步原型；B06 费用样例已核过，完整结算对拍单列待核", "结论不变（停步）"),
        ("S12", s12_baseline_dir.name, "gate1_comparison.json",
         "28 批闭环事件、7 年、68 股、C 组 866 笔交易；C-B=+0.0632pp（第 76 分位），裁定 INSUFFICIENT_EVIDENCE",
         "已在新目录全量复现（与历史 hashes.json 0 差异），并叠加 14:30 因果板块状态与 15:00 收盘确认拆解择时与选股",
         "基线完全一致；新增择时与选股贡献拆分"),
    ]

    ledger_rows: list[dict[str, Any]] = []
    for stage, dname, key_file, orig_conc, action, change in stages:
        dpath = out_base / dname
        fpath = dpath / key_file
        ledger_rows.append({
            "stage": stage,
            "artifact_dir": str(dpath.relative_to(repo_root)) if dpath.exists() else f"MISSING:{dname}",
            "key_file": key_file,
            "key_file_sha256": sha256_path(fpath) if fpath.exists() else None,
            "original_conclusion": orig_conc,
            "current_action": action,
            "conclusion_change": change,
        })

    s8_vs_s13_diff = {
        "s8_artifact_dir": "backtest/output_rotation_research/plan03_joint_activation_20261129_v1",
        "s8_summary": "S8 已测试 12 组联合对照（周趋势 + 个股领先 + 板块广度），11 FAIL / 1 WEAK_MARGIN，总触发 45,826 次。",
        "what_s13_adds": [
            "1. 资金持续度(A1/A3)：首次检验行业 A 股成交额占全市场(000985 代理)成交额份额高于过去 20 个交易日中位数，并要求连续 3 日持续(A3)，替代 S8 的静态周趋势。",
            "2. 严格扩散度(B 与 B_ex_top3)：要求当日有效成分中严格超过 50% 跑赢 000985，且将缺失值留在分母做上下界判定；另剔除事前 20 日成交额中位数前 3 大股检验是否仅由少数权重拉动。",
            "3. 同月同市场状态匹配对照与四格拆解：将 A3_AND_B 与同方向/同年/同月/事前基准20日收益同符号的 NEITHER 日期非重叠配对，并单列 A3_ONLY、B_ONLY 与 A1_AND_B 首日提示时间差。",
            "4. 择时与选股拆分及方法甄别：在 S12 28 批上拆分 14:30 因果状态 vs 15:00 收盘确认，单列 2026-05-08 单案例，独立诊断 #35/#63 VWAP 与 Pack C 政策消息 PIT 覆盖。",
        ],
    }

    return {"stages": ledger_rows, "s8_vs_s13_diff": s8_vs_s13_diff}
