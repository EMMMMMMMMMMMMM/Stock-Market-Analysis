/** seasonality-v2 复查 6 项深度修复（P1-1/P1-2/P2-3/P2-4/P2-5/P2-6）专项定向回归；离线无数据库/网络副作用。 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const roots = [];
const scriptsDir = path.resolve('scripts');

function runPy(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seasonality-v2-deep-'));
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

describe('P1-1 消除未来月份样本选择前视', () => {
  it('只修改 7 月末及之后的基准价格，6 月可执行季节窗入场决策必须 100% 不变', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s2_window_matcher import build_matched_observation_windows
cal = [f'2023-12-{d:02d}' for d in range(1, 21)] + [f'2024-{m:02d}-{d:02d}' for m in range(1, 13) for d in range(1, 21)]
cal_idx = {d: i for i, d in enumerate(cal)}
seq = [{'date': d, 'open': 10.0, 'high': 10.2, 'low': 9.8, 'close': 10.0, 'volume': 1000.0} for d in cal]

bench_a = {d: {'open': 3000.0 + i * 2.0, 'close': 3000.0 + i * 2.0} for i, d in enumerate(cal)}
bench_b = {k: dict(v) for k, v in bench_a.items()}
# 仅修改 2024-07-15 之后的基准价格（大跌改变下半年市场状态）
for i, d in enumerate(cal):
    if d >= '2024-07-15':
        bench_b[d] = {'open': 1500.0, 'close': 1500.0}

out_a = build_matched_observation_windows('power_summer', ['600744'], cal, cal_idx, {'600744': seq}, [], 2024, 2024, bench_300=bench_a)
out_b = build_matched_observation_windows('power_summer', ['600744'], cal, cal_idx, {'600744': seq}, [], 2024, 2024, bench_300=bench_b)
m06_a = [w for w in out_a['all_eligible_seasonal_windows'] if w['label'] == 'M06']
m06_b = [w for w in out_b['all_eligible_seasonal_windows'] if w['label'] == 'M06']
print(json.dumps({'same_exec_all': out_a['all_eligible_seasonal_windows'] == out_b['all_eligible_seasonal_windows'], 'm06_a_len': len(m06_a), 'm06_b_len': len(m06_b)}))
`));
    expect(res.same_exec_all).toBe(true);
    expect(res.m06_a_len).toBe(1);
    expect(res.m06_b_len).toBe(1);
  });
});

describe('P1-2 最大盈利单剔除重放与留一风险质量门槛', () => {
  it('最大盈利单剔除重放转亏(-6007.8元)、风险恶化(DD>=25%)或缺失均不得返回 HISTORICAL_STAGE_SUPPORT', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s5_verdict_gates import evaluate_direction_verdict
g_ok = {
    'G00': {'mean_trade_return_pct': 0.2, 'profit_factor': 1.1, 'calmar': 0.2},
    'G10': {'mean_trade_return_pct': 0.8, 'profit_factor': 1.3, 'calmar': 0.4},
    'G01': {'mean_trade_return_pct': 0.3, 'profit_factor': 1.15, 'calmar': 0.25},
    'G11': {'closed_trades': 60, 'mean_trade_return_pct': 1.5, 'total_net_pnl': 25000.0, 'profit_factor': 1.8,
            'cagr_pct': 6.0, 'max_drawdown_pct': 8.0, 'calmar': 0.75, 'valuation_reliability': 'RELIABLE'},
}
rob_base = {
    'active_years': 14,
    'cluster_stats': {'raw_n': 60, 'cluster_count': 14, 'effective_n': 45.0, 'ci95_low_pct': 0.3, 'ci95_high_pct': 2.5, 'icc_rho': 0.08},
    'drop_top1_trade_replay': {'total_net_pnl': 18000.0, 'profit_factor': 1.5, 'cagr_pct': 4.5, 'max_drawdown_pct': 9.0, 'valuation_reliability': 'RELIABLE'},
    'loyo_replay_min_pnl': 5000.0, 'loyo_replay_min_pf': 1.2, 'loyo_replay_min_cagr_pct': 1.5, 'loyo_replay_worst_dd_pct': 12.0, 'loyo_replay_min_calmar': 0.12,
    'loso_replay_min_pnl': 6000.0, 'loso_replay_min_pf': 1.25, 'loso_replay_min_cagr_pct': 1.8, 'loso_replay_worst_dd_pct': 11.0, 'loso_replay_min_calmar': 0.16,
    'early_2010_2017_mean_pct': 1.2, 'late_2018_2025_mean_pct': 1.7,
}
stress_ok = {'mean_trade_return_pct': 1.1, 'total_net_pnl': 18000.0}
pci_ok = {
    'vs_g00_year_cluster': {'ci95_low_pp': 0.5, 'ci95_high_pp': 2.0, 'ci95_positive': True},
    'vs_g00_stock_cluster': {'ci95_low_pp': 0.4, 'ci95_high_pp': 2.1, 'ci95_positive': True},
    'vs_g10_year_cluster': {'ci95_low_pp': 0.2, 'ci95_high_pp': 1.5, 'ci95_positive': True},
    'vs_g01_year_cluster': {'ci95_low_pp': 0.3, 'ci95_high_pp': 1.6, 'ci95_positive': True},
}

v_pass = evaluate_direction_verdict('power_summer', 'T1', g_ok, rob_base, stress_ok, st_history_known=True, paired_increment_ci=pci_ok)
rob_loss = dict(rob_base, drop_top1_trade_replay={'total_net_pnl': -6007.8, 'profit_factor': 0.7, 'cagr_pct': -1.5, 'max_drawdown_pct': 10.0, 'valuation_reliability': 'RELIABLE'})
v_loss = evaluate_direction_verdict('power_summer', 'T1', g_ok, rob_loss, stress_ok, st_history_known=True, paired_increment_ci=pci_ok)
rob_dd = dict(rob_base, loyo_replay_worst_dd_pct=28.5)
v_dd = evaluate_direction_verdict('power_summer', 'T1', g_ok, rob_dd, stress_ok, st_history_known=True, paired_increment_ci=pci_ok)
rob_miss = dict(rob_base, drop_top1_trade_replay=None)
v_miss = evaluate_direction_verdict('power_summer', 'T1', g_ok, rob_miss, stress_ok, st_history_known=True, paired_increment_ci=pci_ok)

print(json.dumps({'pass': v_pass['category'], 'loss': v_loss['category'], 'dd': v_dd['category'], 'miss': v_miss['category']}))
`));
    expect(res.pass).toBe('HISTORICAL_STAGE_SUPPORT');
    expect(res.loss).toBe('NOT_SUPPORTED');
    expect(res.dd).toBe('NOT_SUPPORTED');
    expect(res.miss).toBe('EVIDENCE_INCOMPLETE_UNKNOWN');
  });
});

describe('P2-3 & P2-4 共享除权参考价、单笔与账户账本一致、防误判跌停', () => {
  it('截止日 10送10 当天缺报价：单笔账本与账户账本市值与浮盈逐分一致（30000元 / -7.8元）', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import execute_single_signal
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

cal = ['2024-06-03', '2024-06-04', '2024-06-05']
cal_idx = {d: i for i, d in enumerate(cal)}
b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
raw = {
    '2024-06-03': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-04': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
}
ca = {'2024-06-05': [{'cash_per_10': 0.0, 'bonus_per_10': 10.0, 'split_per_10': 0.0}]}
t = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw, sorted(raw), raw, ca, b, b, 30000.0, 0.0, cutoff_date='2024-06-05')
s = simulate_portfolio_account([t], cal, 100000.0, {'600744': raw}, {'600744': ca}, cutoff_date='2024-06-05')
print(json.dumps({
    't_mv': t['market_value'], 's_mv': s['final_holdings_market_value'],
    't_pnl': round(t['unrealized_pnl'], 2), 's_pnl': s['total_net_pnl'],
    't_px': t['mtm_price'],
}))
`));
    expect(res.t_mv).toBe(30000);
    expect(res.s_mv).toBe(30000);
    expect(res.t_pnl).toBe(-7.8);
    expect(res.s_pnl).toBe(-7.8);
    expect(res.t_px).toBe(5);
  });

  it('缺报价期间发生 10送10 后复牌 5 元按期正常退出（不误判跌停）；复牌 4.50 元真实跌停准确延迟', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import execute_single_signal

cal = ['2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07', '2024-06-11', '2024-06-12']
cal_idx = {d: i for i, d in enumerate(cal)}
b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
# 06-04 买入10元，第5日为 06-11；06-07 发生 10送10 且当日缺报价，06-11 正常复牌 5.0 元
ca = {'2024-06-07': [{'cash_per_10': 0.0, 'bonus_per_10': 10.0, 'split_per_10': 0.0}]}
raw_ok = {
    '2024-06-03': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-04': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-05': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-06': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-11': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
    '2024-06-12': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
}
raw_real_dn = {k: dict(v) for k, v in raw_ok.items()}
raw_real_dn['2024-06-11'] = {'open': 4.5, 'high': 4.5, 'low': 4.5, 'close': 4.5}

t_ok = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_ok, sorted(raw_ok), raw_ok, ca, b, b, 30000.0, 0.0)
t_dn = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_real_dn, sorted(raw_real_dn), raw_real_dn, ca, b, b, 30000.0, 0.0)
print(json.dumps({
    'ok_status': t_ok['status'], 'ok_exit': t_ok['actual_exit_date'], 'ok_delays': t_ok['delay_reasons'],
    'dn_status': t_dn['status'], 'dn_exit': t_dn['actual_exit_date'], 'dn_delays': t_dn['delay_reasons'],
}))
`));
    expect(res.ok_status).toBe('FILLED');
    expect(res.ok_exit).toBe('2024-06-11');
    expect(res.ok_delays).toEqual([]);
    expect(res.dn_status).toBe('FILLED_DELAYED_EXIT');
    expect(res.dn_exit).toBe('2024-06-12');
  });
});

describe('P2-6 有效样本 effectiveN 与年份簇块自助法置信区间', () => {
  it('区分高度相关簇(有效样本大幅折减)、独立跨年正收益(95% CI > 0)与样本不足', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s4_robustness_replay import calc_cluster_effective_n_and_ci

# 1. 高度相关：10年 × 每年10笔完全同值收益 -> ICC=1.0, effectiveN=10 (<30)
corr_trades = [{'year': 2010 + y, 'net_return_pct': float(y - 3)} for y in range(10) for _ in range(10)]
c_corr = calc_cluster_effective_n_and_ci(corr_trades)

# 2. 独立稳定正收益：15年 × 每年4笔在 +2%~+6% 间波动 -> effectiveN 接近 rawN 且 ci95_low > 0
indep_trades = [{'year': 2010 + y, 'net_return_pct': 2.0 + ((y * 7 + j * 3) % 5)} for y in range(15) for j in range(4)]
c_indep = calc_cluster_effective_n_and_ci(indep_trades)

# 3. 样本不足：仅3年共6笔
small_trades = [{'year': 2020 + y, 'net_return_pct': 3.0} for y in range(3) for _ in range(2)]
c_small = calc_cluster_effective_n_and_ci(small_trades)

print(json.dumps({'corr': c_corr, 'indep': c_indep, 'small': c_small}))
`));
    expect(res.corr.raw_n).toBe(100);
    expect(res.corr.effective_n < 15).toBe(true);
    expect(res.indep.effective_n >= 30).toBe(true);
    expect(res.indep.ci95_positive).toBe(true);
    expect(res.small.cluster_count).toBe(3);
  });
});

describe('终审闭环 P1/P2-2/P2-3：共同窗解耦、配对增量簇区间与独立审计脚本三场景', () => {
  it('P1 新增未匹配季节窗口只改变可执行账户裁定，绝不改变共同窗增量门槛', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s5_verdict_gates import evaluate_direction_verdict

cw = {
    'G00': {'mean_trade_return_pct': 0.2, 'profit_factor': 1.1, 'calmar': 0.2},
    'G10': {'mean_trade_return_pct': 0.8, 'profit_factor': 1.3, 'calmar': 0.4},
    'G01': {'mean_trade_return_pct': 0.3, 'profit_factor': 1.15, 'calmar': 0.25},
    'G11': {'mean_trade_return_pct': 1.5, 'profit_factor': 1.8, 'calmar': 0.75},
}
exec_good = {
    'closed_trades': 60, 'mean_trade_return_pct': 1.2, 'total_net_pnl': 18000.0,
    'profit_factor': 1.6, 'cagr_pct': 5.0, 'max_drawdown_pct': 8.0, 'calmar': 0.625, 'valuation_reliability': 'RELIABLE',
}
# 模拟新增 1 个大亏未匹配季节窗口，导致全部窗口可执行账户转负，但共同窗 cw 保持 100% 不变
exec_with_unmatched_loss = dict(exec_good, closed_trades=61, mean_trade_return_pct=-0.3, total_net_pnl=-4200.0, cagr_pct=-1.2, calmar=-0.1)
rob = {
    'active_years': 14,
    'cluster_stats': {'raw_n': 60, 'cluster_count': 14, 'effective_n': 45.0, 'ci95_low_pct': 0.3, 'ci95_high_pct': 2.5, 'icc_rho': 0.08},
    'drop_top1_trade_replay': {'total_net_pnl': 12000.0, 'profit_factor': 1.4, 'cagr_pct': 3.5, 'max_drawdown_pct': 9.0, 'valuation_reliability': 'RELIABLE'},
    'loyo_replay_min_pnl': 5000.0, 'loyo_replay_min_pf': 1.2, 'loyo_replay_min_cagr_pct': 1.5, 'loyo_replay_worst_dd_pct': 12.0, 'loyo_replay_min_calmar': 0.12,
    'loso_replay_min_pnl': 6000.0, 'loso_replay_min_pf': 1.25, 'loso_replay_min_cagr_pct': 1.8, 'loso_replay_worst_dd_pct': 11.0, 'loso_replay_min_calmar': 0.16,
    'early_2010_2017_mean_pct': 1.1, 'late_2018_2025_mean_pct': 1.4,
}
stress = {'mean_trade_return_pct': 0.9, 'total_net_pnl': 12000.0}
pci_ok = {
    'vs_g00_year_cluster': {'ci95_low_pp': 0.5, 'ci95_high_pp': 2.0, 'ci95_positive': True},
    'vs_g00_stock_cluster': {'ci95_low_pp': 0.4, 'ci95_high_pp': 2.1, 'ci95_positive': True},
    'vs_g10_year_cluster': {'ci95_low_pp': 0.2, 'ci95_high_pp': 1.5, 'ci95_positive': True},
    'vs_g01_year_cluster': {'ci95_low_pp': 0.3, 'ci95_high_pp': 1.6, 'ci95_positive': True},
}

va = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, common_window_metrics=cw, executable_g11_metrics=exec_good, paired_increment_ci=pci_ok)
vb = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, common_window_metrics=cw, executable_g11_metrics=exec_with_unmatched_loss, paired_increment_ci=pci_ok)

inc_keys = ('g10_beats_g00_mean_return', 'g11_beats_g10_and_g01_mean', 'g11_beats_g10_and_g01_pf')
print(json.dumps({
    'inc_identical': all(va['gate_checks'][k] == vb['gate_checks'][k] for k in inc_keys),
    'va_exec_pos': va['gate_checks']['g11_positive_net_return']['status'],
    'vb_exec_pos': vb['gate_checks']['g11_positive_net_return']['status'],
    'va_cat': va['category'], 'vb_cat': vb['category'],
}))
`));
    expect(res.inc_identical).toBe(true);
    expect(res.va_exec_pos).toBe('PASS');
    expect(res.vb_exec_pos).toBe('FAIL');
    expect(res.va_cat).toBe('HISTORICAL_STAGE_SUPPORT');
    expect(res.vb_cat).toBe('NOT_SUPPORTED');
  });

  it('P2-2 策略与对照同步上涨（绝对收益为正但增量为 0）不得通过配对增量簇区间；真实正增量双簇通过', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s4_robustness_replay import calc_cluster_effective_n_and_ci, calc_paired_increment_cluster_ci
from seasonality_v2.s5_verdict_gates import evaluate_direction_verdict

stocks = ['600011', '600027', '600744', '600795', '600886']
paired = [{'pair_id': f'{c}_{2010+y}', 'year': 2010 + y, 'code': c} for y in range(12) for c in stocks]
# 反例：G11 与 G00 同步上涨 +5.0%，绝对收益高但配对增量为 0
g11_same = [{'pair_id': w['pair_id'], 'year': w['year'], 'code': w['code'], 'net_return_pct': 5.0} for w in paired]
g00_same = [{'pair_id': w['pair_id'], 'year': w['year'], 'code': w['code'], 'net_return_pct': 5.0} for w in paired]
abs_ci = calc_cluster_effective_n_and_ci(g11_same)
pci_zero = calc_paired_increment_cluster_ci(paired, g11_same, g00_same, g00_same, g00_same)

# 正例：G11 比 G00 每窗稳定超额 +4.0%
g11_pos = [{'pair_id': w['pair_id'], 'year': w['year'], 'code': w['code'], 'net_return_pct': 6.0 + (i % 3) * 0.5} for i, w in enumerate(paired)]
g00_pos = [{'pair_id': w['pair_id'], 'year': w['year'], 'code': w['code'], 'net_return_pct': 2.0 + (i % 3) * 0.5} for i, w in enumerate(paired)]
pci_pos = calc_paired_increment_cluster_ci(paired, g11_pos, g00_pos, g00_pos, g00_pos)

cw = {
    'G00': {'mean_trade_return_pct': 0.2, 'profit_factor': 1.1, 'calmar': 0.2},
    'G10': {'mean_trade_return_pct': 0.8, 'profit_factor': 1.3, 'calmar': 0.4},
    'G01': {'mean_trade_return_pct': 0.3, 'profit_factor': 1.15, 'calmar': 0.25},
    'G11': {'closed_trades': 60, 'mean_trade_return_pct': 5.0, 'total_net_pnl': 30000.0, 'profit_factor': 2.0,
            'cagr_pct': 8.0, 'max_drawdown_pct': 6.0, 'calmar': 1.3, 'valuation_reliability': 'RELIABLE'},
}
rob = {
    'active_years': 12,
    'cluster_stats': {'raw_n': 60, 'cluster_count': 12, 'effective_n': 55.0, 'ci95_low_pct': 4.5, 'ci95_high_pct': 5.5, 'icc_rho': 0.0},
    'drop_top1_trade_replay': {'total_net_pnl': 25000.0, 'profit_factor': 1.8, 'cagr_pct': 6.0, 'max_drawdown_pct': 7.0, 'valuation_reliability': 'RELIABLE'},
    'loyo_replay_min_pnl': 10000.0, 'loyo_replay_min_pf': 1.5, 'loyo_replay_min_cagr_pct': 3.0, 'loyo_replay_worst_dd_pct': 9.0, 'loyo_replay_min_calmar': 0.3,
    'loso_replay_min_pnl': 10000.0, 'loso_replay_min_pf': 1.5, 'loso_replay_min_cagr_pct': 3.0, 'loso_replay_worst_dd_pct': 9.0, 'loso_replay_min_calmar': 0.3,
    'early_2010_2017_mean_pct': 5.0, 'late_2018_2025_mean_pct': 5.0,
}
stress = {'mean_trade_return_pct': 4.6, 'total_net_pnl': 25000.0}
v_zero = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, paired_increment_ci=pci_zero)
v_pos = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, paired_increment_ci=pci_pos)

print(json.dumps({
    'abs_pos': abs_ci['ci95_positive'],
    'zero_yr_pos': pci_zero['vs_g00_year_cluster']['ci95_positive'],
    'zero_st_pos': pci_zero['vs_g00_stock_cluster']['ci95_positive'],
    'v_zero_gate': v_zero['gate_checks']['sufficient_effective_n_and_cluster_ci']['status'],
    'v_zero_cat': v_zero['category'],
    'pos_yr_pos': pci_pos['vs_g00_year_cluster']['ci95_positive'],
    'pos_st_pos': pci_pos['vs_g00_stock_cluster']['ci95_positive'],
    'v_pos_cat': v_pos['category'],
}))
`));
    expect(res.abs_pos).toBe(true);
    expect(res.zero_yr_pos).toBe(false);
    expect(res.zero_st_pos).toBe(false);
    expect(res.v_zero_gate).toBe('FAIL');
    expect(res.v_zero_cat).toBe('NOT_SUPPORTED');
    expect(res.pos_yr_pos).toBe(true);
    expect(res.pos_st_pos).toBe(true);
    expect(res.v_pos_cat).toBe('HISTORICAL_STAGE_SUPPORT');
  });

  it('P2-3 独立审计脚本三场景：新结构正常批次通过、缺文件失败、篡改产物失败', () => {
    const res = JSON.parse(runPy(`
from pathlib import Path
from verify_seasonality_v2_audit import run_audit, sha256_file

root = Path(sys.argv[2])
ref = root / 'ref_new_struct'
ref.mkdir(parents=True, exist_ok=True)

s2 = {
    'matrix': [{
        'direction': 'power_summer', 'template_id': 'T1',
        'pairing_audit': {
            'strict_1to1_verified': True,
            'all_primary_same_pre_market_state': True,
            'primary_paired_window_count': 42,
            'executable_seasonal_window_count': 55,
        },
        'matched_common_window_comparison': {
            'G00_matched_ordinary_anchor': {'observation_windows': 42},
            'G01_matched_ordinary_trend': {'observation_windows': 42},
            'G10_matched_seasonal_anchor': {'observation_windows': 42},
            'G11_matched_seasonal_trend': {'observation_windows': 42},
        },
        'executable_accounts': {
            'G10_executable_all_seasonal': {'observation_windows': 55},
            'G11_executable_all_seasonal': {'observation_windows': 55},
        },
    }],
}
s5 = {
    'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
    'verdicts': [{'direction': 'power_summer', 'template_id': 'T1', 'isAdoptedInProduction': False, 'liveTradingAuthorized': False}],
}
p_s2 = ref / 's2_four_group_compare.json'
p_s5 = ref / 's5_verdict.json'
p_s2.write_text(json.dumps(s2), encoding='utf-8')
p_s5.write_text(json.dumps(s5), encoding='utf-8')
manifest = {
    'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
    'artifacts': {
        's2_four_group_compare.json': sha256_file(p_s2),
        's5_verdict.json': sha256_file(p_s5),
    },
}
(ref / 'run_manifest.json').write_text(json.dumps(manifest), encoding='utf-8')

# 场景 1：新结构完整批次
r_ok = run_audit(root / 'empty_input', ref, skip_rebuild=True)

# 场景 2：缺失文件（删除 s5_verdict.json）
p_s5.unlink()
r_missing = run_audit(root / 'empty_input', ref, skip_rebuild=True)

# 场景 3：篡改产物内容（与 manifest SHA256 不符）
p_s5.write_text(json.dumps(dict(s5, tampered=True)), encoding='utf-8')
r_tampered = run_audit(root / 'empty_input', ref, skip_rebuild=True)

print(json.dumps({
    's1_manifest_ok': r_ok['checks']['ref_batch_integrity']['ok'],
    's1_r3_ok': r_ok['checks']['probe_r3_common_window_consistency']['ok'],
    's1_r3_real': r_ok['checks']['probe_r3_common_window_consistency']['real_matrix_common_window_4grp_consistent'],
    's1_iso_ok': r_ok['checks']['production_isolation']['ok'],
    's1_probes_ok': all(r_ok['checks'][k]['ok'] for k in ('probe_r1_split_and_cutoff', 'probe_r2_unified_gates', 'probe_r4_leave_one_substitution')),
    's2_manifest_ok': r_missing['checks']['ref_batch_integrity']['ok'],
    's2_iso_ok': r_missing['checks']['production_isolation']['ok'],
    's3_manifest_ok': r_tampered['checks']['ref_batch_integrity']['ok'],
    's3_mismatches': len(r_tampered['checks']['ref_batch_integrity']['mismatches_a']),
}))
`));
    expect(res.s1_manifest_ok).toBe(true);
    expect(res.s1_r3_ok).toBe(true);
    expect(res.s1_r3_real).toBe(true);
    expect(res.s1_iso_ok).toBe(true);
    expect(res.s1_probes_ok).toBe(true);
    expect(res.s2_manifest_ok).toBe(false);
    expect(res.s2_iso_ok).toBe(false);
    expect(res.s3_manifest_ok).toBe(false);
    expect(res.s3_mismatches).toBe(1);
  });

  it('终审补丁 P1：配对增量四项区间强制参与裁定（全正通过、整项/股票簇缺失标UNKNOWN、G11-G10/G01跨零标FAIL）', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s5_verdict_gates import evaluate_direction_verdict

cw = {
    'G00': {'mean_trade_return_pct': 0.2, 'profit_factor': 1.1, 'calmar': 0.2},
    'G10': {'mean_trade_return_pct': 0.8, 'profit_factor': 1.3, 'calmar': 0.4},
    'G01': {'mean_trade_return_pct': 0.3, 'profit_factor': 1.15, 'calmar': 0.25},
    'G11': {'closed_trades': 60, 'mean_trade_return_pct': 1.5, 'total_net_pnl': 25000.0, 'profit_factor': 1.8,
            'cagr_pct': 6.0, 'max_drawdown_pct': 8.0, 'calmar': 0.75, 'valuation_reliability': 'RELIABLE'},
}
rob = {
    'active_years': 14,
    'cluster_stats': {'raw_n': 60, 'cluster_count': 14, 'effective_n': 45.0, 'ci95_low_pct': 0.3, 'ci95_high_pct': 2.5, 'icc_rho': 0.08},
    'drop_top1_trade_replay': {'total_net_pnl': 18000.0, 'profit_factor': 1.5, 'cagr_pct': 4.5, 'max_drawdown_pct': 9.0, 'valuation_reliability': 'RELIABLE'},
    'loyo_replay_min_pnl': 5000.0, 'loyo_replay_min_pf': 1.2, 'loyo_replay_min_cagr_pct': 1.5, 'loyo_replay_worst_dd_pct': 12.0, 'loyo_replay_min_calmar': 0.12,
    'loso_replay_min_pnl': 6000.0, 'loso_replay_min_pf': 1.25, 'loso_replay_min_cagr_pct': 1.8, 'loso_replay_worst_dd_pct': 11.0, 'loso_replay_min_calmar': 0.16,
    'early_2010_2017_mean_pct': 1.2, 'late_2018_2025_mean_pct': 1.7,
}
stress = {'mean_trade_return_pct': 1.1, 'total_net_pnl': 18000.0}
pci_full = {
    'vs_g00_year_cluster': {'ci95_low_pp': 0.5, 'ci95_high_pp': 2.0, 'ci95_positive': True},
    'vs_g00_stock_cluster': {'ci95_low_pp': 0.4, 'ci95_high_pp': 2.1, 'ci95_positive': True},
    'vs_g10_year_cluster': {'ci95_low_pp': 0.2, 'ci95_high_pp': 1.5, 'ci95_positive': True},
    'vs_g01_year_cluster': {'ci95_low_pp': 0.3, 'ci95_high_pp': 1.6, 'ci95_positive': True},
}
v_full = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, paired_increment_ci=pci_full)
v_none = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, paired_increment_ci=None)
pci_no_stock = {k: v for k, v in pci_full.items() if k != 'vs_g00_stock_cluster'}
v_no_stock = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, paired_increment_ci=pci_no_stock)
pci_neg_g10 = dict(pci_full, vs_g10_year_cluster={'ci95_low_pp': -0.15, 'ci95_high_pp': 0.9, 'ci95_positive': False})
v_neg_g10 = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, paired_increment_ci=pci_neg_g10)
pci_neg_g01 = dict(pci_full, vs_g01_year_cluster={'ci95_low_pp': -0.05, 'ci95_high_pp': 1.1, 'ci95_positive': False})
v_neg_g01 = evaluate_direction_verdict('power_summer', 'T1', cw, rob, stress, True, paired_increment_ci=pci_neg_g01)

print(json.dumps({
    'full_cat': v_full['category'],
    'none_gate': v_none['gate_checks']['sufficient_effective_n_and_cluster_ci']['status'],
    'none_cat': v_none['category'],
    'no_stock_gate': v_no_stock['gate_checks']['sufficient_effective_n_and_cluster_ci']['status'],
    'no_stock_cat': v_no_stock['category'],
    'neg_g10_gate': v_neg_g10['gate_checks']['sufficient_effective_n_and_cluster_ci']['status'],
    'neg_g10_cat': v_neg_g10['category'],
    'neg_g01_gate': v_neg_g01['gate_checks']['sufficient_effective_n_and_cluster_ci']['status'],
    'neg_g01_cat': v_neg_g01['category'],
}))
`));
    expect(res.full_cat).toBe('HISTORICAL_STAGE_SUPPORT');
    expect(res.none_gate).toBe('UNKNOWN');
    expect(res.none_cat).toBe('EVIDENCE_INCOMPLETE_UNKNOWN');
    expect(res.no_stock_gate).toBe('UNKNOWN');
    expect(res.no_stock_cat).toBe('EVIDENCE_INCOMPLETE_UNKNOWN');
    expect(res.neg_g10_gate).toBe('FAIL');
    expect(res.neg_g10_cat).toBe('NOT_SUPPORTED');
    expect(res.neg_g01_gate).toBe('FAIL');
    expect(res.neg_g01_cat).toBe('NOT_SUPPORTED');
  });

  it('终审补丁 P2：审计脚本单批正常、双批一致、指定 B 缺失、B 缺清单与双批哈希不一致五场景', () => {
    const res = JSON.parse(runPy(`
from pathlib import Path
from verify_seasonality_v2_audit import run_audit, sha256_file

root = Path(sys.argv[2])
def make_batch(name, extra_flag=False):
    d = root / name
    d.mkdir(parents=True, exist_ok=True)
    s2 = {
        'matrix': [{
            'direction': 'power_summer', 'template_id': 'T1',
            'pairing_audit': {
                'strict_1to1_verified': True, 'all_primary_same_pre_market_state': True,
                'primary_paired_window_count': 42, 'executable_seasonal_window_count': 55,
            },
            'matched_common_window_comparison': {
                'G00_matched_ordinary_anchor': {'observation_windows': 42},
                'G01_matched_ordinary_trend': {'observation_windows': 42},
                'G10_matched_seasonal_anchor': {'observation_windows': 42},
                'G11_matched_seasonal_trend': {'observation_windows': 42},
            },
            'executable_accounts': {
                'G10_executable_all_seasonal': {'observation_windows': 55},
                'G11_executable_all_seasonal': {'observation_windows': 55},
            },
        }],
    }
    s5 = {
        'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
        'verdicts': [{'direction': 'power_summer', 'template_id': 'T1', 'isAdoptedInProduction': False, 'liveTradingAuthorized': False}],
    }
    if extra_flag:
        s5['note'] = 'different_batch'
    p_s2, p_s5 = d / 's2_four_group_compare.json', d / 's5_verdict.json'
    p_s2.write_text(json.dumps(s2), encoding='utf-8')
    p_s5.write_text(json.dumps(s5), encoding='utf-8')
    manifest = {
        'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
        'artifacts': {'s2_four_group_compare.json': sha256_file(p_s2), 's5_verdict.json': sha256_file(p_s5)},
    }
    (d / 'run_manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
    return d

ref_a = make_batch('batch_a')
ref_b_same = make_batch('batch_b_same')
ref_b_diff = make_batch('batch_b_diff', extra_flag=True)
ref_b_no_manifest = make_batch('batch_b_no_manifest')
(ref_b_no_manifest / 'run_manifest.json').unlink()

r_single = run_audit(root / 'empty_input', ref_a, ref_dir_b=None, skip_rebuild=True)
r_dual_ok = run_audit(root / 'empty_input', ref_a, ref_dir_b=ref_b_same, skip_rebuild=True)
r_b_missing = run_audit(root / 'empty_input', ref_a, ref_dir_b=root / 'nonexistent_b', skip_rebuild=True)
r_b_no_mf = run_audit(root / 'empty_input', ref_a, ref_dir_b=ref_b_no_manifest, skip_rebuild=True)
r_b_diff = run_audit(root / 'empty_input', ref_a, ref_dir_b=ref_b_diff, skip_rebuild=True)

print(json.dumps({
    'single_ok': r_single['checks']['ref_batch_integrity']['ok'],
    'single_mode': r_single['checks']['ref_batch_integrity']['mode'],
    'dual_ok': r_dual_ok['checks']['ref_batch_integrity']['ok'],
    'dual_mode': r_dual_ok['checks']['ref_batch_integrity']['mode'],
    'b_missing_ok': r_b_missing['checks']['ref_batch_integrity']['ok'],
    'b_missing_mode': r_b_missing['checks']['ref_batch_integrity']['mode'],
    'b_no_mf_ok': r_b_no_mf['checks']['ref_batch_integrity']['ok'],
    'b_diff_ok': r_b_diff['checks']['ref_batch_integrity']['ok'],
    'b_diff_match': r_b_diff['checks']['ref_batch_integrity']['manifest_sha256_match'],
}))
`));
    expect(res.single_ok).toBe(true);
    expect(res.single_mode).toBe('SINGLE_BATCH');
    expect(res.dual_ok).toBe(true);
    expect(res.dual_mode).toBe('DUAL_BATCH');
    expect(res.b_missing_ok).toBe(false);
    expect(res.b_missing_mode).toBe('DUAL_BATCH');
    expect(res.b_no_mf_ok).toBe(false);
    expect(res.b_diff_ok).toBe(false);
    expect(res.b_diff_match).toBe(false);
  });
});
