"""全年事后标签与 R3 理论分母审计（区分零波段年份与缺观测年份）。"""
import bisect
import random
import sys
from collections import Counter, defaultdict
from statistics import mean
from .market import END, rows, stock
from .run import ROOT, save

sys.path.insert(0, str(ROOT / 'scripts'))
from seasonal_research.s13_protocol_and_claims import DIRECTIONS_SPEC
from seasonal_research.s6_episode_axis import build_episodes_for_stock
from seasonal_research.s1_yearly_paths import compute_forward_label


def pit_series(std, calendar, manifest):
    """构建 PIT 等权复权序列，并按“有效成员 × 市场交易日”对账理论分母。"""
    spans = defaultdict(list)
    for r in rows(std / 'pack_B/industry_membership.json', ['group_id'], manifest):
        if r['group_id'] in ('E', 'C', 'R', 'T'):
            spans[stock(r)].append((
                max(r['effective_from'] or '', r['announcement_date'] or ''),
                r['effective_to'] or '9999',
                r['group_id'],
            ))
    suspended = defaultdict(set)
    for r in rows(std / 'pack_B/suspension_records.json', ['suspend_date', 'suspend_end', 'is_suspended'], manifest):
        if r['is_suspended'] and r['suspend_date']:
            end = r['suspend_end'] or r['suspend_date']
            sid_s = stock(r)
            for d in calendar:
                if r['suspend_date'] <= d <= end:
                    suspended[sid_s].add(d)

    prev = dict(zip(calendar[1:], calendar))
    sums = defaultdict(lambda: [0.0, 0.0, 0])
    denom_audit = defaultdict(Counter)
    gaps_by_year = Counter()

    for sid, intervals in sorted(spans.items()):
        # 计算该股在每个行业理论应有交易日
        active_days = defaultdict(set)
        for a, b, g in intervals:
            lo = bisect.bisect_left(calendar, a)
            hi = bisect.bisect_right(calendar, b)
            for d in calendar[lo:hi]:
                active_days[d].add(g)

        raw_path = std / f'pack_A/raw_daily/{sid}.json'
        if not raw_path.exists():
            for d, gs in active_days.items():
                for g in gs:
                    denom_audit[g]['theoretical'] += 1
                    denom_audit[g]['missing_stock_file'] += 1
                    gaps_by_year[f'{g}|{d[:4]}|missing_stock_file'] += 1
            continue

        f_path = std / f'pack_A/adjustment_factors/{sid}.json'
        factors = sorted(
            (r['date'], r['factor']) for r in rows(f_path, ['date', 'factor'], manifest)
        ) if f_path.exists() else []
        raw_map = {}
        for r in rows(raw_path, ['date', 'open', 'close', 'volume'], manifest):
            if r['date'] <= END:
                raw_map[r['date']] = r

        last_d, pclose = None, None
        for d in calendar:
            r = raw_map.get(d)
            idx_f = bisect.bisect_right(factors, (d, float('inf'))) - 1
            f = factors[idx_f][1] if idx_f >= 0 else None
            gs = active_days.get(d)
            if gs:
                for g in gs:
                    denom_audit[g]['theoretical'] += 1
                    if r is None:
                        cat = 'confirmed_suspended' if d in suspended[sid] else 'missing_row'
                        denom_audit[g][cat] += 1
                        gaps_by_year[f'{g}|{d[:4]}|{cat}'] += 1
                    elif d in suspended[sid]:
                        denom_audit[g]['confirmed_suspended'] += 1
                        gaps_by_year[f'{g}|{d[:4]}|confirmed_suspended'] += 1
                    elif not r['volume'] or r['volume'] <= 0:
                        denom_audit[g]['zero_volume'] += 1
                        gaps_by_year[f'{g}|{d[:4]}|zero_volume'] += 1
                    elif not f:
                        denom_audit[g]['missing_factor'] += 1
                        gaps_by_year[f'{g}|{d[:4]}|missing_factor'] += 1
                    elif not pclose or prev.get(d) != last_d:
                        denom_audit[g]['missing_prev_close'] += 1
                        gaps_by_year[f'{g}|{d[:4]}|missing_prev_close'] += 1
                    else:
                        v = sums[g, d]
                        v[0] += r['open'] * f / pclose
                        v[1] += r['close'] * f / pclose
                        v[2] += 1
                        denom_audit[g]['usable'] += 1
            if r is not None:
                last_d = d
                pclose = r['close'] * f if f else None

    # 校验每个行业的理论分母恒等式
    reconciled = {}
    for g in 'ECRT':
        c = dict(denom_audit[g])
        parts = sum(v for k, v in c.items() if k != 'theoretical')
        if c.get('theoretical', 0) != parts:
            raise AssertionError(f'R3 理论分母未勾稽: {g} {c}')
        reconciled[g] = c

    series = {}
    for g in 'ECRT':
        nav = 1000.0
        s = {}
        for d in calendar:
            o, c_val, n = sums[g, d]
            if n:
                s[d] = dict(open=nav * o / n, close=nav * c_val / n, n=n)
                nav = s[d]['close']
        series[g] = s
    return series, dict(gaps_by_year), reconciled


def labels(series, cal, idx, bench, m01=False):
    dates = sorted(series)
    st = dict(
        dates=dates,
        date_to_idx={d: i for i, d in enumerate(dates)},
        open=[series[d]['open'] for d in dates],
        close=[series[d]['close'] for d in dates],
    )
    target = [d for d in cal if d >= '2010']
    valid = set()
    if not m01:
        eps = build_episodes_for_stock('sector', st, bench, cal, idx, target)['episodes']
        for d in target:
            if d in series and compute_forward_label(st, d, 10, cal, idx, bench)['status'] == 'valid':
                valid.add(d)
        return eps, valid
    hits = []
    for d in target:
        i = idx[d]
        if not i or i + 9 >= len(cal):
            continue
        a, b = cal[i - 1], cal[i + 9]
        if any(x not in series or x not in bench for x in cal[i - 1:i + 10]):
            continue
        ex = series[b]['close'] / series[a]['close'] / (bench[b]['close'] / bench[a]['close']) - 1
        valid.add(d)
        if ex >= 0.05:
            if not hits or i - hits[-1][-1][0] > 10:
                hits.append([])
            hits[-1].append((i, ex))
    return [
        dict(
            onset_date=cal[c[0][0]],
            band_end_date=cal[c[-1][0] + 9],
            band_duration_td=c[-1][0] - c[0][0] + 10,
            best_member_excess=max(v for _, v in c),
            member_days=[cal[i] for i, _ in c],
        )
        for c in hits
    ], valid


def summarize(cal, idx, series, bench, window, eps, valid):
    starts = {e['onset_date'] for e in eps}
    annual = []
    for yr in range(2010, 2027):
        all_yr_days = [d for d in cal if int(d[:4]) == yr]
        exp_in = [d for d in all_yr_days if d in window]
        exp_out = [d for d in all_yr_days if d not in window]
        days = [d for d in all_yr_days if d in valid]
        inside = [d for d in days if d in window]
        outside = [d for d in days if d not in window]

        def rate(ds):
            return 100.0 * len(starts.intersection(ds)) / len(ds) if ds else None

        def state(d):
            prior = idx[d] - 20
            if prior < 0 or any(x not in series or x not in bench for x in (cal[prior], d)):
                return None
            return (
                series[d]['close'] >= series[cal[prior]]['close'],
                bench[d]['close'] >= bench[cal[prior]]['close'],
            )

        avail = set(outside)
        matches = []
        for d in inside:
            s = state(d)
            choices = [x for x in avail if s is not None and state(x) == s]
            if choices:
                other = min(choices, key=lambda x: (abs(idx[x] - idx[d]), x))
                avail.remove(other)
                matches.append((d, other))

        length = len(inside)
        blocks = []
        for i, d in enumerate(outside):
            if length and i + length <= len(outside) and idx[outside[i + length - 1]] - idx[d] == length - 1:
                blocks.append(rate(outside[i:i + length]))

        ri, ro = rate(inside), rate(outside)
        in_cnt = len(starts.intersection(inside))
        out_cnt = len(starts.intersection(outside))
        if not inside:
            yr_status = 'MISSING_OBSERVATION'
        elif in_cnt == 0:
            yr_status = 'OBSERVED_ZERO_WAVE'
        else:
            yr_status = 'OBSERVED_WITH_WAVES'

        annual.append(dict(
            year=yr,
            expected_in_days=len(exp_in),
            expected_out_days=len(exp_out),
            in_days=len(inside),
            out_days=len(outside),
            in_count=in_cnt,
            out_count=out_cnt,
            year_status=yr_status,
            in_rate100=ri,
            out_rate100=ro,
            diff=ri - ro if ri is not None and ro is not None else None,
            matched_days=len(matches),
            matched_in=rate([a for a, _ in matches]),
            matched_out=rate([b for _, b in matches]),
            equal_contiguous_n=len(blocks),
            equal_contiguous_mean=mean(blocks) if blocks else None,
        ))

    vals = [r for r in annual if r['diff'] is not None]
    ds = [r['diff'] for r in vals]
    rng = random.Random(20261202)
    draws = sorted(mean(rng.choices(ds, k=len(ds))) for _ in range(999)) if ds else []
    periods = {}
    for pname, y_lo, y_hi in [('2010_2019', 2010, 2019), ('2020_2023', 2020, 2023),
                               ('2024_2025', 2024, 2025), ('2026', 2026, 2026)]:
        sub = [r for r in annual if y_lo <= r['year'] <= y_hi]
        periods[pname] = dict(
            in_waves=sum(r['in_count'] for r in sub),
            in_days=sum(r['in_days'] for r in sub),
            expected_in_days=sum(r['expected_in_days'] for r in sub),
            missing_obs_years=sum(r['year_status'] == 'MISSING_OBSERVATION' for r in sub),
            zero_wave_years=sum(r['year_status'] == 'OBSERVED_ZERO_WAVE' for r in sub),
        )

    return dict(
        annual=annual,
        periods=periods,
        observed_years=len(vals),
        zero_wave_years=sum(r['year_status'] == 'OBSERVED_ZERO_WAVE' for r in annual),
        missing_observation_years=sum(r['year_status'] == 'MISSING_OBSERVATION' for r in annual),
        years_with_in_wave=sum(r['in_count'] > 0 for r in vals),
        annual_rate_diff_ci95=[draws[24], draws[974]] if ds else None,
        leave_year={r['year']: mean(x['diff'] for x in vals if x != r) for r in vals if len(ds) > 1},
        episodes=[
            dict(
                e,
                in_window=e['onset_date'] in window,
                cross_year=(e['onset_date'][:4] != e['band_end_date'][:4]),
            )
            for e in eps
        ],
    )


def waves(std, out):
    manifest = {}
    cal = sorted({
        r['date'] for r in rows(std / 'pack_A/calendar.json', ['is_open'], manifest)
        if r['is_open'] and r['date'] <= END
    })
    idx = {d: i for i, d in enumerate(cal)}
    bench = {r['date']: r for r in rows(std / 'pack_A/index_daily/000985.json', ['open', 'close'], manifest)}
    holidays = list(rows(std / 'pack_A/holidays.json', ['holiday_name', 'closure_start'], manifest))
    pit, gaps, denom_reconciled = pit_series(std, cal, manifest)

    anchors = {}
    rejected = []
    for h in holidays:
        if h['holiday_name'] not in ('春节', '劳动节', '国庆节'):
            continue
        if not h['closure_start'] <= h['holiday_date'] <= h['closure_end']:
            rejected.append(h)
            continue
        key = (h['holiday_name'], h['holiday_year'])
        if key in anchors and anchors[key] != h['closure_start']:
            raise ValueError(f'节日锚点冲突 {key}')
        anchors[key] = h['closure_start']

    cache = {}
    evidence = {}
    for spec in DIRECTIONS_SPEC:
        if spec['role'] == 'out_of_window_control':
            continue
        g = spec['group_id']
        if 'holiday' in spec:
            windows = set()
            for (holiday, _), start in anchors.items():
                if holiday == spec['holiday'] and start <= END:
                    i = bisect.bisect_left(cal, start)
                    windows.update(cal[max(0, i - 40):i])
        else:
            windows = {d for d in cal if spec['start_mmdd'] <= d[5:] <= spec['end_mmdd']}
        for source in ('S13_price', 'PIT_adjusted') + (('M01_relative10',) if g == 'E' else ()):
            if (g, source) not in cache:
                series = pit[g]
                if source == 'S13_price':
                    series = {
                        r['date']: r
                        for r in rows(std / f"pack_A/index_daily/sw_l1/{spec['sw_proxy']}.json",
                                      ['open', 'close'], manifest)
                    }
                eps, valid = labels(series, cal, idx, bench, source == 'M01_relative10')
                cache[g, source] = series, eps, valid
            series, eps, valid = cache[g, source]
            key = spec['direction_id'] + '_' + source
            evidence[key] = summarize(cal, idx, series, bench, windows, eps, valid)

    save(out, 'annual_windows', evidence)
    save(out, 'r3_coverage', dict(
        sha256=manifest,
        theoretical_denominator_reconciliation=denom_reconciled,
        unusable_stock_bars=gaps,
        invalid_holiday_rows=rejected,
        benchmark='000985价格指数；PIT成分含公司行动，两腿分红口径不对称，指数价格交叉核对',
    ))
    return evidence['E_power_M01_relative10']['episodes']
