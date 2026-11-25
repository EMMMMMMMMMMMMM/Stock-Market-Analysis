/** seasonality-v2 信息可用时间、原始价撮合、公司行动、交易限制、留一与防未来函数定向回归；离线无数据库/网络副作用。 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const roots = [];
const scriptsDir = path.resolve('scripts');

function runPy(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seasonality-v2-test-'));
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

describe('S0 信息可用时间修复', () => {
  it('仅日期节点无盘前证据一律顺延至下一实际交易日开盘（覆盖 P09/P14 类场景）', () => {
    const res = JSON.parse(runPy(`
from seasonality_v2.s0_protocol_and_adapt import resolve_usable_trade_date
cal = ['2026-04-09', '2026-04-10', '2026-04-13', '2026-04-29', '2026-04-30']
r_date_only = resolve_usable_trade_date('2026-04-10', None, '仅日期', cal)
r_pre = resolve_usable_trade_date('2026-04-10', '08:26', '分钟', cal)
r_intra = resolve_usable_trade_date('2026-04-10', '09:40', '分钟', cal)
r_after = resolve_usable_trade_date('2026-04-10', '15:16', '分钟', cal)
r_weekend = resolve_usable_trade_date('2026-04-11', '08:00', '分钟', cal)
print(json.dumps({'date_only': r_date_only, 'pre': r_pre, 'intra': r_intra, 'after': r_after, 'weekend': r_weekend}))
`));
    expect(res.date_only.earliest_usable_trade_date).toBe('2026-04-13');
    expect(res.date_only.usable_session).toBe('NEXT_TRADING_DAY_OPEN');
    expect(res.pre.earliest_usable_trade_date).toBe('2026-04-10');
    expect(res.pre.usable_session).toBe('SAME_DAY_OPEN');
    expect(res.intra.earliest_usable_trade_date).toBe('2026-04-13');
    expect(res.after.earliest_usable_trade_date).toBe('2026-04-13');
    expect(res.weekend.earliest_usable_trade_date).toBe('2026-04-13');
  });
});

describe('S3 原始价撮合、公司行动与交易限制', () => {
  const baseSetup = `
from seasonality_v2.s3_execution_engine import execute_single_signal, calc_sell_cost
cal = ['2024-06-03', '2024-06-04', '2024-06-05', '2024-06-06', '2024-06-07', '2024-06-11', '2024-06-12']
cal_idx = {d: i for i, d in enumerate(cal)}
raw = {d: {'open': 10.0, 'high': 10.5, 'low': 9.8, 'close': 10.0} for d in cal}
hfq = {d: {'open': 50.0, 'high': 52.0, 'low': 49.0, 'close': 50.0} for d in cal}
b300 = {d: {'open': 3500.0, 'close': 3500.0} for d in cal}
b985 = {d: {'open': 4200.0, 'close': 4200.0} for d in cal}
`;

  it('次日原始开盘买入计第1日、第5日收盘退出，并独立入账持有期分红与送股', () => {
    const r = JSON.parse(runPy(`${baseSetup}
# 2024-06-03 信号 -> 2024-06-04 开盘10元买3000股(30000元)，2024-06-06除权10送2派5元，2024-06-11(第5日)原始收盘10元卖出
ca = {'2024-06-06': [{'cash_per_10': 5.0, 'bonus_per_10': 2.0, 'split_per_10': 0.0}]}
res = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw, sorted(raw), hfq, ca, b300, b985, 30000.0, 0.0)
print(json.dumps(res))
`));
    expect(r.status).toBe('FILLED');
    expect(r.entry_date).toBe('2024-06-04');
    expect(r.actual_exit_date).toBe('2024-06-11');
    expect(r.actual_held_trading_days).toBe(5);
    expect(r.shares_entry).toBe(3000);
    expect(r.shares_exit).toBe(3600);
    expect(r.cash_dividends).toBe(1500);
    // 卖出 3600*10=36000 + 分红 1500 - 买入 30000 - 费用 > 7400
    expect(r.net_pnl).toBeGreaterThan(7400);
  });

  it('分段印花税：2023-08-28前卖出千1.0，之后千0.5，佣金最低5元', () => {
    const r = JSON.parse(runPy(`
from seasonality_v2.s3_execution_engine import calc_sell_cost, calc_buy_cost
c_before = calc_sell_cost(100000.0, '2023-08-25')
c_after = calc_sell_cost(100000.0, '2023-08-28')
c_min_buy = calc_buy_cost(1000.0)
print(json.dumps({'before': round(c_before, 4), 'after': round(c_after, 4), 'min_buy': round(c_min_buy, 4)}))
`));
    // 100000 * (0.00025 + 0.00001 + 0.001) = 126.0 vs 76.0
    expect(r.before).toBe(126);
    expect(r.after).toBe(76);
    // 最低佣金 5 元 + 过户费 0.01 = 5.01
    expect(r.min_buy).toBe(5.01);
  });

  it('入场日开盘涨停拒单，入场日缺bar拒单且标明原因未知', () => {
    const r = JSON.parse(runPy(`${baseSetup}
raw_up = dict(raw)
raw_up['2024-06-04'] = {'open': 11.0, 'high': 11.0, 'low': 11.0, 'close': 11.0}
r_up = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_up, sorted(raw_up), hfq, {}, b300, b985, 30000.0, 0.0)
raw_miss = {k: v for k, v in raw.items() if k != '2024-06-04'}
r_miss = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_miss, sorted(raw_miss), hfq, {}, b300, b985, 30000.0, 0.0)
print(json.dumps({'up': r_up, 'miss': r_miss}))
`));
    expect(r.up.status).toBe('REJECT_LIMIT_UP_OPEN');
    expect(r.miss.status).toBe('REJECT_MISSING_BAR_ENTRY');
    expect(r.miss.reason_detail).toBe('MISSING_BAR_REASON_UNKNOWN');
  });

  it('退出日收盘跌停或缺bar必须延迟退出，不得强行成交或跳过压缩持有期', () => {
    const r = JSON.parse(runPy(`${baseSetup}
# 第5日 2024-06-11 收盘跌停(9.0)，顺延至 2024-06-12 退出(实际持有6日)
raw_dn = dict(raw)
raw_dn['2024-06-11'] = {'open': 9.0, 'high': 9.0, 'low': 9.0, 'close': 9.0}
r_dn = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_dn, sorted(raw_dn), hfq, {}, b300, b985, 30000.0, 0.0)
# 若最后一日也缺bar，则保留未平仓估值 OPEN_MTM_AT_END
raw_open = {k: v for k, v in raw.items() if k not in ('2024-06-11', '2024-06-12')}
r_open = execute_single_signal('600744', '2024-06-03', 5, cal, cal_idx, raw_open, sorted(raw_open), hfq, {}, b300, b985, 30000.0, 0.0)
print(json.dumps({'dn': r_dn, 'open': r_open}))
`));
    expect(r.dn.status).toBe('FILLED_DELAYED_EXIT');
    expect(r.dn.actual_exit_date).toBe('2024-06-12');
    expect(r.dn.actual_held_trading_days).toBe(6);
    expect(r.open.status).toBe('OPEN_MTM_AT_END');
  });
});

describe('S2/S4 防未来函数与年度留一稳健性', () => {
  it('仅修改信号日 t 之后的行情数据，对 t 日走势模板判定结果零影响', () => {
    const r = JSON.parse(runPy(`
from seasonality_v2.s2_four_group_and_s4_s5 import detect_trend_template
seq = [{'date': f'2024-01-{i+1:02d}', 'open': 10.0, 'high': 10.2, 'low': 9.8, 'close': 10.0 + i*0.02, 'volume': 1000.0} for i in range(30)]
seq[23]['close'] = 9.9
seq[24]['close'] = 10.6
seq_mut = [dict(x) for x in seq]
for k in range(25, 30):
    seq_mut[k]['close'] = 999.0
    seq_mut[k]['volume'] = 999999.0
t1_a = detect_trend_template('T1_RECLAIM_MA5', seq, 24)
t1_b = detect_trend_template('T1_RECLAIM_MA5', seq_mut, 24)
t2_a = detect_trend_template('T2_PULLBACK_SHRINK_STABILIZE', seq, 24)
t2_b = detect_trend_template('T2_PULLBACK_SHRINK_STABILIZE', seq_mut, 24)
print(json.dumps({'t1_same': t1_a == t1_b, 't2_same': t2_a == t2_b, 't1': t1_a}))
`));
    expect(r.t1_same).toBe(true);
    expect(r.t2_same).toBe(true);
  });

  it('年度留一（LOYO）精准识别单年驱动收益', () => {
    const r = JSON.parse(runPy(`
from seasonality_v2.s2_four_group_and_s4_s5 import _calc_robustness_from_trades
trades = [
    {'code': '600744', 'year': 2015, 'entry_date': '2015-06-01', 'net_pnl': -500.0, 'net_return_pct': -1.5},
    {'code': '600744', 'year': 2016, 'entry_date': '2016-06-01', 'net_pnl': -400.0, 'net_return_pct': -1.2},
    {'code': '600011', 'year': 2021, 'entry_date': '2021-06-01', 'net_pnl': 5000.0, 'net_return_pct': 15.0},
]
rob = _calc_robustness_from_trades(trades)
print(json.dumps(rob))
`));
    expect(r.loyo_all_positive).toBe(false);
    expect(r.loyo_min_pnl).toBe(-900);
    expect(r.top1_year.year).toBe(2021);
    expect(r.drop_top1_year_pnl).toBe(-900);
  });
});
