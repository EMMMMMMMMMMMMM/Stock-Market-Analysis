# -*- coding: utf-8 -*-
"""M01 R2 最小冻结清单与修复前基线锁定模块。"""

import json
from pathlib import Path
from typing import Any

from .loader import file_sha256, obj_sha256


def _describe_file(path: Path, root: Path) -> dict[str, Any]:
    rel = path.relative_to(root).as_posix() if path.is_relative_to(root) else path.as_posix()
    return {
        "path": rel,
        "bytes": path.stat().st_size,
        "sha256": file_sha256(path),
    }


def _extract_baseline_anomalies(orders: list[dict[str, Any]], nav: list[dict[str, Any]]) -> dict[str, Any]:
    """提取原代码产物中的资金倒流与跨窗净值漏记明细。"""
    reversals = []
    for i in range(1, len(orders)):
        prev_o, next_o = orders[i - 1], orders[i]
        if prev_o["exit_date"] == next_o["entry_date"] and prev_o["exit_time"] > next_o["entry_time"]:
            reversals.append({
                "index_prev": i - 1,
                "index_next": i,
                "date": prev_o["exit_date"],
                "prev_sid": prev_o["sid"],
                "prev_exit_time": prev_o["exit_time"],
                "prev_exit_reason": prev_o["exit_reason"],
                "next_entry_date": next_o["entry_date"],
                "next_sid": next_o["sid"],
                "next_entry_time": next_o["entry_time"],
                "next_net_pnl": next_o["net_pnl"],
                "next_net_ret_pct": next_o["net_ret_pct"],
            })
    nav_dates = {row["date"] for row in nav}
    missing_exit_nav = [
        {
            "entry_date": o["entry_date"],
            "exit_date": o["exit_date"],
            "sid": o["sid"],
            "exit_reason": o["exit_reason"],
            "net_pnl": o["net_pnl"],
            "net_ret_pct": o["net_ret_pct"],
        }
        for o in orders
        if o["exit_date"] not in nav_dates
    ]
    return {
        "orders_count": len(orders),
        "nav_count": len(nav),
        "reversal_count": len(reversals),
        "profitable_reversal_count": sum(1 for r in reversals if r["next_net_pnl"] > 0),
        "missing_exit_nav_count": len(missing_exit_nav),
        "reversals": reversals,
        "missing_exit_nav": missing_exit_nav,
    }


def build_freeze_manifest(
    root: Path,
    core_files: list[Path],
    loaded_files: dict[str, list[Path]],
    blind_dir: Path,
    orig_script: Path,
    orig_replay_dir: Path,
    orig_branch_metrics: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """构建 R2 最小冻结清单，锁定逐股输入、冻结源码与修复前基线缺陷。"""
    blind_files = [
        p for p in sorted(blind_dir.iterdir())
        if p.is_file() and p.suffix == ".json"
    ] if blind_dir.is_dir() else []

    orig_outputs = []
    for p in sorted(orig_replay_dir.rglob("*.json")):
        if "minute_stocks" in p.parts:
            continue
        orig_outputs.append(_describe_file(p, root))

    orig_orders_ab = json.loads((orig_replay_dir / "orders.json").read_text(encoding="utf-8"))
    orig_nav_ab = json.loads((orig_replay_dir / "nav.json").read_text(encoding="utf-8"))
    ab_baseline = _extract_baseline_anomalies(orig_orders_ab, orig_nav_ab)

    manifest = {
        "schema_version": "yeren_m01_r2_freeze_manifest_v1",
        "frozen_source": _describe_file(orig_script, root),
        "core_inputs": [_describe_file(p, root) for p in core_files],
        "blind_inputs": [_describe_file(p, root) for p in blind_files],
        "stock_inputs": {
            group: [_describe_file(p, root) for p in paths]
            for group, paths in loaded_files.items()
        },
        "stock_input_counts": {group: len(paths) for group, paths in loaded_files.items()},
        "original_replay_dir": orig_replay_dir.relative_to(root).as_posix()
        if orig_replay_dir.is_relative_to(root) else orig_replay_dir.as_posix(),
        "original_replay_outputs": orig_outputs,
        "baseline_defects_locked": {
            "M01_AB_from_original_orders_nav": ab_baseline,
            "by_branch_summary": orig_branch_metrics,
        },
    }
    manifest["manifest_sha256"] = obj_sha256(manifest)
    return manifest
