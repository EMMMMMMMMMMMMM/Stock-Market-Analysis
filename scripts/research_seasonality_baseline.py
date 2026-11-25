"""离线复跑固定日历探索窗口；不是四组策略或可成交账户回测。"""

import argparse
import bisect
import csv
import json
import math
from pathlib import Path
import statistics
import tempfile
import os

from verify_seasonality_delivery import DEFAULT_DEST, ROOT, verify


def read_table(folder, prefix):
    paths = sorted(Path(folder).glob(prefix + '*.csv'))
    if len(paths) != 1:
        raise ValueError('表不存在或前缀不唯一: ' + prefix)
    with paths[0].open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def price_window(bars, calendar, benchmark, entry, horizon):
    if horizon not in (5, 10, 15) or calendar != sorted(set(calendar)):
        raise ValueError('持有期或交易日历无效')
    index = bisect.bisect_left(calendar, entry)
    if index >= len(calendar) or calendar[index] != entry:
        raise ValueError('买入日不是交易日')
    required = calendar[index:index + horizon]
    if len(required) != horizon:
        return {'status': 'RIGHT_CENSORED'}
    missing = [day for day in required if day not in bars]
    if missing:
        return {'status': 'MISSING_BARS', 'missing_dates': missing}
    end = required[-1]
    if entry not in benchmark or end not in benchmark:
        return {'status': 'MISSING_BENCHMARK'}
    values = [bars[entry]['open'], bars[end]['close'], benchmark[entry]['open'], benchmark[end]['close']]
    lows = [bars[day]['low'] for day in required]
    if not all(math.isfinite(v) and v > 0 for v in values + lows):
        raise ValueError('非有限或非正价格')
    result = 100 * (values[1] / values[0] - 1)
    base = 100 * (values[3] / values[2] - 1)
    return {'status': 'CALCULATED', 'entry_date': entry, 'exit_date': end,
            'holding_trading_days': horizon, 'adjusted_price_return_pct': round(result, 4),
            'csi300_price_return_pct': round(base, 4), 'excess_pp': round(result - base, 4),
            'max_adverse_price_pct': round(100 * (min(lows) / values[0] - 1), 4),
            'execution_verified': False}


def replay(dest, output):
    dest, output = Path(dest).resolve(), Path(output).resolve()
    if output.exists() or output.is_relative_to(dest) or dest.is_relative_to(output):
        raise ValueError('输出已存在或与输入嵌套，禁止覆盖')
    # 不允许写回旧批次，用户已有结果保持只读。
    protected = ROOT / 'backtest/output_rotation_research'
    if output.is_relative_to(protected) and not output.relative_to(protected).parts[0].startswith('seasonality_'):
        raise ValueError('输出必须位于独立 seasonality_ 批次')
    verification = verify(dest)
    folder = dest / 'full'
    calendar = [r['trade_date'] for r in read_table(folder, '01_')]
    if calendar != sorted(set(calendar)):
        raise ValueError('日历重复或乱序')
    metadata = read_table(folder, '09_交易约束')
    power = {r['code']: r['name'] for r in metadata if r['research_industry'].startswith('电力-')}
    prices = {}
    for row in read_table(folder, '07_'):
        code, day = row['code'], row['date']
        series = prices.setdefault(code, {})
        if day in series:
            raise ValueError('股票日期重复')
        series[day] = {key: float(row[key]) for key in ['open', 'close', 'low']}
    benchmark = {r['date']: {k: float(r[k]) for k in ['open', 'close']}
                 for r in read_table(folder, '02_') if r['code'] == '000300'}
    observations = []
    for year in range(2010, 2027):
        for month in [6, 7]:
            index = bisect.bisect_left(calendar, f'{year}-{month:02d}-01')
            if index >= len(calendar):
                continue
            for code, name in sorted(power.items()):
                for horizon in [5, 10, 15]:
                    observations.append({'code': code, 'name': name, 'year': year, 'month': month,
                                         'horizon': horizon, **price_window(prices.get(code, {}), calendar,
                                                                          benchmark, calendar[index], horizon)})
    summary = []
    for month in [6, 7]:
        for horizon in [5, 10, 15]:
            groups = {}
            for row in observations:
                if row['year'] <= 2025 and row['month'] == month and row['horizon'] == horizon and row['status'] == 'CALCULATED':
                    groups.setdefault(row['year'], []).append(row['adjusted_price_return_pct'])
            means = [statistics.mean(values) for values in groups.values()]
            summary.append({'month': month, 'horizon': horizon, 'year_count': len(means),
                            'positive_year_count': sum(value > 0 for value in means),
                            'mean_pct': round(statistics.mean(means), 4) if means else None,
                            'stocks_per_year': {str(year): len(values) for year, values in sorted(groups.items())}})
    result = {'status': 'EXPLORATORY_PRICE_ONLY', 'input_fingerprint': verification['input_fingerprint'],
              'method': '月首开盘进入，买入日计第1日；后复权价格路径，缺bar阻断，未计费用及成交限制。',
              'limitations': ['不是S1全月份地图或S2四组检验。', '样本随上市和缺失变化，存在选择与幸存者偏差。',
                              '2026案例已见，不是独立样本外；后复权路径不等于实际账户总回报。'],
              'observations': observations, 'history_summary': summary}
    if verify(dest) != verification:
        raise ValueError('复算过程中输入改变')
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.seasonality_', dir=output.parent) as temp:
        staging = Path(temp) / 'run'
        staging.mkdir()
        (staging / 'baseline.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
        if output.exists():
            raise ValueError('输出在发布前已存在')
        os.rename(staging, output)
    return {'status': result['status'], 'observations': len(observations), 'output': str(output)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input-root', type=Path, default=DEFAULT_DEST)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(replay(args.input_root, args.out), ensure_ascii=False))


if __name__ == '__main__':
    main()
