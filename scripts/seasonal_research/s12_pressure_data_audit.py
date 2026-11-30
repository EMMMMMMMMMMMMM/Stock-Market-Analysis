"""季节窗口内共同抛压后承接辨识研究：数据盘点、时间/复权/单位核查、动态覆盖检查与缺口清单生成。"""

from __future__ import annotations

import json
import pathlib
import sqlite3
from collections import Counter
from typing import Any

from seasonal_research.s0_protocol_and_data import load_compact_table
from seasonal_research.s12_pressure_minute_loader import (
    TZ_SHANGHAI,
    classify_capture_basis,
    load_and_normalize_all_minutes,
    normalize_minute_bar_record,
    parse_frequency_minutes,
)

# 标准分钟网格定义（全部按 Asia/Shanghai 交易时段，排除 11:30~13:00 午休）
EXPECTED_5M_GRID = (
    [f"{9 + (35 + 5 * k) // 60:02d}:{(35 + 5 * k) % 60:02d}" for k in range(24)]
    + [f"{13 + (5 + 5 * k) // 60:02d}:{(5 + 5 * k) % 60:02d}" for k in range(24)]
)
EXPECTED_1M_OHLCV_GRID = (
    [f"{9 + (31 + k) // 60:02d}:{(31 + k) % 60:02d}" for k in range(120)]
    + [f"{13 + (1 + k) // 60:02d}:{(1 + k) % 60:02d}" for k in range(120)]
)
EXPECTED_1M_SNAPSHOT_GRID = (
    [f"{9 + (30 + k) // 60:02d}:{(30 + k) % 60:02d}" for k in range(121)]
    + [f"{13 + k // 60:02d}:{k % 60:02d}" for k in range(121)]
)
_SUPPORTED_NORMALIZED_SEMS = frozenset({"shanghai_interval_end", "shanghai_hhmm"})


def _tbl_dicts(path: pathlib.Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """读取紧凑两段式 JSON 表并返回 (meta, 行字典列表)。"""
    meta, fields, rows = load_compact_table(path)
    return meta, [dict(zip(fields, r)) if isinstance(r, list) else r for r in rows]


def _hhmm_to_min(hhmm: str) -> int:
    return int(hhmm[:2]) * 60 + int(hhmm[3:5])


def has_bar_within_lag(bars: list[dict[str, Any]], target_hhmm: str, max_lag_min: int = 5) -> bool:
    """判定标准化分钟序列在 target_hhmm 前 max_lag_min 分钟内是否存在有效点。"""
    cand = [b for b in bars if b["time"] <= target_hhmm]
    if not cand:
        return False
    return (_hhmm_to_min(target_hhmm) - _hhmm_to_min(cand[-1]["time"])) <= max_lag_min


def is_complete_minute_day(
    bars: list[dict[str, Any]],
    frequency: int | str | None = None,
    cutoff_hhmm: str = "15:00",
) -> bool:
    """按声明的 1m/5m 频率与时钟语义校验全网格、上午回撤区间、评分时点及无重复时点。"""
    if not bars:
        return False
    req_freq: int | None = None
    if frequency is not None:
        req_freq = parse_frequency_minutes(frequency)
        if req_freq is None:
            return False

    seen_times: set[str] = set()
    bar_freqs: set[int] = set()
    sems: set[str] = set()
    actual_times: set[str] = set()
    has_any_freq_decl = False
    freq_decl_keys = ("frequency_minutes", "granularity_minutes", "interval_minutes", "bar_minutes", "granularity", "frequency", "freq", "granularity_seconds")

    for b in bars:
        if not isinstance(b, dict) or b.get("duplicate_timestamp"):
            return False
        t = str(b.get("time") or "").strip()
        if len(t) != 5 or t[2] != ":" or not (t[:2].isdigit() and t[3:5].isdigit()):
            return False
        if cutoff_hhmm < "15:00" and t > cutoff_hhmm:
            continue
        if t in seen_times:
            return False
        seen_times.add(t)

        px = b.get("close", b.get("price"))
        if px is None or isinstance(px, bool):
            return False
        try:
            px_f = float(px)
        except (TypeError, ValueError):
            return False
        if not (px_f > 0 and px_f < float("inf")):
            return False

        if any(k in b and b[k] is not None and str(b[k]).strip() != "" for k in freq_decl_keys):
            has_any_freq_decl = True
            bf = parse_frequency_minutes(b)
            if bf is None:
                return False
            bar_freqs.add(bf)
        elif req_freq is None:
            return False

        sem = b.get("clock_semantics")
        if sem is not None and str(sem).strip() != "":
            sem_s = str(sem).strip()
            if sem_s not in _SUPPORTED_NORMALIZED_SEMS:
                return False
            sems.add(sem_s)

        if not (t == "09:30" and b.get("is_open_auction_point") and ("shanghai_hhmm" not in sems)):
            actual_times.add(t)

    if not seen_times or len(sems) > 1:
        return False
    if req_freq is not None:
        if has_any_freq_decl and bar_freqs != {req_freq}:
            return False
        freq_min = req_freq
    elif len(bar_freqs) == 1:
        freq_min = next(iter(bar_freqs))
    else:
        return False

    sem_eff = next(iter(sems)) if sems else "shanghai_interval_end"
    if sem_eff == "shanghai_hhmm":
        if freq_min != 1:
            return False
        base_grid = EXPECTED_1M_SNAPSHOT_GRID
        actual_times = seen_times
    else:
        base_grid = EXPECTED_5M_GRID if freq_min == 5 else EXPECTED_1M_OHLCV_GRID

    expected_window = {t for t in base_grid if t <= cutoff_hhmm}
    morning_window = {t for t in base_grid if t <= "10:30"}
    scoring_pts = {"10:30"} if cutoff_hhmm < "14:30" else {"10:30", "14:30"}
    return actual_times == expected_window and morning_window.issubset(actual_times) and scoring_pts.issubset(actual_times)


def is_confirmed_suspended(
    susp_list: list[dict[str, Any]] | None,
    d: str,
    raw_bar: dict[str, Any] | None = None,
) -> bool:
    """严格区分已知官方/数据源停牌与纯缺日线（S_MISSING_BAR_ONLY 属于缺数据，不得当作停牌缩分母）。"""
    if raw_bar and (raw_bar.get("open") or 0) > 0:
        return False
    if not susp_list:
        return False
    for r in susp_list:
        sd = str(r.get("suspend_date") or "")
        se = str(r.get("suspend_end") or sd)
        if not (sd <= d <= se):
            continue
        if r.get("is_suspended") == 1:
            return True
        if r.get("source_id") != "S_MISSING_BAR_ONLY" and (
            bool(r.get("official_reason")) or (r.get("baostock_tradestatus0_days") or 0) > 0
        ):
            return True
    return False


def _scan_local_minutes_dir(minutes_dir: pathlib.Path, e_codes: set[str]) -> dict[str, Any]:
    """只读盘点本地分钟缓存目录的标的、日期、来源、粒度与电力池交集。"""
    if not minutes_dir.exists():
        return {"exists": False, "path": str(minutes_dir), "stock_count": 0, "file_count": 0, "power_overlap": []}

    code_dirs = sorted(p for p in minutes_dir.iterdir() if p.is_dir())
    src_counts: Counter[str] = Counter()
    basis_counts: Counter[str] = Counter()
    all_dates: set[str] = set()
    seasonal_dates: set[str] = set()
    file_count = 0
    codes: list[str] = []

    for cdir in code_dirs:
        code = cdir.name
        codes.append(code)
        for fp in sorted(cdir.glob("*.json")):
            file_count += 1
            obj = json.loads(fp.read_text(encoding="utf-8"))
            d = str(obj.get("date") or fp.stem)
            all_dates.add(d)
            if "04-01" <= d[5:] <= "08-31":
                seasonal_dates.add(d)
            src = str(obj.get("source") or "unknown")
            gran = str(obj.get("granularity") or "unknown")
            pts = len(obj.get("items") or [])
            src_counts[f"{src}|gran={gran}|pts={pts}"] += 1
            basis_counts[classify_capture_basis(d, obj.get("fetchedAt"))] += 1

    sorted_dates = sorted(all_dates)
    return {
        "exists": True, "path": str(minutes_dir), "stock_count": len(codes), "codes": codes, "file_count": file_count,
        "distinct_dates_count": len(sorted_dates), "date_range": [sorted_dates[0], sorted_dates[-1]] if sorted_dates else [],
        "seasonal_dates_count": len(seasonal_dates), "source_granularity_breakdown": dict(src_counts),
        "capture_basis_breakdown": dict(basis_counts), "power_overlap": sorted(set(codes) & e_codes),
        "sw801160_present": "801160" in codes or "SW801160" in codes,
    }


def _scan_temp_untracked_minutes(temp_dir: pathlib.Path, e_codes: set[str]) -> dict[str, Any]:
    """只读盘点临时未跟踪分钟目录，确认是否包含电力个股或 801160。"""
    if not temp_dir.exists():
        return {"exists": False, "file_count": 0, "power_overlap": []}
    files = sorted(temp_dir.rglob("*.json"))
    codes: set[str] = set()
    dates: set[str] = set()
    basis: Counter[str] = Counter()
    for fp in files:
        obj = json.loads(fp.read_text(encoding="utf-8"))
        if obj.get("code"):
            codes.add(str(obj["code"]))
        if obj.get("date"):
            dates.add(str(obj["date"]))
        basis[classify_capture_basis(str(obj.get("date") or ""), obj.get("fetchedAt"))] += 1
    return {
        "exists": True, "path": str(temp_dir), "file_count": len(files), "codes": sorted(codes), "dates": sorted(dates),
        "capture_basis_breakdown": dict(basis), "power_overlap": sorted(codes & e_codes),
        "sw801160_present": "801160" in codes or "SW801160" in codes,
    }


def _scan_sqlite_pilot_minutes(db_path: pathlib.Path, e_codes: set[str]) -> dict[str, Any]:
    """只读查询本地试点市场库（mode=ro，禁止触发建库/写锁）分钟与分时点覆盖。"""
    if not db_path.exists():
        return {"exists": False, "path": str(db_path), "md_minute_bar_rows": 0, "md_price_point_rows": 0, "power_overlap": []}
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        cur = conn.cursor()
        mb_cnt = cur.execute("SELECT COUNT(*) FROM md_minute_bar").fetchone()[0]
        pp_rows = cur.execute(
            "SELECT p.source_id, COUNT(*), COUNT(DISTINCT p.instrument_id), MIN(p.trade_date), MAX(p.trade_date) "
            "FROM md_price_point p GROUP BY p.source_id"
        ).fetchall()
        insts = cur.execute(
            "SELECT DISTINCT i.code FROM md_instrument i "
            "WHERE i.instrument_id IN (SELECT DISTINCT instrument_id FROM md_price_point UNION SELECT DISTINCT instrument_id FROM md_minute_bar)"
        ).fetchall()
        codes = sorted(r[0] for r in insts if r[0])
        return {
            "exists": True,
            "path": str(db_path),
            "md_minute_bar_rows": int(mb_cnt),
            "md_price_point_rows": sum(int(r[1]) for r in pp_rows),
            "md_price_point_by_source": [
                {"source_id": r[0], "rows": int(r[1]), "instruments": int(r[2]), "date_range": [r[3], r[4]]}
                for r in pp_rows
            ],
            "codes_count": len(codes),
            "power_overlap": sorted(set(codes) & e_codes),
            "sw801160_present": "801160" in codes,
        }
    finally:
        conn.close()


def _is_pit_e(pit_intervals: list[dict[str, Any]] | None, sec_group: str | None, d: str) -> bool:
    """严格判定日期 d 当日是否属于 PIT 申万电力成分（禁止使用未来分类回填）。"""
    if pit_intervals:
        return any(
            r["effective_from"] <= d <= (r.get("effective_to") or "9999-12-31") and r.get("group_id") == "E"
            for r in pit_intervals
        )
    return sec_group == "E"


def load_and_audit_power_minutes(
    repo_root: pathlib.Path,
    std_root: pathlib.Path | None = None,
    start_date: str = "2010-01-01",
    cutoff_date: str = "2026-11-26",
    extra_minute_dirs: list[pathlib.Path] | None = None,
    extra_sqlite_paths: list[pathlib.Path] | None = None,
    supplied_sw_minutes: dict[str, Any] | None = None,
    supplied_stock_minutes: dict[str, dict[str, Any]] | None = None,
    min_coverage_pct: float = 80.0,
    supplied_contract: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, list[dict[str, Any]]], dict[str, dict[str, list[dict[str, Any]]]]]:
    """加载并标准化分钟数据，动态计算电力个股/SW801160/PIT等权覆盖率与 Gate 0 就绪状态。"""
    std = std_root or (repo_root / "backtest/data_seasonal_activation/ds_20261128_v2/standardized")
    _, cal_rows = _tbl_dicts(std / "pack_A/calendar.json")
    open_dates = sorted(r["date"] for r in cal_rows if r["is_open"])
    season_dates = [d for d in open_dates if start_date <= d <= cutoff_date and "04-01" <= d[5:] <= "08-31"]

    _, sec_rows = _tbl_dicts(std / "pack_A/securities.json")
    sec_by_id = {f"{r['exchange']}_{r['code']}": r for r in sec_rows}
    _, im_rows = _tbl_dicts(std / "pack_B/industry_membership.json")
    pit_by_id: dict[str, list[dict[str, Any]]] = {}
    for r in im_rows:
        pit_by_id.setdefault(f"{r['exchange']}_{r['code']}", []).append(r)

    e_sec_ids = {f"{r['exchange']}_{r['code']}" for r in sec_rows if r["group_id"] == "E"}
    e_im_ids = {f"{r['exchange']}_{r['code']}" for r in im_rows if r["group_id"] == "E"}
    union_e_ids = sorted(e_sec_ids | e_im_ids)
    e_codes = {sec_by_id[s]["code"] for s in union_e_ids if s in sec_by_id}

    # 1. 盘点本地分钟存储摘要并真实加载/标准化全部可用分钟来源
    local_minutes = _scan_local_minutes_dir(repo_root / "data/minutes", e_codes)
    temp_minutes = _scan_temp_untracked_minutes(repo_root / "backtest/temp_untracked_minutes_20261117", e_codes)
    pilot_db = _scan_sqlite_pilot_minutes(repo_root / "server/data/market_pilot/market_local_pilot.db", e_codes)
    norm_sw, norm_stocks, loader_stats = load_and_normalize_all_minutes(
        repo_root, union_e_ids, sec_by_id,
        extra_minute_dirs=extra_minute_dirs,
        extra_sqlite_paths=extra_sqlite_paths,
        supplied_sw_minutes=supplied_sw_minutes,
        supplied_stock_minutes=supplied_stock_minutes,
        supplied_contract=supplied_contract,
    )

    # 2. 盘点 SW801160 日线及分钟覆盖
    sw_meta, sw_rows = _tbl_dicts(std / "pack_A/index_daily/sw_l1/801160.json")
    sw_dates = {r["date"] for r in sw_rows}
    sw_missing_season = [d for d in season_dates if d not in sw_dates]
    sw_complete_days = sum(1 for d in season_dates if is_complete_minute_day(norm_sw.get(d, [])))
    sw_any_days = sum(1 for d in season_dates if norm_sw.get(d))
    sw_minute_coverage_pct = round(100.0 * sw_complete_days / len(season_dates), 2) if season_dates else 0.0

    # 3. 盘点公司行动、停复牌与电力日线/ST/涨跌停/分钟动态覆盖
    ca_path = std / "pack_B/corporate_actions.json"
    ca_rows = _tbl_dicts(ca_path)[1] if ca_path.exists() else []
    ca_count_by_sid: Counter[str] = Counter(f"{r['exchange']}_{r['code']}" for r in ca_rows)
    susp_path = std / "pack_B/suspension_records.json"
    susp_rows = _tbl_dicts(susp_path)[1] if susp_path.exists() else []
    susp_by_sid: dict[str, list[dict[str, Any]]] = {}
    for r in susp_rows:
        susp_by_sid.setdefault(f"{r['exchange']}_{r['code']}", []).append(r)

    gap_items: list[dict[str, Any]] = []
    pit_active_total = 0
    pit_trading_total = 0
    raw_present_total = 0
    st_null_total = 0
    limit_null_total = 0
    stock_min_complete_total = 0
    stocks_summary: list[dict[str, Any]] = []

    raw_by_sid: dict[str, dict[str, dict[str, Any]]] = {}
    pit_members_by_date: dict[str, list[str]] = {d: [] for d in season_dates}

    for sid in union_e_ids:
        sec = sec_by_id[sid]
        code = sec["code"]
        ld = sec.get("list_date") or "0000-00-00"
        dd = sec.get("delist_date") or "9999-12-31"
        raw_p = std / f"pack_A/raw_daily/{sid}.json"
        adj_p = std / f"pack_A/adjustment_factors/{sid}.json"
        st_p = std / f"pack_B/st_daily/{sid}.json"
        pl_p = std / f"pack_B/price_limits/{sid}.json"

        raw_map: dict[str, dict[str, Any]] = {}
        raw_meta: dict[str, Any] = {}
        if raw_p.exists():
            raw_meta, rrows = _tbl_dicts(raw_p)
            raw_map = {r["date"]: r for r in rrows}
        raw_by_sid[sid] = raw_map
        st_map = {r["date"]: r for r in _tbl_dicts(st_p)[1]} if st_p.exists() else {}
        pl_map = {r["date"]: r for r in _tbl_dicts(pl_p)[1]} if pl_p.exists() else {}
        s_min_map = norm_stocks.get(sid, {})
        s_susp = susp_by_sid.get(sid, [])

        act_days = [d for d in season_dates if ld <= d < dd and _is_pit_e(pit_by_id.get(sid), sec.get("group_id"), d)]
        for d in act_days:
            pit_members_by_date[d].append(sid)

        trading_days = [d for d in act_days if not is_confirmed_suspended(s_susp, d, raw_map.get(d))]
        raw_ok = sum(1 for d in act_days if d in raw_map and (raw_map[d].get("open") or 0) > 0)
        st_null = sum(1 for d in act_days if (d not in st_map or st_map[d].get("is_st") is None))
        lim_null = sum(1 for d in act_days if (d not in pl_map or (pl_map[d].get("limit_up") is None and not pl_map[d].get("no_limit"))))
        min_complete_cnt = sum(1 for d in trading_days if d in raw_map and (raw_map[d].get("open") or 0) > 0 and is_complete_minute_day(s_min_map.get(d, [])))
        min_any_cnt = sum(1 for d in act_days if s_min_map.get(d))

        pit_active_total += len(act_days)
        pit_trading_total += len(trading_days)
        raw_present_total += raw_ok
        st_null_total += st_null
        limit_null_total += lim_null
        stock_min_complete_total += min_complete_cnt

        exist_paths = [
            f"pack_A/raw_daily/{sid}.json (1d, {len(raw_map)}行)",
            f"pack_B/price_limits/{sid}.json (1d)",
        ]
        if adj_p.exists():
            exist_paths.append(f"pack_A/adjustment_factors/{sid}.json")

        stocks_summary.append({
            "instrument_id": sid, "code": code, "name": sec["name"],
            "in_securities_e": sid in e_sec_ids, "in_pit_im_e": sid in e_im_ids,
            "list_date": sec.get("list_date"), "delist_date": sec.get("delist_date"),
            "pit_season_active_days": len(act_days), "pit_season_trading_days": len(trading_days),
            "raw_daily_present_days": raw_ok, "raw_daily_source": raw_meta.get("source_id"),
            "st_null_days": st_null, "limit_null_days": lim_null,
            "ca_count": int(ca_count_by_sid.get(sid, 0)), "suspension_records_count": len(s_susp),
            "minute_seasonal_days": min_complete_cnt, "minute_any_seasonal_days": min_any_cnt,
        })

        missing_min_days = max(0, len(trading_days) - min_complete_cnt)
        if missing_min_days > 0 or (not act_days and min_complete_cnt == 0):
            eff_range = f"{act_days[0]}..{act_days[-1]} (缺{missing_min_days}/{len(trading_days)}个PIT非停牌4-8月交易日)" if act_days else "0个PIT 4-8月交易日(退市/未调入或仅F10快照)"
            gap_items.append({
                "stock_code": code, "instrument_id": sid, "stock_name": sec["name"],
                "role": "pit_power_constituent", "date_range": eff_range, "frequency": "1m / 5m",
                "fields": ["interval_start", "interval_end", "open", "high", "low", "close", "volume", "amount"],
                "existing_paths": exist_paths,
                "missing_reason": (
                    f"已核查本地/外接分钟源：该股完整季节分钟日仅 {min_complete_cnt}/{len(trading_days)} 日；"
                    + (f"另日线存在 ST 未知 {st_null} 日 / 限价未知 {lim_null} 日。" if (st_null or lim_null) else "日线与限价配套完整。")
                ),
                "feasible_backfill_sources": [
                    "历史季节窗口 1m/5m 需依赖合规商业历史分钟数据源（Wind/JQData/RQData/Tushare Pro分钟权限）",
                    "免费公开接口（东财 klt=1/klt=5、腾讯 mkline m1/m5）仅覆盖当日至最近约31交易日",
                ],
            })

    # 4. 逐日核查 PIT 等权板块分钟回退可用性与有效板块覆盖率（禁止缩小分母）
    ew_eligible_days = 0
    effective_sector_days = 0
    for d in season_dates:
        sw_ok = is_complete_minute_day(norm_sw.get(d, []))
        pit_d = pit_members_by_date.get(d, [])
        frozen_d = [s for s in pit_d if not is_confirmed_suspended(susp_by_sid.get(s), d, raw_by_sid.get(s, {}).get(d))]
        ew_ok = False
        if len(frozen_d) >= 2:
            common_t: set[str] | None = None
            covered_cnt = 0
            covered_freqs: set[int] = set()
            for s in frozen_d:
                rb = raw_by_sid.get(s, {}).get(d)
                sb = norm_stocks.get(s, {}).get(d, [])
                if rb and (rb.get("open") or 0) > 0 and is_complete_minute_day(sb):
                    covered_cnt += 1
                    f_s = parse_frequency_minutes(sb[0]) or 5
                    covered_freqs.add(f_s)
                    tset = {b["time"] for b in sb if b["time"] <= "14:30"}
                    common_t = tset if common_t is None else (common_t & tset)
            if covered_cnt / len(frozen_d) >= 0.80 and common_t and covered_freqs:
                ew_grid = EXPECTED_5M_GRID if max(covered_freqs) == 5 else EXPECTED_1M_OHLCV_GRID
                ew_req = {t for t in ew_grid if t <= "14:30"}
                ew_ok = ew_req.issubset(common_t) and "10:30" in common_t and "14:30" in common_t
        if ew_ok:
            ew_eligible_days += 1
        if sw_ok or ew_ok:
            effective_sector_days += 1

    minute_seasonal_coverage_pct = round(100.0 * stock_min_complete_total / pit_trading_total, 2) if pit_trading_total > 0 else 0.0
    pit_ew_eligible_coverage_pct = round(100.0 * ew_eligible_days / len(season_dates), 2) if season_dates else 0.0
    effective_sector_coverage_pct = round(100.0 * effective_sector_days / len(season_dates), 2) if season_dates else 0.0
    covered_stocks_count = sum(1 for x in stocks_summary if x["minute_seasonal_days"] > 0)

    if sw_minute_coverage_pct < 100.0:
        ew_note = "；当前 PIT 成分等权分钟回退已可覆盖。" if pit_ew_eligible_coverage_pct >= min_coverage_pct else "；且 PIT 成分等权回退覆盖不足，无法替代。"
        gap_items.insert(0, {
            "stock_code": "801160",
            "instrument_id": "SW.801160",
            "stock_name": "申万公用事业一级指数(SW801160)",
            "role": "sector_index_primary",
            "date_range": f"{start_date}..{cutoff_date} (4-8月共{len(season_dates)}交易日，完整分钟{sw_complete_days}日)",
            "frequency": "1m / 5m",
            "fields": ["interval_start", "interval_end", "open", "high", "low", "close", "volume", "amount"],
            "existing_paths": [
                "pack_A/index_daily/sw_l1/801160.json (日线)",
            ],
            "missing_reason": f"SW801160 指数分钟级序列完整覆盖 {sw_complete_days}/{len(season_dates)} 日（{sw_minute_coverage_pct}%）{ew_note}",
            "feasible_backfill_sources": [
                "付费授权商业数据库（Wind/JQData/RQData/iFinD 历史指数分钟线）",
                "或当 PIT 成分横截面分钟覆盖>=80%时，在看收益前由规则启用固定当日 PIT 等权分钟序列",
            ],
        })
    if sw_missing_season:
        gap_items.insert(1 if sw_minute_coverage_pct < 100.0 else 0, {
            "stock_code": "801160",
            "instrument_id": "SW.801160",
            "stock_name": "申万公用事业一级指数(SW801160)",
            "role": "sector_index_daily_gap",
            "date_range": f"{sw_missing_season[0]}..{sw_missing_season[-1]} (共{len(sw_missing_season)}个4-8月交易日: {', '.join(sw_missing_season)})",
            "frequency": "1d",
            "fields": ["open", "high", "low", "close", "volume", "amount"],
            "existing_paths": ["pack_A/index_daily/sw_l1/801160.json"],
            "missing_reason": f"S_SW_INDEX 源缺失该 {len(sw_missing_season)} 个 4-8 月交易日记录。",
            "feasible_backfill_sources": ["申万宏源研究官网历史日线复核补齐或同花顺iFinD/Wind 核对"],
        })

    if sw_minute_coverage_pct >= min_coverage_pct:
        sector_mode = "SW801160_MINUTE"
    elif effective_sector_coverage_pct >= min_coverage_pct and pit_ew_eligible_coverage_pct >= min_coverage_pct:
        sector_mode = "FIXED_PIT_EW_MINUTE"
    else:
        sector_mode = "INSUFFICIENT"

    data_sufficient = bool(
        len(season_dates) > 0
        and pit_trading_total > 0
        and covered_stocks_count >= 2
        and minute_seasonal_coverage_pct >= min_coverage_pct
        and effective_sector_coverage_pct >= min_coverage_pct
    )

    any_stock_partial = any(x["minute_any_seasonal_days"] > 0 for x in stocks_summary)
    if data_sufficient:
        blocking_reason = None
        blocking_status = "READY_WITH_PIT_EW_FALLBACK" if sector_mode == "FIXED_PIT_EW_MINUTE" else "READY"
    elif minute_seasonal_coverage_pct == 0.0 and effective_sector_coverage_pct == 0.0 and sw_any_days == 0 and not any_stock_partial:
        blocking_reason = "BLOCKED_INSUFFICIENT_MINUTE_DATA: 本地与外接数据源在目标 4-8 月季节窗口内电力个股及 SW801160 板块完整分钟覆盖率均为 0.0%；禁止用日线插值制造分钟线或用日线代理替代分钟承接。"
        blocking_status = "BLOCKED_INSUFFICIENT_MINUTE_DATA"
    else:
        blocking_reason = (
            f"BLOCKED_PARTIAL_MINUTE_DATA: 电力个股完整分钟覆盖 {minute_seasonal_coverage_pct}% "
            f"({stock_min_complete_total}/{pit_trading_total}，覆盖股票 {covered_stocks_count} 只)，"
            f"有效板块覆盖 {effective_sector_coverage_pct}% (SW801160={sw_minute_coverage_pct}%, PIT等权={pit_ew_eligible_coverage_pct}%)，"
            f"未同时达到 >={min_coverage_pct}% 完整性门槛，禁止带缺口跑出伪实证结论。"
        )
        blocking_status = "BLOCKED_PARTIAL_MINUTE_DATA"

    normalization_audit = {
        "timezone": "Asia/Shanghai (+08:00)",
        "minute_timestamp_semantics": {
            "eastmoney_klt1_and_tencent_m1": "shanghai_interval_end（09:31 代表 09:30~09:31 区间结束，共 240 根/日；不含 09:30 点及 11:31~13:00 午休）",
            "eastmoney_klt5_and_tencent_mkline5": "shanghai_interval_end（09:35 代表 09:30~09:35 区间结束，共 48 根/日；不含 09:30 点及午休）",
            "legacy_data_minutes_242pts": "shanghai_hhmm（09:30..11:30 及 13:00..15:00 共 242 个价格快照点，含 09:30 开盘快照与 13:00 零成交重启点，无 OHLCV）",
        },
        "lunch_break_handling": "统一排除 11:30<t<13:00 午休时间；5m 线上午止于 11:30、下午始于 13:05；1m OHLCV 下午始于 13:01",
        "call_auction_handling": "9:15-9:25 开盘集合竞价成交汇总体现于首根分钟线 open 或 09:30 快照；计算 14:30 前连续承接分数时不额外单列 09:25 撤单阶段",
        "price_adjustment": "所有已有分钟数据均为不复权原始价（raw/fqt=0）；跨除权日计算 D 组截至 14:30 的近 3 日涨幅时必须结合 B01 公司行动/后复权因子对齐复权基准",
        "volume_and_amount_units": {
            "ds_20261128_v2_raw_daily": "price=CNY/share, volume=share(股), amount=CNY(元)（S_SOHU 与 S_EM_KLINE_RAW 已于标准化阶段统一）",
            "data_minutes_legacy": "volume_unit=unknown（东财 klt5 对 688xxx 科创板按×100 转股、主板保留手；腾讯 mkline5 原样透传；无 amount 字段）",
            "live_1m_fetcher_contract": "volume_unit=lots(手, ×100=股), amount=CNY(元)；注意云端镜像 raw_eastmoney_1m 曾误标 volume_unit=share 而数值实为手、amount_u 放大 1e4 倍，加载器已按来源契约自动校验换算",
        },
        "interval_start_conversion": "声明为 shanghai_interval_start / interval_start 的 1m/5m 数据按声明频率平移至 shanghai_interval_end；不支持的时间语义或缺失频率直接拒绝",
        "completeness_validation": "按声明 1m/5m 频率校验上午回撤区间、10:30/14:30 评分时点与全网格完整性，拒绝缺失中间峰谷或重复时点",
        "loader_summary": loader_stats,
    }

    inventory = {
        "schema_version": "pressure_absorption_data_inventory_v1",
        "audited_range": {"start_date": start_date, "cutoff_date": cutoff_date, "seasonal_mmdd": ["04-01", "08-31"]},
        "power_universe_counts": {
            "securities_group_e": len(e_sec_ids), "pit_membership_group_e": len(e_im_ids), "union_e": len(union_e_ids),
            "pit_active_in_season": sum(1 for x in stocks_summary if x["pit_season_active_days"] > 0),
            "covered_minute_stocks": covered_stocks_count,
        },
        "seasonal_trading_days_count": len(season_dates),
        "local_minute_sources": {"data_minutes": local_minutes, "temp_untracked_minutes_20261117": temp_minutes, "market_local_pilot_db": pilot_db},
        "daily_companion_coverage": {
            "sw801160_daily_rows": len(sw_rows), "sw801160_actual_range": [sw_meta.get("actual_start"), sw_meta.get("actual_end")],
            "sw801160_missing_in_season_count": len(sw_missing_season), "sw801160_missing_in_season_dates": sw_missing_season,
            "pit_season_stock_days_total": pit_active_total, "pit_season_trading_stock_days_total": pit_trading_total,
            "raw_daily_present_days": raw_present_total, "raw_daily_coverage_pct": round(100.0 * raw_present_total / max(pit_active_total, 1), 2),
            "st_null_days": st_null_total, "st_null_pct": round(100.0 * st_null_total / max(pit_active_total, 1), 2),
            "limit_null_days": limit_null_total, "limit_null_pct": round(100.0 * limit_null_total / max(pit_active_total, 1), 2),
        },
        "normalization_audit": normalization_audit,
        "empirical_readiness": {
            "min_required_coverage_pct": min_coverage_pct,
            "power_stock_minute_seasonal_coverage_pct": minute_seasonal_coverage_pct,
            "power_stock_minute_complete_days": stock_min_complete_total, "power_stock_minute_expected_days": pit_trading_total,
            "sw801160_minute_seasonal_coverage_pct": sw_minute_coverage_pct, "sw801160_minute_complete_days": sw_complete_days,
            "pit_ew_eligible_coverage_pct": pit_ew_eligible_coverage_pct, "pit_ew_eligible_days": ew_eligible_days,
            "effective_sector_minute_coverage_pct": effective_sector_coverage_pct,
            "sector_sequence_mode": sector_mode, "data_sufficient_for_empirical_backtest": data_sufficient, "blocking_reason": blocking_reason,
        },
        "stocks_summary": stocks_summary,
    }

    gap_manifest = {
        "schema_version": "data_gap_manifest_v1",
        "generated_for": "季节窗口内共同抛压后的承接辨识研究",
        "blocking_status": blocking_status,
        "summary": {
            "total_gap_items": len(gap_items),
            "sector_gap_items": sum(1 for x in gap_items if x["stock_code"] == "801160"),
            "stock_minute_gap_items": sum(1 for x in gap_items if x["role"] == "pit_power_constituent"),
            "power_minute_seasonal_coverage_pct": minute_seasonal_coverage_pct,
            "sw801160_minute_seasonal_coverage_pct": sw_minute_coverage_pct,
            "pit_ew_eligible_coverage_pct": pit_ew_eligible_coverage_pct,
            "effective_sector_minute_coverage_pct": effective_sector_coverage_pct,
        },
        "gaps": gap_items,
    }
    return inventory, gap_manifest, norm_sw, norm_stocks


def audit_power_dataset(
    repo_root: pathlib.Path,
    std_root: pathlib.Path | None = None,
    start_date: str = "2010-01-01",
    cutoff_date: str = "2026-11-26",
    extra_minute_dirs: list[pathlib.Path] | None = None,
    extra_sqlite_paths: list[pathlib.Path] | None = None,
    supplied_sw_minutes: dict[str, Any] | None = None,
    supplied_stock_minutes: dict[str, dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """兼容旧两元组接口：执行动态分钟加载与覆盖盘点，返回 (inventory, data_gap_manifest)。"""
    inv, gap, _, _ = load_and_audit_power_minutes(
        repo_root, std_root=std_root, start_date=start_date, cutoff_date=cutoff_date,
        extra_minute_dirs=extra_minute_dirs, extra_sqlite_paths=extra_sqlite_paths,
        supplied_sw_minutes=supplied_sw_minutes, supplied_stock_minutes=supplied_stock_minutes,
    )
    return inv, gap
