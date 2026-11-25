"""A股个股季节与节假日轮动（seasonality-v2）完整离线研究流水线入口。

依次执行：S0 协议冻结与数据适配 -> S1 季节时间地图 -> S2/S3 四组对照与原始价执行 -> S4 稳健性 -> S5 裁定。
严格离线、原子发布到全新 seasonality_* 目录，绝不覆盖已有输出或受保护目录。
"""

import argparse
import csv
import json
import os
from pathlib import Path
import sys
import tempfile

# 确保可导入 scripts/ 下的同级模块
SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from verify_seasonality_delivery import DEFAULT_DEST, ROOT, verify
from seasonality_v2.s0_protocol_and_adapt import (
    LOCAL_SW31_DIR, read_csv_by_prefix, run_s0, sha256_file, write_json,
)
from seasonality_v2.s1_seasonality_map import run_s1
from seasonality_v2.s2_four_group_and_s4_s5 import run_s2_s3_s4_s5


def _load_stock_prices(folder: Path, prefix: str) -> tuple[dict[str, dict], dict[str, list[str]], dict[str, list[dict]]]:
    """加载交付包个股原始或后复权日线（按代码、日期排序并防重复）。"""
    _, rows = read_csv_by_prefix(folder, prefix)
    by_code = {}
    for r in rows:
        code, d = r['code'], r['date']
        series = by_code.setdefault(code, {})
        if d in series:
            raise ValueError(f'股票 {code} 日期重复: {d}')
        series[d] = {
            'date': d,
            'open': float(r['open']),
            'high': float(r['high']),
            'low': float(r['low']),
            'close': float(r['close']),
            'volume': float(r['volume']) if r.get('volume') else 0.0,
        }
    dates_map = {}
    seqs_map = {}
    for code, bars in by_code.items():
        sdates = sorted(bars.keys())
        dates_map[code] = sdates
        seqs_map[code] = [bars[d] for d in sdates]
    return by_code, dates_map, seqs_map


def _load_benchmarks(folder: Path) -> tuple[dict, dict]:
    """加载沪深 300（000300）与中证全指（000985）基准日线。"""
    _, rows = read_csv_by_prefix(folder, '02_')
    b300, b985 = {}, {}
    for r in rows:
        if r['code'] not in ('000300', '000985'):
            continue
        if not r.get('open') or not r.get('close'):
            continue
        rec = {'open': float(r['open']), 'close': float(r['close'])}
        if r['code'] == '000300':
            b300[r['date']] = rec
        elif r['code'] == '000985':
            b985[r['date']] = rec
    return b300, b985


def _load_corp_actions(folder: Path) -> dict[str, dict[str, list[dict]]]:
    """加载 22 股公司行动表（按 code -> ex_date 分组）。"""
    _, rows = read_csv_by_prefix(folder, '08_公司行动.csv')
    out = {}
    for r in rows:
        ex_d = r.get('ex_date', '').strip()
        if not ex_d:
            continue
        out.setdefault(r['code'], {}).setdefault(ex_d, []).append({
            'cash_per_10': float(r['cash_per_10']) if r.get('cash_per_10') else 0.0,
            'bonus_per_10': float(r['bonus_per_10']) if r.get('bonus_per_10') else 0.0,
            'split_per_10': float(r['split_per_10']) if r.get('split_per_10') else 0.0,
            'pay_date': (r.get('pay_date') or '').strip(),
            'action_type': r.get('action_type', ''),
        })
    return out


def run_pipeline(input_root: Path, output_dir: Path, sw31_dir: Path = LOCAL_SW31_DIR) -> dict:
    """原子执行完整 seasonality-v2 研究管线并返回摘要。"""
    input_root = Path(input_root).resolve()
    output_dir = Path(output_dir).resolve()
    sw31_dir = Path(sw31_dir).resolve()

    if output_dir.exists() or output_dir.is_relative_to(input_root) or input_root.is_relative_to(output_dir):
        raise ValueError('输出目录已存在或与输入嵌套，禁止覆盖')
    protected = ROOT / 'backtest/output_rotation_research'
    if output_dir.is_relative_to(protected) and not output_dir.relative_to(protected).parts[0].startswith('seasonality_'):
        raise ValueError('输出必须位于独立的 seasonality_ 批次目录')

    pre_verify = verify(input_root)
    folder = input_root / 'full'

    output_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.seasonality_v2_', dir=output_dir.parent) as temp:
        staging = Path(temp) / 'run'
        staging.mkdir()

        # S0
        s0_res = run_s0(input_root, staging, sw31_dir=sw31_dir)
        calendar = s0_res['calendar']
        stock_meta = s0_res['sample_manifest']['stocks']

        # 加载价格与辅助表（只读）
        raw_prices, raw_dates_map, _ = _load_stock_prices(folder, '05_个股日线_原始')
        hfq_prices, _, hfq_seqs = _load_stock_prices(folder, '07_个股日线_后复权')
        bench_300, bench_985 = _load_benchmarks(folder)
        corp_actions_map = _load_corp_actions(folder)
        _, holiday_rows = read_csv_by_prefix(folder, '11_节假日窗口')

        # S1
        run_s1(
            input_root, staging, sw31_dir, calendar,
            bench_300, bench_985, hfq_prices, stock_meta, holiday_rows,
        )

        # S2 / S3 / S4 / S5
        s25_res = run_s2_s3_s4_s5(
            staging, calendar, raw_prices, raw_dates_map,
            hfq_prices, hfq_seqs, corp_actions_map,
            bench_300, bench_985, stock_meta, holiday_rows,
        )

        # 复核输入全程未被改动
        if verify(input_root) != pre_verify:
            raise ValueError('运行过程中输入数据发生变动，已中止发布')

        # 写入全部输出文件的确定性 SHA256 清单
        artifact_hashes = {}
        for p in sorted(staging.rglob('*.json')):
            rel = str(p.relative_to(staging))
            artifact_hashes[rel] = sha256_file(p)
        manifest = {
            'pipeline_version': 'seasonality_v2_20261124',
            'input_fingerprint': pre_verify['input_fingerprint'],
            'isAdoptedInProduction': False,
            'liveTradingAuthorized': False,
            'artifact_count': len(artifact_hashes),
            'artifacts': artifact_hashes,
        }
        write_json(staging / 'run_manifest.json', manifest)

        if output_dir.exists():
            raise ValueError('发布前目标输出目录已存在')
        os.rename(staging, output_dir)

    return {
        'status': 'COMPLETED',
        'output': str(output_dir),
        'input_fingerprint': pre_verify['input_fingerprint'],
        'timeline_same_day_fixed': s0_res['timeline_fixed']['meta']['same_day_corrected_node_ids'],
        'verdict_summary': [
            {'direction': v['direction'], 'template': v['template_id'], 'category': v['category']}
            for v in s25_res['s5']['verdicts']
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-root', type=Path, default=DEFAULT_DEST)
    parser.add_argument('--sw31-dir', type=Path, default=LOCAL_SW31_DIR)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(run_pipeline(args.input_root, args.out, args.sw31_dir), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
