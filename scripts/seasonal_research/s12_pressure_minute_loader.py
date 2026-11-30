"""季节窗口内共同抛压后承接辨识研究：分钟数据源读取、口径标准化与标的映射。"""

from __future__ import annotations

import json
import math
import pathlib
import sqlite3
from collections import Counter
from datetime import date as _date, datetime, timedelta, timezone
from typing import Any

from seasonal_research.s0_protocol_and_data import load_compact_table

TZ_SHANGHAI = timezone(timedelta(hours=8))

_SUPPORTED_TIMEZONES = frozenset({"asia/shanghai", "asia/shanghai (+08:00)", "+08:00", "shanghai"})
_INTERVAL_END_SEMANTICS = frozenset({"shanghai_interval_end", "interval_end"})
_INTERVAL_START_SEMANTICS = frozenset({"shanghai_interval_start", "interval_start"})
_POINT_SNAPSHOT_SEMANTICS = frozenset({"shanghai_hhmm"})
_MIN_0930 = 9 * 60 + 30
_MIN_1130 = 11 * 60 + 30
_MIN_1300 = 13 * 60
_MIN_1500 = 15 * 60
_FREQ_KEYS = ("frequency_minutes", "granularity_minutes", "interval_minutes", "bar_minutes", "granularity", "frequency", "freq")
_CONTRACT_OVERRIDE_KEYS = (*_FREQ_KEYS, "granularity_seconds", "clock_semantics", "time_semantics", "timestamp_semantics", "timezone")


def classify_capture_basis(trade_date: str, fetched_at_str: str | None) -> str:
    """按本机抓取时刻与目标交易日 15:00+08:00 比较，严格区分历史补采与盘中实时采集。"""
    if not fetched_at_str or not trade_date:
        return "unknown"
    try:
        dt = datetime.fromisoformat(str(fetched_at_str).replace("Z", "+00:00")).astimezone(TZ_SHANGHAI)
        close_dt = datetime.fromisoformat(f"{trade_date}T15:00:00+08:00")
        return "live_capture" if dt <= close_dt else "historical_recovery"
    except Exception:
        return "unknown"


def _finite_float(val: Any) -> float | None:
    """将输入转为有限浮点数，无效或非有限数值返回 None。"""
    if val is None or isinstance(val, bool):
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


_FREQ_STR_MAP = {"1": 1, "1m": 1, "1min": 1, "60s": 1, "1m_point": 1, "5": 5, "5m": 5, "5min": 5, "300s": 5}
_FREQ_SEC_MAP = {60: 1, 300: 5}


def _parse_single_frequency(val: Any, is_seconds: bool = False) -> int | None:
    """解析单个频率字段为 1 或 5 分钟；不支持或缺失时返回 None。"""
    if val is None or isinstance(val, bool):
        return None
    if is_seconds:
        if isinstance(val, float) and (not math.isfinite(val) or not val.is_integer()):
            return None
        if isinstance(val, (int, float)) or (isinstance(val, str) and val.strip().isdigit()):
            return _FREQ_SEC_MAP.get(int(val.strip() if isinstance(val, str) else val))
        return None
    if isinstance(val, (int, float)):
        return int(val) if (math.isfinite(float(val)) and float(val) in (1.0, 5.0)) else None
    return _FREQ_STR_MAP.get(val.strip().lower()) if isinstance(val, str) else None


def parse_frequency_minutes(source: dict[str, Any] | int | float | str | None) -> int | None:
    """统一提取并校验声明频率（仅允许 1 或 5 分钟，多字段冲突或缺失返回 None）。"""
    if source is None:
        return None
    if not isinstance(source, dict):
        return _parse_single_frequency(source, is_seconds=False)

    found: set[int] = set()
    for key in _FREQ_KEYS:
        if key in source and source[key] is not None and str(source[key]).strip() != "":
            parsed = _parse_single_frequency(source[key], is_seconds=False)
            if parsed is None:
                return None
            found.add(parsed)
    if "granularity_seconds" in source and source["granularity_seconds"] is not None and str(source["granularity_seconds"]).strip() != "":
        parsed_s = _parse_single_frequency(source["granularity_seconds"], is_seconds=True)
        if parsed_s is None:
            return None
        found.add(parsed_s)
    if len(found) != 1:
        return None
    return next(iter(found))


def _parse_hhmm_minutes(raw_time: Any) -> int | None:
    """解析 HH:MM 为当日总分钟数，严格拦截越界时分（如 25:99）。"""
    if not isinstance(raw_time, str):
        return None
    s = raw_time.strip()
    if len(s) != 5 or s[2] != ":" or not (s[:2].isdigit() and s[3:5].isdigit()):
        return None
    hh, mm = int(s[:2]), int(s[3:5])
    if not (0 <= hh <= 23 and 0 <= mm <= 59):
        return None
    return hh * 60 + mm


def _resolve_clock_mode(contract: dict[str, Any], freq_min: int) -> tuple[str, str, str] | None:
    """校验时钟与时区语义，返回 (模式 start/end/point, 统一目标语义, 原始语义)。"""
    tz_val = contract.get("timezone")
    if tz_val is not None and str(tz_val).strip() != "":
        if str(tz_val).strip().lower() not in _SUPPORTED_TIMEZONES:
            return None

    raw_sem = contract.get("clock_semantics") or contract.get("time_semantics") or contract.get("timestamp_semantics")
    if raw_sem is None or not isinstance(raw_sem, str) or not raw_sem.strip():
        return None
    raw_str = raw_sem.strip()
    sem_l = raw_str.lower()
    if sem_l in _INTERVAL_END_SEMANTICS:
        return "end", "shanghai_interval_end", raw_str
    if sem_l in _INTERVAL_START_SEMANTICS:
        return "start", "shanghai_interval_end", raw_str
    if sem_l in _POINT_SNAPSHOT_SEMANTICS:
        # 快照点语义仅适用于 1 分钟价格快照（242 点），5 分钟线必须明确区分开始或结束时间
        if freq_min != 1:
            return None
        return "point", "shanghai_hhmm", raw_str
    return None


def normalize_minute_bar_record(raw_bar: dict[str, Any], contract: dict[str, Any]) -> dict[str, Any] | None:
    """统一分钟记录至区间结束时间，校验时钟语义、频率、午休过滤、集合竞价与量额单位。"""
    if not isinstance(raw_bar, dict) or not isinstance(contract, dict):
        return None
    trade_date = str(raw_bar.get("trade_date") or raw_bar.get("date") or "").strip()
    try:
        _date.fromisoformat(trade_date)
    except ValueError:
        return None

    eff_contract = dict(contract)
    for k in _CONTRACT_OVERRIDE_KEYS:
        if k in raw_bar and raw_bar[k] is not None:
            eff_contract[k] = raw_bar[k]

    freq_min = parse_frequency_minutes(eff_contract)
    if freq_min is None:
        return None

    has_explicit_sem = any(
        eff_contract.get(k) is not None and str(eff_contract.get(k)).strip() != ""
        for k in ("clock_semantics", "time_semantics", "timestamp_semantics")
    )
    raw_time_val = raw_bar.get("time")
    if raw_time_val is None or str(raw_time_val).strip() == "":
        if raw_bar.get("interval_end") is not None:
            raw_time_val = raw_bar.get("interval_end")
            if not has_explicit_sem:
                eff_contract["clock_semantics"] = "shanghai_interval_end"
        elif raw_bar.get("interval_start") is not None:
            raw_time_val = raw_bar.get("interval_start")
            if not has_explicit_sem:
                eff_contract["clock_semantics"] = "shanghai_interval_start"

    raw_min = _parse_hhmm_minutes(str(raw_time_val or ""))
    if raw_min is None:
        return None

    clock_info = _resolve_clock_mode(eff_contract, freq_min)
    if clock_info is None:
        return None
    mode, target_sem, raw_sem_str = clock_info

    if mode == "start":
        # 区间开始时间须位于连续交易开市时段内，且加上频率步长后仍须为合法连续区间结束时间
        if not ((_MIN_0930 <= raw_min < _MIN_1130) or (_MIN_1300 <= raw_min < _MIN_1500)):
            return None
        end_min = raw_min + freq_min
        if not ((_MIN_0930 < end_min <= _MIN_1130) or (_MIN_1300 < end_min <= _MIN_1500)):
            return None
        if freq_min == 5 and end_min % 5 != 0:
            return None
        is_auction_point = False
    elif mode == "end":
        end_min = raw_min
        if end_min == _MIN_0930:
            is_auction_point = True
        elif (_MIN_0930 < end_min <= _MIN_1130) or (_MIN_1300 < end_min <= _MIN_1500):
            is_auction_point = False
        else:
            return None
        if freq_min == 5 and end_min % 5 != 0:
            return None
    else:
        # shanghai_hhmm：1 分钟瞬时快照点（含 09:30 开盘与 13:00 午后重启）
        end_min = raw_min
        if not ((_MIN_0930 <= end_min <= _MIN_1130) or (_MIN_1300 <= end_min <= _MIN_1500)):
            return None
        is_auction_point = end_min == _MIN_0930

    hhmm = f"{end_min // 60:02d}:{end_min % 60:02d}"
    close_px = _finite_float(raw_bar.get("close", raw_bar.get("price")))
    if close_px is None or close_px <= 0:
        return None
    open_px = _finite_float(raw_bar.get("open"))
    high_px = _finite_float(raw_bar.get("high"))
    low_px = _finite_float(raw_bar.get("low"))
    open_px = open_px if (open_px is not None and open_px > 0) else close_px
    high_px = high_px if (high_px is not None and high_px > 0) else max(open_px, close_px)
    low_px = low_px if (low_px is not None and low_px > 0) else min(open_px, close_px)

    vol_raw = _finite_float(raw_bar.get("volume", raw_bar.get("volume_shares")))
    vol_unit = "shares" if (raw_bar.get("volume") is None and raw_bar.get("volume_shares") is not None) else str(eff_contract.get("volume_unit", "unknown"))
    vol_shares = (vol_raw if vol_unit == "shares" else (vol_raw * 100.0 if vol_unit == "lots" else None)) if (vol_raw is not None and vol_raw >= 0) else None
    amt_raw = _finite_float(raw_bar.get("amount", raw_bar.get("amount_cny")))
    amt_unit = str(eff_contract.get("amount_unit", "CNY" if raw_bar.get("amount_cny") is not None else "unknown"))
    amt_cny = amt_raw if (amt_raw is not None and amt_raw >= 0 and amt_unit == "CNY") else None
    return {
        "trade_date": trade_date, "time": hhmm, "clock_semantics": target_sem, "original_clock_semantics": raw_sem_str,
        "frequency_minutes": freq_min, "is_open_auction_point": is_auction_point,
        "open": open_px, "high": high_px, "low": low_px, "close": close_px,
        "volume_shares": vol_shares, "volume_unit_original": vol_unit, "amount_cny": amt_cny,
        "adjustment": eff_contract.get("adjustment", "raw"), "capture_basis": eff_contract.get("capture_basis", "unknown"),
    }


def map_instrument_key(
    raw_id: str,
    e_code_to_sids: dict[str, list[str]],
    valid_e_sids: set[str],
) -> str | None:
    """将代码或跨源标的键映射为 SW801160 或标准电力 sid（SSE_600744 等），非目标返回 None。"""
    key = str(raw_id or "").strip()
    if not key:
        return None
    upper = key.upper()
    if upper in ("801160", "SW801160", "SW.801160", "SW_801160"):
        return "SW801160"
    if upper in valid_e_sids:
        return upper
    for pfx, std_pfx in (("SH.", "SSE_"), ("SZ.", "SZSE_"), ("BJ.", "BSE_")):
        if upper.startswith(pfx):
            cand = std_pfx + upper[len(pfx):]
            return cand if cand in valid_e_sids else None
    cands = e_code_to_sids.get(key)
    if not cands:
        return None
    if len(cands) == 1:
        return cands[0]
    for digits, ex_pfx in ((("6", "5"), "SSE_"), (("0", "3"), "SZSE_"), (("4", "8", "9"), "BSE_")):
        if key.startswith(digits):
            return next((s for s in cands if s.startswith(ex_pfx)), None)
    return None


def _infer_json_contract(obj: dict[str, Any], target_key: str, trade_date: str) -> dict[str, Any]:
    """根据 JSON 元数据推断时钟语义、声明频率、成交量/成交额单位与采集口径。"""
    src = str(obj.get("source") or obj.get("source_id") or "").strip().lower()
    freq_min = parse_frequency_minutes(obj)
    raw_sem = obj.get("clock_semantics") or obj.get("time_semantics") or obj.get("timestamp_semantics")
    is_known_end = any(k in src for k in ("eastmoney", "tencent", "live_1m", "live-1m", "klt", "mkline"))
    clock_sem = str(raw_sem).strip() if (raw_sem is not None and str(raw_sem).strip() != "") else ("shanghai_interval_end" if is_known_end else "")
    vol_unit = str(obj.get("volume_unit") or "")
    if not vol_unit:
        if ("eastmoney" in src and target_key.endswith("_688")) or ("eastmoney-klt5" in src and "_" in target_key and target_key.split("_")[1].startswith("688")):
            vol_unit = "shares"
        else:
            vol_unit = "lots" if (is_known_end or freq_min in (1, 5)) else "unknown"
    return {
        "clock_semantics": clock_sem, "timezone": obj.get("timezone"), "frequency_minutes": freq_min,
        "volume_unit": vol_unit, "amount_unit": str(obj.get("amount_unit") or "CNY"),
        "adjustment": str(obj.get("adjustment") or "raw"),
        "capture_basis": str(obj.get("capture_basis") or classify_capture_basis(trade_date, obj.get("fetchedAt"))),
    }


def _merge_day_bars(
    target_map: dict[str, dict[str, dict[str, dict[str, Any]]]],
    target_key: str,
    trade_date: str,
    raw_bars: list[dict[str, Any]],
    contract: dict[str, Any],
    overwrite: bool = False,
    rejection_counts: Counter[str] | None = None,
) -> int:
    """将单日原始分钟序列标准化并按时间键归并（检测批内重复时点），返回成功载入 bar 数。"""
    batch_map: dict[str, dict[str, Any]] = {}
    seen_in_batch: set[str] = set()
    for rb in raw_bars:
        if not isinstance(rb, dict):
            if rejection_counts is not None:
                rejection_counts["invalid_bar_record"] += 1
            continue
        norm = normalize_minute_bar_record({**rb, "trade_date": rb.get("trade_date") or trade_date}, contract)
        if norm is None:
            if rejection_counts is not None:
                rejection_counts["rejected_invalid_or_unsupported_bar"] += 1
            continue
        t = norm["time"]
        if t in seen_in_batch:
            if t in batch_map:
                batch_map[t]["duplicate_timestamp"] = True
            if rejection_counts is not None:
                rejection_counts["duplicate_timestamp_bar"] += 1
            continue
        seen_in_batch.add(t)
        batch_map[t] = norm
    if not batch_map:
        return 0
    by_day = target_map.setdefault(target_key, {})
    if overwrite or trade_date not in by_day:
        by_day[trade_date] = batch_map
        return len(batch_map)
    by_time = by_day[trade_date]
    added = sum(1 for t in batch_map if t not in by_time)
    for t, norm in batch_map.items():
        by_time.setdefault(t, norm)
    return added


def _load_json_minute_file(
    fp: pathlib.Path,
    default_code: str | None,
    e_code_to_sids: dict[str, list[str]],
    valid_e_sids: set[str],
    merged_sw: dict[str, dict[str, dict[str, dict[str, Any]]]],
    merged_stocks: dict[str, dict[str, dict[str, dict[str, Any]]]],
    rejection_counts: Counter[str] | None = None,
) -> tuple[int, int]:
    """读取单份 JSON 分钟文件（支持逐日 items 与两段式紧凑表）。"""
    obj = json.loads(fp.read_text(encoding="utf-8"))
    raw_id = str(obj.get("code") or obj.get("instrument_id") or obj.get("meta", {}).get("instrument_id") or obj.get("meta", {}).get("code") or default_code or fp.stem)
    target = map_instrument_key(raw_id, e_code_to_sids, valid_e_sids)
    if target is None:
        return 0, 0

    bucket = merged_sw if target == "SW801160" else merged_stocks
    # 1. 紧凑两段式表格式（fields + rows）
    if "fields" in obj and "rows" in obj:
        meta, fields, rows = load_compact_table(fp)
        cnt = 0
        by_date: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            row_d = dict(zip(fields, r)) if isinstance(r, list) else r
            td = str(row_d.get("trade_date") or row_d.get("date") or "")
            if td:
                by_date.setdefault(td, []).append(row_d)
        for td, day_rows in by_date.items():
            contract = _infer_json_contract(meta, target, td)
            cnt += _merge_day_bars(bucket, target, td, day_rows, contract, rejection_counts=rejection_counts)
        return 1, cnt

    # 2. 逐日 items 格式
    td = str(obj.get("date") or fp.stem)
    items = obj.get("items") or []
    if len(td) != 10 or not isinstance(items, list):
        return 0, 0
    contract = _infer_json_contract(obj, target, td)
    cnt = _merge_day_bars(bucket, target, td, items, contract, rejection_counts=rejection_counts)
    return 1, cnt


def _load_minute_dir(
    dir_path: pathlib.Path,
    e_code_to_sids: dict[str, list[str]],
    valid_e_sids: set[str],
    merged_sw: dict[str, dict[str, dict[str, dict[str, Any]]]],
    merged_stocks: dict[str, dict[str, dict[str, dict[str, Any]]]],
    rejection_counts: Counter[str] | None = None,
) -> dict[str, Any]:
    """从目录加载全部电力/板块分钟 JSON（兼容分股票子目录与平铺文件）。"""
    if not dir_path.exists():
        return {"exists": False, "path": str(dir_path), "matched_files": 0, "loaded_bars": 0}
    matched_files = 0
    loaded_bars = 0
    for cdir in sorted(p for p in dir_path.iterdir() if p.is_dir()):
        for fp in sorted(cdir.glob("*.json")):
            mf, lb = _load_json_minute_file(fp, cdir.name, e_code_to_sids, valid_e_sids, merged_sw, merged_stocks, rejection_counts=rejection_counts)
            matched_files += mf
            loaded_bars += lb
    for fp in sorted(dir_path.glob("*.json")):
        mf, lb = _load_json_minute_file(fp, None, e_code_to_sids, valid_e_sids, merged_sw, merged_stocks, rejection_counts=rejection_counts)
        matched_files += mf
        loaded_bars += lb
    return {"exists": True, "path": str(dir_path), "matched_files": matched_files, "loaded_bars": loaded_bars}


def _load_sqlite_minutes(
    db_path: pathlib.Path,
    e_code_to_sids: dict[str, list[str]],
    valid_e_sids: set[str],
    merged_sw: dict[str, dict[str, dict[str, dict[str, Any]]]],
    merged_stocks: dict[str, dict[str, dict[str, dict[str, Any]]]],
    rejection_counts: Counter[str] | None = None,
) -> dict[str, Any]:
    """只读连接 SQLite 市场库加载电力与板块分钟 K 线（md_minute_bar 优先于 md_price_point）。"""
    if not db_path.exists():
        return {"exists": False, "path": str(db_path), "loaded_bars": 0}
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    loaded = 0
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "md_instrument" not in tables:
            return {"exists": True, "path": str(db_path), "loaded_bars": 0}

        inst_rows = conn.execute("SELECT instrument_id, code FROM md_instrument").fetchall()
        id_to_target: dict[str, str] = {}
        for iid, code in inst_rows:
            t = map_instrument_key(iid, e_code_to_sids, valid_e_sids) or map_instrument_key(str(code or ""), e_code_to_sids, valid_e_sids)
            if t:
                id_to_target[iid] = t
        if not id_to_target:
            return {"exists": True, "path": str(db_path), "loaded_bars": 0}

        def _table_cols(tname: str) -> set[str]:
            return {r[1] for r in conn.execute(f"PRAGMA table_info({tname})").fetchall()}

        src_sem: dict[str, str] = {}
        src_gran: dict[str, Any] = {}
        if "md_source" in tables:
            scols = _table_cols("md_source")
            sel_g = ", granularity" if "granularity" in scols else ", NULL"
            for sid_s, sem, gran in conn.execute(f"SELECT source_id, clock_semantics{sel_g} FROM md_source").fetchall():
                src_sem[sid_s] = sem
                if gran is not None:
                    src_gran[sid_s] = gran

        placeholders = ",".join("?" for _ in id_to_target)
        iids = sorted(id_to_target.keys())
        covered_pairs: set[tuple[str, str]] = set()

        def _flush_grouped(
            grouped: dict[tuple[str, str, str], dict[int, dict[str, Any]]],
            amount_unit: str,
            overwrite_flag: bool,
        ) -> int:
            added_rows = 0
            for (target, td, src_id), ie_map in sorted(grouped.items()):
                if (target, td) in covered_pairs:
                    continue
                bars_list = [ie_map[k] for k in sorted(ie_map)]
                first_b = bars_list[0]
                contract: dict[str, Any] = {
                    "clock_semantics": src_sem.get(src_id, ""),
                    "volume_unit": first_b["_vunit"],
                    "amount_unit": amount_unit,
                    "adjustment": "raw",
                    "capture_basis": first_b["_basis"],
                }
                if first_b.get("_gs") is not None:
                    contract["granularity_seconds"] = first_b["_gs"]
                elif src_id in src_gran:
                    contract["granularity"] = src_gran[src_id]
                clean_bars = [{k: v for k, v in b.items() if not k.startswith("_")} for b in bars_list]
                bucket = merged_sw if target == "SW801160" else merged_stocks
                cnt = _merge_day_bars(bucket, target, td, clean_bars, contract, overwrite=overwrite_flag, rejection_counts=rejection_counts)
                if cnt > 0:
                    added_rows += cnt
                    covered_pairs.add((target, td))
            return added_rows

        def _sql_vunit(vunit: Any, is_cloud_quirk: bool = False) -> str:
            if is_cloud_quirk:
                return "lots"
            if vunit in ("hand", "lots"):
                return "lots"
            return "shares" if vunit in ("share", "shares") else "unknown"

        def _load_table(tname: str, is_minute_bar: bool) -> int:
            if tname not in tables:
                return 0
            gs_sel = "granularity_seconds" if "granularity_seconds" in _table_cols(tname) else "NULL"
            val_cols = "open_u, high_u, low_u, close_u, volume_raw, volume_unit, amount_u" if is_minute_bar else "price_u, volume_raw, volume_unit, availability_basis"
            q = (
                f"SELECT instrument_id, trade_date, interval_end, source_id, revision, {gs_sel}, {val_cols} "
                f"FROM {tname} WHERE instrument_id IN ({placeholders}) "
                "ORDER BY instrument_id, trade_date, source_id, interval_end, revision ASC"
            )
            grouped: dict[tuple[str, str, str], dict[int, dict[str, Any]]] = {}
            for row in conn.execute(q, iids).fetchall():
                iid, td, ie_ms, src_id, _rev, gs, *rest = row
                target = id_to_target[iid]
                if not is_minute_bar and (target, td) in covered_pairs:
                    continue
                hhmm = datetime.fromtimestamp(float(ie_ms) / 1000.0, TZ_SHANGHAI).strftime("%H:%M")
                if is_minute_bar:
                    ou, hu, lu, cu, vraw, vunit, au = rest
                    is_quirk = src_id in ("raw_eastmoney_1m", "raw_tencent_1m")
                    bar = {
                        "trade_date": td, "time": hhmm,
                        "open": float(ou) / 10000.0, "high": float(hu) / 10000.0,
                        "low": float(lu) / 10000.0, "close": float(cu) / 10000.0,
                        "volume": vraw, "amount": (float(au) / (10000.0 if is_quirk else 100.0)) if au is not None else None,
                        "_vunit": _sql_vunit(vunit, is_quirk), "_gs": gs, "_basis": "sqlite_minute_bar",
                    }
                else:
                    pu, vraw, vunit, basis = rest
                    bar = {
                        "trade_date": td, "time": hhmm, "price": float(pu) / 10000.0, "volume": vraw,
                        "_vunit": _sql_vunit(vunit), "_gs": gs, "_basis": str(basis or "sqlite_price_point"),
                    }
                grouped.setdefault((target, td, src_id), {})[int(ie_ms)] = bar
            return _flush_grouped(grouped, "CNY" if is_minute_bar else "unknown", is_minute_bar)

        loaded += _load_table("md_minute_bar", True)
        loaded += _load_table("md_price_point", False)
        return {"exists": True, "path": str(db_path), "loaded_bars": loaded}
    finally:
        conn.close()


def load_and_normalize_all_minutes(
    repo_root: pathlib.Path,
    union_e_ids: list[str],
    sec_by_id: dict[str, dict[str, Any]],
    extra_minute_dirs: list[pathlib.Path] | None = None,
    extra_sqlite_paths: list[pathlib.Path] | None = None,
    supplied_sw_minutes: dict[str, Any] | None = None,
    supplied_stock_minutes: dict[str, dict[str, Any]] | None = None,
    supplied_contract: dict[str, Any] | None = None,
) -> tuple[dict[str, list[dict[str, Any]]], dict[str, dict[str, list[dict[str, Any]]]], dict[str, Any]]:
    """统一加载并标准化本地存储、外接目录/库与内存传入的电力及 SW801160 分钟数据。"""
    valid_e_sids = set(union_e_ids)
    e_code_to_sids: dict[str, list[str]] = {}
    for sid in union_e_ids:
        code = str(sec_by_id[sid]["code"])
        e_code_to_sids.setdefault(code, []).append(sid)

    merged_sw: dict[str, dict[str, dict[str, dict[str, Any]]]] = {}
    merged_stocks: dict[str, dict[str, dict[str, dict[str, Any]]]] = {}
    rejection_counts: Counter[str] = Counter()
    stats: dict[str, Any] = {"dirs": [], "sqlites": [], "supplied_sw_days": 0, "supplied_stock_days": 0}

    dirs_to_scan = [repo_root / "data/minutes", repo_root / "backtest/temp_untracked_minutes_20261117", *(extra_minute_dirs or [])]
    for dp in dirs_to_scan:
        stats["dirs"].append(_load_minute_dir(dp, e_code_to_sids, valid_e_sids, merged_sw, merged_stocks, rejection_counts=rejection_counts))
    for dbp in [repo_root / "server/data/market_pilot/market_local_pilot.db", *(extra_sqlite_paths or [])]:
        stats["sqlites"].append(_load_sqlite_minutes(dbp, e_code_to_sids, valid_e_sids, merged_sw, merged_stocks, rejection_counts=rejection_counts))

    default_contract: dict[str, Any] = {
        "clock_semantics": "shanghai_interval_end", "volume_unit": "shares", "amount_unit": "CNY",
        "adjustment": "raw", "capture_basis": "supplied_memory", **(supplied_contract or {}),
    }

    def _merge_supplied_day(bucket: dict[str, dict[str, dict[str, dict[str, Any]]]], target: str, td: str, payload: Any) -> None:
        if isinstance(payload, dict):
            day_bars = payload.get("items") or payload.get("bars") or []
            day_contract = {**default_contract, **{k: v for k, v in payload.items() if k not in ("items", "bars") and v is not None}}
        elif isinstance(payload, list):
            day_bars, day_contract = payload, default_contract
        else:
            return
        if isinstance(day_bars, list):
            _merge_day_bars(bucket, target, str(td), day_bars, day_contract, overwrite=True, rejection_counts=rejection_counts)

    if supplied_sw_minutes:
        for td, payload in sorted(supplied_sw_minutes.items()):
            _merge_supplied_day(merged_sw, "SW801160", str(td), payload)
        stats["supplied_sw_days"] = len(merged_sw.get("SW801160", {}))
    if supplied_stock_minutes:
        for raw_key, day_map in sorted(supplied_stock_minutes.items()):
            target = map_instrument_key(raw_key, e_code_to_sids, valid_e_sids)
            if target is not None and target != "SW801160" and isinstance(day_map, dict):
                for td, payload in sorted(day_map.items()):
                    _merge_supplied_day(merged_stocks, target, str(td), payload)
        stats["supplied_stock_days"] = sum(len(dm) for dm in merged_stocks.values())

    norm_sw = {td: [tmap[t] for t in sorted(tmap)] for td, tmap in sorted(merged_sw.get("SW801160", {}).items()) if tmap}
    norm_stocks = {
        sid: {td: [tmap[t] for t in sorted(tmap)] for td, tmap in sorted(dmap.items()) if tmap}
        for sid, dmap in sorted(merged_stocks.items()) if any(dmap.values())
    }
    stats["normalized_sw_days"] = len(norm_sw)
    stats["normalized_stock_count"] = len(norm_stocks)
    stats["rejection_breakdown"] = dict(rejection_counts)
    stats["capture_basis_breakdown"] = dict(Counter(b["capture_basis"] for dm in norm_stocks.values() for bs in dm.values() for b in bs))
    return norm_sw, norm_stocks, stats
