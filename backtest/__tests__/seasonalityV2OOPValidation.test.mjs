/** seasonality-v2 中证 500 PIT 零重叠独立扩池验证定向回归（离线合成数据，零网络/数据库副作用）。 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const roots = [];
const scriptsDir = path.resolve('scripts');

function runPy(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seasonality-v2-oop-'));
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

describe('独立扩池零样本重叠与 PIT 边界日硬约束', () => {
  it('严格剔除原 22 股且遵循调整日收市后生效（调入当日不含、调出当日含）', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.oop_csi500_validator import is_pit_member_at, select_zero_overlap_oop_codes

orig_22 = {'600744', '601088', '601086'}
rows = [
    {'code': '600744', 'industry': '电力'},
    {'code': '000027', 'industry': '电力'},
    {'code': '601088', 'industry': '煤炭开采'},
    {'code': '000983', 'industry': '煤炭开采'},
    {'code': '601086', 'industry': '一般零售'},
    {'code': '000501', 'industry': '一般零售'},
]
sel = select_zero_overlap_oop_codes(rows, orig_22)
ivs = [{'effectiveFrom': '2020-06-15', 'effectiveTo': '2022-06-10'}]
print(json.dumps({
    'sel': sel,
    'on_entry_day': is_pit_member_at(ivs, '2020-06-15'),
    'after_entry_day': is_pit_member_at(ivs, '2020-06-16'),
    'on_exit_day': is_pit_member_at(ivs, '2022-06-10'),
    'after_exit_day': is_pit_member_at(ivs, '2022-06-11'),
}))
`));
    expect(res.sel.power_summer).toEqual(['000027']);
    expect(res.sel.coal_heating).toEqual(['000983']);
    expect(res.sel.retail_holiday).toEqual(['000501']);
    expect(res.on_entry_day).toBe(false);
    expect(res.after_entry_day).toBe(true);
    expect(res.on_exit_day).toBe(true);
    expect(res.after_exit_day).toBe(false);
  });

  it('独立扩池链条评估准确区分强复现与未复现，并拒绝传入含原 22 股的重叠池', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.oop_csi500_validator import evaluate_oop_chains

cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'{y}-{m:02d}-{d:02d}' for y in range(2020, 2024) for m in range(1, 13) for d in range(1, 21)
]
tr_p, tr_s = {}, {}
for code in ('000027', '000539'):
    bars, seq = {}, []
    for d in cal:
        m, day = int(d[5:7]), int(d[8:10])
        if m == 7: px = 10.0 + day * 0.15
        elif m == 6: px = 10.0 - day * 0.05
        else: px = 10.0
        b = {'date': d, 'open': px, 'high': px, 'low': px, 'close': px, 'volume': 1000.0}
        bars[d] = b
        seq.append(b)
    tr_p[code], tr_s[code] = bars, seq
bench = {d: {'open': 3000.0 + i * 0.2, 'close': 3000.0 + i * 0.2} for i, d in enumerate(cal)}
mem = {c: [{'effectiveFrom': '2019-01-01', 'effectiveTo': None}] for c in ('000027', '000539')}

out = evaluate_oop_chains(
    {'power_summer': ['000027', '000539'], 'coal_heating': [], 'retail_holiday': []},
    {'600744'}, mem, tr_p, tr_s, cal, bench, bench, [],
)
by_id = {c['chain_id']: c for c in out['chains']}

err_overlap = False
try:
    evaluate_oop_chains(
        {'power_summer': ['600744'], 'coal_heating': [], 'retail_holiday': []},
        {'600744'}, mem, tr_p, tr_s, cal, bench, bench, [],
    )
except ValueError:
    err_overlap = True

print(json.dumps({
    'm07_mean': by_id['power_M07_h10_all']['observation_equal_weight_mean_pct'],
    'm07_spread': by_id['power_M07_h10_all']['paired_spread_vs_ordinary_pp'],
    'm06_verdict': by_id['power_M06_h10_control']['oop_verdict'],
    'err_overlap': err_overlap,
}))
`));
    expect(res.m07_mean).toBeGreaterThan(5.0);
    expect(res.m07_spread).toBeGreaterThan(5.0);
    expect(res.m06_verdict).toBe('NOT_REPLICATED_IN_OOP');
    expect(res.err_overlap).toBe(true);
  });

  it('双状态严格 1-to-1 配对：同大盘不同个股买前状态必须退出配对，仅双状态均同方可配对', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.dual_state_and_replay import build_dual_state_matched_pairs

cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'2020-{m:02d}-{d:02d}' for m in range(1, 13) for d in range(1, 21)
]
cal_index = {d: i for i, d in enumerate(cal)}
bench = {d: {'open': 3000.0 + i * 0.5, 'close': 3000.0 + i * 0.5} for i, d in enumerate(cal)}

def make_stock(dip_months):
    bars, seq = {}, []
    for i, d in enumerate(cal):
        m, day = int(d[5:7]), int(d[8:10])
        px = 10.0 + day * 0.05  # 默认前10日走强 UP_10D_GT_0
        if m in dip_months and day >= 10:
            px = 10.5 - (day - 10) * 0.03  # day=20 时约 10.20 vs day=10 时 10.50 -> -2.86%
        b = {'date': d, 'open': px, 'high': px, 'low': px, 'close': px, 'volume': 1000.0}
        bars[d] = b
        seq.append(b)
    return {'000027': bars}, {'000027': seq}

# 场景 A：仅 7 月锚点（即 6 月末）为温和回踩，其余普通月全为走强 -> M07 必须无匹配退出配对
bars_a, seqs_a = make_stock({6})
out_a = build_dual_state_matched_pairs('power_summer', ['000027'], cal, cal_index, bars_a, seqs_a, [], bench, None, 2020, 2020)
m07_unmatched_a = [u for u in out_a['unmatched'] if u['label'] == 'M07']
m07_paired_a = [p for p in out_a['paired_seasonal'] if p['label'] == 'M07']

# 场景 B：6 月末与 7 月末（8月普通窗锚点）均为温和回踩 -> M07 必须严格 1-to-1 配对 ORD_M08
bars_b, seqs_b = make_stock({6, 7})
out_b = build_dual_state_matched_pairs('power_summer', ['000027'], cal, cal_index, bars_b, seqs_b, [], bench, None, 2020, 2020)
m07_paired_b = [p for p in out_b['paired_seasonal'] if p['label'] == 'M07']

print(json.dumps({
    'a_paired_m07': len(m07_paired_a),
    'a_unmatched_m07_reason': m07_unmatched_a[0]['reason'] if m07_unmatched_a else None,
    'b_paired_m07': len(m07_paired_b),
    'b_matched_ord': m07_paired_b[0]['matched_ordinary_label'] if m07_paired_b else None,
    'b_strict_ok': out_b['strict_dual_state_verified'],
}))
`));
    expect(res.a_paired_m07).toBe(0);
    expect(res.a_unmatched_m07_reason).toBe('NO_SAME_YEAR_DUAL_STATE_ORDINARY_WINDOW');
    expect(res.b_paired_m07).toBe(1);
    expect(res.b_matched_ord).toBe('ORD_M08');
    expect(res.b_strict_ok).toBe(true);
  });

  it('固定观察期逐年事前重放：准确统计假启动、漏判（>=+2%）、等待日数与扣费结果', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.dual_state_and_replay import run_yearly_preknown_after_cost_replay

cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'{y}-{m:02d}-{d:02d}' for y in (2020, 2021) for m in range(1, 13) for d in range(1, 21)
]
bars, seq = {}, []
for d in cal:
    y, m, day = int(d[:4]), int(d[5:7]), int(d[8:10])
    px = 10.0 + day * 0.05  # 默认前10日走强 UP_10D_GT_0
    if y == 2020 and m == 7:
        px = 11.0 + day * 0.12
    elif y == 2021 and m == 6 and day >= 10:
        px = 10.5 - (day - 10) * 0.03
    elif y == 2021 and m == 7:
        px = 10.2 - day * 0.09
    b = {'date': d, 'open': px, 'high': px, 'low': px, 'close': px, 'volume': 100000.0}
    bars[d] = b
    seq.append(b)

bench = {d: {'open': 3000.0, 'close': 3000.0} for d in cal}
raw_p, hfq_p = {'600744': bars}, {'600744': bars}
raw_dates = {'600744': list(cal)}
hfq_seqs = {'600744': seq}
ca = {'600744': {}}

out = run_yearly_preknown_after_cost_replay(
    {'power_summer': ['600744'], 'coal_heating': [], 'retail_holiday': []},
    cal, raw_p, raw_dates, hfq_p, hfq_seqs, ca, bench, bench, [],
)
p7 = [r for r in out['replays'] if r['replay_id'] == 'power_M07_h10'][0]
m1 = p7['mode1_anchor_pre10d_filter']
print(json.dumps({
    'm1_obs': m1['observation_windows'],
    'm1_untrig': m1['untriggered_cash_windows'],
    'm1_wait': m1['avg_wait_trading_days'],
    'm1_false_loss': m1['false_start_net_loss_count'],
    'm1_false_mae5': m1['false_start_mae_le_minus5_count'],
    'm1_miss_ge2': m1['missed_anchor_ge2pct_count'],
    'm1_fees': m1['after_cost_account']['total_fees_paid'],
    'm1_pnl': m1['after_cost_account']['total_net_pnl'],
}))
`));
    expect(res.m1_obs).toBe(2);
    expect(res.m1_untrig).toBe(1);
    expect(res.m1_wait).toBe(0);
    expect(res.m1_false_loss).toBe(1);
    expect(res.m1_false_mae5).toBe(1);
    expect(res.m1_miss_ge2).toBe(1);
    expect(res.m1_fees).toBeGreaterThan(0);
    expect(res.m1_pnl).toBeLessThan(0);
  });

  it('P1 识别诊断：分开统计未参与与参与太晚，覆盖“锚点赚晚买亏”与“锚点亏后期出行情”两类反例', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.dual_state_and_replay import run_yearly_preknown_after_cost_replay

cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'{y}-{m:02d}-{d:02d}' for y in (2020, 2021) for m in range(1, 13) for d in range(1, 21)
]
bars, seq = {}, []
for i, d in enumerate(cal):
    y, m, day = int(d[:4]), int(d[5:7]), int(d[8:10])
    px = 10.0 + i * 0.01  # 平滑微涨，默认前10日走强 UP_10D_GT_0
    if y == 2020 and m == 7:
        base = 10.0 + cal.index('2020-06-20') * 0.01
        if day <= 5:
            px = base * (1.0 + 0.015 * day)  # day=5 约 +7.5%
        elif day == 6:
            px = base * 0.992                # vs 10交易日前 约 -1.2% -> 温和回踩触发模式2
        elif day <= 10:
            px = base * 1.06                 # 第10日收 +6.0%（锚点10日扣费后净赚 > +4%）
        else:
            px = base * (0.98 - 0.012 * (day - 10))  # 晚买后持续下跌 -> 净亏
    elif y == 2021 and m == 7:
        base = 10.0 + cal.index('2021-06-20') * 0.01
        if day <= 10:
            px = base * (1.0 - 0.012 * day)  # 前10日跌 -12%（锚点10日亏）
        else:
            px = base * (0.88 + 0.014 * (day - 10))  # 后期反弹 > +15%（观察期出行情）
    b = {'date': d, 'open': px, 'high': px, 'low': px, 'close': px, 'volume': 100000.0}
    bars[d] = b
    seq.append(b)

bench = {d: {'open': 3000.0, 'close': 3000.0} for d in cal}
out = run_yearly_preknown_after_cost_replay(
    {'power_summer': ['600744'], 'coal_heating': [], 'retail_holiday': []},
    cal, {'600744': bars}, {'600744': list(cal)}, {'600744': bars}, {'600744': seq}, {'600744': {}}, bench, bench, [],
)
p7 = [r for r in out['replays'] if r['replay_id'] == 'power_M07_h10'][0]
m2 = p7['mode2_intra_window_first_hit']
y2020 = [x for x in m2['yearly_replay'] if x['year'] == 2020][0]
y2021 = [x for x in m2['yearly_replay'] if x['year'] == 2021][0]
print(json.dumps({
    'm2_non_part_ge2': m2['missed_non_participation']['anchor_ge2pct_count'],
    'm2_late_ge2_loss': m2['late_entry_degradation']['anchor_ge2_mode_loss_count'],
    'm2_late_pnl_diff': m2['late_entry_degradation']['anchor_ge2_mode_loss_pnl_diff'],
    'm2_y2020_late': y2020['late_entry_anchor_ge2_mode_loss_count'],
    'm2_y2020_wait': y2020['avg_wait_days'],
    'm2_obs_rally5': m2['obs_path_diagnostics']['obs_period_rally_ge5pct_windows'],
    'm2_anchor_loss_later_rally': m2['obs_path_diagnostics']['anchor_loss_but_later_rally_windows'],
    'm2_y2021_later_rally': y2021['anchor_loss_but_later_rally_count'],
    'is_ex_post': m2['obs_path_diagnostics']['isExPostDiagnosticLabelOnly'],
}))
`));
    expect(res.m2_non_part_ge2).toBe(0);
    expect(res.m2_late_ge2_loss).toBe(1);
    expect(res.m2_late_pnl_diff).toBeLessThan(0);
    expect(res.m2_y2020_late).toBe(1);
    expect(res.m2_y2020_wait).toBeGreaterThan(0);
    expect(res.m2_obs_rally5).toBeGreaterThanOrEqual(1);
    expect(res.m2_anchor_loss_later_rally).toBe(1);
    expect(res.m2_y2021_later_rally).toBe(1);
    expect(res.is_ex_post).toBe(true);
  });

  it('P2 普通窗 PIT 成员资格：调入当日不含、调出次日不含，无合格普通窗时退回未匹配', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.dual_state_and_replay import build_dual_state_matched_pairs

cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'2020-{m:02d}-{d:02d}' for m in range(1, 13) for d in range(1, 21)
]
cal_index = {d: i for i, d in enumerate(cal)}
bench = {d: {'open': 3000.0 + i * 0.5, 'close': 3000.0 + i * 0.5} for i, d in enumerate(cal)}
bars, seq = {}, []
for i, d in enumerate(cal):
    px = 10.0 + i * 0.01
    b = {'date': d, 'open': px, 'high': px, 'low': px, 'close': px, 'volume': 1000.0}
    bars[d] = b
    seq.append(b)

mem_only_m07 = {'000027': [{'effectiveFrom': '2020-06-01', 'effectiveTo': '2020-07-19'}]}
out_block = build_dual_state_matched_pairs('power_summer', ['000027'], cal, cal_index, {'000027': bars}, {'000027': seq}, [], bench, mem_only_m07, 2020, 2020)

mem_inc_m08 = {'000027': [{'effectiveFrom': '2020-06-01', 'effectiveTo': '2020-07-20'}]}
out_allow = build_dual_state_matched_pairs('power_summer', ['000027'], cal, cal_index, {'000027': bars}, {'000027': seq}, [], bench, mem_inc_m08, 2020, 2020)

print(json.dumps({
    'block_m07_paired': len([p for p in out_block['paired_seasonal'] if p['label'] == 'M07']),
    'block_pit_ord_ex': out_block['pit_excluded_ordinary_count'],
    'block_strict_ord_pit': out_block['strict_ordinary_pit_verified'],
    'allow_m07_paired': len([p for p in out_allow['paired_seasonal'] if p['label'] == 'M07']),
    'allow_m07_ord': [p['matched_ordinary_label'] for p in out_allow['paired_seasonal'] if p['label'] == 'M07'],
    'allow_strict_ord_pit': out_allow['strict_ordinary_pit_verified'],
}))
`));
    expect(res.block_m07_paired).toBe(0);
    expect(res.block_pit_ord_ex).toBeGreaterThan(0);
    expect(res.block_strict_ord_pit).toBe(true);
    expect(res.allow_m07_paired).toBe(1);
    expect(res.allow_m07_ord).toEqual(['ORD_M08']);
    expect(res.allow_strict_ord_pit).toBe(true);
  });

  it('P2 真实交易日历等待天数：覆盖零等待、中途缺 1 日与连续缺 3 日报价场景', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.dual_state_and_replay import run_yearly_preknown_after_cost_replay

cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'{y}-{m:02d}-{d:02d}' for y in (2020, 2021, 2022) for m in range(1, 13) for d in range(1, 21)
]
bars, seq = {}, []
for i, d in enumerate(cal):
    y, m, day = int(d[:4]), int(d[5:7]), int(d[8:10])
    # 2020-07：锚点(2020-06-20)即满足回踩 -> 零等待(0日)
    # 2021-07：中途缺1日(2021-07-02 停牌)，2021-07-04 首次命中回踩 -> 真实日历等待 = 4日（过滤序号仅3日）
    # 2022-07：连续缺3日(2022-07-02/03/04 停牌)，2022-07-06 首次命中回踩 -> 真实日历等待 = 6日（过滤序号仅3日）
    if (y == 2021 and m == 7 and day == 2) or (y == 2022 and m == 7 and day in (2, 3, 4)):
        continue
    px = 10.0 + i * 0.01  # 平滑微涨，默认前10日走强
    if y == 2020 and m == 6 and day == 20:
        px = (10.0 + (i - 10) * 0.01) * 0.98
    elif y == 2021 and m == 7 and day == 4:
        px = (10.0 + (i - 10) * 0.01) * 0.98
    elif y == 2022 and m == 7 and day == 6:
        px = (10.0 + (i - 10) * 0.01) * 0.98
    b = {'date': d, 'open': px, 'high': px, 'low': px, 'close': px, 'volume': 100000.0}
    bars[d] = b
    seq.append(b)

bench = {d: {'open': 3000.0, 'close': 3000.0} for d in cal}
out = run_yearly_preknown_after_cost_replay(
    {'power_summer': ['600744'], 'coal_heating': [], 'retail_holiday': []},
    cal, {'600744': bars}, {'600744': sorted(bars.keys())}, {'600744': bars}, {'600744': seq}, {'600744': {}}, bench, bench, [],
)
p7 = [r for r in out['replays'] if r['replay_id'] == 'power_M07_h10'][0]
yr = {x['year']: x['avg_wait_days'] for x in p7['mode2_intra_window_first_hit']['yearly_replay']}
print(json.dumps({'w2020': yr[2020], 'w2021': yr[2021], 'w2022': yr[2022]}))
`));
    expect(res.w2020).toBe(0);
    expect(res.w2021).toBe(4);
    expect(res.w2022).toBe(6);
  });

  it('P1 路径诊断四反例：末日独涨、开盘跳高后横盘、缺报价标记不完整、盈利但未参与目标波段', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.obs_path_diagnostics import (
    compute_obs_window_path,
    compute_trade_space_metrics,
    did_trade_capture_target_rally,
    get_actual_obs_trading_dates,
)

cal = [f'2020-06-{d:02d}' for d in range(1, 21)] + [f'2020-07-{d:02d}' for d in range(1, 21)]
cal_index = {d: i for i, d in enumerate(cal)}
obs_jul = get_actual_obs_trading_dates('power_summer', 2020, 'M07', cal, cal_index, {})

# 反例 1：7月仅最后一个交易日（2020-07-20）上涨 6%
bars1 = {d: {'open': 10.0, 'close': 10.6 if d == '2020-07-20' else 10.0} for d in cal}
p1 = compute_obs_window_path(bars1, obs_jul)

# 反例 2：6月20日收10.0，7月1日开盘跳高至10.6后7月全程横盘
bars2 = {d: {'open': 10.6 if d.startswith('2020-07') else 10.0, 'close': 10.6 if d.startswith('2020-07') else 10.0} for d in cal}
p2 = compute_obs_window_path(bars2, obs_jul)
sp2 = compute_trade_space_metrics(bars2, '2020-06-20', '2020-06-20', '2020-07-01', p2)

# 反例 3：观察期内缺失 2020-07-10 报价
bars3 = {d: {'open': 10.0, 'close': 10.0} for d in cal if d != '2020-07-10'}
p3 = compute_obs_window_path(bars3, obs_jul)

# 反例 4：前5日微涨（交易 07-01 买、07-05 卖盈利 +2%），后期 07-11~07-18 拉升 +12%
bars4 = {}
for d in cal:
    if d.startswith('2020-07'):
        day = int(d[8:10])
        if day <= 5:
            px = 10.0 + day * 0.05
        elif day <= 10:
            px = 10.0
        elif day <= 18:
            px = 10.0 + (day - 10) * 0.15
        else:
            px = 11.2
    else:
        px = 10.0
    bars4[d] = {'open': px, 'close': px}
p4 = compute_obs_window_path(bars4, obs_jul)
early_win_trade = {'entry_date': '2020-07-01', 'exit_date': '2020-07-05', 'net_return_pct': 1.8}
late_win_trade = {'entry_date': '2020-07-11', 'exit_date': '2020-07-18', 'net_return_pct': 9.5}

print(json.dumps({
    'obs_first': obs_jul[0],
    'obs_last': obs_jul[-1],
    'c1_has_rally': p1['has_rally_ge5pct'],
    'c1_rally_pct': p1['obs_low_to_high_rally_pct'],
    'c1_end': p1['rally_end_date'],
    'c2_has_rally': p2['has_rally_ge5pct'],
    'c2_rally_pct': p2['obs_low_to_high_rally_pct'],
    'c2_sig_space': sp2['post_signal_close_remaining_upside_pct'],
    'c2_open_space': sp2['post_entry_open_participable_upside_pct'],
    'c3_complete': p3['path_complete'],
    'c3_miss_cnt': p3['missing_quote_count'],
    'c3_miss_dates': p3['missing_quote_dates'],
    'c4_has_rally': p4['has_rally_ge5pct'],
    'c4_start': p4['rally_start_date'],
    'c4_end': p4['rally_end_date'],
    'c4_early_captured': did_trade_capture_target_rally(early_win_trade, p4, bars4),
    'c4_late_captured': did_trade_capture_target_rally(late_win_trade, p4, bars4),
}))
`));
    expect(res.obs_first).toBe('2020-07-01');
    expect(res.obs_last).toBe('2020-07-20');
    expect(res.c1_has_rally).toBe(true);
    expect(res.c1_rally_pct).toBeCloseTo(6.0, 2);
    expect(res.c1_end).toBe('2020-07-20');
    expect(res.c2_has_rally).toBe(false);
    expect(res.c2_rally_pct).toBe(0);
    expect(res.c2_sig_space).toBeCloseTo(6.0, 2);
    expect(res.c2_open_space).toBe(0);
    expect(res.c3_complete).toBe(false);
    expect(res.c3_miss_cnt).toBe(1);
    expect(res.c3_miss_dates).toEqual(['2020-07-10']);
    expect(res.c4_has_rally).toBe(true);
    expect(res.c4_early_captured).toBe(false);
    expect(res.c4_late_captured).toBe(true);
  });

  it('独立零售池原始价扣费验证入口：拦截重叠股并完整执行 PIT 与扣费重放', () => {
    const res = JSON.parse(runPy(`
from verify_seasonality_v2_retail_oop_cost import run_retail_oop_after_cost_validation

cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'2020-{m:02d}-{d:02d}' for m in range(1, 13) for d in range(1, 21)
]
bars, seq = {}, []
for i, d in enumerate(cal):
    px = 10.0 + i * 0.02
    b = {'date': d, 'open': px, 'high': px, 'low': px, 'close': px, 'volume': 200000.0}
    bars[d] = b
    seq.append(b)
bench = {d: {'open': 3000.0 + i * 0.5, 'close': 3000.0 + i * 0.5} for i, d in enumerate(cal)}
hol = [{'year': 2020, 'holiday': '国庆', 'last_trading_day': '2020-09-20'}]
mem = {'002187': [{'effectiveFrom': '2019-01-01', 'effectiveTo': None}]}

overlap_err = False
try:
    run_retail_oop_after_cost_validation(
        {'601086'}, ['601086'], mem, {'601086': bars}, {'601086': cal},
        {'601086': bars}, {'601086': seq}, {'601086': {}}, cal, bench, bench, hol,
    )
except ValueError:
    overlap_err = True

out = run_retail_oop_after_cost_validation(
    {'601086'}, ['002187'], mem, {'002187': bars}, {'002187': cal},
    {'002187': bars}, {'002187': seq}, {'002187': {}}, cal, bench, bench, hol,
)
nat = [x for x in out['after_cost_replays'] if x['replay_id'] == 'retail_oop_national_h5'][0]
print(json.dumps({
    'overlap_err': overlap_err,
    'zero_overlap': out['zero_overlap_verified'],
    'm1_trades': nat['mode1_anchor_pre10d_filter']['after_cost_account']['closed_trades'],
    'm1_fees': nat['mode1_anchor_pre10d_filter']['after_cost_account']['total_fees_paid'],
    'st_known': out['st_history_known'],
}))
`));
    expect(res.overlap_err).toBe(true);
    expect(res.zero_overlap).toBe(true);
    expect(res.m1_trades).toBe(1);
    expect(res.m1_fees).toBeGreaterThan(0);
    expect(res.st_known).toBe(false);
  });

  it('P1 ST 完整性：覆盖空字段、短行、查询中断与盲信快照布尔值的反例拦截', () => {
    const res = JSON.parse(runPy(`
from fetch_seasonality_retail17_baostock import parse_baostock_bar_rows, collect_baostock_resultset
from verify_seasonality_v2_retail_oop_cost import audit_snapshot_st_coverage

# 反例 1：isST 为空字符串 -> 必须计入 st_unknown_dates 且 st_complete=False
r_empty = parse_baostock_bar_rows([
    ['2020-01-02', '10', '10.2', '9.9', '10.1', '1000', '1', '0'],
    ['2020-01-03', '10.1', '10.3', '10.0', '10.2', '1000', '1', ''],
], include_st=True)

# 反例 2：短行（不足 8 列）-> 必须计入 st_unknown_dates 且 st_complete=False
r_short = parse_baostock_bar_rows([
    ['2020-01-02', '10', '10.2', '9.9', '10.1', '1000', '1'],
], include_st=True)

# 正常例：逐日显式 0/1 完整覆盖 -> st_complete=True
r_ok = parse_baostock_bar_rows([
    ['2020-01-02', '10', '10.2', '9.9', '10.1', '1000', '1', '0'],
    ['2020-01-03', '10.1', '10.3', '10.0', '10.2', '1000', '1', '1'],
], include_st=True)

# 反例 3：查询中途中断（error_code 变为非 0）-> 必须抛错阻断
class BrokenRS:
    def __init__(self):
        self.error_code = '0'
        self.error_msg = ''
        self._i = 0
    def next(self):
        self._i += 1
        if self._i == 1:
            return True
        self.error_code = '-1'
        self.error_msg = 'socket interrupted'
        return False
    def get_row_data(self):
        return ['2020-01-02', '10', '10.2', '9.9', '10.1', '1000', '1', '0']

interrupted_err = False
try:
    collect_baostock_resultset(BrokenRS(), 'sz.002187', include_st=True)
except RuntimeError:
    interrupted_err = True

# 反例 4：快照仅声明 st_history_known=True 但缺少 st_daily -> 审计必须降级为 False
audit_fake = audit_snapshot_st_coverage({'st_history_known': True, 'raw_bars': {'002187': [{'date': '2020-01-02'}]}}, ['002187'])
audit_real = audit_snapshot_st_coverage({
    'st_history_known': False,
    'stock_basics': {'002187': {'ipo_date': '2007-11-22', 'out_date': None}},
    'raw_bars': {'002187': [{'date': '2020-01-02'}, {'date': '2020-01-03'}]},
    'st_daily': {'002187': {'2020-01-02': 0, '2020-01-03': 1}},
    'st_audit': {'002187': {'st_unknown_dates': []}},
}, ['002187'], calendar=['2020-01-02', '2020-01-03'], audit_start='2020-01-02', audit_end='2020-01-03')

print(json.dumps({
    'empty_complete': r_empty['st_complete'],
    'empty_unk': r_empty['st_unknown_dates'],
    'short_complete': r_short['st_complete'],
    'short_unk': r_short['st_unknown_dates'],
    'ok_complete': r_ok['st_complete'],
    'ok_zero': r_ok['st_zero_days'],
    'ok_one': r_ok['st_one_days'],
    'interrupted_err': interrupted_err,
    'audit_fake_known': audit_fake['st_history_known'],
    'audit_real_known': audit_real['st_history_known'],
    'audit_real_zero': audit_real['st_zero_days_total'],
    'audit_real_one': audit_real['st_one_days_total'],
}))
`));
    expect(res.empty_complete).toBe(false);
    expect(res.empty_unk).toEqual(['2020-01-03']);
    expect(res.short_complete).toBe(false);
    expect(res.short_unk).toEqual(['2020-01-02']);
    expect(res.ok_complete).toBe(true);
    expect(res.ok_zero).toBe(1);
    expect(res.ok_one).toBe(1);
    expect(res.interrupted_err).toBe(true);
    expect(res.audit_fake_known).toBe(false);
    expect(res.audit_real_known).toBe(true);
    expect(res.audit_real_zero).toBe(1);
    expect(res.audit_real_one).toBe(1);
  });

  it('P2 公司行动单位适配：每股正确转每10股，并在持仓期除权派息日真实入账现金分红与送转股', () => {
    const res = JSON.parse(runPy(`
from verify_seasonality_v2_retail_oop_cost import adapt_corp_actions_for_s3, run_retail_oop_after_cost_validation

ca_adapted = adapt_corp_actions_for_s3([{
    'code': '002187', 'ex_date': '2020-09-03', 'pay_date': '2020-09-04',
    'cash_dividend_per_share': 0.5, 'bonus_shares_per_share': 0.2, 'transfer_shares_per_share': 0.3,
}])
ca_row = ca_adapted['2020-09-03'][0]

# 构造 2020 国庆窗：锚点 2020-08-20，入场 2020-09-01，持仓 5 日至 2020-09-05，中途 2020-09-03 发生 10 派 5 送 2 转 3
cal = [f'2019-12-{d:02d}' for d in range(1, 21)] + [
    f'2020-{m:02d}-{d:02d}' for m in range(1, 13) for d in range(1, 21)
]
bars, seq = {}, []
for i, d in enumerate(cal):
    px = 10.0 + i * 0.01
    # 除权日 2020-09-03 及之后原始价按 (p - 0.5) / 1.5 除权
    raw_px = (px - 0.5) / 1.5 if d >= '2020-09-03' else px
    b = {'date': d, 'open': raw_px, 'high': raw_px, 'low': raw_px, 'close': raw_px, 'volume': 200000.0}
    bars[d] = b
    seq.append({'date': d, 'open': px, 'high': px, 'low': px, 'close': px, 'volume': 200000.0})

hfq_map = {b['date']: b for b in seq}
bench = {d: {'open': 3000.0 + i * 0.5, 'close': 3000.0 + i * 0.5} for i, d in enumerate(cal)}
hol = [{'year': 2020, 'holiday': '国庆', 'last_trading_day': '2020-09-20'}]
mem = {'002187': [{'effectiveFrom': '2019-01-01', 'effectiveTo': None}]}

out = run_retail_oop_after_cost_validation(
    {'601086'}, ['002187'], mem, {'002187': bars}, {'002187': cal},
    {'002187': hfq_map}, {'002187': seq}, {'002187': ca_adapted}, cal, bench, bench, hol,
)
nat = [x for x in out['after_cost_replays'] if x['replay_id'] == 'retail_oop_national_h5'][0]
ac = nat['mode1_anchor_pre10d_filter']['after_cost_account']
print(json.dumps({
    'cash_per_10': ca_row['cash_per_10'],
    'bonus_per_10': ca_row['bonus_per_10'],
    'split_per_10': ca_row['split_per_10'],
    'pay_date': ca_row['pay_date'],
    'div_received': ac['total_cash_dividends'],
    'net_ret': ac['mean_trade_return_pct'],
    'forward_year': out['forward_observation_start_year'],
}))
`));
    expect(res.cash_per_10).toBe(5);
    expect(res.bonus_per_10).toBe(2);
    expect(res.split_per_10).toBe(3);
    expect(res.pay_date).toBe('2020-09-04');
    expect(res.div_received).toBeGreaterThan(1000);
    expect(res.net_ret).toBeGreaterThan(-1);
    expect(res.forward_year).toBe(2027);
  });

  it('P2 ST 日历分母审计：拦截“报价与 ST 同时缺失一天”与“停牌日 ST 未知”，并区分全量逐日状态数与可成交报价日数', () => {
    const res = JSON.parse(runPy(`
from verify_seasonality_v2_retail_oop_cost import audit_snapshot_st_coverage

cal = ['2020-08-31', '2020-09-01', '2020-09-02', '2020-09-03']
basics = {'002187': {'ipo_date': '2007-11-22', 'out_date': None}}

# 反例 1：2020-09-01 原始报价与 st_daily 同时被删除 -> 必须按交易日历检出缺日并判 False
snap_drop_both = {
    'stock_basics': basics,
    'raw_bars': {'002187': [{'date': '2020-08-31'}, {'date': '2020-09-02'}, {'date': '2020-09-03'}]},
    'st_daily': {'002187': {'2020-08-31': 0, '2020-09-02': 0, '2020-09-03': 0}},
    'st_audit': {'002187': {'st_unknown_dates': []}},
}
a_drop = audit_snapshot_st_coverage(snap_drop_both, ['002187'], calendar=cal, audit_start='2020-08-31', audit_end='2020-09-03')

# 反例 2：2020-09-02 停牌（无 raw_bars），且停牌日 ST 状态未知（不在 st_daily）-> 必须判 False
snap_susp_unk = {
    'stock_basics': basics,
    'raw_bars': {'002187': [{'date': '2020-08-31'}, {'date': '2020-09-01'}, {'date': '2020-09-03'}]},
    'st_daily': {'002187': {'2020-08-31': 0, '2020-09-01': 0, '2020-09-03': 0}},
    'st_audit': {'002187': {'st_unknown_dates': ['2020-09-02']}},
}
a_susp_unk = audit_snapshot_st_coverage(snap_susp_unk, ['002187'], calendar=cal, audit_start='2020-08-31', audit_end='2020-09-03')

# 正常例：2020-09-02 停牌（无 raw_bars），但 st_daily 显式记录为 0 -> 通过，且全量状态数 4 != 可成交报价日数 3
snap_susp_ok = {
    'stock_basics': basics,
    'raw_bars': {'002187': [{'date': '2020-08-31'}, {'date': '2020-09-01'}, {'date': '2020-09-03'}]},
    'st_daily': {'002187': {'2020-08-31': 0, '2020-09-01': 0, '2020-09-02': 0, '2020-09-03': 0}},
    'st_audit': {'002187': {'st_unknown_dates': []}},
}
a_susp_ok = audit_snapshot_st_coverage(snap_susp_ok, ['002187'], calendar=cal, audit_start='2020-08-31', audit_end='2020-09-03')

print(json.dumps({
    'drop_known': a_drop['st_history_known'],
    'drop_miss_cal': a_drop['missing_calendar_st_days_total'],
    'susp_unk_known': a_susp_unk['st_history_known'],
    'susp_unk_miss_cal': a_susp_unk['missing_calendar_st_days_total'],
    'ok_known': a_susp_ok['st_history_known'],
    'ok_all_states': a_susp_ok['st_all_daily_states_total'],
    'ok_bar_days': a_susp_ok['st_tradable_bar_days_total'],
}))
`));
    expect(res.drop_known).toBe(false);
    expect(res.drop_miss_cal).toBe(1);
    expect(res.susp_unk_known).toBe(false);
    expect(res.susp_unk_miss_cal).toBe(1);
    expect(res.ok_known).toBe(true);
    expect(res.ok_all_states).toBe(4);
    expect(res.ok_bar_days).toBe(3);
  });

  it('P2 ST 独立存续区间边界：拦截首日缺失、末日缺失与缺存续元数据，放行正常上市与退市边界', () => {
    const res = JSON.parse(runPy(`
from verify_seasonality_v2_retail_oop_cost import audit_snapshot_st_coverage

cal = ['2020-08-31', '2020-09-01', '2020-09-02', '2020-09-03']
basics_full = {'002187': {'ipo_date': '2007-11-22', 'out_date': None}}

# 反例 1：首日（2020-08-31）同时缺报价与 ST -> 必须拦截（不可因数据自身缩短区间而放行）
snap_miss_first = {
    'stock_basics': basics_full,
    'raw_bars': {'002187': [{'date': '2020-09-01'}, {'date': '2020-09-02'}, {'date': '2020-09-03'}]},
    'st_daily': {'002187': {'2020-09-01': 0, '2020-09-02': 0, '2020-09-03': 0}},
}
a_first = audit_snapshot_st_coverage(snap_miss_first, ['002187'], calendar=cal, audit_start='2020-08-31', audit_end='2020-09-03')

# 反例 2：末日（2020-09-03）同时缺报价与 ST -> 必须拦截（复现删除 2025-12-31 反例）
snap_miss_last = {
    'stock_basics': basics_full,
    'raw_bars': {'002187': [{'date': '2020-08-31'}, {'date': '2020-09-01'}, {'date': '2020-09-02'}]},
    'st_daily': {'002187': {'2020-08-31': 0, '2020-09-01': 0, '2020-09-02': 0}},
}
a_last = audit_snapshot_st_coverage(snap_miss_last, ['002187'], calendar=cal, audit_start='2020-08-31', audit_end='2020-09-03')

# 反例 3：缺少独立上市/退市存续元数据 -> 必须标 UNVERIFIED_MISSING_LIFECYCLE_METADATA 且 known=False
snap_no_meta = {
    'raw_bars': {'002187': [{'date': d} for d in cal]},
    'st_daily': {'002187': {d: 0 for d in cal}},
}
a_no_meta = audit_snapshot_st_coverage(snap_no_meta, ['002187'], calendar=cal, audit_start='2020-08-31', audit_end='2020-09-03')

# 正常边界：2020-09-01 上市、2020-09-02 退市 -> 仅要求覆盖 09-01 与 09-02 两日
snap_ipo_delist = {
    'stock_basics': {'002187': {'ipo_date': '2020-09-01', 'out_date': '2020-09-02'}},
    'raw_bars': {'002187': [{'date': '2020-09-01'}, {'date': '2020-09-02'}]},
    'st_daily': {'002187': {'2020-09-01': 0, '2020-09-02': 0}},
}
a_ipo_delist = audit_snapshot_st_coverage(snap_ipo_delist, ['002187'], calendar=cal, audit_start='2020-08-31', audit_end='2020-09-03')

print(json.dumps({
    'first_known': a_first['st_history_known'],
    'first_miss': a_first['missing_calendar_st_days_total'],
    'last_known': a_last['st_history_known'],
    'last_miss': a_last['missing_calendar_st_days_total'],
    'no_meta_known': a_no_meta['st_history_known'],
    'no_meta_status': a_no_meta['st_coverage_status'],
    'ipo_delist_known': a_ipo_delist['st_history_known'],
    'ipo_delist_miss': a_ipo_delist['missing_calendar_st_days_total'],
}))
`));
    expect(res.first_known).toBe(false);
    expect(res.first_miss).toBe(1);
    expect(res.last_known).toBe(false);
    expect(res.last_miss).toBe(1);
    expect(res.no_meta_known).toBe(false);
    expect(res.no_meta_status).toBe('UNVERIFIED_MISSING_LIFECYCLE_METADATA');
    expect(res.ipo_delist_known).toBe(true);
    expect(res.ipo_delist_miss).toBe(0);
  });
});
