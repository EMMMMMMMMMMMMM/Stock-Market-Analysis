"""安全接收、清单核对与两段式紧凑 JSON 标准化工具。"""

import hashlib
import json
import os
import pathlib
from datetime import datetime, timezone, timedelta

CN_TZ = timezone(timedelta(hours=8))
CONVERTER_VERSION = "seasonal_intake_standardizer_v1.0"


def sha256_file(path):
    """计算文件真实 SHA256 十六进制摘要。"""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def sha256_canonical_json(obj):
    """计算规范化 JSON 对象的确定性业务哈希。"""
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def build_receipt(archive_specs, dataset_id, received_at=None):
    """生成原始压缩包接收回执（全部由接收端独立计算字节数与 SHA256）。"""
    ts = received_at or datetime.now(CN_TZ).isoformat(timespec="seconds")
    items = []
    for spec in archive_specs:
        src_path = pathlib.Path(spec["source_path"])
        copied_path = pathlib.Path(spec["copied_path"])
        src_bytes = src_path.stat().st_size
        src_hash = sha256_file(src_path)
        copied_bytes = copied_path.stat().st_size
        copied_hash = sha256_file(copied_path)
        items.append({
            "pack_id": spec["pack_id"],
            "file_name": src_path.name,
            "source_origin": str(src_path),
            "preserved_copy": spec["preserved_relpath"],
            "extracted_dir": spec["extracted_relpath"],
            "bytes": src_bytes,
            "sha256": src_hash,
            "copy_integrity_match": (src_bytes == copied_bytes and src_hash == copied_hash),
            "hash_computed_by": "receiver",
            "source_preserved_untouched": True,
        })
    return {
        "schema_version": "data_intake_receipt_v1",
        "dataset_id": dataset_id,
        "received_at": ts,
        "timezone": "Asia/Shanghai",
        "scripts_executed_from_archives": False,
        "archives": items,
    }


def verify_pack_manifest(pack_dir, pack_id):
    """逐文件核对包内真实文件与 manifest.json 的字节数、SHA256 与行数。"""
    pack_root = pathlib.Path(pack_dir)
    manifest_path = pack_root / "manifest.json"
    result = {
        "pack_id": pack_id,
        "manifest_exists": manifest_path.exists(),
        "manifest_receiver_sha256": sha256_file(manifest_path) if manifest_path.exists() else None,
        "manifest_bytes": manifest_path.stat().st_size if manifest_path.exists() else 0,
        "declared_file_count": 0,
        "actual_file_count_excl_manifest": 0,
        "missing_from_disk": [],
        "unlisted_on_disk": [],
        "bytes_mismatches": [],
        "sha256_mismatches": [],
        "null_sha256_backfilled": 0,
        "row_count_mismatches": [],
        "verified_files_count": 0,
        "status": "PASS",
    }
    if not manifest_path.exists():
        result["status"] = "FAIL"
        return result

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    declared_entries = manifest.get("files", [])
    result["declared_file_count"] = len(declared_entries)

    actual_files = {}
    for p in sorted(pack_root.rglob("*")):
        if p.is_file():
            rel = p.relative_to(pack_root).as_posix()
            if rel == "manifest.json":
                continue
            actual_files[rel] = p
    result["actual_file_count_excl_manifest"] = len(actual_files)

    declared_map = {}
    for entry in declared_entries:
        rel = entry.get("file_path")
        declared_map[rel] = entry
        if rel not in actual_files:
            result["missing_from_disk"].append(rel)
            continue
        p = actual_files[rel]
        real_bytes = p.stat().st_size
        real_sha = sha256_file(p)
        decl_bytes = entry.get("bytes")
        decl_sha = entry.get("sha256")
        if decl_bytes is not None and real_bytes != decl_bytes:
            result["bytes_mismatches"].append({
                "file_path": rel,
                "declared_bytes": decl_bytes,
                "actual_bytes": real_bytes,
            })
        if decl_sha is None:
            result["null_sha256_backfilled"] += 1
        elif decl_sha != real_sha:
            result["sha256_mismatches"].append({
                "file_path": rel,
                "declared_sha256": decl_sha,
                "actual_sha256": real_sha,
            })
        decl_rows = entry.get("row_count")
        if decl_rows is not None and rel.endswith(".json"):
            try:
                obj = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(obj, dict) and isinstance(obj.get("rows"), list):
                    actual_rows = len(obj["rows"])
                    if actual_rows != decl_rows:
                        result["row_count_mismatches"].append({
                            "file_path": rel,
                            "declared_rows": decl_rows,
                            "actual_rows": actual_rows,
                        })
            except Exception as exc:
                result["row_count_mismatches"].append({
                    "file_path": rel,
                    "declared_rows": decl_rows,
                    "error": str(exc),
                })
        result["verified_files_count"] += 1

    for rel in sorted(actual_files.keys()):
        if rel not in declared_map:
            result["unlisted_on_disk"].append(rel)

    has_issue = any([
        result["missing_from_disk"],
        result["unlisted_on_disk"],
        result["bytes_mismatches"],
        result["sha256_mismatches"],
        result["row_count_mismatches"],
    ])
    if has_issue:
        result["status"] = "FAIL"
    return result


def convert_table_to_compact(table_obj, source_relpath, raw_sha256):
    """将 meta+fields+rows（支持对象行或数组行）转换为严格两段式紧凑 JSON，禁止静默吞行。"""
    if not isinstance(table_obj, dict):
        raise ValueError("输入表顶层必须为 JSON 对象")
    if "fields" not in table_obj or "rows" not in table_obj:
        raise ValueError("输入表缺少 fields 或 rows 键")
    fields = table_obj["fields"]
    rows = table_obj["rows"]
    if not isinstance(fields, list) or not all(isinstance(f, str) for f in fields):
        raise ValueError("fields 必须为字符串数组")
    if not isinstance(rows, list):
        raise ValueError("rows 必须为数组")

    compact_rows = []
    extra_keys_seen = set()
    field_set = set(fields)
    for idx, row in enumerate(rows):
        if isinstance(row, dict):
            unknown = set(row.keys()) - field_set
            if unknown:
                extra_keys_seen.update(unknown)
            compact_rows.append([row.get(f, None) for f in fields])
        elif isinstance(row, list):
            if len(row) != len(fields):
                raise ValueError(f"第 {idx} 行列宽 {len(row)} 与 fields 长度 {len(fields)} 不一致")
            compact_rows.append(list(row))
        else:
            raise ValueError(f"第 {idx} 行类型非法: {type(row).__name__}")

    if len(compact_rows) != len(rows):
        raise RuntimeError("转换后行数不一致，禁止静默吞行")

    orig_meta = dict(table_obj.get("meta") or {})
    orig_meta["storage_format"] = "compact_array_rows_v1"
    orig_meta["row_count"] = len(compact_rows)
    orig_meta["intake_provenance"] = {
        "source_relpath": source_relpath,
        "source_sha256": raw_sha256,
        "converter_version": CONVERTER_VERSION,
        "extra_keys_dropped": sorted(extra_keys_seen),
    }
    return {
        "meta": orig_meta,
        "fields": list(fields),
        "rows": compact_rows,
    }


def standardize_all_packs(raw_root, std_root):
    """将 A/B/C 三包全部 normalized JSON 转换为两段式紧凑 JSON 并返回输入清单条目与业务哈希。"""
    raw_base = pathlib.Path(raw_root)
    std_base = pathlib.Path(std_root)
    std_base.mkdir(parents=True, exist_ok=True)

    manifest_entries = []
    auxiliary_entries = []
    conversion_errors = []
    total_raw_bytes = 0
    total_std_bytes = 0

    for pack_id in ["pack_A", "pack_B", "pack_C"]:
        norm_dir = raw_base / pack_id / "normalized"
        if not norm_dir.exists():
            continue
        for src_file in sorted(norm_dir.rglob("*.json")):
            rel_inside_raw = src_file.relative_to(raw_base).as_posix()
            rel_inside_std = f"{pack_id}/{src_file.relative_to(norm_dir).as_posix()}"
            dst_file = std_base / rel_inside_std
            dst_file.parent.mkdir(parents=True, exist_ok=True)

            raw_bytes = src_file.stat().st_size
            raw_sha = sha256_file(src_file)
            total_raw_bytes += raw_bytes

            try:
                obj = json.loads(src_file.read_text(encoding="utf-8"))
                # 非 meta+fields+rows 的辅助日志/清单 JSON 原样压缩拷贝并登记来源哈希
                if not (isinstance(obj, dict) and "fields" in obj and "rows" in obj):
                    serialized = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
                    dst_file.write_text(serialized, encoding="utf-8")
                    std_bytes = dst_file.stat().st_size
                    std_sha = sha256_file(dst_file)
                    total_std_bytes += std_bytes
                    auxiliary_entries.append({
                        "pack_id": pack_id,
                        "relpath": rel_inside_std,
                        "source_relpath": rel_inside_raw,
                        "source_sha256": raw_sha,
                        "standardized_sha256": std_sha,
                        "source_bytes": raw_bytes,
                        "standardized_bytes": std_bytes,
                        "kind": "auxiliary_metadata_json",
                    })
                    continue
                compact = convert_table_to_compact(obj, rel_inside_raw, raw_sha)
                serialized = json.dumps(compact, ensure_ascii=False, separators=(",", ":"))
                dst_file.write_text(serialized, encoding="utf-8")
                std_bytes = dst_file.stat().st_size
                std_sha = sha256_file(dst_file)
                total_std_bytes += std_bytes
                manifest_entries.append({
                    "pack_id": pack_id,
                    "table_relpath": rel_inside_std,
                    "source_relpath": rel_inside_raw,
                    "source_sha256": raw_sha,
                    "source_bytes": raw_bytes,
                    "standardized_sha256": std_sha,
                    "standardized_bytes": std_bytes,
                    "row_count": len(compact["rows"]),
                    "field_count": len(compact["fields"]),
                    "dataset": compact["meta"].get("dataset"),
                    "source_id": compact["meta"].get("source_id"),
                    "extra_keys_dropped": compact["meta"]["intake_provenance"]["extra_keys_dropped"],
                })
            except Exception as exc:
                conversion_errors.append({
                    "source_relpath": rel_inside_raw,
                    "error": str(exc),
                })

    business_hash = sha256_canonical_json({
        "tables": [
            (e["table_relpath"], e["standardized_sha256"], e["row_count"])
            for e in manifest_entries
        ],
        "auxiliary": [
            (e["relpath"], e["standardized_sha256"])
            for e in auxiliary_entries
        ],
    })
    return {
        "converter_version": CONVERTER_VERSION,
        "standardized_files_count": len(manifest_entries),
        "auxiliary_files_count": len(auxiliary_entries),
        "conversion_errors": conversion_errors,
        "total_raw_bytes": total_raw_bytes,
        "total_standardized_bytes": total_std_bytes,
        "compression_ratio": round(total_std_bytes / total_raw_bytes, 4) if total_raw_bytes else None,
        "business_hash": business_hash,
        "entries": manifest_entries,
        "auxiliary_entries": auxiliary_entries,
    }
