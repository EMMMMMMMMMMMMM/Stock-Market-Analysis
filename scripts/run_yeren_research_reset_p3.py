"""野人研究重整第二交付包（P3：M11b 选股/择时/季节/账户归因与缺失敏感性）只读运行入口。"""
import argparse
import json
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
    build_baseline_receipt,
)
from backtest.yeren_replay.research_reset.p3_account import (
    build_e4_account_attribution,
    synthesize_p3_m11b_decision,
)
from backtest.yeren_replay.research_reset.p3_selection_season import (
    HORIZONS_DEFAULT,
    SEEDS_100,
    run_e1_e3_for_branch,
)
from backtest.yeren_replay.research_reset.p3_statistics import bh_fdr
from backtest.yeren_replay.research_reset.p3_timing import run_e2_fixed_basket_timing
from backtest.yeren_replay.research_reset.schema import (
    make_envelope,
    now_shanghai_iso,
    sha256_file,
    sha256_obj,
    write_json,
    write_jsonl,
)

DEFAULT_P0_P2_V4_BATCH = ROOT / 'backtest/output_yeren_replay/research_reset_p0_p2_v4_1'


def run_p3(
    out_dir,
    std_dir=STD,
    minute_dir=MIN,
    phase2_batch_a=DEFAULT_PHASE2_BATCH_A,
    p0_p2_batch=DEFAULT_P0_P2_V4_BATCH,
    batch_id=None,
    generated_at=None,
):
    dest = Path(out_dir).resolve()
    p2_dir = Path(phase2_batch_a).resolve()
    v4_dir = Path(p0_p2_batch).resolve()
    for inp in (Path(std_dir).resolve(), Path(minute_dir).resolve(), p2_dir, v4_dir):
        if inp == dest or inp in dest.parents:
            raise ValueError(f'输出目录不可位于输入目录内: {dest}')
    if not (v4_dir / 'baseline_receipt.json').is_file():
        raise FileNotFoundError(f'缺少前置 P0–P2 v4 基线回执: {v4_dir / "baseline_receipt.json"}')
    dest.mkdir(parents=True, exist_ok=False)

    bid = batch_id or dest.name
    ts = generated_at or now_shanghai_iso()
    protocol_spec = {
        'schema_version': SCHEMA_VERSION,
        'phase': 'P3_M11B_DECOMPOSITION',
        'm11b_dual_stop_parallel': True,
        'primary_horizon_td': 5,
        'secondary_horizons_td': [1, 3, 10],
        'e1_seeds_count': len(SEEDS_100),
        'e2_control_ratio': 5,
        'e2_matching_vars': ['prior_20d_ind_ret', 'prior_20d_bench_ret', 'prior_20d_ind_vol'],
        'e2_strata': ['year', 'in_season'],
        'e3_seasons': {'E': '4-8', 'C': '7-12'},
        'r6_gate_unchanged': True,
    }
    protocol_hash = sha256_obj(protocol_spec)

    # 锁定并复核输入指纹与冻结源码（不跳过基线保护）
    live_receipt = build_baseline_receipt(
        bid, protocol_hash, std_dir, minute_dir,
        phase2_batch_a=p2_dir, phase2_batch_b=None, generated_at=ts,
    )
    v4_receipt_sha = sha256_file(v4_dir / 'baseline_receipt.json')
    legacy_family = json.loads((p2_dir / 'family.json').read_bytes())

    m = load_market(std_dir)

    # 1) E1 & E3：电力/煤炭 × 盘中/收盘次开，共同评价时点总权益 + 82/466 偏差拆解
    e1_e3_results = {}
    all_comp_rows = []
    for grp in ('E', 'C'):
        for smode in ('intraday', 'close_next'):
            leg_doc = json.loads((p2_dir / f'{grp}_{smode}_season.json').read_bytes())
            leg_keys = {(p['date'], p['sid']) for p in leg_doc['events']['pairs']}
            res_br, rows_br = run_e1_e3_for_branch(
                m, grp, smode, horizons=HORIZONS_DEFAULT, seeds=SEEDS_100,
                costs=(1, 2), legacy_complete_keys=leg_keys,
            )
            e1_e3_results[f'{grp}_{smode}'] = res_br
            all_comp_rows.extend(rows_br)

    # 2) E2：固定 PIT 行业等权篮子 1:5 匹配择时
    e2_results = {}
    for grp in ('E', 'C'):
        res_e2, rows_e2 = run_e2_fixed_basket_timing(m, std_dir, grp, horizons=HORIZONS_DEFAULT, max_controls=5)
        e2_results[grp] = res_e2
        all_comp_rows.extend(rows_e2)

    # 3) E4：完整单账户路径归因与集中度/成本/年份剔除压力测试
    e4_results = build_e4_account_attribution(p2_dir, m)

    # 4) P3 新探索检验族：主族严格采用 0 未知权重完整对，另附双侧空仓零收益敏感性族（均明确标注来自已阅历史区间）
    p3_pvals_strict = {}
    p3_pvals_cash_zero = {}
    for grp in ('E', 'C'):
        for smode in ('intraday', 'close_next'):
            b5 = e1_e3_results[f'{grp}_{smode}']['5d_cost1x']
            p3_pvals_strict[f'{grp}_{smode}_E1_strict_annual_5d'] = b5['e1_strict_complete_annual']['p_conservative']
            p3_pvals_strict[f'{grp}_{smode}_E1_strict_season_5d'] = b5['e1_strict_complete_season']['p_conservative']
            p3_pvals_strict[f'{grp}_{smode}_E3_strict_interaction_5d'] = b5['e3_season_interaction_strict_complete']['year_p']

            p3_pvals_cash_zero[f'{grp}_{smode}_E1_cash_zero_annual_5d'] = b5['e1_cash_zero_both_sides_annual']['p_conservative']
            p3_pvals_cash_zero[f'{grp}_{smode}_E1_cash_zero_season_5d'] = b5['e1_cash_zero_both_sides_season']['p_conservative']
            p3_pvals_cash_zero[f'{grp}_{smode}_E3_cash_zero_interaction_5d'] = b5['e3_season_interaction_cash_zero_both']['year_p']

        e2_5 = e2_results[grp]['5d']
        p3_pvals_strict[f'{grp}_E2_strict_annual_5d'] = e2_5['e2_strict_fixed_basket_annual']['year_cluster']['p']
        p3_pvals_strict[f'{grp}_E2_strict_season_5d'] = e2_5['e2_strict_fixed_basket_season']['year_cluster']['p']
        p3_pvals_cash_zero[f'{grp}_E2_cash_zero_annual_5d'] = e2_5['e2_cash_zero_fixed_weight_annual']['year_cluster']['p']
        p3_pvals_cash_zero[f'{grp}_E2_cash_zero_season_5d'] = e2_5['e2_cash_zero_fixed_weight_season']['year_cluster']['p']

    p3_bh_q = bh_fdr(p3_pvals_strict)
    p3_bh_q_cash_zero = bh_fdr(p3_pvals_cash_zero)

    m11b_decisions = synthesize_p3_m11b_decision(e1_e3_results, e2_results, e4_results, p3_bh_q)

    artifacts = {}
    row_cnt, comp_sha = write_jsonl(dest / 'comparison_rows.jsonl', all_comp_rows)
    artifacts['comparison_rows.jsonl'] = comp_sha

    src_hashes = {
        'v4_baseline_receipt_sha256': v4_receipt_sha,
        'phase2_inputs_digest': live_receipt['source_hashes']['phase2_inputs_digest'],
        'frozen_scripts_sha256': live_receipt['source_hashes']['frozen_scripts_sha256'],
        'comparison_rows_sha256': comp_sha,
    }

    stats_doc = make_envelope(
        SCHEMA_VERSION, bid, protocol_hash, src_hashes,
        {
            'viewed_history_disclosure': '全部 P3 检验基于已反复查看的 2020–2026 历史区间，属探索性分解诊断，不得声称为独立样本外（OOS）。',
            'legacy_14_branch_family_preserved': legacy_family,
            'p3_exploratory_family_strict_complete': {
                'family_size': len(p3_pvals_strict),
                'raw_p_values': p3_pvals_strict,
                'bh_fdr_q_values': p3_bh_q,
                'min_bh_q': min((v for v in p3_bh_q.values() if v is not None), default=None),
            },
            'p3_sensitivity_family_cash_zero_both_sides': {
                'family_size': len(p3_pvals_cash_zero),
                'raw_p_values': p3_pvals_cash_zero,
                'bh_fdr_q_values': p3_bh_q_cash_zero,
                'min_bh_q': min((v for v in p3_bh_q_cash_zero.values() if v is not None), default=None),
            },
            'e1_e3_selection_and_season': e1_e3_results,
            'e2_fixed_basket_timing': e2_results,
            'comparison_rows_written': row_cnt,
        },
        generated_at=ts,
    )
    artifacts['statistics.json'] = write_json(dest / 'statistics.json', stats_doc)

    acct_doc = make_envelope(
        SCHEMA_VERSION, bid, protocol_hash, src_hashes,
        {
            'e4_account_attribution': e4_results,
            'm11b_p3_decisions': m11b_decisions,
            'other_branches_status': {
                'M01_B': 'CLOSED_TIMING_ADVANTAGE_CLAIM (P2 已关闭)',
                'M01_A': 'PENDING_P4_BLIND_AND_DATA_FEASIBILITY (待 P4 双人盲标与补数可行性)',
                'M04': 'OBSERVATION_ONLY',
                'M07a_M07b': 'STOPPED_PROXY_NEGATIVE',
            },
        },
        generated_at=ts,
    )
    artifacts['account_attribution.json'] = write_json(dest / 'account_attribution.json', acct_doc)

    run_reg = make_envelope(
        SCHEMA_VERSION, bid, protocol_hash, {'artifacts_sha256': artifacts},
        {
            'question_id': 'Q1_Q3_Q4_Q5_M11B_P3_DECOMPOSITION',
            'input_delta': '无新增外部数据；只读复用锁定 v4 基线（ds_20261128_v2 + phase2_followup_11）',
            'code_delta': '新增 P3 分解模块（p3_statistics/p3_selection_season/p3_timing/p3_account）与独立入口',
            'expected_decision': '查清 M11b 收益优势是否真实（E1 选股、E2 择时、E3 季节交互、E4 账户与 82/466 偏差）并给出明确去留结论',
            'actual_decision': m11b_decisions,
            'artifacts_sha256': artifacts,
        },
        generated_at=ts,
    )
    write_json(dest / 'run_registry.json', run_reg)
    return {'out_dir': str(dest), 'protocol_hash': protocol_hash, 'artifacts_sha256': artifacts, 'decisions': m11b_decisions}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--std', type=Path, default=STD)
    p.add_argument('--minute', type=Path, default=MIN)
    p.add_argument('--phase2-batch', type=Path, default=DEFAULT_PHASE2_BATCH_A)
    p.add_argument('--p0-p2-batch', type=Path, default=DEFAULT_P0_P2_V4_BATCH)
    p.add_argument('--batch-id', type=str, default=None)
    args = p.parse_args()
    res = run_p3(
        args.out, std_dir=args.std, minute_dir=args.minute,
        phase2_batch_a=args.phase2_batch, p0_p2_batch=args.p0_p2_batch, batch_id=args.batch_id,
    )
    print(f"DONE {res['out_dir']} protocol={res['protocol_hash'][:12]} files={len(res['artifacts_sha256'])}")


if __name__ == '__main__':
    main()
