"""野人研究重整第一交付包（P0–P2）独立只读运行入口。"""
import argparse
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backtest.yeren_replay.phase2.market import load_market
from backtest.yeren_replay.phase2.run import MIN, STD
from backtest.yeren_replay.research_reset import SCHEMA_VERSION
from backtest.yeren_replay.research_reset.baseline import (
    DEFAULT_PHASE2_BATCH_A,
    DEFAULT_PHASE2_BATCH_B,
    build_baseline_receipt,
    build_question_registry,
)
from backtest.yeren_replay.research_reset.coverage import build_p1_coverage
from backtest.yeren_replay.research_reset.recognition import build_p2_recognition_audit
from backtest.yeren_replay.research_reset.schema import (
    make_envelope,
    now_shanghai_iso,
    sha256_obj,
    write_json,
    write_jsonl,
)


def run_p0_p2(
    out_dir,
    std_dir=STD,
    minute_dir=MIN,
    phase2_batch_a=DEFAULT_PHASE2_BATCH_A,
    phase2_batch_b=DEFAULT_PHASE2_BATCH_B,
    batch_id=None,
    placebo_draws=2000,
    placebo_seed=20261204,
    generated_at=None,
):
    dest = Path(out_dir).resolve()
    for inp in (Path(std_dir).resolve(), Path(minute_dir).resolve(), Path(phase2_batch_a).resolve()):
        if inp == dest or inp in dest.parents:
            raise ValueError(f'输出目录不可位于输入目录内: {dest}')
    dest.mkdir(parents=True, exist_ok=False)

    bid = batch_id or dest.name
    ts = generated_at or now_shanghai_iso()
    protocol_spec = {
        'schema_version': SCHEMA_VERSION,
        'phases': ['P0', 'P1', 'P2'],
        'm11b_dual_stop_parallel': True,
        'fixed_horizon_primary_td': 5,
        'fixed_horizon_secondary_td': [1, 3, 10],
        'e2_control_ratio': 5,
        'placebo_method': 'annual_circular_shift',
        'placebo_draws': placebo_draws,
        'placebo_seed': placebo_seed,
        'r6_gate_unchanged': True,
    }
    protocol_hash = sha256_obj(protocol_spec)
    artifacts = {}

    # P0：基线封存与问题登记
    receipt = build_baseline_receipt(
        bid, protocol_hash, std_dir, minute_dir,
        phase2_batch_a=phase2_batch_a, phase2_batch_b=phase2_batch_b, generated_at=ts,
    )
    artifacts['baseline_receipt.json'] = write_json(dest / 'baseline_receipt.json', receipt)

    registry = build_question_registry(bid, protocol_hash, receipt, generated_at=ts)
    artifacts['question_registry.json'] = write_json(dest / 'question_registry.json', registry)

    # P1：独立覆盖分母与三类关键数字拆解
    m = load_market(std_dir)
    cov_rows, cov_summary, logs, bars = build_p1_coverage(
        bid, protocol_hash, std_dir, minute_dir, Path(phase2_batch_a).resolve(), m, generated_at=ts,
    )
    row_cnt, rows_sha = write_jsonl(dest / 'coverage_rows.jsonl', cov_rows)
    artifacts['coverage_rows.jsonl'] = rows_sha
    cov_summary['source_hashes']['coverage_rows_sha256'] = rows_sha
    cov_summary['coverage_rows_written'] = row_cnt
    artifacts['coverage_summary.json'] = write_json(dest / 'coverage_summary.json', cov_summary)

    # P2：识别频率、逐波段延迟与日历安慰剂
    rec_audit = build_p2_recognition_audit(
        bid, protocol_hash, std_dir, Path(phase2_batch_a).resolve(),
        m, logs, bars, cov_rows,
        generated_at=ts, placebo_draws=placebo_draws, placebo_seed=placebo_seed,
    )
    artifacts['recognition_audit.json'] = write_json(dest / 'recognition_audit.json', rec_audit)

    # 运行登记（§十防绕圈运行台账）
    run_reg = make_envelope(
        SCHEMA_VERSION,
        bid,
        protocol_hash,
        {'artifacts_sha256': artifacts},
        {
            'question_id': 'Q2_Q4_DENOMINATOR_AND_TIMING_RESET',
            'input_delta': '无新增外部数据；只读复用 ds_20261128_v2 + s12_minutes_v1 + phase2_followup_11/12',
            'code_delta': '新增独立目录 backtest/yeren_replay/research_reset/（P0–P2），未修改冻结 phase2/m01_r2 或生产代码',
            'expected_decision': '解释 13/13、0/0、82/466 三个关键数字，决定哪些分支关闭识别主张、哪些进入 P3/P4',
            'actual_decision': rec_audit['next_stage_decisions'],
            'artifacts_sha256': artifacts,
        },
        generated_at=ts,
    )
    write_json(dest / 'run_registry.json', run_reg)
    return {'out_dir': str(dest), 'protocol_hash': protocol_hash, 'artifacts_sha256': artifacts}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--out', type=Path, required=True, help='新建输出目录（若已存在则拒绝覆盖）')
    p.add_argument('--std', type=Path, default=STD)
    p.add_argument('--minute', type=Path, default=MIN)
    p.add_argument('--phase2-batch', type=Path, default=DEFAULT_PHASE2_BATCH_A)
    p.add_argument('--phase2-batch-b', type=Path, default=DEFAULT_PHASE2_BATCH_B)
    p.add_argument('--batch-id', type=str, default=None)
    p.add_argument('--placebo-draws', type=int, default=2000)
    p.add_argument('--placebo-seed', type=int, default=20261204)
    args = p.parse_args()
    res = run_p0_p2(
        args.out,
        std_dir=args.std,
        minute_dir=args.minute,
        phase2_batch_a=args.phase2_batch,
        phase2_batch_b=args.phase2_batch_b,
        batch_id=args.batch_id,
        placebo_draws=args.placebo_draws,
        placebo_seed=args.placebo_seed,
    )
    print(f"DONE {res['out_dir']} protocol={res['protocol_hash'][:12]} files={len(res['artifacts_sha256'])}")


if __name__ == '__main__':
    main()
