"""离线探索季节位置、事前状态与真实撮合；完整披露网格，不产生策略推荐。"""

from __future__ import annotations

import argparse
import bisect
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import statistics
import tempfile

from research_seasonality_v2 import _load_stock_prices, _load_benchmarks, _load_corp_actions
from verify_seasonality_delivery import verify, ROOT
from seasonality_v2.s0_protocol_and_adapt import (
    LOCAL_SW31_DIR, SW31_NAMES, read_csv_by_prefix, write_json, sha256_file,
)
from seasonality_v2.s1_seasonality_map import _calc_window_return, _load_sw31, _scan_index_monthly
from seasonality_v2.s2_window_matcher import _compute_pre_market_states
from seasonality_v2.diag_subwindow_analyzer import SUBWINDOW_SPECS
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.s4_robustness_replay import _block_bootstrap_ci

OFFSETS = (-10, -5, 0, 5, 10, 15)
HORIZONS = (5, 10, 15)
CUTOFF = '2025-12-31'


def mean(values):
    """空样本保持未知；不填零。"""
    return round(statistics.mean(values), 4) if values else None


def summarize(rows, key):
    """年份和股票分别聚类；未校正区间仅作探索描述。"""
    rows = [r for r in rows if r.get(key) is not None]
    years, stocks = defaultdict(list), defaultdict(list)
    for r in rows:
        years[r['year']].append(r[key])
        stocks[r['code']].append(r[key])
    vals = [r[key] for r in rows]
    yr = {y: mean(v) for y, v in sorted(years.items())}
    loyo = [mean([r[key] for r in rows if r['year'] != y]) for y in years]
    loso = [mean([r[key] for r in rows if r['code'] != c]) for c in stocks]
    return {
        'rawN': len(rows), 'yearN': len(years), 'stockN': len(stocks),
        'hitN': sum(v > 0 for v in vals), 'effectiveN': None,
        'effectiveN_note': '未估算独立交易等价样本；用年份与股票簇分别报告不确定性',
        'mean': mean(vals), 'median': statistics.median(vals) if vals else None,
        'year_equal_mean': mean(list(yr.values())), 'year_means': yr,
        'stock_means': {c: mean(v) for c, v in sorted(stocks.items())},
        'positive_yearN': sum(v > 0 for v in yr.values()),
        'early_mean': mean([r[key] for r in rows if r['year'] <= 2017]),
        'late_mean': mean([r[key] for r in rows if r['year'] >= 2018]),
        'loyo_min': min((v for v in loyo if v is not None), default=None),
        'loso_min': min((v for v in loso if v is not None), default=None),
        'drop_top3_mean': mean(sorted(vals)[:-3]) if len(vals) > 3 else None,
        'year_cluster_ci95_unadjusted': _block_bootstrap_ci(years, n_boot=1000),
        'stock_cluster_ci95_unadjusted': _block_bootstrap_ci(stocks, n_boot=1000),
    }


def entry_index(calendar, year, label, offset, holidays):
    """零点按市场日历固定，绝不随股票缺报价或上市日移动。"""
    if label.startswith('M'):
        prefix = f'{year}-{int(label[1:]):02d}'
        base = bisect.bisect_left(calendar, prefix + '-01')
        if base >= len(calendar) or not calendar[base].startswith(prefix):
            return None
    else:
        matches = [h for h in holidays if int(h['year']) == year and h['holiday'] == label]
        if len(matches) != 1:
            return None
        last = matches[0]['last_trading_day']
        j = bisect.bisect_left(calendar, last)
        if j >= len(calendar) or calendar[j] != last:
            return None
        base = j - 19
    ei = base + offset
    return ei if 1 <= ei < len(calendar) else None


def pre_state(bars, dates, calendar, ei, market_states):
    """只读入场前收盘及之前数据；预热按当时已有日线计数。"""
    sd = calendar[ei - 1]
    if sd not in bars or bisect.bisect_right(dates, sd) < 20:
        return None
    result = {'market': market_states.get(sd, 'UNKNOWN')}
    for n, threshold in ((5, -3), (10, -5)):
        prev = calendar[ei - 1 - n] if ei - 1 >= n else None
        p0 = bars.get(prev, {}).get('close', 0)
        p1 = bars[sd].get('close', 0)
        ret = 100 * (p1 / p0 - 1) if p0 > 0 and p1 > 0 else None
        result[f'pre{n}_pct'] = ret
        result[f'pre{n}_bucket'] = (
            'UNKNOWN' if ret is None else 'DEEP_DIP' if ret <= threshold
            else 'MILD_DIP' if ret <= 0 else 'UP'
        )
    return result


def run(input_root, output):
    """仅写全新输出目录；输入与代码指纹均进入复现清单。"""
    input_root, output = Path(input_root).resolve(), Path(output).resolve()
    if output.exists() or output.is_relative_to(input_root) or input_root.is_relative_to(output):
        raise ValueError('输出已存在或与输入嵌套，禁止覆盖')
    pre = verify(input_root)
    folder = input_root / 'full'
    _, cr = read_csv_by_prefix(folder, '01_')
    calendar = sorted(r['trade_date'] for r in cr if r['trade_date'] <= CUTOFF)
    ci = {d: i for i, d in enumerate(calendar)}
    _, meta = read_csv_by_prefix(folder, '09_交易约束')
    _, holidays = read_csv_by_prefix(folder, '11_节假日窗口')
    raw, raw_dates, _ = _load_stock_prices(folder, '05_个股日线_原始')
    hfq, dates, _ = _load_stock_prices(folder, '07_个股日线_后复权')
    b3, b9 = _load_benchmarks(folder)
    ca = _load_corp_actions(folder)
    states = _compute_pre_market_states(calendar, b3)
    prefixes = {'power_summer': ('电力-',), 'coal_heating': ('煤炭', '天然气'),
                'retail_holiday': ('商贸零售', '旅游', '酒店')}
    by_dir = {d: sorted(s['code'] for s in meta if s['research_industry'].startswith(p))
              for d, p in prefixes.items()}
    cells, observations, orders = [], [], []
    module_paths = sorted((ROOT / 'scripts/seasonality_v2').glob('*.py')) + [Path(__file__).resolve(),
                    ROOT / 'scripts/research_seasonality_v2.py', ROOT / 'scripts/verify_seasonality_delivery.py']
    code_hashes = {str(p.relative_to(ROOT)): sha256_file(p) for p in module_paths}
    for direction, label, zh in SUBWINDOW_SPECS:
        for offset in OFFSETS:
            for h in HORIZONS:
                cell_id = f'{direction}_{label}_{offset:+d}_h{h}'
                rows, candidates, excluded = [], [], Counter()
                for year in range(2010, 2026):
                    ei = entry_index(calendar, year, label, offset, holidays)
                    if ei is None or ei + h > len(calendar) or calendar[ei] < '2010-01-01':
                        excluded['calendar_unavailable_year'] += 1
                        continue
                    for code in by_dir[direction]:
                        state = pre_state(hfq[code], dates[code], calendar, ei, states)
                        if state is None:
                            excluded['no_signal_quote_or_insufficient_warmup'] += 1
                            continue
                        sd = calendar[ei - 1]
                        row = {'cell_id': cell_id, 'code': code, 'year': year,
                               'entry_date': calendar[ei], 'signal_date': sd, **state}
                        holiday = next((x for x in holidays if int(x['year']) == year
                                        and x['holiday'] == label), None)
                        last = holiday['last_trading_day'] if holiday else None
                        row['scheduled_cross_holiday'] = bool(last and calendar[ei + h - 1] > last)
                        ret = _calc_window_return(hfq[code], calendar, ei, h)
                        br3 = _calc_window_return(b3, calendar, ei, h)
                        br9 = _calc_window_return(b9, calendar, ei, h)
                        row.update(price_pct=ret,
                                   ex300_pp=ret - br3 if ret is not None and br3 is not None else None,
                                   ex985_pp=ret - br9 if ret is not None and br9 is not None else None)
                        if ret is None:
                            excluded['price_path_missing'] += 1
                        t = execute_single_signal(code, sd, h, calendar, ci, raw[code], raw_dates[code],
                                                  hfq[code], ca.get(code, {}), b3, b9,
                                                  slippage_bps=10, cutoff_date=CUTOFF)
                        t.update(cell_id=cell_id, window_id=f'{code}_{year}_{label}', year=year)
                        t['actual_cross_holiday'] = bool(last and t.get('exit_date', '') > last)
                        row['execution_status'] = t['status']
                        candidates.append(t)
                        rows.append(row)
                sim = simulate_portfolio_account(candidates, [d for d in calendar if d >= '2010-01-01'],
                                                 300000, raw, ca, CUTOFF)
                accepted = {(t['code'], t['signal_date']): t for t in sim['accepted_trades']}
                for row in rows:
                    t = accepted.get((row['code'], row['signal_date']))
                    row['accepted_net_pct'] = t['net_return_pct'] if t else None
                price = {k: summarize(rows, k) for k in ('price_pct', 'ex300_pp', 'ex985_pp', 'accepted_net_pct')}
                conditional = {}
                if h == 10:
                    for axis in ('market', 'pre5_bucket', 'pre10_bucket'):
                        conditional[axis] = {
                            group: {k: summarize([r for r in rows if r[axis] == group], k)
                                    for k in ('price_pct', 'ex300_pp', 'accepted_net_pct')}
                            for group in sorted({r[axis] for r in rows})
                        }
                account = {k: v for k, v in sim.items() if not isinstance(v, list)}
                cells.append({'cell_id': cell_id, 'direction': direction, 'label': label, 'zh': zh,
                              'offset': offset, 'horizon': h, 'excluded': dict(excluded),
                              'scheduled_cross_holiday_count': sum(r['scheduled_cross_holiday'] for r in rows),
                              'summary': price, 'conditions_h10': conditional, 'account': account})
                observations.extend(rows)
                orders.extend(candidates)
        print(f'完成 {zh}', flush=True)
    # 同股同年仅用于事后解释相邻位置差异，绝不拿双方未来可成交性筛选真实账户。
    obs_by_cell = defaultdict(dict)
    for row in observations:
        obs_by_cell[row['cell_id']][(row['code'], row['year'])] = row
    contrasts = []
    for direction, label, zh in SUBWINDOW_SPECS:
        for left, right in list(zip(OFFSETS, OFFSETS[1:])) + [(0, 10)]:
            for h in HORIZONS:
                lrows = obs_by_cell[f'{direction}_{label}_{left:+d}_h{h}']
                rrows = obs_by_cell[f'{direction}_{label}_{right:+d}_h{h}']
                delta = []
                for code, year in sorted(lrows.keys() & rrows.keys()):
                    a, b = lrows[(code, year)], rrows[(code, year)]
                    row = {'code': code, 'year': year}
                    for k in ('price_pct', 'ex300_pp', 'ex985_pp', 'accepted_net_pct'):
                        row[k] = b[k] - a[k] if a[k] is not None and b[k] is not None else None
                    delta.append(row)
                contrasts.append({'direction': direction, 'label': label, 'zh': zh,
                                  'left': left, 'right': right, 'horizon': h,
                                  'isAttributionOnly': True,
                                  'later_minus_earlier': {k: summarize(delta, k) for k in
                                                        ('price_pct', 'ex300_pp', 'ex985_pp', 'accepted_net_pct')}})
    sw = _load_sw31(LOCAL_SW31_DIR)
    industry = _scan_index_monthly(sw, SW31_NAMES, calendar, b3, b9, horizons=(10,))
    sw_hashes = {p.name: sha256_file(p) for p in sorted(LOCAL_SW31_DIR.glob('SW*.json'))}
    protocol = {
        'status': 'EXPLORATORY_NOT_CONFIRMED', 'date': '2026-11-26',
        'input': pre, 'offsets': OFFSETS, 'horizons': HORIZONS, 'cell_count': len(cells),
        'h10_conditional_summary_count': sum(len(v) for c in cells for v in c['conditions_h10'].values()),
        'industry_month_cells': len(industry) * 12,
        'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
        'limitations': [
            '固定代表股；非 PIT 全市场。2010-2025 已被接触；2026 不参与。',
            '180 格及所有分桶均为探索；区间未作多重检验校正；不能从最大收益格推定最优策略。',
            '价格层和账户层缺失分母不同；分桶收益非条件过滤后的账户重放。',
            '偏移格未作同状态普通窗配对；双基准超额不能证明季节独有优势。',
            '仅复用现有撮合假设；历史 ST 未知，不构成完整实盘成交验证。',
            '各格独立账户；180 格有重叠，不可相加，分桶样本不是独立试验。',
            '申万分类指数独立扫描；公用事业不等于纯电力，零售和社会服务不混合。',
        ],
        'code_sha256': code_hashes, 'sw31_sha256': sw_hashes,
    }
    assert len(cells) == 180
    assert verify(input_root) == pre
    assert all(sha256_file(ROOT / p) == h for p, h in code_hashes.items())
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.seasonality_phase_', dir=output.parent) as tmp:
        stage = Path(tmp) / 'run'
        stage.mkdir()
        for name, data in [('protocol', protocol), ('phase_map', cells), ('observations', observations),
                           ('orders', orders), ('industry_scan', industry), ('phase_contrasts', contrasts)]:
            write_json(stage / (name + '.json'), data)
        write_json(stage / 'manifest.json', {p.name: sha256_file(p) for p in sorted(stage.glob('*.json'))})
        if output.exists():
            raise ValueError('发布前目录已存在')
        os.rename(stage, output)
    return {'output': str(output), 'cells': len(cells), 'observations': len(observations),
            'manifest_sha256': sha256_file(output / 'manifest.json')}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-root', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(run(args.input_root, args.out), ensure_ascii=False))
