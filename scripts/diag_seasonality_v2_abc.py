"""seasonality-v2 下一阶段 A/B/C 解释判别离线诊断入口脚本。

严格离线、复用已审计执行引擎与 S0 数据加载器，不修改生产股票池、周K体系、数据库或旧批次；
输出全新独立批次目录（含输入指纹与全部 JSON 产物的 SHA256 清单），并自动输出 A/B/C 诊断分类。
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
from seasonality_v2.s0_protocol_and_adapt import LOCAL_SW31_DIR, read_csv_by_prefix, sha256_file, write_json
from seasonality_v2.diag_subwindow_analyzer import analyze_all_subwindows
from seasonality_v2.diag_entry_and_dip_attribution import analyze_entry_and_dip_all_subwindows


def classify_subwindow_abc(sub_row: dict, entry_row: dict) -> dict:
    """分维度独立报告绝对收益、配对超额、规则拖累与集中度，严禁混用绝对收益前后段替代配对超额稳健性。"""
    h10_p = sub_row['horizons']['h10']['price_descriptive']
    h10_a = sub_row['horizons']['h10']['after_cost_executable_account']
    h10_e = entry_row['horizons']['h10']

    mean_ret = h10_p.get('mean_return_pct')
    yr_eq_ret = h10_p.get('yearly_equal_weight_mean_pct')
    spread_ord = h10_p.get('paired_spread_vs_ordinary_pp')
    ex300 = h10_p.get('excess_000300_mean_pp')
    sens_ord = h10_p['sensitivity_paired_vs_ordinary']
    sens_abs = h10_p['sensitivity_absolute']
    div_share = h10_a.get('dividend_share_of_positive_pnl_pct')

    t1_d = h10_e['T1_vs_anchor']
    t2_d = h10_e['T2_vs_anchor']
    t1_gap = t1_d['four_factor_gap_per_obs_window_pp']
    t2_gap = t2_d['four_factor_gap_per_obs_window_pp']

    # 严格按“配对超额自身”检验跨时段与留一稳健性，绝不拿绝对收益双正冒充配对超额跨时段稳定
    has_raw_clue = (mean_ret is not None and mean_ret > 0) and (spread_ord is not None and spread_ord > 0)
    ord_ci_pos = bool(sens_ord['year_cluster_ci95'].get('ci95_positive'))
    spread_both_halves_pos = bool(sens_ord.get('both_halves_positive'))
    robust_paired_clue = has_raw_clue and spread_both_halves_pos and bool(sens_ord.get('loyo_all_positive'))
    rule_drag_present = (
        t1_gap['total_net_gap_tpl_minus_anchor_pp'] < 0
        and t2_gap['total_net_gap_tpl_minus_anchor_pp'] < 0
    )

    if not has_raw_clue:
        primary = 'A_NO_STABLE_SEASONAL_EDGE'
        zh_verdict = '倾向解释 A：当前子窗口相对同状态普通窗未见正向季节优势'
    elif robust_paired_clue and ord_ci_pos and rule_drag_present:
        primary = 'B_CLUE_EXISTS_BUT_RULE_LOST_RETURN'
        zh_verdict = '倾向解释 B：配对超额跨时段/留一/簇区间全正，但当前 T1/T2 规则显著拖累收益'
    elif robust_paired_clue and rule_drag_present:
        primary = 'B_EXPLORATORY_CLUE_WITH_RULE_DRAG'
        zh_verdict = '倾向解释 B（探索级）：配对超额前后段与留一均为正且 T1/T2 规则带来拖累，但配对增量年份簇 95% CI 仍跨零'
    else:
        primary = 'C_DRIVEN_BY_BETA_CONCENTRATION_OR_PERIOD_INSTABILITY'
        zh_verdict = (
            '倾向解释 C（含规则拖累并行记录）：表面绝对或配对收益为正，但配对超额在前后时段、留一、大盘或分红维度不稳健'
            if rule_drag_present
            else '倾向解释 C：表面正收益在扣除大盘、配对超额跨时段、留一或分红后显著衰减，呈集中/时段不稳定特征'
        )

    counter_evidence = []
    if spread_ord is not None and spread_ord <= 0:
        counter_evidence.append(f'10日价格收益相对同状态普通窗差值为 {spread_ord}pp (<=0)')
    if ex300 is not None and ex300 <= 0:
        counter_evidence.append(f'10日相对沪深300超额为 {ex300}pp (<=0)')
    if not spread_both_halves_pos:
        counter_evidence.append(
            f'配对超额前后时段未双正（2010-2017={sens_ord.get("early_2010_2017_mean")}pp, 2018-2025={sens_ord.get("late_2018_2025_mean")}pp）'
        )
    if not sens_abs.get('both_halves_positive'):
        counter_evidence.append(
            f'绝对收益前后时段未双正（2010-2017={sens_abs.get("early_2010_2017_mean")}%, 2018-2025={sens_abs.get("late_2018_2025_mean")}%）'
        )
    if not ord_ci_pos:
        counter_evidence.append(
            f'普通窗配对差年份簇 95% CI 跨零（下界 {sens_ord["year_cluster_ci95"].get("ci95_low_pp")}pp）'
        )
    if div_share is not None and div_share >= 50.0:
        counter_evidence.append(f'扣费账户正收益中现金分红占比达 {div_share}%')
    if not sub_row['horizons_all_beat_ordinary']:
        counter_evidence.append('5/10/15 日相对普通窗表现跨持有期不一致')

    return {
        'direction': sub_row['direction'],
        'subwindow_label': sub_row['subwindow_label'],
        'zh_name': sub_row['zh_name'],
        'primary_explanation': primary,
        'zh_verdict': zh_verdict,
        'rule_drag_present': rule_drag_present,
        'absolute_return_profile': {
            'h10_observation_weighted_mean_pct': mean_ret,
            'h10_yearly_equal_weight_mean_pct': yr_eq_ret,
            'early_2010_2017_abs_pct': sens_abs.get('early_2010_2017_mean'),
            'late_2018_2025_abs_pct': sens_abs.get('late_2018_2025_mean'),
            'abs_both_halves_positive': bool(sens_abs.get('both_halves_positive')),
        },
        'paired_spread_profile': {
            'h10_paired_spread_vs_ordinary_pp': spread_ord,
            'h10_excess_000300_pp': ex300,
            'h10_excess_000985_pp': h10_p.get('excess_000985_mean_pp'),
            'early_2010_2017_spread_pp': sens_ord.get('early_2010_2017_mean'),
            'late_2018_2025_spread_pp': sens_ord.get('late_2018_2025_mean'),
            'spread_both_halves_positive': spread_both_halves_pos,
            'spread_loyo_all_positive': bool(sens_ord.get('loyo_all_positive')),
            'spread_loso_all_positive': bool(sens_ord.get('loso_all_positive')),
            'spread_yr_ci95_low_pp': sens_ord['year_cluster_ci95'].get('ci95_low_pp'),
            'spread_yr_ci95_positive': ord_ci_pos,
        },
        'rule_drag_profile': {
            'h10_t1_net_gap_vs_anchor_pp': t1_gap['total_net_gap_tpl_minus_anchor_pp'],
            'h10_t2_net_gap_vs_anchor_pp': t2_gap['total_net_gap_tpl_minus_anchor_pp'],
            'h10_t1_overlapping_pairs': t1_d.get('overlapping_both_filled_windows'),
            'h10_t1_non_overlapping_pairs': t1_d.get('non_overlapping_both_filled_windows'),
            'h10_t2_overlapping_pairs': t2_d.get('overlapping_both_filled_windows'),
            'h10_t2_non_overlapping_pairs': t2_d.get('non_overlapping_both_filled_windows'),
        },
        'h10_account_mean_trade_pct': h10_a.get('mean_trade_return_pct'),
        'h10_account_total_net_pnl': h10_a.get('total_net_pnl'),
        'horizons_all_beat_ordinary': sub_row['horizons_all_beat_ordinary'],
        'counter_evidence': counter_evidence,
    }


def run_diagnostic_abc(input_root: Path, output_dir: Path, sw31_dir: Path = LOCAL_SW31_DIR) -> dict:
    """原子执行 seasonality-v2 A/B/C 离线诊断全流程并输出带哈希清单的新批次目录。"""
    input_root = Path(input_root).resolve()
    output_dir = Path(output_dir).resolve()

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
    raw_prices, raw_dates_map, _ = _load_stock_prices(folder, '05_个股日线_原始')
    hfq_prices, _, hfq_seqs = _load_stock_prices(folder, '07_个股日线_后复权')
    bench_300, bench_985 = _load_benchmarks(folder)
    corp_actions_map = _load_corp_actions(folder)
    _, holiday_rows = read_csv_by_prefix(folder, '11_节假日窗口')

    subwindows_out = analyze_all_subwindows(
        calendar, raw_prices, raw_dates_map, hfq_prices, hfq_seqs,
        corp_actions_map, bench_300, bench_985, stock_meta, holiday_rows,
    )
    entry_out, dip_out = analyze_entry_and_dip_all_subwindows(
        calendar, raw_prices, raw_dates_map, hfq_prices, hfq_seqs,
        corp_actions_map, bench_300, bench_985, stock_meta, holiday_rows,
    )

    abc_rows = [
        classify_subwindow_abc(sr, er)
        for sr, er in zip(subwindows_out['subwindows'], entry_out['subwindows'])
    ]

    summary_out = {
        'protocol_version': 'seasonality_v2_diag_abc_20261125',
        'input_fingerprint': pre_verify['input_fingerprint'],
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
        'scope_limitations': [
            '仅覆盖 22 只固定代表股（历史 ST 未知，非全市场 PIT 历史成分），不代表全行业或全 A 股验证。',
            '2010-2025 全部历史与 2026 案例均已被研究接触，严禁包装为未见样本外。',
            '本轮为纯离线诊断归因，未批量搜索新均线参数、阈值或最佳日期。',
        ],
        'subwindow_abc_classifications': abc_rows,
    }

    output_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.seasonality_diag_abc_', dir=output_dir.parent) as temp:
        staging = Path(temp) / 'run'
        staging.mkdir()

        write_json(staging / 'diag_subwindows.json', subwindows_out)
        write_json(staging / 'diag_entry_attribution.json', entry_out)
        write_json(staging / 'diag_dip_repeatability.json', dip_out)
        write_json(staging / 'diag_abc_summary.json', summary_out)

        if verify(input_root) != pre_verify:
            raise ValueError('诊断运行期间输入目录发生变动，已中止发布')

        artifact_hashes = {
            str(p.relative_to(staging)): sha256_file(p)
            for p in sorted(staging.rglob('*.json'))
        }
        manifest = {
            'pipeline_version': 'seasonality_v2_diag_abc_20261125',
            'input_fingerprint': pre_verify['input_fingerprint'],
            'isAdoptedInProduction': False,
            'liveTradingAuthorized': False,
            'artifact_count': len(artifact_hashes),
            'artifacts': artifact_hashes,
        }
        write_json(staging / 'diag_manifest.json', manifest)
        if output_dir.exists():
            raise ValueError('发布前目标输出目录已存在')
        os.rename(staging, output_dir)

    return {
        'status': 'DIAGNOSTIC_ABC_COMPLETED',
        'output': str(output_dir),
        'input_fingerprint': pre_verify['input_fingerprint'],
        'diag_manifest_sha256': sha256_file(output_dir / 'diag_manifest.json'),
        'subwindow_count': len(abc_rows),
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-root', type=Path, default=DEFAULT_DEST)
    parser.add_argument('--sw31-dir', type=Path, default=LOCAL_SW31_DIR)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(run_diagnostic_abc(args.input_root, args.out, args.sw31_dir), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
