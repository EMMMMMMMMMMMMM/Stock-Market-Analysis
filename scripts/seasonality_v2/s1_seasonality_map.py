"""S1 季节时间地图模块。

职责：
1. 在三套严格隔离的行业分类体系（本机申万 31 一级行业、交付包中证 800 十大行业、交付包同花顺 5 主题指数）上分别进行 2010-2025 逐月宽扫（5/10/15 日）；
2. 对核心三方向（电力 5-7 月、煤炭/上游能源 8-11 月、零售/出行节前春节/五一/国庆）输出 2010-2025 逐年明细、成功与失败年份、普通窗及双基准对照；
3. 单列 2026 华银电力（600744）与国芳集团（601086）及同组个股诊断（严禁计入独立样本外）。
"""

import bisect
import csv
import json
import math
from pathlib import Path
import statistics

from seasonality_v2.s0_protocol_and_adapt import SW31_NAMES, read_csv_by_prefix, write_json


def _calc_window_return(bars: dict, calendar: list[str], entry_idx: int, horizon: int):
    """按实际交易日历计算固定持有期开盘到收盘价格收益（缺 bar 阻断不压缩）。"""
    if entry_idx < 0 or entry_idx + horizon > len(calendar):
        return None
    req = calendar[entry_idx:entry_idx + horizon]
    if any(d not in bars for d in req):
        return None
    op = bars[req[0]]['open']
    cl = bars[req[-1]]['close']
    if not (math.isfinite(op) and math.isfinite(cl) and op > 0 and cl > 0):
        return None
    return 100.0 * (cl / op - 1.0)


def _scan_index_monthly(
    series_map: dict[str, dict],
    names_map: dict[str, str],
    calendar: list[str],
    bench_300: dict,
    bench_985: dict,
    horizons=(5, 10, 15),
) -> list[dict]:
    """对一组行业指数执行 2010-2025 逐月 5/10/15 日价格宽扫。"""
    results = []
    for code in sorted(series_map.keys()):
        bars = series_map[code]
        name = names_map.get(code, code)
        months_summary = {}
        years_covered = sorted({d[:4] for d in bars.keys() if '2010-01-01' <= d <= '2025-12-31'})
        for month in range(1, 13):
            m_rec = {}
            for h in horizons:
                yr_rets = []
                yr_ex300 = []
                yr_ex985 = []
                pos_years = []
                neg_years = []
                for year in range(2010, 2026):
                    idx = bisect.bisect_left(calendar, f'{year}-{month:02d}-01')
                    if idx >= len(calendar) or not calendar[idx].startswith(f'{year}-{month:02d}'):
                        continue
                    r = _calc_window_return(bars, calendar, idx, h)
                    if r is None:
                        continue
                    b3 = _calc_window_return(bench_300, calendar, idx, h)
                    b9 = _calc_window_return(bench_985, calendar, idx, h)
                    yr_rets.append(r)
                    if b3 is not None:
                        yr_ex300.append(r - b3)
                    if b9 is not None:
                        yr_ex985.append(r - b9)
                    (pos_years if r > 0 else neg_years).append(year)
                n = len(yr_rets)
                m_rec[f'h{h}'] = {
                    'year_count': n,
                    'win_rate_pct': round(100.0 * len(pos_years) / n, 2) if n else None,
                    'mean_pct': round(statistics.mean(yr_rets), 4) if n else None,
                    'median_pct': round(statistics.median(yr_rets), 4) if n else None,
                    'worst_pct': round(min(yr_rets), 4) if n else None,
                    'excess_000300_mean_pp': round(statistics.mean(yr_ex300), 4) if yr_ex300 else None,
                    'excess_000985_mean_pp': round(statistics.mean(yr_ex985), 4) if yr_ex985 else None,
                    'positive_years': pos_years,
                    'negative_years': neg_years,
                }
            months_summary[f'{month:02d}'] = m_rec
        results.append({
            'code': code,
            'name': name,
            'history_years_2010_2025': len(years_covered),
            'insufficient_history_lt10y': len(years_covered) < 10,
            'months': months_summary,
        })
    return results


def _load_sw31(sw31_dir: Path) -> dict[str, dict]:
    """只读加载本机申万 31 个一级行业指数日线。"""
    out = {}
    for f in sorted(sw31_dir.glob('SW*.json')):
        rows = json.loads(f.read_text(encoding='utf-8'))
        bars = {}
        for r in rows:
            d = r.get('bargaindate')
            op = r.get('openindex')
            cl = r.get('closeindex')
            if d and op and cl and op > 0 and cl > 0:
                bars[d] = {'open': float(op), 'close': float(cl)}
        out[f.stem] = bars
    return out


def _load_csv_indices(folder: Path, prefix: str) -> tuple[dict[str, dict], dict[str, str]]:
    """读取交付包中证 800 或同花顺行业指数 CSV。"""
    _, rows = read_csv_by_prefix(folder, prefix)
    series, names = {}, {}
    for r in rows:
        code, d = r['code'], r['date']
        names[code] = r['name']
        op, cl = float(r['open']), float(r['close'])
        series.setdefault(code, {})[d] = {'open': op, 'close': cl}
    return series, names


def _yearly_group_comparison(
    stock_codes: list[str],
    hfq_prices: dict[str, dict],
    calendar: list[str],
    bench_300: dict,
    bench_985: dict,
    target_months: list[int],
    horizon: int = 10,
) -> dict:
    """对指定个股组按年份对比目标季节月份 vs 普通月份（价格层，双基准）。"""
    ordinary_months = [m for m in range(1, 13) if m not in target_months]
    yearly = []
    target_year_means = []
    ord_year_means = []
    pos_years, neg_years = [], []

    for year in range(2010, 2026):
        t_rets, t_ex300, t_ex985 = [], [], []
        o_rets = []
        for m in target_months:
            idx = bisect.bisect_left(calendar, f'{year}-{m:02d}-01')
            if idx >= len(calendar) or not calendar[idx].startswith(f'{year}-{m:02d}'):
                continue
            b3 = _calc_window_return(bench_300, calendar, idx, horizon)
            b9 = _calc_window_return(bench_985, calendar, idx, horizon)
            for code in stock_codes:
                r = _calc_window_return(hfq_prices.get(code, {}), calendar, idx, horizon)
                if r is not None:
                    t_rets.append(r)
                    if b3 is not None:
                        t_ex300.append(r - b3)
                    if b9 is not None:
                        t_ex985.append(r - b9)
        for m in ordinary_months:
            idx = bisect.bisect_left(calendar, f'{year}-{m:02d}-01')
            if idx >= len(calendar) or not calendar[idx].startswith(f'{year}-{m:02d}'):
                continue
            for code in stock_codes:
                r = _calc_window_return(hfq_prices.get(code, {}), calendar, idx, horizon)
                if r is not None:
                    o_rets.append(r)
        if not t_rets:
            continue
        t_mean = statistics.mean(t_rets)
        o_mean = statistics.mean(o_rets) if o_rets else None
        target_year_means.append(t_mean)
        if o_mean is not None:
            ord_year_means.append(o_mean)
        (pos_years if t_mean > 0 else neg_years).append(year)
        yearly.append({
            'year': year,
            'target_obs': len(t_rets),
            'target_mean_pct': round(t_mean, 4),
            'ordinary_mean_pct': round(o_mean, 4) if o_mean is not None else None,
            'target_minus_ordinary_pp': round(t_mean - o_mean, 4) if o_mean is not None else None,
            'excess_000300_pp': round(statistics.mean(t_ex300), 4) if t_ex300 else None,
            'excess_000985_pp': round(statistics.mean(t_ex985), 4) if t_ex985 else None,
        })

    return {
        'horizon_trading_days': horizon,
        'stock_codes': stock_codes,
        'target_months': target_months,
        'year_count': len(target_year_means),
        'positive_years': pos_years,
        'negative_years': neg_years,
        'win_rate_years_pct': round(100.0 * len(pos_years) / len(target_year_means), 2) if target_year_means else None,
        'target_yearly_mean_pct': round(statistics.mean(target_year_means), 4) if target_year_means else None,
        'ordinary_yearly_mean_pct': round(statistics.mean(ord_year_means), 4) if ord_year_means else None,
        'yearly_detail': yearly,
    }


def _holiday_stock_map(
    stock_codes: list[str],
    hfq_prices: dict[str, dict],
    calendar: list[str],
    cal_index: dict[str, int],
    bench_300: dict,
    bench_985: dict,
    holiday_rows: list[dict],
) -> dict:
    """按春节/五一/国庆分别统计节前持有（不跨节）与跨节持有（单列）的逐年表现。"""
    by_holiday = {}
    for holiday_name in ('春节', '五一', '国庆'):
        rows = [r for r in holiday_rows if r['holiday'] == holiday_name and int(r['year']) <= 2025]
        pre_only_years = []   # 节前第 10 个交易日买入，持有 10 日（节前最后交易日收盘退出，不跨节）
        cross_hol_years = []  # 节前第 5 个交易日买入，持有 10 日（跨节退出，单列）
        for r in sorted(rows, key=lambda x: int(x['year'])):
            ltd = r['last_trading_day']
            if ltd not in cal_index:
                continue
            ltd_idx = cal_index[ltd]
            # 不跨节：节前第 10 日买入（idx = ltd_idx - 9），第 10 日即 ltd 收盘退出
            pre_idx = ltd_idx - 9
            pre_rets, pre_ex300 = [], []
            if pre_idx >= 0:
                b3 = _calc_window_return(bench_300, calendar, pre_idx, 10)
                for c in stock_codes:
                    val = _calc_window_return(hfq_prices.get(c, {}), calendar, pre_idx, 10)
                    if val is not None:
                        pre_rets.append(val)
                        if b3 is not None:
                            pre_ex300.append(val - b3)
            if pre_rets:
                pre_only_years.append({
                    'year': int(r['year']),
                    'entry_date': calendar[pre_idx],
                    'exit_date': ltd,
                    'cross_holiday': False,
                    'obs': len(pre_rets),
                    'mean_pct': round(statistics.mean(pre_rets), 4),
                    'excess_000300_pp': round(statistics.mean(pre_ex300), 4) if pre_ex300 else None,
                })
            # 跨节单列：节前第 5 日买入（idx = ltd_idx - 4），持有 10 日跨越假期
            cross_idx = ltd_idx - 4
            cr_rets, cr_ex300 = [], []
            if cross_idx >= 0:
                b3c = _calc_window_return(bench_300, calendar, cross_idx, 10)
                for c in stock_codes:
                    val = _calc_window_return(hfq_prices.get(c, {}), calendar, cross_idx, 10)
                    if val is not None:
                        cr_rets.append(val)
                        if b3c is not None:
                            cr_ex300.append(val - b3c)
            if cr_rets:
                cross_hol_years.append({
                    'year': int(r['year']),
                    'entry_date': calendar[cross_idx],
                    'exit_date': calendar[cross_idx + 9] if cross_idx + 9 < len(calendar) else None,
                    'cross_holiday': True,
                    'obs': len(cr_rets),
                    'mean_pct': round(statistics.mean(cr_rets), 4),
                    'excess_000300_pp': round(statistics.mean(cr_ex300), 4) if cr_ex300 else None,
                })

        pre_means = [x['mean_pct'] for x in pre_only_years]
        cr_means = [x['mean_pct'] for x in cross_hol_years]
        by_holiday[holiday_name] = {
            'pre_holiday_10d_no_cross': {
                'year_count': len(pre_means),
                'positive_years': [x['year'] for x in pre_only_years if x['mean_pct'] > 0],
                'negative_years': [x['year'] for x in pre_only_years if x['mean_pct'] <= 0],
                'mean_pct': round(statistics.mean(pre_means), 4) if pre_means else None,
                'yearly': pre_only_years,
            },
            'cross_holiday_10d_separate': {
                'year_count': len(cr_means),
                'positive_years': [x['year'] for x in cross_hol_years if x['mean_pct'] > 0],
                'negative_years': [x['year'] for x in cross_hol_years if x['mean_pct'] <= 0],
                'mean_pct': round(statistics.mean(cr_means), 4) if cr_means else None,
                'yearly': cross_hol_years,
            },
        }
    return by_holiday


def run_s1(
    input_root: Path,
    output_dir: Path,
    sw31_dir: Path,
    calendar: list[str],
    bench_300: dict,
    bench_985: dict,
    hfq_prices: dict[str, dict],
    stock_meta: list[dict],
    holiday_rows: list[dict],
) -> dict:
    """运行 S1 季节时间地图并落盘 s1_seasonality_map.json。"""
    folder = input_root / 'full'
    cal_index = {d: i for i, d in enumerate(calendar)}

    # 1. 三套独立行业分类宽扫（严禁跨分类拼接）
    sw31_series = _load_sw31(sw31_dir)
    sw31_scan = _scan_index_monthly(sw31_series, SW31_NAMES, calendar, bench_300, bench_985)

    csi800_series, csi800_names = _load_csv_indices(folder, '03_')
    csi800_scan = _scan_index_monthly(csi800_series, csi800_names, calendar, bench_300, bench_985)

    ths_series, ths_names = _load_csv_indices(folder, '04_')
    ths_scan = _scan_index_monthly(ths_series, ths_names, calendar, bench_300, bench_985)

    # 提取申万 31 行业全市场宽扫探索性高胜率线索（标注 EXPLORATORY_DISCOVERY，不升级确认假设）
    sw31_discoveries = []
    for ind in sw31_scan:
        if ind['insufficient_history_lt10y']:
            continue
        for m_key, m_val in ind['months'].items():
            h10 = m_val['h10']
            if (
                h10['year_count'] >= 10
                and h10['win_rate_pct'] is not None and h10['win_rate_pct'] >= 65.0
                and h10['excess_000300_mean_pp'] is not None and h10['excess_000300_mean_pp'] > 0
                and h10['excess_000985_mean_pp'] is not None and h10['excess_000985_mean_pp'] > 0
            ):
                sw31_discoveries.append({
                    'status': 'EXPLORATORY_DISCOVERY_NOT_CONFIRMED',
                    'code': ind['code'],
                    'name': ind['name'],
                    'month': int(m_key),
                    'horizon': 10,
                    'year_count': h10['year_count'],
                    'win_rate_pct': h10['win_rate_pct'],
                    'mean_pct': h10['mean_pct'],
                    'excess_000300_mean_pp': h10['excess_000300_mean_pp'],
                    'excess_000985_mean_pp': h10['excess_000985_mean_pp'],
                })
    sw31_discoveries.sort(key=lambda x: (x['win_rate_pct'], x['excess_000300_mean_pp']), reverse=True)

    # 2. 核心三方向个股逐年对照（2010-2025）
    power_codes = sorted([s['code'] for s in stock_meta if s['research_industry'].startswith('电力-')])
    coal_codes = sorted([s['code'] for s in stock_meta if s['research_industry'].startswith(('煤炭', '天然气'))])
    retail_codes = sorted([s['code'] for s in stock_meta if s['research_industry'].startswith(('商贸零售', '旅游', '酒店'))])

    core_directions = {
        'power_summer_5_7': _yearly_group_comparison(power_codes, hfq_prices, calendar, bench_300, bench_985, [5, 6, 7], 10),
        'coal_heating_8_11': _yearly_group_comparison(coal_codes, hfq_prices, calendar, bench_300, bench_985, [8, 9, 10, 11], 10),
        'retail_holiday_pre_vs_cross': _holiday_stock_map(retail_codes, hfq_prices, calendar, cal_index, bench_300, bench_985, holiday_rows),
    }

    # 3. 2026 案例与同组单列诊断（绝不计入独立样本外）
    diag_2026 = {'role': 'DIAGNOSTIC_ONLY_ALREADY_SEEN_NOT_OOS', 'power_2026_summer': [], 'retail_2026_holidays': []}
    for m in (5, 6, 7):
        idx = bisect.bisect_left(calendar, f'2026-{m:02d}-01')
        if idx < len(calendar) and calendar[idx].startswith(f'2026-{m:02d}'):
            for c in power_codes:
                r10 = _calc_window_return(hfq_prices.get(c, {}), calendar, idx, 10)
                r15 = _calc_window_return(hfq_prices.get(c, {}), calendar, idx, 15)
                diag_2026['power_2026_summer'].append({
                    'code': c, 'month': m, 'entry_date': calendar[idx],
                    'h10_hfq_pct': round(r10, 4) if r10 is not None else None,
                    'h15_hfq_pct': round(r15, 4) if r15 is not None else None,
                    'is_case_stock': c == '600744',
                })
    for r in [x for x in holiday_rows if int(x['year']) == 2026]:
        ltd = r['last_trading_day']
        if ltd in cal_index:
            pre_idx = cal_index[ltd] - 9
            if pre_idx >= 0:
                for c in retail_codes:
                    val = _calc_window_return(hfq_prices.get(c, {}), calendar, pre_idx, 10)
                    diag_2026['retail_2026_holidays'].append({
                        'code': c, 'holiday': r['holiday'], 'entry_date': calendar[pre_idx], 'exit_date': ltd,
                        'h10_hfq_pct': round(val, 4) if val is not None else None,
                        'is_case_stock': c == '601086',
                    })

    result = {
        'status': 'S1_PRICE_SEASONALITY_MAP_COMPLETED',
        'isAdoptedInProduction': False,
        'classification_isolation_note': '申万31一级行业、中证800十大行业、同花顺5主题指数完全分表统计，未跨分类拼接。',
        'industry_scans': {
            'sw31_local_cache': {'count': len(sw31_scan), 'industries': sw31_scan},
            'csi800_delivery': {'count': len(csi800_scan), 'industries': csi800_scan},
            'ths_themes_delivery': {
                'count': len(ths_scan),
                'caveat': '同花顺零售指数（881158）仅覆盖至 2023-12-29',
                'industries': ths_scan,
            },
        },
        'sw31_exploratory_discoveries_top20': sw31_discoveries[:20],
        'core_stock_directions_2010_2025': core_directions,
        'diagnostic_2026_not_oos': diag_2026,
    }
    write_json(output_dir / 's1_seasonality_map.json', result)
    return result
