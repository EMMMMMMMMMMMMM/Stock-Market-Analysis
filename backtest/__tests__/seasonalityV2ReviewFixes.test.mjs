/** seasonality-v2 复查 4 项修复（R1-R4）专项定向回归；离线无数据库/网络副作用。 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const roots = [];
const scriptsDir = path.resolve('scripts');

function runPy(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seasonality-v2-r4-'));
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

describe('R1 每日真实原始价净值、公司行动与截止日强隔离', () => {
  it('价格先跌50%再回本时，净值必须反映中间回撤，且覆盖缺报价与分红送转应收结转', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import execute_single_signal
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

cal = ['2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07', '2024-06-11']
cal_idx = {d: i for i, d in enumerate(cal)}
# 06-04 开盘10元买3000股(30000元)；06-05 跌至5元(-50%)；06-06 缺报价(应沿用5元而非成本10元)；06-07 除权10送2派5(pay_date=06-11)；06-11 回升至10元退出
raw_stock = {
    '2024-06-03': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-04': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-05': {'open': 9.2, 'high': 9.2, 'low': 5.0, 'close': 5.0},
    '2024-06-07': {'open': 5.0, 'high': 8.0, 'low': 5.0, 'close': 8.0},
    '2024-06-11': {'open': 9.0, 'high': 10.0, 'low': 9.0, 'close': 10.0},
}
ca_stock = {'2024-06-07': [{'cash_per_10': 5.0, 'bonus_per_10': 2.0, 'split_per_10': 0.0, 'pay_date': '2024-06-11'}]}
b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
t = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_stock, sorted(raw_stock), raw_stock, ca_stock, b, b, 30000.0, 0.0)
sim = simulate_portfolio_account([t], cal, initial_capital=100000.0, raw_prices={'600744': raw_stock}, corp_actions_map={'600744': ca_stock}, include_daily_series=True)
by_d = {r['date']: r for r in sim['daily_nav_series']}
print(json.dumps({
    'max_dd': sim['max_drawdown_pct'],
    'd05_mv': by_d['2024-06-05']['market_value'],
    'd06_mv': by_d['2024-06-06']['market_value'],
    'd07_rec': by_d['2024-06-07']['receivable_dividends'],
    'd07_mv': by_d['2024-06-07']['market_value'],
    'd11_rec': by_d['2024-06-11']['receivable_dividends'],
    'final_nav': sim['final_nav'],
}))
`));
    // 3000股从10跌到5，市值跌15000，在10万初始资金下中间回撤约15%
    expect(res.max_dd).toBeGreaterThan(14.5);
    expect(res.d05_mv).toBe(15000);
    // 06-06 缺报价必须沿用 06-05 的 5 元市价，严禁退回成本 30000
    expect(res.d06_mv).toBe(15000);
    // 06-07 除权：10送2 -> 3600股 * 8元 = 28800；派5 -> 应收分红 1500元
    expect(res.d07_mv).toBe(28800);
    expect(res.d07_rec).toBe(1500);
    // 06-11 派息到账且平仓后应收归零
    expect(res.d11_rec).toBe(0);
    expect(res.final_nav).toBeGreaterThan(107400);
  });

  it('跨年未平仓按截止日市价估值，仅改动截止日后行情对截止日结果零影响', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import execute_single_signal
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account

cal = ['2025-12-29', '2025-12-30', '2025-12-31', '2026-01-05', '2026-01-06', '2026-01-07']
cal_idx = {d: i for i, d in enumerate(cal)}
raw_a = {
    '2025-12-29': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2025-12-30': {'open': 10.0, 'high': 10.0, 'low': 9.0, 'close': 9.5},
    '2025-12-31': {'open': 9.5, 'high': 9.5, 'low': 8.0, 'close': 8.0},
    '2026-01-05': {'open': 8.0, 'high': 8.5, 'low': 8.0, 'close': 8.2},
    '2026-01-06': {'open': 8.2, 'high': 8.5, 'low': 8.0, 'close': 8.5},
    '2026-01-07': {'open': 8.5, 'high': 9.0, 'low': 8.5, 'close': 9.0},
}
raw_b = {k: dict(v) for k, v in raw_a.items()}
raw_b['2026-01-05']['close'] = 99.0
raw_b['2026-01-07']['close'] = 199.0
b = {d: {'open': 100.0, 'close': 100.0} for d in cal}

ta = execute_single_signal('600744', '2025-12-29', 5, cal, cal_idx, raw_a, sorted(raw_a), raw_a, {}, b, b, 30000.0, 0.0, cutoff_date='2025-12-31')
tb = execute_single_signal('600744', '2025-12-29', 5, cal, cal_idx, raw_b, sorted(raw_b), raw_b, {}, b, b, 30000.0, 0.0, cutoff_date='2025-12-31')
sa = simulate_portfolio_account([ta], cal, initial_capital=100000.0, raw_prices={'600744': raw_a}, cutoff_date='2025-12-31', include_daily_series=True)
sb = simulate_portfolio_account([tb], cal, initial_capital=100000.0, raw_prices={'600744': raw_b}, cutoff_date='2025-12-31', include_daily_series=True)
print(json.dumps({
    'same_trade': ta == tb,
    'same_sim': sa == sb,
    'open_cnt': sa['open_mtm_trades'],
    'end_mv': sa['final_holdings_market_value'],
    'max_dd': sa['max_drawdown_pct'],
}))
`));
    expect(res.same_trade).toBe(true);
    expect(res.same_sim).toBe(true);
    expect(res.open_cnt).toBe(1);
    // 2025-12-31 收盘 8.0 * 3000股 = 24000（非成本30000）
    expect(res.end_mv).toBe(24000);
    expect(res.max_dd).toBeGreaterThan(5.9);
  });
});

describe('R2 唯一必需门槛集合与五态分流', () => {
  it('任一必需门槛置为 FAIL 或 UNKNOWN 均不得获得历史支持，且区分全部通过/样本不足/未知', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s5_verdict_gates import REQUIRED_GATE_IDS, evaluate_direction_verdict, PASS, FAIL, UNKNOWN

g_pass = {
    'G00': {'mean_trade_return_pct': 0.2, 'profit_factor': 1.1, 'calmar': 0.2},
    'G10': {'mean_trade_return_pct': 0.8, 'profit_factor': 1.3, 'calmar': 0.4},
    'G01': {'mean_trade_return_pct': 0.3, 'profit_factor': 1.15, 'calmar': 0.25},
    'G11': {'closed_trades': 60, 'mean_trade_return_pct': 1.5, 'total_net_pnl': 25000.0, 'profit_factor': 1.8, 'cagr_pct': 6.0, 'max_drawdown_pct': 8.0, 'calmar': 0.75},
}
rob_pass = {
    'active_years': 14,
    'cluster_stats': {'raw_n': 60, 'cluster_count': 14, 'effective_n': 48.0, 'ci95_low_pct': 0.4, 'ci95_high_pct': 2.6, 'icc_rho': 0.05},
    'drop_top1_trade_replay': {'total_net_pnl': 18000.0, 'profit_factor': 1.5, 'cagr_pct': 4.5, 'max_drawdown_pct': 9.0, 'valuation_reliability': 'RELIABLE'},
    'loyo_replay_all_positive': True, 'loyo_replay_min_pnl': 5000.0, 'loyo_replay_min_pf': 1.2, 'loyo_replay_min_cagr_pct': 1.5, 'loyo_replay_worst_dd_pct': 12.0, 'loyo_replay_min_calmar': 0.12,
    'loso_replay_all_positive': True, 'loso_replay_min_pnl': 6000.0, 'loso_replay_min_pf': 1.25, 'loso_replay_min_cagr_pct': 1.8, 'loso_replay_worst_dd_pct': 11.0, 'loso_replay_min_calmar': 0.16,
    'early_2010_2017_mean_pct': 1.2, 'late_2018_2025_mean_pct': 1.7,
}
stress_pass = {'mean_trade_return_pct': 1.1, 'total_net_pnl': 18000.0}
pci_pass = {
    'vs_g00_year_cluster': {'ci95_low_pp': 0.5, 'ci95_high_pp': 2.0, 'ci95_positive': True},
    'vs_g00_stock_cluster': {'ci95_low_pp': 0.4, 'ci95_high_pp': 2.1, 'ci95_positive': True},
    'vs_g10_year_cluster': {'ci95_low_pp': 0.2, 'ci95_high_pp': 1.5, 'ci95_positive': True},
    'vs_g01_year_cluster': {'ci95_low_pp': 0.3, 'ci95_high_pp': 1.6, 'ci95_positive': True},
}

v_all_pass = evaluate_direction_verdict('power_summer', 'T1', g_pass, rob_pass, stress_pass, st_history_known=True, paired_increment_ci=pci_pass)
v_unknown_st = evaluate_direction_verdict('power_summer', 'T1', g_pass, rob_pass, stress_pass, st_history_known=False, paired_increment_ci=pci_pass)
g_small = dict(g_pass, G11=dict(g_pass['G11'], closed_trades=12))
v_small = evaluate_direction_verdict('power_summer', 'T1', g_small, rob_pass, stress_pass, st_history_known=True, paired_increment_ci=pci_pass)

fail_leak = []
unk_leak = []
for gid in REQUIRED_GATE_IDS:
    vf = evaluate_direction_verdict('power_summer', 'T1', g_pass, rob_pass, stress_pass, st_history_known=True, gate_overrides={gid: FAIL}, paired_increment_ci=pci_pass)
    vu = evaluate_direction_verdict('power_summer', 'T1', g_pass, rob_pass, stress_pass, st_history_known=True, gate_overrides={gid: UNKNOWN}, paired_increment_ci=pci_pass)
    if vf['category'] == 'HISTORICAL_STAGE_SUPPORT': fail_leak.append(gid)
    if vu['category'] == 'HISTORICAL_STAGE_SUPPORT': unk_leak.append(gid)

print(json.dumps({
    'all_pass': v_all_pass['category'],
    'unknown_st': v_unknown_st['category'],
    'small_sample': v_small['category'],
    'fail_leak': fail_leak,
    'unk_leak': unk_leak,
    'adopted': v_all_pass['isAdoptedInProduction'],
}))
`));
    expect(res.all_pass).toBe('HISTORICAL_STAGE_SUPPORT');
    // 缺 ST 证据必须进入 EVIDENCE_INCOMPLETE_UNKNOWN，不误判支持也不等同策略失败
    expect(res.unknown_st).toBe('EVIDENCE_INCOMPLETE_UNKNOWN');
    expect(res.small_sample).toBe('INSUFFICIENT_SAMPLE');
    expect(res.fail_leak).toEqual([]);
    expect(res.unk_leak).toEqual([]);
    expect(res.adopted).toBe(false);
  });
});

describe('R3 同观察窗母集可比性与事后等暴露参照', () => {
  it('准确统计触发/未触发/错失机会/资金不足与事后等暴露参照标记', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s2_four_group_and_s4_s5 import _calc_missed_and_exposure_ref
g10_sim = {
    'capital_days': 200000.0,
    'total_net_pnl': 4000.0,
    'accepted_trades': [
        {'window_id': 'W1', 'net_return_pct': 5.0, 'net_pnl': 1500.0},
        {'window_id': 'W2', 'net_return_pct': 8.0, 'net_pnl': 2500.0},
    ],
}
g11_sim = {
    'capital_days': 100000.0,
    'total_net_pnl': 1500.0,
    'accepted_trades': [{'window_id': 'W1', 'net_return_pct': 5.0, 'net_pnl': 1500.0}],
}
untrig = [{'window_id': 'W2', 'code': '600744', 'year': 2024, 'label': 'M06'}]
out = _calc_missed_and_exposure_ref(g10_sim, g11_sim, untrig)
print(json.dumps(out))
`));
    expect(res.missed_opportunities_in_untriggered_windows.untriggered_window_count).toBe(1);
    expect(res.missed_opportunities_in_untriggered_windows.g10_missed_total_pnl).toBe(2500);
    expect(res.ex_post_equal_exposure_reference.isExPostReferenceOnly).toBe(true);
    expect(res.ex_post_equal_exposure_reference.executableStrategy).toBe(false);
    // G10 等暴露缩放至 G11 (0.5x) = 2000，G11 实际 1500 -> 差 -500
    expect(res.ex_post_equal_exposure_reference.g10_pnl_scaled_to_g11_exposure).toBe(2000);
    expect(res.ex_post_equal_exposure_reference.g11_minus_scaled_g10_pnl).toBe(-500);
  });
});

describe('R4 完整机会流留一账户重放 vs 静态贡献剔除', () => {
  it('复现删除盈利A后原被资金不足拒绝的亏损B补入，证明重放结果与静态删除严格分离', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import execute_single_signal
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account
from seasonality_v2.s4_robustness_replay import run_dual_robustness

cal = ['2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07', '2024-06-11']
cal_idx = {d: i for i, d in enumerate(cal)}
# 初始资金 35000，单笔预算 30000，同日最多买 1 只：
# A(600011) 排在前面先买：10 -> 12 (+6000盈利)
# B(600744) 同日因现金不足被拒：10 -> 8 (-6000亏损)
raw_a = {d: {'open': 10.0, 'high': 12.0, 'low': 10.0, 'close': 12.0 if d == '2024-06-11' else 10.0} for d in cal}
raw_b = {d: {'open': 10.0, 'high': 10.0, 'low': 8.0, 'close': 8.0 if d == '2024-06-11' else 10.0} for d in cal}
b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
ta = execute_single_signal('600011', '2024-06-03', 5, cal, cal_idx, raw_a, sorted(raw_a), raw_a, {}, b, b, 30000.0, 0.0)
tb = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_b, sorted(raw_b), raw_b, {}, b, b, 30000.0, 0.0)
cands = [ta, tb]
raw_map = {'600011': raw_a, '600744': raw_b}
base_sim = simulate_portfolio_account(cands, cal, initial_capital=35000.0, raw_prices=raw_map)
dual = run_dual_robustness(cands, base_sim, cal, raw_map, {}, initial_capital=35000.0)
print(json.dumps({
    'base_closed': [t['code'] for t in base_sim['accepted_trades']],
    'base_rejected_cash': base_sim['rejected_account_count'],
    'static_drop_top1_pnl': dual['static_contribution_drop']['drop_top1_trade_static_pnl'],
    'replay_drop_top1_pnl': dual['account_replay_leave_one']['drop_top1_trade_replay']['total_net_pnl'],
    'replay_substituted': dual['account_replay_leave_one']['drop_top1_trade_replay']['substituted_trades_count'],
}))
`));
    expect(res.base_closed).toEqual(['600011']);
    expect(res.base_rejected_cash).toBe(1);
    // 静态删除盈利A后剩余0笔 -> 0元；但完整机会流重放后，原被资金挡掉的亏损B补入 -> 净亏约 -6000元！
    expect(res.static_drop_top1_pnl).toBe(0);
    expect(res.replay_substituted).toBe(1);
    expect(res.replay_drop_top1_pnl).toBeGreaterThan(-6500);
    expect(res.replay_drop_top1_pnl < -5500).toBe(true);
  });
});

describe('R1-补 除权日缺报价估值同步调整与不可靠估值拦截', () => {
  it('覆盖正常报价、除权当天缺报价(10送10复牌5元零虚假回撤)、连续缺报价后复牌及不可靠估值标记UNKNOWN', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import execute_single_signal
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account
from seasonality_v2.s5_verdict_gates import evaluate_direction_verdict

cal = ['2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07', '2024-06-11']
cal_idx = {d: i for i, d in enumerate(cal)}
b = {d: {'open': 100.0, 'close': 100.0} for d in cal}
ca_split = {'2024-06-05': [{'cash_per_10': 0.0, 'bonus_per_10': 10.0, 'split_per_10': 0.0}]}

# 场景1: 正常报价（06-05 10送10当日报价5.0）
raw_norm = {
    '2024-06-03': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-04': {'open': 10.0, 'high': 10.0, 'low': 10.0, 'close': 10.0},
    '2024-06-05': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
    '2024-06-06': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
    '2024-06-07': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
    '2024-06-11': {'open': 5.0, 'high': 5.0, 'low': 5.0, 'close': 5.0},
}
t1 = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_norm, sorted(raw_norm), raw_norm, ca_split, b, b, 30000.0, 0.0)
s1 = simulate_portfolio_account([t1], cal, 100000.0, {'600744': raw_norm}, {'600744': ca_split}, include_daily_series=True)

# 场景2: 除权当天(06-05)缺报价，06-06复牌5.0（复现原 23.0958% 虚假回撤反例）
raw_miss1 = {k: v for k, v in raw_norm.items() if k != '2024-06-05'}
t2 = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_miss1, sorted(raw_miss1), raw_miss1, ca_split, b, b, 30000.0, 0.0)
s2 = simulate_portfolio_account([t2], cal, 100000.0, {'600744': raw_miss1}, {'600744': ca_split}, include_daily_series=True)

# 场景3: 连续缺报价(06-05与06-06均缺报价)，06-07复牌5.0
raw_miss2 = {k: v for k, v in raw_norm.items() if k not in ('2024-06-05', '2024-06-06')}
t3 = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_miss2, sorted(raw_miss2), raw_miss2, ca_split, b, b, 30000.0, 0.0)
s3 = simulate_portfolio_account([t3], cal, 100000.0, {'600744': raw_miss2}, {'600744': ca_split}, include_daily_series=True)

# 场景4: 无法可靠估值（每股分红12元超过原参考价10元且当日缺报价）-> 回撤与Calmar置None，裁定标UNKNOWN禁止通过
ca_bad = {'2024-06-05': [{'cash_per_10': 120.0, 'bonus_per_10': 0.0, 'split_per_10': 0.0}]}
t4 = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_miss1, sorted(raw_miss1), raw_miss1, ca_bad, b, b, 30000.0, 0.0)
s4 = simulate_portfolio_account([t4], cal, 100000.0, {'600744': raw_miss1}, {'600744': ca_bad}, include_daily_series=True)
v4 = evaluate_direction_verdict(
    'power_summer', 'T1',
    {'G00': {'mean_trade_return_pct': 0.1, 'profit_factor': 1.1, 'calmar': 0.2},
     'G10': {'mean_trade_return_pct': 0.5, 'profit_factor': 1.3, 'calmar': 0.4},
     'G01': {'mean_trade_return_pct': 0.2, 'profit_factor': 1.15, 'calmar': 0.25},
     'G11': {'closed_trades': 60, 'mean_trade_return_pct': 1.5, 'total_net_pnl': 25000.0, 'profit_factor': 1.8,
             'cagr_pct': 5.0, 'max_drawdown_pct': s4['max_drawdown_pct'], 'calmar': s4['calmar'],
             'valuation_reliability': s4['valuation_reliability']}},
    {'active_years': 14, 'loyo_replay_all_positive': True, 'loso_replay_all_positive': True,
     'early_2010_2017_mean_pct': 1.0, 'late_2018_2025_mean_pct': 1.2},
    {'mean_trade_return_pct': 1.0, 'total_net_pnl': 15000.0},
    st_history_known=True,
)

d05_mv_s2 = [r['market_value'] for r in s2['daily_nav_series'] if r['date'] == '2024-06-05'][0]
d06_mv_s3 = [r['market_value'] for r in s3['daily_nav_series'] if r['date'] == '2024-06-06'][0]
print(json.dumps({
    's1_dd': s1['max_drawdown_pct'],
    's2_dd': s2['max_drawdown_pct'],
    's3_dd': s3['max_drawdown_pct'],
    'd05_mv_s2': d05_mv_s2,
    'd06_mv_s3': d06_mv_s3,
    's4_rel': s4['valuation_reliability'],
    's4_dd': s4['max_drawdown_pct'],
    'v4_cat': v4['category'],
    'v4_risk_gate': v4['gate_checks']['g11_account_quality_cagr_dd_calmar']['status'],
}))
`));
    // 正常报价、除权缺报价、连续缺报价三种情况回撤均 < 0.05%（仅手续费），彻底消除 23.0958% 虚假回撤
    expect(res.s1_dd < 0.05).toBe(true);
    expect(res.s2_dd < 0.05).toBe(true);
    expect(res.s3_dd < 0.05).toBe(true);
    expect(res.d05_mv_s2).toBe(30000);
    expect(res.d06_mv_s3).toBe(30000);
    // 无法可靠估值时必须标 UNKNOWN，禁止通过裁定
    expect(res.s4_rel).toBe('UNKNOWN');
    expect(res.s4_dd).toBe(null);
    expect(res.v4_risk_gate).toBe('UNKNOWN');
    expect(res.v4_cat).toBe('EVIDENCE_INCOMPLETE_UNKNOWN');
  });
});

describe('R3-补 严格1-to-1同长配对、事前市场状态与缺对照剔除', () => {
  it('覆盖完整配对、缺失月份退出配对、上市不足与预热不足场景', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s2_four_group_and_s4_s5 import build_matched_observation_windows

# 构造2023年12月预热20天 + 2024年全年模拟交易日（每月20天，共260天）
cal_warm = [f'2023-12-{d:02d}' for d in range(1, 21)]
cal_2024 = [f'2024-{m:02d}-{d:02d}' for m in range(1, 13) for d in range(1, 21)]
cal = cal_warm + cal_2024
cal_idx = {d: i for i, d in enumerate(cal)}
# 沪深300：2023-12至2024上半年上涨(UP_ABOVE_MA20)，2024下半年下跌(DOWN_BELOW_MA20)
bench_300 = {}
for i, d in enumerate(cal):
    px = 3000.0 + i * 5.0 if i < 140 else 3700.0 - (i - 140) * 10.0
    bench_300[d] = {'open': px, 'close': px}

def make_seq(dates):
    return [{'date': d, 'open': 10.0, 'high': 10.5, 'low': 9.8, 'close': 10.0, 'volume': 1000.0} for d in dates]

# S_FULL: 全年240日+20日预热齐全（2024年1~12月均合格，M05/M06/M07三窗均有同状态普通月配对）
# S_MISS: 仅有2023-12预热 + 2024年3/5/6/7月（当年仅1个同状态普通月M03，故仅1窗配对，其余2窗退出配对并单列！）
# S_NEW: 上市不足（仅15根bar < 25，整股跳过）
# S_WARM: 仅在5月起上市（5月落入前20日预热期，5月窗口不得进入）
hfq_seqs = {
    'S_FULL': make_seq(cal),
    'S_MISS': make_seq(cal_warm + [d for d in cal_2024 if d[5:7] in ('03', '05', '06', '07')]),
    'S_NEW': make_seq(cal_2024[-15:]),
    'S_WARM': make_seq([d for d in cal_2024 if d >= '2024-05-01']),
}
out = build_matched_observation_windows(
    'power_summer', ['S_FULL', 'S_MISS', 'S_NEW', 'S_WARM'],
    cal, cal_idx, hfq_seqs, [], 2024, 2024, bench_300=bench_300,
)
s_full_pairs = [(s['pair_id'], s['window_length_days'], o['window_length_days'], s['market_state_matched'])
                for s, o in zip(out['seasonal_windows'], out['ordinary_windows']) if s['code'] == 'S_FULL']
s_miss_paired = [s for s in out['seasonal_windows'] if s['code'] == 'S_MISS']
s_miss_unmatched = [u for u in out['unmatched_seasonal_windows'] if u['code'] == 'S_MISS']
s_new_any = [s for s in out['seasonal_windows'] if s['code'] == 'S_NEW']
s_warm_m05 = [s for s in out['seasonal_windows'] if s['code'] == 'S_WARM' and s['label'] == 'M05']

print(json.dumps({
    'strict_1to1': out['pairing_audit']['strict_1to1_verified'],
    'len_eq': len(out['seasonal_windows']) == len(out['ordinary_windows']),
    'full_pairs_cnt': len(s_full_pairs),
    'full_all_same_len': all(x[1] == x[2] for x in s_full_pairs),
    'full_state_matched': sum(1 for x in s_full_pairs if x[3]),
    'miss_paired_cnt': len(s_miss_paired),
    'miss_unmatched_cnt': len(s_miss_unmatched),
    'new_cnt': len(s_new_any),
    'warm_m05_cnt': len(s_warm_m05),
}))
`));
    expect(res.strict_1to1).toBe(true);
    expect(res.len_eq).toBe(true);
    expect(res.full_pairs_cnt).toBe(3);
    expect(res.full_all_same_len).toBe(true);
    expect(res.full_state_matched).toBeGreaterThan(0);
    // S_MISS 仅有 3 月 1 个同长普通窗，故仅 1 窗配对，其余 2 窗单列退出配对
    expect(res.miss_paired_cnt).toBe(1);
    expect(res.miss_unmatched_cnt).toBe(2);
    // 上市不足 0 窗；预热不足 5 月 0 窗
    expect(res.new_cnt).toBe(0);
    expect(res.warm_m05_cnt).toBe(0);
  });

  it('全为异状态、状态未知与部分匹配三场景：异状态单列诊断不进主比较，无合格对照裁定证据不足', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s2_window_matcher import build_matched_observation_windows
from seasonality_v2.s5_verdict_gates import evaluate_direction_verdict

cal = [f'2024-{m:02d}-{d:02d}' for m in range(1, 13) for d in range(1, 21)]
cal_idx = {d: i for i, d in enumerate(cal)}
seq = [{'date': d, 'open': 10.0, 'high': 10.5, 'low': 9.8, 'close': 10.0, 'volume': 1000.0} for d in cal]

# 场景A：全为异状态（5/6/7月处于下跌态，其余全部普通月处于上涨态 -> 主配对必为0，全入异状态备用诊断）
# 通过分段设置收盘价使 5/6/7 月月初信号日低于 MA20，而 2/3/4/8/9/10/11/12 月月初信号日高于 MA20
bench_all_diff = {}
for i, d in enumerate(cal):
    m = int(d[5:7])
    day = int(d[8:10])
    # 4月末(04-20)跌破均值令 M05 信号日为 DOWN；5/6/7 全程走低令 M06/M07 也为 DOWN；其余月份走高为 UP
    if m in (5, 6) or (m == 4 and day == 20):
        px = 2000.0 - i * 2.0
    elif m == 7 and day < 20:
        px = 2000.0 - i * 2.0
    else:
        px = 4000.0 + i * 2.0
    bench_all_diff[d] = {'open': px, 'close': px}

out_diff = build_matched_observation_windows('power_summer', ['600744'], cal, cal_idx, {'600744': seq}, [], 2024, 2024, bench_300=bench_all_diff)

# 场景B：状态未知（无基准 bench_300=None -> 全部事前状态为 UNKNOWN_STATE -> 主配对必为0）
out_unk = build_matched_observation_windows('power_summer', ['600744'], cal, cal_idx, {'600744': seq}, [], 2024, 2024, bench_300=None)

# 场景C：部分匹配（5/6/7 月均为 DOWN，但仅 8 月一个普通月为 DOWN、其余普通月为 UP -> 仅 1 对进主比较，2 对入异状态诊断）
bench_part = {}
for i, d in enumerate(cal):
    m = int(d[5:7])
    day = int(d[8:10])
    if (m == 4 and day == 20) or m in (5, 6, 7):
        px = 2000.0 - i * 2.0
    else:
        px = 4000.0 + i * 2.0
    bench_part[d] = {'open': px, 'close': px}
out_part = build_matched_observation_windows('power_summer', ['600744'], cal, cal_idx, {'600744': seq}, [], 2024, 2024, bench_300=bench_part)

# 验证无合格对照时 S5 裁定必标 EVIDENCE_INCOMPLETE_UNKNOWN（证据不足）
dummy_g = {
    'G00': {'closed_trades': 0, 'mean_trade_return_pct': None, 'profit_factor': 0.0, 'calmar': None},
    'G10': {'closed_trades': 0, 'mean_trade_return_pct': None, 'profit_factor': 0.0, 'calmar': None},
    'G01': {'closed_trades': 10, 'mean_trade_return_pct': 0.1, 'profit_factor': 1.0, 'calmar': 0.1},
    'G11': {'closed_trades': 0, 'mean_trade_return_pct': None, 'total_net_pnl': 0.0, 'profit_factor': 0.0, 'cagr_pct': 0.0, 'max_drawdown_pct': 0.0, 'calmar': None},
}
v_diff = evaluate_direction_verdict('power_summer', 'T1', dummy_g, {'active_years': 0}, {'mean_trade_return_pct': None, 'total_net_pnl': 0.0}, False, pairing_audit=out_diff['pairing_audit'])
v_unk = evaluate_direction_verdict('power_summer', 'T1', dummy_g, {'active_years': 0}, {'mean_trade_return_pct': None, 'total_net_pnl': 0.0}, False, pairing_audit=out_unk['pairing_audit'])

print(json.dumps({
    'diff_primary': out_diff['pairing_audit']['primary_paired_window_count'],
    'diff_fallback': out_diff['pairing_audit']['fallback_diff_state_pair_count'],
    'diff_status': out_diff['pairing_audit']['control_sufficiency_status'],
    'diff_verdict': v_diff['category'],
    'unk_primary': out_unk['pairing_audit']['primary_paired_window_count'],
    'unk_excluded': out_unk['pairing_audit']['unknown_state_excluded_count'],
    'unk_status': out_unk['pairing_audit']['control_sufficiency_status'],
    'unk_verdict': v_unk['category'],
    'part_primary': out_part['pairing_audit']['primary_paired_window_count'],
    'part_fallback': out_part['pairing_audit']['fallback_diff_state_pair_count'],
    'part_all_same': out_part['pairing_audit']['all_primary_same_pre_market_state'],
}))
`));
    // 场景A：全异状态 -> 主配对 0，异状态备用诊断 3，证据不足
    expect(res.diff_primary).toBe(0);
    expect(res.diff_fallback).toBe(3);
    expect(res.diff_status).toBe('INSUFFICIENT_QUALIFIED_CONTROLS');
    expect(res.diff_verdict).toBe('EVIDENCE_INCOMPLETE_UNKNOWN');
    // 场景B：状态未知 -> 主配对 0，状态未知剔除 3，证据不足
    expect(res.unk_primary).toBe(0);
    expect(res.unk_excluded).toBe(3);
    expect(res.unk_status).toBe('INSUFFICIENT_QUALIFIED_CONTROLS');
    expect(res.unk_verdict).toBe('EVIDENCE_INCOMPLETE_UNKNOWN');
    // 场景C：部分匹配 -> 主配对 1（100%同状态），异状态备用诊断 2（绝不混入主比较）
    expect(res.part_primary).toBe(1);
    expect(res.part_fallback).toBe(2);
    expect(res.part_all_same).toBe(true);
  });
});
