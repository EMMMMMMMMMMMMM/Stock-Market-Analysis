# -*- coding: utf-8 -*-
"""M01 R2 参数化数据加载与逐文件指纹记录模块。"""

from collections import defaultdict
import hashlib
import json
from pathlib import Path
import re

SID_FILE_RE = re.compile(r"^(?:SSE|SZSE|BSE)_\d{6}\.json$")


def file_sha256(path: Path) -> str:
    """计算本地文件字节级 SHA-256。"""
    return hashlib.sha256(path.read_bytes()).hexdigest()


def obj_sha256(obj) -> str:
    """计算规范化 JSON 对象的 SHA-256。"""
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def _strict_stock_file_set(directory: Path, sids: set[str]) -> list[Path]:
    """按严格证券文件名筛选目标文件，避免误读报告或清单 JSON。"""
    if not directory.is_dir():
        return []
    out = []
    for p in sorted(directory.iterdir()):
        if p.is_file() and SID_FILE_RE.fullmatch(p.name) and p.stem in sids:
            out.append(p)
    return out


def load_core_tables(std_dir: Path, cutoff_date: str | None = None):
    """加载交易日历、000985 基准、PIT 发电成员与 PIT 流通股本，并支持物理截断。"""
    cal_path = std_dir / "pack_A/calendar.json"
    idx_path = std_dir / "pack_A/index_daily/000985.json"
    im_path = std_dir / "pack_B/industry_membership.json"
    cap_path = std_dir / "pack_B/capital.json"

    cal = _read_json(cal_path)
    cf = cal["fields"]
    dc = "trade_date" if "trade_date" in cf else "date"
    oc = "is_open" if "is_open" in cf else "open"
    open_days = sorted({
        r[cf.index(dc)]
        for r in cal["rows"]
        if str(r[cf.index(oc)]) in ("1", "True", "true")
        and (cutoff_date is None or r[cf.index(dc)] <= cutoff_date)
    })
    day_idx = {d: i for i, d in enumerate(open_days)}

    idx_raw = _read_json(idx_path)
    ixf = idx_raw["fields"]
    ixd = "trade_date" if "trade_date" in ixf else "date"
    idx_close = {
        r[ixf.index(ixd)]: float(r[ixf.index("close")])
        for r in idx_raw["rows"]
        if r[ixf.index("close")] is not None
        and (cutoff_date is None or r[ixf.index(ixd)] <= cutoff_date)
    }

    im = _read_json(im_path)
    imf = im["fields"]
    power_intervals = []
    for r in im["rows"]:
        if r[imf.index("group_id")] == "E" or str(r[imf.index("industry_code")]).startswith("4101"):
            ef = r[imf.index("effective_from")] or "1900-01-01"
            et = r[imf.index("effective_to")] or "2099-12-31"
            if cutoff_date is not None and ef > cutoff_date:
                continue
            sid = f"{r[imf.index('exchange')]}_{r[imf.index('code')]}"
            power_intervals.append((sid, r[imf.index("name")], ef, et))

    cap = _read_json(cap_path)
    capf = cap["fields"]
    cap_map = defaultdict(list)
    for r in cap["rows"]:
        fs = r[capf.index("float_shares")]
        if fs is None:
            continue
        ef = r[capf.index("effective_from")] or "1900-01-01"
        if cutoff_date is not None and ef > cutoff_date:
            continue
        sid = f"{r[capf.index('exchange')]}_{r[capf.index('code')]}"
        cap_map[sid].append((ef, float(fs)))
    for k in cap_map:
        cap_map[k].sort()

    core_files = [cal_path, idx_path, im_path, cap_path]
    return open_days, day_idx, idx_close, power_intervals, cap_map, core_files


def get_pit_power(power_intervals, dt: str) -> dict[str, str]:
    """返回指定日期的申万发电运营 PIT 成员。"""
    return {s: n for s, n, ef, et in power_intervals if ef <= dt <= et}


def get_float_shares(cap_map, sid: str, dt: str):
    """返回截至 dt 的最近已知流通股本。"""
    val = None
    for ef, fs in cap_map.get(sid, []):
        if ef <= dt:
            val = fs
        else:
            break
    return val


def load_stock_caches(std_dir: Path, min_dir: Path, all_sids: set[str], cutoff_date: str | None = None):
    """按严格证券文件名加载日线、涨跌停、复权因子与 5m 分钟线，并记录实际读取文件清单。"""
    daily, plim, adj, mins = {}, {}, {}, {}
    loaded_files = {"raw_daily": [], "price_limits": [], "adjustment_factors": [], "minutes_5m": []}

    for dp in _strict_stock_file_set(std_dir / "pack_A/raw_daily", all_sids):
        sid = dp.stem
        d = _read_json(dp)
        f = d["fields"]
        dc = "trade_date" if "trade_date" in f else "date"
        ac = "amount" if "amount" in f else "amount_cny"
        vc = "volume" if "volume" in f else "volume_shares"
        daily[sid] = {
            r[f.index(dc)]: (
                float(r[f.index("open")]),
                float(r[f.index("high")]),
                float(r[f.index("low")]),
                float(r[f.index("close")]),
                float(r[f.index(vc)]) if r[f.index(vc)] is not None else 0.0,
                float(r[f.index(ac)]) if r[f.index(ac)] is not None else None,
            )
            for r in d["rows"]
            if r[f.index("close")] is not None and (cutoff_date is None or r[f.index(dc)] <= cutoff_date)
        }
        loaded_files["raw_daily"].append(dp)

    for pp in _strict_stock_file_set(std_dir / "pack_B/price_limits", all_sids):
        sid = pp.stem
        d = _read_json(pp)
        f = d["fields"]
        dc = "trade_date" if "trade_date" in f else "date"
        uc = "up_limit" if "up_limit" in f else ("limit_up" if "limit_up" in f else "upper_limit")
        lc = "down_limit" if "down_limit" in f else ("limit_down" if "limit_down" in f else "lower_limit")
        plim[sid] = {
            r[f.index(dc)]: (
                float(r[f.index(uc)]) if r[f.index(uc)] is not None else None,
                float(r[f.index(lc)]) if r[f.index(lc)] is not None else None,
            )
            for r in d["rows"]
            if cutoff_date is None or r[f.index(dc)] <= cutoff_date
        }
        loaded_files["price_limits"].append(pp)

    for ap in _strict_stock_file_set(std_dir / "pack_A/adjustment_factors", all_sids):
        sid = ap.stem
        d = _read_json(ap)
        f = d["fields"]
        dc = "ex_date" if "ex_date" in f else ("trade_date" if "trade_date" in f else "date")
        fc = "adj_factor" if "adj_factor" in f else ("factor" if "factor" in f else f[-1])
        adj[sid] = sorted([
            (r[f.index(dc)], float(r[f.index(fc)]))
            for r in d["rows"]
            if r[f.index(fc)] is not None and (cutoff_date is None or r[f.index(dc)] <= cutoff_date)
        ])
        loaded_files["adjustment_factors"].append(ap)

    for mp in _strict_stock_file_set(min_dir, all_sids):
        sid = mp.stem
        d = _read_json(mp)
        f = d["fields"]
        dc = "trade_date" if "trade_date" in f else "date"
        tc = "bar_time" if "bar_time" in f else "time"
        by_d = defaultdict(list)
        for r in d["rows"]:
            dt = r[f.index(dc)]
            if cutoff_date is not None and dt > cutoff_date:
                continue
            by_d[dt].append((
                r[f.index(tc)],
                float(r[f.index("open")]),
                float(r[f.index("high")]),
                float(r[f.index("low")]),
                float(r[f.index("close")]),
                float(r[f.index("volume")]),
                float(r[f.index("amount")]),
            ))
        mins[sid] = by_d
        loaded_files["minutes_5m"].append(mp)

    return daily, plim, adj, mins, loaded_files
