"""seasonality-v2 独立扩池零样本重叠验证入口脚本（离线读取冻结快照，原子落盘带哈希清单）。"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import tempfile

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from verify_seasonality_delivery import DEFAULT_DEST, ROOT, verify
from research_seasonality_v2 import _load_benchmarks
from seasonality_v2.s0_protocol_and_adapt import read_csv_by_prefix, sha256_file, write_json
from seasonality_v2.oop_csi500_validator import evaluate_oop_chains, select_zero_overlap_oop_codes

DEFAULT_CSI500_DIR = ROOT / 'backtest/data500pit'


def _load_tr_snapshot(snapshot_path: Path) -> tuple[dict[str, dict[str, dict]], dict[str, list[dict]]]:
    """加载只读 TR 日线快照 JSON（格式：{code: [{date, open, high, low, close, volume}, ...]}）。"""
    raw = json.loads(snapshot_path.read_text(encoding='utf-8'))
    stocks = raw.get('stocks', raw)
    prices, seqs = {}, {}
    for code, rows in sorted(stocks.items()):
        by_d = {}
        for r in rows:
            d = r['date']
            op, cl = float(r['open']), float(r['close'])
            if op > 0 and cl > 0:
                by_d[d] = {
                    'date': d, 'open': op,
                    'high': float(r.get('high', cl)), 'low': float(r.get('low', cl)),
                    'close': cl, 'volume': float(r.get('volume', 0.0)),
                }
        sdates = sorted(by_d.keys())
        prices[code] = by_d
        seqs[code] = [by_d[d] for d in sdates]
    return prices, seqs


def run_oop_validation(
    input_root: Path,
    oop_snapshot: Path,
    output_dir: Path,
    csi500_dir: Path = DEFAULT_CSI500_DIR,
) -> dict:
    """原子执行中证 500 PIT 零重叠独立扩池验证并输出带 SHA256 清单的新批次目录。"""
    input_root = Path(input_root).resolve()
    oop_snapshot = Path(oop_snapshot).resolve()
    output_dir = Path(output_dir).resolve()
    csi500_dir = Path(csi500_dir).resolve()

    if output_dir.exists() or output_dir.is_relative_to(input_root) or input_root.is_relative_to(output_dir):
        raise ValueError('输出目录已存在或与输入嵌套，禁止覆盖')
    protected = ROOT / 'backtest/output_rotation_research'
    if output_dir.is_relative_to(protected) and not output_dir.relative_to(protected).parts[0].startswith('seasonality_'):
        raise ValueError('输出必须位于独立的 seasonality_ 批次目录')
    if not oop_snapshot.exists():
        raise FileNotFoundError(f'缺少独立扩池 TR 行情快照: {oop_snapshot}')

    pre_verify = verify(input_root)
    folder = input_root / 'full'

    _, cal_rows = read_csv_by_prefix(folder, '01_')
    calendar = [r['trade_date'] for r in cal_rows]
    _, meta_rows = read_csv_by_prefix(folder, '09_交易约束')
    orig_22 = {r['code'] for r in meta_rows}
    bench_300, bench_985 = _load_benchmarks(folder)
    _, holiday_rows = read_csv_by_prefix(folder, '11_节假日窗口')

    ind_rows = json.loads((csi500_dir / 'industry_map.json').read_text(encoding='utf-8'))['rows']
    mem_data = json.loads((csi500_dir / 'membership.json').read_text(encoding='utf-8'))
    mem_by_code: dict[str, list[dict]] = {}
    for row in mem_data['members']:
        mem_by_code.setdefault(row['code'], []).append(row)

    oop_codes_by_dir = select_zero_overlap_oop_codes(ind_rows, orig_22)
    tr_prices, tr_seqs = _load_tr_snapshot(oop_snapshot)
    # 仅保留快照中实际有数据的代码
    for d in list(oop_codes_by_dir.keys()):
        oop_codes_by_dir[d] = [c for c in oop_codes_by_dir[d] if c in tr_prices and len(tr_seqs[c]) >= 25]

    result = evaluate_oop_chains(
        oop_codes_by_dir, orig_22, mem_by_code, tr_prices, tr_seqs,
        calendar, bench_300, bench_985, holiday_rows,
    )

    output_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.seasonality_oop_', dir=output_dir.parent) as temp:
        staging = Path(temp) / 'run'
        staging.mkdir()

        val_sha = write_json(staging / 'oop_validation.json', result)
        manifest = {
            'pipeline_version': 'seasonality_v2_oop_csi500_20261125',
            'input_fingerprint': pre_verify['input_fingerprint'],
            'oop_snapshot_sha256': sha256_file(oop_snapshot),
            'membership_sha256': sha256_file(csi500_dir / 'membership.json'),
            'industry_map_sha256': sha256_file(csi500_dir / 'industry_map.json'),
            'isAdoptedInProduction': False,
            'liveTradingAuthorized': False,
            'artifacts': {'oop_validation.json': val_sha},
        }
        write_json(staging / 'oop_manifest.json', manifest)
        if output_dir.exists():
            raise ValueError('发布前目标输出目录已存在')
        os.rename(staging, output_dir)

    return {
        'status': 'OOP_VALIDATION_COMPLETED',
        'output': str(output_dir),
        'oop_manifest_sha256': sha256_file(output_dir / 'oop_manifest.json'),
        'oop_pool_counts': result['oop_pool_counts'],
        'chain_verdicts': [
            {'chain_id': c['chain_id'], 'obs': c['obs_count'], 'mean': c['observation_equal_weight_mean_pct'],
             'vs_ord': c['paired_spread_vs_ordinary_pp'], 'verdict': c['oop_verdict']}
            for c in result['chains']
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-root', type=Path, default=DEFAULT_DEST)
    parser.add_argument('--oop-snapshot', type=Path, required=True)
    parser.add_argument('--csi500-dir', type=Path, default=DEFAULT_CSI500_DIR)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(run_oop_validation(args.input_root, args.oop_snapshot, args.out, args.csi500_dir), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
