/** seasonality-v2 下一阶段 A/B/C 离线诊断模块（子窗口拆分、四因子收益差拆解、先跌后涨重复性与边界防护）定向回归。 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const roots = [];
const scriptsDir = path.resolve('scripts');

function runPy(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seasonality-v2-abc-'));
  roots.push(root);
  return execFileSync(
    'python3',
    ['-c', `import sys, json\nsys.path.insert(0, sys.argv[1])\n${source}`, scriptsDir, root],
    {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', DATA_DIR: root, QUANT_DB_PATH: path.join(root, 'unused.db') },
    },
  ).trim();
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('子窗口拆分、价格与扣费账户分离及稳健性敏感性', () => {
  it('电力 5/6/7 月独立拆分且价格层与扣费账户严格分列，完整输出跨持有期与簇区间', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.diag_subwindow_analyzer import analyze_all_subwindows

cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'{y}-{m:02d}-{d:02d}' for y in range(2020, 2024) for m in range(1, 13) for d in range(1, 21)
]
# 构造 7 月上涨、6 月下跌、普通月持平的合成行情，检验子窗口拆分能清晰区分 M07 与 M06
raw_p, hfq_p, hfq_s, raw_d = {}, {}, {}, {}
for code in ('600011', '600744'):
    bars, seq = {}, []
    for d in cal:
        m = int(d[5:7])
        day = int(d[8:10])
        if m == 7:
            px = 10.0 + day * 0.12
        elif m == 6:
            px = 10.0 - day * 0.02
        else:
            px = 10.0
        b = {'date': d, 'open': px, 'high': px * 1.01, 'low': px * 0.99, 'close': px, 'volume': 1000.0}
        bars[d] = b
        seq.append(b)
    raw_p[code], hfq_p[code], hfq_s[code], raw_d[code] = bars, bars, seq, list(cal)

bench = {d: {'open': 3000.0 + i * 0.5, 'close': 3000.0 + i * 0.5} for i, d in enumerate(cal)}
meta = [
    {'code': '600011', 'research_industry': '电力-火电'},
    {'code': '600744', 'research_industry': '电力-火电'},
]
out = analyze_all_subwindows(cal, raw_p, raw_d, hfq_p, hfq_s, {}, bench, bench, meta, [], horizons=(5, 10, 15))
by_lbl = {r['subwindow_label']: r for r in out['subwindows']}
m07_p = by_lbl['M07']['horizons']['h10']['price_descriptive']
m07_a = by_lbl['M07']['horizons']['h10']['after_cost_executable_account']
m06_p = by_lbl['M06']['horizons']['h10']['price_descriptive']
print(json.dumps({
    'sub_count': out['subwindow_count'],
    'm07_price_mean': m07_p['mean_return_pct'],
    'm07_spread_ord': m07_p['paired_spread_vs_ordinary_pp'],
    'm07_acc_role': m07_a['role'],
    'm07_price_role': m07_p['role'],
    'm07_acc_pnl': m07_a['total_net_pnl'],
    'm06_price_mean': m06_p['mean_return_pct'],
    'm07_all_beat': by_lbl['M07']['horizons_all_beat_ordinary'],
    'm06_all_beat': by_lbl['M06']['horizons_all_beat_ordinary'],
}))
`));
    expect(res.sub_count).toBe(10);
    expect(res.m07_price_mean).toBeGreaterThan(5.0);
    expect(res.m07_spread_ord).toBeGreaterThan(5.0);
    expect(res.m06_price_mean).toBeLessThan(0.0);
    expect(res.m07_all_beat).toBe(true);
    expect(res.m06_all_beat).toBe(false);
    expect(res.m07_acc_role).toContain('AFTER_COST');
    expect(res.m07_price_role).toContain('PRICE_LEVEL');
    expect(res.m07_acc_pnl).toBeGreaterThan(0);
  });
});

describe('四因子收益差拆解（含共同固定退出日归因对照）与恒等式校验', () => {
  it('四项因子之和严格等于总净收益差（残差为 0），且共同固定退出日明确标非可执行策略', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.diag_entry_and_dip_attribution import decompose_four_factor_gap

cal = [f'2024-07-{d:02d}' for d in range(1, 21)] + [f'2024-08-{d:02d}' for d in range(1, 16)]
cal_idx = {d: i for i, d in enumerate(cal)}
b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
# 构造先涨后跌行情：07-02 买(锚点)涨到 07-11 高点，07-05 晚买(模板)买贵且退出推迟到 07-16 回落
raw1 = {}
for i, d in enumerate(cal):
    px = 10.0 + i * 0.5 if i <= 10 else 15.0 - (i - 10) * 0.6
    raw1[d] = {'open': px, 'high': px, 'low': px, 'close': px}
raw2 = {d: {'open': 10.0 + i * 0.2, 'high': 10.0 + i * 0.2, 'low': 10.0 + i * 0.2, 'close': 10.0 + i * 0.2} for i, d in enumerate(cal)}

wins = [
    {'window_id': 'W1', 'code': '600011', 'anchor_signal_date': '2024-07-01', 'obs_signal_dates': cal[:10]},
    {'window_id': 'W2', 'code': '600744', 'anchor_signal_date': '2024-07-01', 'obs_signal_dates': cal[:10]},
]
# 锚点两窗都买，模板仅 W1 在 07-04 延迟触发，W2 未触发持币
ta1 = execute_single_signal('600011', '2024-07-01', 10, cal, cal_idx, raw1, sorted(raw1), raw1, {}, b, b, 30000.0, 10.0); ta1['window_id'] = 'W1'
ta2 = execute_single_signal('600744', '2024-07-01', 10, cal, cal_idx, raw2, sorted(raw2), raw2, {}, b, b, 30000.0, 10.0); ta2['window_id'] = 'W2'
tt1 = execute_single_signal('600011', '2024-07-04', 10, cal, cal_idx, raw1, sorted(raw1), raw1, {}, b, b, 30000.0, 10.0); tt1['window_id'] = 'W1'

raw_map = {'600011': raw1, '600744': raw2}
sim_a = simulate_portfolio_account([ta1, ta2], cal, 300000.0, raw_map)
sim_t = simulate_portfolio_account([tt1], cal, 300000.0, raw_map)

dec = decompose_four_factor_gap(wins, sim_a, sim_t, [wins[1]], raw_map, {}, cal_idx)
ff = dec['four_factor_gap_per_obs_window_pp']
print(json.dumps({
    'recon_err': abs(ff['reconciliation_error_pp']),
    'trigger_rate': dec['trigger_rate_pct'],
    'avg_wait': dec['avg_wait_trading_days'],
    'attr_only': dec['common_fixed_exit_diagnostic_control']['isAttributionOnly'],
    'exec_strat': dec['common_fixed_exit_diagnostic_control']['executableStrategy'],
    'entry_eff': ff['factor1_entry_timing_price_pp'],
    'exit_eff': ff['factor2_exit_date_shift_pp'],
    'sel_eff': ff['factor3_selection_missed_opp_pp'],
}))
`));
    expect(res.recon_err).toBeLessThan(0.0001);
    expect(res.trigger_rate).toBe(50);
    expect(res.avg_wait).toBe(3);
    expect(res.attr_only).toBe(true);
    expect(res.exec_strat).toBe(false);
    // W1 晚买错过涨幅(entry<0)且退出推迟遇到回落(exit<0)，W2 错过上涨(sel<0)
    expect(res.entry_eff).toBeLessThan(0);
    expect(res.exit_eff).toBeLessThan(0);
    expect(res.sel_eff).toBeLessThan(0);
  });
});

describe('先跌后涨重复性诊断：事后标签隔离、单案例集中度识别与事前分桶零前视', () => {
  it('事后最低点严格标非买入信号，能识别单案例集中反弹，且事前分桶不受入场后行情影响', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.diag_entry_and_dip_attribution import analyze_dip_then_rebound_repeatability

cal = [f'2024-06-{d:02d}' for d in range(1, 16)] + [f'2024-07-{d:02d}' for d in range(1, 21)]
cal_idx = {d: i for i, d in enumerate(cal)}

# W1（大暴跌后暴涨：集中贡献几乎全部反弹），W2/W3（几乎平盘）
raw_1 = {}
for i, d in enumerate(cal):
    if d < '2024-07-01':
        px = 10.0 - (i - 10) * 0.2 if i >= 10 else 10.0  # 信号日前5日下跌 <= -3%
    elif d <= '2024-07-05':
        px = 9.0 - (int(d[8:10]) - 1) * 0.4
    else:
        px = 7.4 + (int(d[8:10]) - 5) * 0.5
    raw_1[d] = {'open': px, 'high': px, 'low': px, 'close': px}
raw_flat = {d: {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0} for d in cal}

wins = [
    {'window_id': 'W1', 'code': '600744', 'year': 2024, 'anchor_signal_date': '2024-06-15', 'obs_signal_dates': cal[14:28]},
    {'window_id': 'W2', 'code': '600011', 'year': 2024, 'anchor_signal_date': '2024-06-15', 'obs_signal_dates': cal[14:28]},
    {'window_id': 'W3', 'code': '600027', 'year': 2024, 'anchor_signal_date': '2024-06-15', 'obs_signal_dates': cal[14:28]},
]
out = analyze_dip_then_rebound_repeatability(wins, cal, cal_idx, {'600744': raw_1, '600011': raw_flat, '600027': raw_flat})
ep = out['ex_post_diagnostic_labels']
pk = out['pre_known_dip_state_forward_test']
print(json.dumps({
    'is_ex_post': ep['isExPostDiagnosticLabelOnly'],
    'not_buy': ep['notBuySignal'],
    'top1_share': ep['top1_case_share_of_total_rebound_pct'],
    'deep_dip_obs': pk['buckets']['DEEP_DIP_5D_LE_MINUS3']['h10']['obs_count'],
    'mild_dip_obs': pk['buckets']['MILD_DIP_5D_MINUS3_TO_0']['h10']['obs_count'],
}))
`));
    expect(res.is_ex_post).toBe(true);
    expect(res.not_buy).toBe(true);
    // 全部反弹几乎由单一案例贡献，Top1 占比 100%
    expect(res.top1_share).toBe(100);
    expect(res.deep_dip_obs).toBe(1);
    expect(res.mild_dip_obs).toBe(2);
  });
});

describe('A/B/C 客观分类规则与入口异常/边界防护', () => {
  it('准确区分 A/B/C 三类解释（绝对收益双正但配对超额早负晚正严禁判 B），且入口脚本拒绝覆盖与缺输入', () => {
    const res = JSON.parse(runPy(`
from pathlib import Path
from diag_seasonality_v2_abc import classify_subwindow_abc, run_diagnostic_abc

def make_pair(mean_ret, spread_ord, ex300, abs_both, spread_both, loyo_pos, ci_pos, div_share, t1_gap, t2_gap):
    sr = {
        'direction': 'power_summer', 'subwindow_label': 'M07', 'zh_name': '电力-7月',
        'horizons_all_beat_ordinary': spread_ord > 0,
        'horizons': {'h10': {
            'price_descriptive': {
                'mean_return_pct': mean_ret, 'yearly_equal_weight_mean_pct': mean_ret,
                'paired_spread_vs_ordinary_pp': spread_ord,
                'excess_000300_mean_pp': ex300, 'excess_000985_mean_pp': ex300,
                'sensitivity_absolute': {'both_halves_positive': abs_both, 'early_2010_2017_mean': 1.0, 'late_2018_2025_mean': 1.0 if abs_both else -0.5},
                'sensitivity_paired_vs_ordinary': {
                    'both_halves_positive': spread_both,
                    'early_2010_2017_mean': 0.8 if spread_both else -0.97,
                    'late_2018_2025_mean': 1.5 if spread_both else 5.42,
                    'loyo_all_positive': loyo_pos, 'loso_all_positive': loyo_pos,
                    'year_cluster_ci95': {'ci95_low_pp': 0.5 if ci_pos else -0.2, 'ci95_positive': ci_pos},
                },
            },
            'after_cost_executable_account': {
                'mean_trade_return_pct': mean_ret, 'total_net_pnl': 5000.0, 'dividend_share_of_positive_pnl_pct': div_share,
            },
        }},
    }
    er = {'horizons': {'h10': {
        'T1_vs_anchor': {'overlapping_both_filled_windows': 40, 'non_overlapping_both_filled_windows': 2,
                         'four_factor_gap_per_obs_window_pp': {'total_net_gap_tpl_minus_anchor_pp': t1_gap}},
        'T2_vs_anchor': {'overlapping_both_filled_windows': 30, 'non_overlapping_both_filled_windows': 5,
                         'four_factor_gap_per_obs_window_pp': {'total_net_gap_tpl_minus_anchor_pp': t2_gap}},
    }}}
    return classify_subwindow_abc(sr, er)

c_a = make_pair(-0.5, -0.8, -0.6, False, False, False, False, 0.0, -0.2, -0.1)
c_b = make_pair(2.5, 1.8, 1.5, True, True, True, True, 10.0, -1.2, -0.9)
# 反例：绝对收益双正、LOYO 为正、规则拖累为真，但配对超额早段 -0.97pp、晚段 +5.42pp -> 严禁判 B
c_mixed_period = make_pair(2.5, 1.76, 2.1, True, False, True, False, 3.4, -1.38, -1.88)

root = Path(sys.argv[2])
existing = root / 'already_exists'
existing.mkdir()
err_exist = err_missing = False
try:
    run_diagnostic_abc(root / 'empty_in', existing)
except ValueError:
    err_exist = True
try:
    run_diagnostic_abc(root / 'empty_in', root / 'new_out')
except Exception:
    err_missing = True

print(json.dumps({
    'cat_a': c_a['primary_explanation'],
    'cat_b': c_b['primary_explanation'],
    'cat_mixed': c_mixed_period['primary_explanation'],
    'mixed_rule_drag': c_mixed_period['rule_drag_present'],
    'mixed_spread_both': c_mixed_period['paired_spread_profile']['spread_both_halves_positive'],
    'err_exist': err_exist,
    'err_missing': err_missing,
}))
`));
    expect(res.cat_a).toBe('A_NO_STABLE_SEASONAL_EDGE');
    expect(res.cat_b).toBe('B_CLUE_EXISTS_BUT_RULE_LOST_RETURN');
    expect(res.cat_mixed).toBe('C_DRIVEN_BY_BETA_CONCENTRATION_OR_PERIOD_INSTABILITY');
    expect(res.mixed_rule_drag).toBe(true);
    expect(res.mixed_spread_both).toBe(false);
    expect(res.err_exist).toBe(true);
    expect(res.err_missing).toBe(true);
  });

  it('终审补丁 P1-1：不重叠双边成交严禁填零伪造入场/退出归因，边界同日合法计入重叠区间', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.diag_entry_and_dip_attribution import decompose_four_factor_gap

cal = [f'2024-07-{d:02d}' for d in range(1, 26)]
cal_idx = {d: i for i, d in enumerate(cal)}
b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
# 构造两段互不重叠、各涨 10% 的行情：锚点 07-02 买(10)->07-06 卖(11)；模板 07-10 买(10)->07-14 卖(11)
raw_non_ov = {}
for i, d in enumerate(cal):
    if d == '2024-07-06' or d == '2024-07-14':
        px = 11.0
    else:
        px = 10.0
    raw_non_ov[d] = {'open': 10.0, 'high': px, 'low': 10.0, 'close': px}

# 1. 完全不重叠反例（5日持有：锚点 07-02~07-06，模板 07-10~07-14）
w1 = [{'window_id': 'W1', 'code': '600744', 'anchor_signal_date': '2024-07-01', 'obs_signal_dates': cal[:15]}]
ta = execute_single_signal('600744', '2024-07-01', 5, cal, cal_idx, raw_non_ov, sorted(raw_non_ov), raw_non_ov, {}, b, b, 30000.0, 0.0); ta['window_id'] = 'W1'
tt_no = execute_single_signal('600744', '2024-07-09', 5, cal, cal_idx, raw_non_ov, sorted(raw_non_ov), raw_non_ov, {}, b, b, 30000.0, 0.0); tt_no['window_id'] = 'W1'
sa = simulate_portfolio_account([ta], cal, 300000.0, {'600744': raw_non_ov})
st_no = simulate_portfolio_account([tt_no], cal, 300000.0, {'600744': raw_non_ov})
dec_no = decompose_four_factor_gap(w1, sa, st_no, [], {'600744': raw_non_ov}, {}, cal_idx)

# 2. 边界同日场景（模板入场日 == 锚点实际退出日 07-06）
tt_same = execute_single_signal('600744', '2024-07-05', 5, cal, cal_idx, raw_non_ov, sorted(raw_non_ov), raw_non_ov, {}, b, b, 30000.0, 0.0); tt_same['window_id'] = 'W1'
st_same = simulate_portfolio_account([tt_same], cal, 300000.0, {'600744': raw_non_ov})
dec_same = decompose_four_factor_gap(w1, sa, st_same, [], {'600744': raw_non_ov}, {}, cal_idx)

ff_no = dec_no['four_factor_gap_per_obs_window_pp']
print(json.dumps({
    'no_ov_cnt': dec_no['overlapping_both_filled_windows'],
    'no_nonov_cnt': dec_no['non_overlapping_both_filled_windows'],
    'no_entry': ff_no['factor1_entry_timing_price_pp'],
    'no_exit': ff_no['factor2_exit_date_shift_pp'],
    'no_nonov_gap': ff_no['non_overlapping_undecomposed_gap_pp'],
    'same_ov_cnt': dec_same['overlapping_both_filled_windows'],
    'same_nonov_cnt': dec_same['non_overlapping_both_filled_windows'],
}))
`));
    expect(res.no_ov_cnt).toBe(0);
    expect(res.no_nonov_cnt).toBe(1);
    expect(res.no_entry).toBe(0);
    expect(res.no_exit).toBe(0);
    expect(res.no_nonov_gap).toBe(0);
    expect(res.same_ov_cnt).toBe(1);
    expect(res.same_nonov_cnt).toBe(0);
  });

  it('终审补丁 P2-3：先跌后涨保留真实交易日索引，首日缺/中间缺/连续缺均标不完整并补齐前10日分桶', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.diag_entry_and_dip_attribution import analyze_dip_then_rebound_repeatability

cal = [f'2024-06-{d:02d}' for d in range(1, 16)] + [f'2024-07-{d:02d}' for d in range(1, 10)]
cal_idx = {d: i for i, d in enumerate(cal)}
# 构造明确先跌后涨路径：前10日深跌(-10%)；窗内第1日开盘10，第2日跌至9(-10%)，第3日涨至10.5(+16.7%)
base_bars = {}
for i, d in enumerate(cal):
    if d <= '2024-06-05': px = 11.0
    elif d <= '2024-06-15': px = 9.9
    elif d == '2024-07-01': px = 10.0
    elif d == '2024-07-02': px = 9.0
    else: px = 10.5
    base_bars[d] = {'open': px, 'high': px, 'low': px, 'close': px}

win = [{'window_id': 'W1', 'code': '600744', 'year': 2024, 'anchor_signal_date': '2024-06-15', 'obs_signal_dates': cal[14:21]}]

# 1. 完整路径
r_full = analyze_dip_then_rebound_repeatability(win, cal, cal_idx, {'600744': base_bars})
# 2. 首日缺失（删 2024-07-01）
b_miss1 = {k: v for k, v in base_bars.items() if k != '2024-07-01'}
r_miss1 = analyze_dip_then_rebound_repeatability(win, cal, cal_idx, {'600744': b_miss1})
# 3. 中间缺失（删 2024-07-03）
b_miss_mid = {k: v for k, v in base_bars.items() if k != '2024-07-03'}
r_miss_mid = analyze_dip_then_rebound_repeatability(win, cal, cal_idx, {'600744': b_miss_mid})
# 4. 连续缺失（删 2024-07-02 与 07-03）
b_miss_con = {k: v for k, v in base_bars.items() if k not in ('2024-07-02', '2024-07-03')}
r_miss_con = analyze_dip_then_rebound_repeatability(win, cal, cal_idx, {'600744': b_miss_con})

print(json.dumps({
    'full_complete': r_full['ex_post_diagnostic_labels']['complete_path_window_count'],
    'full_trough_day': r_full['ex_post_diagnostic_labels']['median_trough_day_offset'],
    'full_rate': r_full['ex_post_diagnostic_labels']['dip_ge3_and_rebound_ge5_rate_pct'],
    'miss1_complete': r_miss1['ex_post_diagnostic_labels']['complete_path_window_count'],
    'miss1_first_cnt': r_miss1['ex_post_diagnostic_labels']['first_day_missing_count'],
    'miss1_status': r_miss1['ex_post_diagnostic_labels']['data_completeness_status'],
    'mid_interior_cnt': r_miss_mid['ex_post_diagnostic_labels']['interior_missing_count'],
    'con_cnt': r_miss_con['ex_post_diagnostic_labels']['consecutive_missing_count'],
    'pre10_deep_obs': r_full['pre_known_dip_state_forward_test']['buckets_pre10d']['DEEP_DIP_10D_LE_MINUS5']['h5']['obs_count'],
}))
`));
    expect(res.full_complete).toBe(1);
    expect(res.full_trough_day).toBe(2);
    expect(res.full_rate).toBe(100);
    expect(res.miss1_complete).toBe(0);
    expect(res.miss1_first_cnt).toBe(1);
    expect(res.miss1_status).toBe('PARTIAL_MISSING_QUOTES_EXCLUDED');
    expect(res.mid_interior_cnt).toBe(1);
    expect(res.con_cnt).toBe(1);
    expect(res.pre10_deep_obs).toBe(1);
  });
});
