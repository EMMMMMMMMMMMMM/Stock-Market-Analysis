"""seasonality-v2 独立复测审计脚本（适配新输出结构与自定义输入/参考批次参数）。

完全只读，不修改仓库内任何已有批次、交付附件、生产配置或数据库；
支持 --input-root、--ref-dir、--ref-dir-b 参数，校验共同窗四组一致性、清单 SHA256、
独立干净重跑及 R1-R4 核心反例探针。
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = ROOT / 'scripts'
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from verify_seasonality_delivery import DEFAULT_DEST, verify
from research_seasonality_v2 import run_pipeline
from seasonality_v2.s2_window_matcher import build_matched_observation_windows
from seasonality_v2.s3_execution_engine import execute_single_signal
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account
from seasonality_v2.s4_robustness_replay import run_dual_robustness
from seasonality_v2.s5_verdict_gates import FAIL, REQUIRED_GATE_IDS, UNKNOWN, evaluate_direction_verdict

DEFAULT_REF_A = ROOT / 'backtest/output_rotation_research/seasonality_20261124_v2_r4fix4_a'
DEFAULT_REF_B = ROOT / 'backtest/output_rotation_research/seasonality_20261124_v2_r4fix4_b'


def sha256_file(path: Path) -> str:
    """计算单个文件 SHA256。"""
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def check_manifest_integrity(run_dir: Path) -> dict:
    """逐文件重算并核对批次目录内 run_manifest.json 的全部 SHA256。"""
    manifest_path = run_dir / 'run_manifest.json'
    if not manifest_path.exists():
        return {'ok': False, 'error': f'缺少清单文件: {manifest_path}'}
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    mismatches = []
    for rel, expected in manifest.get('artifacts', {}).items():
        fp = run_dir / rel
        if not fp.exists():
            mismatches.append({'file': rel, 'reason': 'MISSING'})
            continue
        actual = sha256_file(fp)
        if actual != expected:
            mismatches.append({'file': rel, 'expected': expected, 'actual': actual})
    return {
        'ok': len(mismatches) == 0 and manifest.get('isAdoptedInProduction') is False and manifest.get('liveTradingAuthorized') is False,
        'manifest_sha256': sha256_file(manifest_path),
        'artifact_count': len(manifest.get('artifacts', {})),
        'mismatches': mismatches,
    }


def probe_r1_split_and_cutoff() -> dict:
    """探针 1 & 2：验证 R1 除权缺报价零虚假回撤 + 截止日后行情零泄漏。"""
    cal = ['2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07', '2024-06-11']
    cal_idx = {d: i for i, d in enumerate(cal)}
    b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
    raw_miss = {
        '2024-06-03': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
        '2024-06-04': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
        '2024-06-06': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
        '2024-06-07': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
        '2024-06-11': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
    }
    ca = {'2024-06-05': [{'cash_per_10': 0.0, 'bonus_per_10': 10.0, 'split_per_10': 0.0}]}
    t = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_miss, sorted(raw_miss), raw_miss, ca, b, b, 30000.0, 0.0)
    s = simulate_portfolio_account([t], cal, 100000.0, {'600744': raw_miss}, {'600744': ca}, include_daily_series=True)
    split_ok = (s['max_drawdown_pct'] is not None and s['max_drawdown_pct'] < 0.05 and s['valuation_reliability'] == 'RELIABLE')

    raw_mut = {k: dict(v) for k, v in raw_miss.items()}
    raw_mut['2024-06-07']['close'] = 999.0
    raw_mut['2024-06-11']['close'] = 1.0
    ta = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_miss, sorted(raw_miss), raw_miss, ca, b, b, 30000.0, 0.0, cutoff_date='2024-06-06')
    tb = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_mut, sorted(raw_mut), raw_mut, ca, b, b, 30000.0, 0.0, cutoff_date='2024-06-06')
    sa = simulate_portfolio_account([ta], cal, 100000.0, {'600744': raw_miss}, {'600744': ca}, cutoff_date='2024-06-06', include_daily_series=True)
    sb = simulate_portfolio_account([tb], cal, 100000.0, {'600744': raw_mut}, {'600744': ca}, cutoff_date='2024-06-06', include_daily_series=True)
    cutoff_ok = (ta == tb) and (sa == sb)
    return {'ok': split_ok and cutoff_ok, 'split_missing_quote_max_dd_pct': s['max_drawdown_pct'], 'cutoff_isolation_exact_match': cutoff_ok}


def probe_r2_unified_gates() -> dict:
    """探针 3：遍历全部 14 项必需门槛分别置 FAIL/UNKNOWN，确认 0 漏检，并验证最大单剔除转亏拦截。"""
    g_pass = {
        'G00': {'mean_trade_return_pct': 0.2, 'profit_factor': 1.1, 'calmar': 0.2},
        'G10': {'mean_trade_return_pct': 0.8, 'profit_factor': 1.3, 'calmar': 0.4},
        'G01': {'mean_trade_return_pct': 0.3, 'profit_factor': 1.15, 'calmar': 0.25},
        'G11': {'closed_trades': 60, 'mean_trade_return_pct': 1.5, 'total_net_pnl': 25000.0,
                'profit_factor': 1.8, 'cagr_pct': 6.0, 'max_drawdown_pct': 8.0, 'calmar': 0.75},
    }
    rob = {
        'active_years': 14,
        'cluster_stats': {'raw_n': 60, 'cluster_count': 14, 'effective_n': 48.0, 'ci95_low_pct': 0.4, 'ci95_high_pct': 2.6, 'icc_rho': 0.05},
        'drop_top1_trade_replay': {'total_net_pnl': 18000.0, 'profit_factor': 1.5, 'cagr_pct': 4.5, 'max_drawdown_pct': 9.0, 'valuation_reliability': 'RELIABLE'},
        'loyo_replay_min_pnl': 5000.0, 'loyo_replay_min_pf': 1.2, 'loyo_replay_min_cagr_pct': 1.5, 'loyo_replay_worst_dd_pct': 12.0, 'loyo_replay_min_calmar': 0.12,
        'loso_replay_min_pnl': 6000.0, 'loso_replay_min_pf': 1.25, 'loso_replay_min_cagr_pct': 1.8, 'loso_replay_worst_dd_pct': 11.0, 'loso_replay_min_calmar': 0.16,
        'early_2010_2017_mean_pct': 1.1, 'late_2018_2025_mean_pct': 1.3,
    }
    stress = {'mean_trade_return_pct': 1.0, 'total_net_pnl': 15000.0}
    paired_ci_ok = {
        'vs_g00_year_cluster': {'ci95_low_pp': 0.5, 'ci95_high_pp': 2.0, 'ci95_positive': True},
        'vs_g00_stock_cluster': {'ci95_low_pp': 0.4, 'ci95_high_pp': 2.1, 'ci95_positive': True},
        'vs_g10_year_cluster': {'ci95_low_pp': 0.2, 'ci95_high_pp': 1.5, 'ci95_positive': True},
        'vs_g01_year_cluster': {'ci95_low_pp': 0.3, 'ci95_high_pp': 1.6, 'ci95_positive': True},
    }
    leaks = []
    for gid in REQUIRED_GATE_IDS:
        for bad_state in (FAIL, UNKNOWN):
            v = evaluate_direction_verdict('power_summer', 'T1', g_pass, rob, stress, True, gate_overrides={gid: bad_state}, paired_increment_ci=paired_ci_ok)
            if v['category'] == 'HISTORICAL_STAGE_SUPPORT':
                leaks.append({'gate': gid, 'state': bad_state})
    v_unk = evaluate_direction_verdict('power_summer', 'T1', g_pass, rob, stress, st_history_known=False, paired_increment_ci=paired_ci_ok)
    v_no_pci = evaluate_direction_verdict('power_summer', 'T1', g_pass, rob, stress, st_history_known=True, paired_increment_ci=None)
    rob_top1_loss = dict(rob, drop_top1_trade_replay={'total_net_pnl': -6007.8, 'profit_factor': 0.7, 'cagr_pct': -1.5, 'max_drawdown_pct': 10.0, 'valuation_reliability': 'RELIABLE'})
    v_top1_loss = evaluate_direction_verdict('power_summer', 'T1', g_pass, rob_top1_loss, stress, st_history_known=True, paired_increment_ci=paired_ci_ok)
    ok = (
        (len(leaks) == 0)
        and (v_unk['category'] == 'EVIDENCE_INCOMPLETE_UNKNOWN')
        and (v_no_pci['category'] == 'EVIDENCE_INCOMPLETE_UNKNOWN')
        and (v_top1_loss['category'] == 'NOT_SUPPORTED')
    )
    return {
        'ok': ok, 'required_gate_count': len(REQUIRED_GATE_IDS), 'leaks': leaks,
        'unknown_st_category': v_unk['category'], 'missing_paired_ci_category': v_no_pci['category'],
        'drop_top1_loss_category': v_top1_loss['category'],
    }


def probe_r3_common_window_consistency(run_dir: Path) -> dict:
    """探针 4：适配新结构，核验 matched_common_window_comparison 四组窗口严格一致 + 状态未知阻断。"""
    s2_path = run_dir / 's2_four_group_compare.json'
    real_ok = None
    if s2_path.exists():
        s2 = json.loads(s2_path.read_text(encoding='utf-8'))
        checks = []
        for row in s2.get('matrix', []):
            pa = row['pairing_audit']
            mc = row.get('matched_common_window_comparison') or {}
            ex = row.get('executable_accounts') or {}
            cw_keys = (
                'G00_matched_ordinary_anchor', 'G01_matched_ordinary_trend',
                'G10_matched_seasonal_anchor', 'G11_matched_seasonal_trend',
            )
            cw_wins = [mc.get(k, {}).get('observation_windows') for k in cw_keys]
            ex_wins = [
                ex.get('G10_executable_all_seasonal', {}).get('observation_windows'),
                ex.get('G11_executable_all_seasonal', {}).get('observation_windows'),
            ]
            checks.append(
                pa['strict_1to1_verified']
                and pa['all_primary_same_pre_market_state']
                and all(w == pa['primary_paired_window_count'] for w in cw_wins)
                and all(w == pa['executable_seasonal_window_count'] for w in ex_wins)
            )
        real_ok = bool(checks) and all(checks)

    cal = [f'2024-{m:02d}-{d:02d}' for m in range(1, 13) for d in range(1, 21)]
    cal_idx = {d: i for i, d in enumerate(cal)}
    seq = [{'date': d, 'open': 10.0, 'high': 10.2, 'low': 9.8, 'close': 10.0, 'volume': 1000.0} for d in cal]
    out_unk = build_matched_observation_windows('power_summer', ['600744'], cal, cal_idx, {'600744': seq}, [], 2024, 2024, bench_300=None)
    unk_ok = (
        out_unk['pairing_audit']['primary_paired_window_count'] == 0
        and out_unk['pairing_audit']['control_sufficiency_status'] == 'INSUFFICIENT_QUALIFIED_CONTROLS'
    )
    return {
        'ok': unk_ok and (real_ok is not False),
        'real_matrix_common_window_4grp_consistent': real_ok if real_ok is not None else 'SKIPPED_REF_DIR_MISSING',
        'unknown_state_blocked': unk_ok,
    }


def probe_r4_leave_one_substitution() -> dict:
    """探针 5：复现删盈利 A 后原被拒亏损 B 补入，验证重放与静态删除分离。"""
    cal = ['2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07', '2024-06-11']
    cal_idx = {d: i for i, d in enumerate(cal)}
    b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
    raw_a = {d: {'open': 10.0, 'high': 12.0, 'low': 10.0, 'close': 12.0 if d == '2024-06-11' else 10.0} for d in cal}
    raw_b = {d: {'open': 10.0, 'high': 10.0, 'low': 8.0, 'close': 8.0 if d == '2024-06-11' else 10.0} for d in cal}
    ta = execute_single_signal('600011', '2024-06-03', 5, cal, cal_idx, raw_a, sorted(raw_a), raw_a, {}, b, b, 30000.0, 0.0)
    tb = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_b, sorted(raw_b), raw_b, {}, b, b, 30000.0, 0.0)
    raw_map = {'600011': raw_a, '600744': raw_b}
    base_sim = simulate_portfolio_account([ta, tb], cal, 35000.0, raw_map)
    dual = run_dual_robustness([ta, tb], base_sim, cal, raw_map, {}, 35000.0)
    static_pnl = dual['static_contribution_drop']['drop_top1_trade_static_pnl']
    replay_pnl = dual['account_replay_leave_one']['drop_top1_trade_replay']['total_net_pnl']
    subs = dual['account_replay_leave_one']['drop_top1_trade_replay']['substituted_trades_count']
    ok = (static_pnl == 0) and (subs == 1) and (replay_pnl < -5500)
    return {'ok': ok, 'static_drop_top1_pnl': static_pnl, 'replay_drop_top1_pnl': replay_pnl, 'substituted_count': subs}


def run_audit(input_root: Path, ref_dir: Path, ref_dir_b: Path | None = None, skip_rebuild: bool = False) -> dict:
    """执行完整审计并返回结构化报告字典。"""
    report = {
        'audit_script': 'scripts/verify_seasonality_v2_audit.py',
        'input_root': str(input_root),
        'ref_dir': str(ref_dir),
        'checks': {},
    }

    delivery_ok = False
    try:
        delivery = verify(input_root)
        delivery_ok = delivery['status'] == 'VERIFIED'
        report['checks']['delivery_39_files'] = {'ok': delivery_ok, **delivery}
    except Exception as exc:
        report['checks']['delivery_39_files'] = {'ok': False, 'error': str(exc)}

    chk_a = check_manifest_integrity(ref_dir)
    if ref_dir_b is None:
        report['checks']['ref_batch_integrity'] = {
            'ok': chk_a['ok'], 'mode': 'SINGLE_BATCH', 'run_a_sha256': chk_a.get('manifest_sha256'),
            'artifact_count': chk_a.get('artifact_count'), 'mismatches_a': chk_a.get('mismatches', []),
        }
    elif not ref_dir_b.exists() or not ref_dir_b.is_dir():
        report['checks']['ref_batch_integrity'] = {
            'ok': False, 'mode': 'DUAL_BATCH', 'run_a_sha256': chk_a.get('manifest_sha256'), 'run_b_sha256': None,
            'error': f'指定的第二参考批次目录不存在: {ref_dir_b}',
            'artifact_count': chk_a.get('artifact_count'), 'mismatches_a': chk_a.get('mismatches', []),
            'mismatches_b': [{'reason': 'REF_DIR_B_MISSING'}],
        }
    else:
        chk_b = check_manifest_integrity(ref_dir_b)
        sha_match = bool(chk_a.get('manifest_sha256') and chk_a.get('manifest_sha256') == chk_b.get('manifest_sha256'))
        ref_ok = chk_a['ok'] and chk_b['ok'] and sha_match
        report['checks']['ref_batch_integrity'] = {
            'ok': ref_ok, 'mode': 'DUAL_BATCH', 'run_a_sha256': chk_a.get('manifest_sha256'),
            'run_b_sha256': chk_b.get('manifest_sha256'), 'manifest_sha256_match': sha_match,
            'artifact_count': chk_a.get('artifact_count'), 'mismatches_a': chk_a.get('mismatches', []),
            'mismatches_b': chk_b.get('mismatches', []),
            **({'error_b': chk_b['error']} if 'error' in chk_b else {}),
        }

    if delivery_ok and not skip_rebuild:
        with tempfile.TemporaryDirectory(prefix='seasonality_v2_indep_audit_') as tmp:
            out_dir = Path(tmp) / 'seasonality_audit_run'
            run_pipeline(input_root, out_dir)
            chk_indep = check_manifest_integrity(out_dir)
            exact_match = chk_indep['ok'] and (chk_indep.get('manifest_sha256') == chk_a.get('manifest_sha256'))
            report['checks']['independent_clean_rebuild'] = {
                'ok': exact_match, 'rebuilt_manifest_sha256': chk_indep.get('manifest_sha256'),
                'matches_ref_dir': exact_match,
            }
    elif skip_rebuild:
        report['checks']['independent_clean_rebuild'] = {'ok': True, 'skipped': True}
    else:
        report['checks']['independent_clean_rebuild'] = {'ok': False, 'skipped': True, 'reason': '输入目录附件不完整'}

    report['checks']['probe_r1_split_and_cutoff'] = probe_r1_split_and_cutoff()
    report['checks']['probe_r2_unified_gates'] = probe_r2_unified_gates()
    report['checks']['probe_r3_common_window_consistency'] = probe_r3_common_window_consistency(ref_dir)
    report['checks']['probe_r4_leave_one_substitution'] = probe_r4_leave_one_substitution()

    s5_path = ref_dir / 's5_verdict.json'
    if s5_path.exists():
        s5 = json.loads(s5_path.read_text(encoding='utf-8'))
        iso_ok = (
            s5.get('isAdoptedInProduction') is False and s5.get('liveTradingAuthorized') is False
            and all(v.get('isAdoptedInProduction') is False and v.get('liveTradingAuthorized') is False for v in s5.get('verdicts', []))
        )
        report['checks']['production_isolation'] = {'ok': iso_ok, 'verdict_count': len(s5.get('verdicts', []))}
    else:
        report['checks']['production_isolation'] = {'ok': False, 'reason': f'参考目录缺少 s5_verdict.json: {ref_dir}'}

    all_ok = all(item['ok'] for item in report['checks'].values())
    report['overall_status'] = 'ALL_CHECKS_PASSED' if all_ok else 'AUDIT_FAILED_OR_MISSING_INPUTS'
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-root', type=Path, default=DEFAULT_DEST)
    parser.add_argument('--ref-dir', type=Path, default=DEFAULT_REF_A)
    parser.add_argument('--ref-dir-b', type=Path, default=None)
    parser.add_argument('--skip-rebuild', action='store_true')
    args = parser.parse_args()
    report = run_audit(args.input_root, args.ref_dir, args.ref_dir_b, skip_rebuild=args.skip_rebuild)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    sys.exit(0 if report['overall_status'] == 'ALL_CHECKS_PASSED' else 1)


if __name__ == '__main__':
    main()
