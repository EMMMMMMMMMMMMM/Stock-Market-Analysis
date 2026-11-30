"""季节研究增量补数公共工具：路径、哈希、两段式紧凑 JSON、清单构建与并发/限流请求。"""

import calendar
import hashlib
import json
import pathlib
import time
from datetime import datetime, timezone, timedelta

CN_TZ = timezone(timedelta(hours=8))
REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
V1_ROOT = REPO_ROOT / "backtest/data_seasonal_activation/ds_20261127_v1"
V1_RAW = V1_ROOT / "raw_received"
V1_STD = V1_ROOT / "standardized"

V2_DATASET_ID = "ds_20261128_v2"
V2_ROOT = REPO_ROOT / "backtest/data_seasonal_activation" / V2_DATASET_ID
V2_RAW = V2_ROOT / "raw_received"
V2_STD = V2_ROOT / "standardized"

V8_PRICES = REPO_ROOT / "backtest/output_rotation_research/run_20261119_v8/prices"


def now_cn_iso():
    """返回 Asia/Shanghai ISO8601 时间戳（精确到秒）。"""
    return datetime.now(CN_TZ).isoformat(timespec="seconds")


def sha256_file(path):
    """计算磁盘文件 SHA256。"""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def read_json(path):
    """读取 UTF-8 JSON 文件。"""
    return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))


def write_json(path, obj, compact=False):
    """写入 UTF-8 JSON 文件，自动创建父目录。"""
    p = pathlib.Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    if compact:
        txt = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    else:
        txt = json.dumps(obj, ensure_ascii=False, indent=2)
    p.write_text(txt, encoding="utf-8")
    return p


def write_compact_table(path, meta, fields, rows):
    """写入严格两段式紧凑 JSON（meta + fields + rows 二维数组）；自动将字典行转为列顺序数组。"""
    f_list = list(fields)
    packed_rows = [
        [r.get(k) for k in f_list] if isinstance(r, dict) else r
        for r in rows
    ]
    clean_meta = dict(meta or {})
    clean_meta["storage_format"] = "compact_array_rows_v1"
    clean_meta["row_count"] = len(packed_rows)
    obj = {
        "meta": clean_meta,
        "fields": f_list,
        "rows": packed_rows,
    }
    return write_json(path, obj, compact=True)


def iter_table_dicts(tbl):
    """兼容数组行与对象行的表迭代生成器。"""
    fields = tbl["fields"]
    for r in tbl["rows"]:
        yield r if isinstance(r, dict) else dict(zip(fields, r))


def load_v1_table_dicts(relpath):
    """从 ds_20261127_v1/standardized 只读读取并转为字典列表。"""
    tbl = read_json(V1_STD / relpath)
    return tbl.get("meta", {}), tbl["fields"], list(iter_table_dicts(tbl))


def month_end_iso(period_label):
    """根据 YYYY-MM 计算真实公历月末 YYYY-MM-DD（正确处理大小月与闰年 2 月）。"""
    parts = str(period_label).strip().replace(".", "-").split("-")
    y, m = int(parts[0]), int(parts[1])
    last_day = calendar.monthrange(y, m)[1]
    return f"{y:04d}-{m:02d}-{last_day:02d}"


def build_pack_manifest(pack_dir, pack_id, dataset_id=V2_DATASET_ID):
    """扫描包内除 manifest.json 外的全部真实文件，计算字节数、行数与 SHA256 并写入 manifest.json。"""
    root = pathlib.Path(pack_dir)
    entries = []
    for p in sorted(root.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(root).as_posix()
        if rel == "manifest.json":
            continue
        row_cnt = None
        if rel.endswith(".json"):
            try:
                obj = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(obj, dict) and isinstance(obj.get("rows"), list):
                    row_cnt = len(obj["rows"])
            except Exception:
                row_cnt = None
        entries.append({
            "file_path": rel,
            "bytes": p.stat().st_size,
            "sha256": sha256_file(p),
            "row_count": row_cnt,
        })
    manifest = {
        "schema_version": "seasonal_pack_manifest_v2",
        "dataset_id": dataset_id,
        "pack_id": pack_id,
        "generated_at": now_cn_iso(),
        "file_count": len(entries),
        "files": entries,
    }
    write_json(root / "manifest.json", manifest, compact=False)
    return manifest


def retry_call(fn, attempts=3, base_sleep=0.8, label="call"):
    """带退避重试的网络/接口调用包装器，避免单次瞬时抖动中断长批量。"""
    last_err = None
    for i in range(1, attempts + 1):
        try:
            return fn()
        except Exception as exc:
            last_err = exc
            if i < attempts:
                time.sleep(base_sleep * i)
    raise RuntimeError(f"{label} 重试 {attempts} 次后仍失败: {last_err}")
