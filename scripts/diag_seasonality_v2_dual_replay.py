"""seasonality-v2 双状态严格配对对照与逐年路径/事前识别重放离线入口脚本。

同时输出：
1. data_inventory.json：现有数据盘点与真正缺失项（不以新增案例代替验证）；
2. dual_state_control.json：原 22 股与 61 只零重叠中证 500 PIT 池的“相同个股买前状态 + 相同大盘状态”严格对照；
3. yearly_preknown_replay.json：原 22 股固定季节观察期 2010-2025 逐年事前识别重放（完整假启动、漏判、等待与原始价扣费结果）；
4. dual_replay_manifest.json：全部产物与输入指纹 SHA256 清单。
"""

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
from research_seasonality_v2 import _load_benchmarks, _load_corp_actions, _load_stock_prices
from seasonality_v2.s0_protocol_and_adapt import read_csv_by_prefix, sha256_file, write_json
from seasonality_v2.oop_csi500_validator import select_zero_overlap_oop_codes
from verify_seasonality_v2_oop import DEFAULT_CSI500_DIR, _load_tr_snapshot
from seasonality_v2.dual_state_and_replay import (
    evaluate_dual_state_controls,
    run_yearly_preknown_after_cost_replay,
)


def run_dual_state_and_replay(
    input_root: Path,
    oop_snapshot: Path,
    output_dir: Path,
    csi500_dir: Path = DEFAULT_CSI500_DIR,
) -> dict:
    """原子执行数据盘点、双状态严格配对对照与逐年事前识别扣费重放。"""
    input_root = Path(input_root).resolve()
    oop_snapshot = Path(oop_snapshot).resolve()
    output_dir = Path(output_dir).resolve()
    csi500_dir = Path(csi500_dir).resolve()

    if output_dir.exists() or output_dir.is_relative_to(input_root) or input_root.is_relative_to(output_dir):
        raise ValueError('输出目录已存在或与输入嵌套，禁止覆盖')
    protected = ROOT / 'backtest/output_rotation_research'
    if output_dir.is_relative_to(protected) and not output_dir.relative_to(protected).parts[0].startswith('seasonality_'):
        raise ValueError('输出必须位于独立的 seasonality_ 批次目录')

    pre_verify = verify(input_root)
    folder = input_root / 'full'

    _, cal_rows = read_csv_by_prefix(folder, '01_')
    calendar = [r['trade_date'] for r in cal_rows]
    _, meta_rows = read_csv_by_prefix(folder, '09_交易约束')
    stock_meta = sorted(meta_rows, key=lambda x: x['code'])
    orig_22 = {r['code'] for r in stock_meta}
    raw_prices, raw_dates_map, _ = _load_stock_prices(folder, '05_个股日线_原始')
    hfq_prices, _, hfq_seqs = _load_stock_prices(folder, '07_个股日线_后复权')
    bench_300, bench_985 = _load_benchmarks(folder)
    corp_actions_map = _load_corp_actions(folder)
    _, holiday_rows = read_csv_by_prefix(folder, '11_节假日窗口')

    orig_codes_by_dir = {
        'power_summer': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith('电力-')]),
        'coal_heating': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith(('煤炭', '天然气'))]),
        'retail_holiday': sorted([s['code'] for s in stock_meta if s['research_industry'].startswith(('商贸零售', '旅游', '酒店'))]),
    }

    ind_rows = json.loads((csi500_dir / 'industry_map.json').read_text(encoding='utf-8'))['rows']
    mem_data = json.loads((csi500_dir / 'membership.json').read_text(encoding='utf-8'))
    mem_by_code: dict[str, list[dict]] = {}
    for row in mem_data['members']:
        mem_by_code.setdefault(row['code'], []).append(row)

    oop_target = select_zero_overlap_oop_codes(ind_rows, orig_22)
    tr_prices, tr_seqs = _load_tr_snapshot(oop_snapshot)
    missing_oop = sorted({c for cs in oop_target.values() for c in cs} - set(tr_prices.keys()))
    oop_codes_by_dir = {d: [c for c in cs if c in tr_prices and len(tr_seqs[c]) >= 25] for d, cs in oop_target.items()}

    # 1. 现有数据盘点与真实缺失项
    inventory = {
        'available_datasets': {
            'orig_22_delivery': {'stock_count': len(orig_22), 'has_raw': True, 'has_hfq': True, 'has_corp_actions': True, 'has_benchmarks': True},
            'oop_csi500_pit_tr': {'target_count': sum(len(v) for v in oop_target.values()), 'loaded_count': sum(len(v) for v in oop_codes_by_dir.values()), 'counts_by_dir': {k: len(v) for k, v in oop_codes_by_dir.items()}, 'has_tr': True, 'has_pit_membership': True},
        },
        'genuine_missing_items_only': [
            {'item': '独立扩池缺失 1 只标的 TR 日线', 'detail': missing_oop, 'impact': '零售出行独立池由 17 只变为 16 只'},
            {'item': '独立扩池 61 股缺少原始价日线与公司行动表', 'detail': 'Neon 快照当前仅拉取 TR 总回报价格层', 'impact': '独立扩池仅做价格层双状态配对，原始价扣费账户重放目前仅在原 22 股执行'},
            {'item': '原 22 股与独立 61 股均缺历史 ST 状态', 'detail': 'st_history_known=false', 'impact': '阻断实盘口径成交限制确权'},
            {'item': '中证 500 行业归属非历史 PIT', 'detail': 'industry_map.json 为东财 f127 当前行业快照', 'impact': '存在行业变更前视风险，需在结论边界注明'},
        ],
    }

    # 2. 双状态严格配对对照（原 22 股 + 独立 61 股）
    dual_orig = evaluate_dual_state_controls(
        'orig_22_hfq', orig_codes_by_dir, calendar, hfq_prices, hfq_seqs, holiday_rows, bench_300, bench_985, membership_by_code=None
    )
    dual_oop = evaluate_dual_state_controls(
        'oop_61_csi500_pit_tr', oop_codes_by_dir, calendar, tr_prices, tr_seqs, holiday_rows, bench_300, bench_985, membership_by_code=mem_by_code
    )
    dual_control_out = {
        'protocol_version': 'seasonality_v2_dual_state_control_20261126',
        'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
        'orig_22_pool': dual_orig, 'oop_61_pit_pool': dual_oop,
    }

    # 3. 固定季节观察期 2010-2025 逐年路径与事前识别扣费重放（原 22 股原始价 + 公司行动）
    replay_out = run_yearly_preknown_after_cost_replay(
        orig_codes_by_dir, calendar, raw_prices, raw_dates_map, hfq_prices, hfq_seqs,
        corp_actions_map, bench_300, bench_985, holiday_rows,
    )

    output_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.seasonality_dual_replay_', dir=output_dir.parent) as temp:
        staging = Path(temp) / 'run'
        staging.mkdir()

        write_json(staging / 'data_inventory.json', inventory)
        write_json(staging / 'dual_state_control.json', dual_control_out)
        write_json(staging / 'yearly_preknown_replay.json', replay_out)

        artifact_hashes = {
            str(p.relative_to(staging)): sha256_file(p)
            for p in sorted(staging.rglob('*.json'))
        }
        manifest = {
            'pipeline_version': 'seasonality_v2_dual_replay_20261126',
            'input_fingerprint': pre_verify['input_fingerprint'],
            'oop_snapshot_sha256': sha256_file(oop_snapshot),
            'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
            'artifacts': artifact_hashes,
        }
        write_json(staging / 'dual_replay_manifest.json', manifest)
        if output_dir.exists():
            raise ValueError('发布前目标输出目录已存在')
        os.rename(staging, output_dir)

    return {
        'status': 'DUAL_STATE_AND_REPLAY_COMPLETED',
        'output': str(output_dir),
        'manifest_sha256': sha256_file(output_dir / 'dual_replay_manifest.json'),
        'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-root', type=Path, default=DEFAULT_DEST)
    parser.add_argument('--oop-snapshot', type=Path, required=True)
    parser.add_argument('--csi500-dir', type=Path, default=DEFAULT_CSI500_DIR)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(run_dual_state_and_replay(args.input_root, args.oop_snapshot, args.out, args.csi500_dir), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
