"""配对事件与整条资金路径分别计算（§8.1 缺失分解、右删失登记与全路径勾稽）。"""
import hashlib
import itertools
import random
from collections import Counter, defaultdict
from statistics import mean, stdev
from .account import STOPS, simulate, verify_invariants
from .market import match_pool

SEEDS = range(20261202, 20261302)


def compact(result):
    return {k: v for k, v in result.items() if k not in ('nav', 'trades', 'ledger')}


def cluster(pairs, field):
    groups = defaultdict(list)
    for row in pairs:
        groups[row[field]].append(row['diff'])
    vals = [(len(xs), sum(xs)) for xs in groups.values()]
    if len(vals) < 2:
        return {'clusters': len(vals), 'ci95': None, 'p': None, 'se_pp': None, 'mde80_normal_pp': None, 'effective_n': None}
    n = sum(i for i, _ in vals)
    total = sum(s for _, s in vals)
    avg = total / n
    rng = random.Random(41)
    draws = []
    for _ in range(999):
        sample = rng.choices(vals, k=len(vals))
        draws.append(sum(s for _, s in sample) / sum(i for i, _ in sample))
    draws.sort()
    if len(vals) <= 12:
        signs = itertools.product((-1, 1), repeat=len(vals))
        exact = True
    else:
        signs = (rng.choices((-1, 1), k=len(vals)) for _ in range(1999))
        exact = False
    extreme = count = 0
    for sign in signs:
        extreme += abs(sum(v[1] * k for v, k in zip(vals, sign))) >= abs(total) - 1e-10
        count += 1
    se = (len(vals) / (len(vals) - 1) * sum((s - i * avg) ** 2 for i, s in vals)) ** 0.5 / n
    return dict(
        clusters=len(vals),
        ci95=[draws[24], draws[974]],
        p=(extreme + int(not exact)) / (count + int(not exact)),
        se_pp=se,
        mde80_normal_pp=2.80 * se,
        effective_n=(stdev(x['diff'] for x in pairs) / se) ** 2 if se and len(pairs) > 1 else None,
        leave_one={str(k): (total - sum(v)) / (n - len(v)) for k, v in groups.items()},
    )


def bh(pvalues):
    """缺失主检验保留在全族分母中。"""
    items = sorted(((k, p) for k, p in pvalues.items() if p is not None), key=lambda x: x[1])
    q = 1.0
    out = dict.fromkeys(pvalues)
    for i in reversed(range(len(items))):
        k, p = items[i]
        q = min(q, p * len(pvalues) / (i + 1))
        out[k] = q
    return out


def summarize_pairs(pairs):
    y, s = cluster(pairs, 'year'), cluster(pairs, 'sid')
    p = max(y['p'], s['p']) if y['p'] is not None and s['p'] is not None else None
    return dict(
        n=len(pairs),
        hitN=sum(x['diff'] > 0 for x in pairs),
        stockN=len({x['sid'] for x in pairs}),
        eventN=len({x['date'] for x in pairs}),
        avg_pp=mean(x['diff'] for x in pairs) if pairs else None,
        year=y,
        stock=s,
        p=p,
    )


def prepare_with_censored(m, opps):
    """为每个机会生成 100 种子对照，并显式记录末日无次开的右删失机会。"""
    dates = {d: i for i, d in enumerate(m.days)}
    prepared = []
    censored = []
    for op in opps:
        i = dates[op.date] + int(op.slot < 0)
        if i >= len(m.days):
            censored.append({'date': op.date, 'sid': op.sid, 'slot': op.slot, 'status': 'RIGHT_CENSORED_NO_NEXT_OPEN'})
            continue
        key = f'{op.date}|{op.sid}|{op.slot}'.encode()
        salt = int.from_bytes(hashlib.sha256(key).digest()[:8], 'big')
        peers = tuple(op.peers[random.Random(salt + seed).randrange(len(op.peers))] for seed in SEEDS)
        prepared.append((m.days[i], i, max(0, op.slot), op, peers))
    return prepared, censored


def prepare(m, opps):
    return prepare_with_censored(m, opps)[0]


def queue_for(prepared, seed=None):
    q = defaultdict(list)
    for d, _, slot, op, peers in prepared:
        q[d].append((slot, op.sid if seed is None else peers[seed], op.date))
    for v in q.values():
        v.sort(key=lambda x: x[0])
    return q


def _classify_outcome(r):
    if r.get('opportunity_fully_closed'):
        unk = next((t[7] for t in r['trades'] if t[7] is not None), None)
        return ('CLOSED_WITH_UNKNOWN' if unk else 'CLOSED'), (unk or 'OK')
    if r.get('pending_bonus_shares', 0) > 0 or r.get('receivable_end', 0) > 0 or r.get('pending_entitlements_count', 0) > 0:
        return 'UNSETTLED_ENTITLEMENT', 'PENDING_BONUS_OR_DIVIDEND'
    if r['open_sid'] is not None:
        return 'OPEN_MTM', 'RIGHT_CENSORED_OPEN'
    if r['rejects']:
        why = next(iter(r['rejects']))
        cert = next(iter(r.get('certainty_counts', {})), 'CONFIRMED_REJECT')
        return ('UNKNOWN_FILLABLE' if cert.startswith('UNKNOWN') else 'CONFIRMED_REJECT'), why
    return 'NOT_YET_ORDERABLE', 'NONE'


def paired_events(m, prepared, mode, cost=1, right_censored=()):
    pairs, intent, available = [], [], []
    missing = Counter()
    rule_status_counts = Counter()
    rule_reason_counts = Counter()
    random_reason_counts = Counter()
    by_year_layer = defaultdict(Counter)
    cache = {}

    for d, i, slot, op, peers in prepared:
        def ret(sid):
            key = (i, slot, sid)
            if key not in cache:
                r = simulate(m, m.days[i:], {d: [(slot, sid, op.date)]}, mode, cost=cost, one=True)
                # 仅当原股、待到账红股、应收股息与登记日权益全部结清时才算完整闭环；收益按全机会合并现金流计算。
                closed = r['opportunity_net_ret_pct'] if r.get('opportunity_fully_closed') else None
                st, why = _classify_outcome(r)
                cache[key] = (closed, r['return_pct'], st, why)
            return cache[key]

        a, ra, st_a, why_a = ret(op.sid)
        rule_status_counts[st_a] += 1
        if a is None:
            rule_reason_counts[why_a] += 1
        outcomes = [ret(s) for s in peers]
        others = [x[0] for x in outcomes]
        for x in outcomes:
            if x[0] is None:
                random_reason_counts[x[3]] += 1
        rr = mean(x[1] for x in outcomes)
        yr = op.date[:4]
        intent.append(dict(
            date=op.date, year=yr, sid=op.sid, rule=ra, random=rr, diff=ra - rr,
            rule_status=st_a, rule_reason=why_a,
        ))
        filled = [x for x in others if x is not None]
        if a is not None and filled:
            ref = mean(filled)
            available.append(dict(
                date=op.date, year=yr, sid=op.sid, rule=a, random=ref,
                diff=a - ref, closed_draws=len(filled),
            ))
        if a is None or None in others:
            missing['rule_unclosed'] += int(a is None)
            missing['random_draws_unclosed'] += others.count(None)
            missing['incomplete_pairs'] += 1
            by_year_layer[yr]['rule_unclosed' if a is None else 'partial_random'] += 1
            continue
        by_year_layer[yr]['complete_100'] += 1
        pairs.append(dict(date=op.date, year=yr, sid=op.sid, rule=a, random=mean(others), diff=a - mean(others)))

    total_ops = len(prepared)
    return {
        **summarize_pairs(pairs),
        'pairs': pairs,
        'missing': dict(missing),
        'opportunities': total_ops,
        'right_censored': list(right_censored),
        'coverage_rate': len(pairs) / total_ops if total_ops else None,
        'rule_status_counts': dict(rule_status_counts),
        'rule_unclosed_reasons': dict(rule_reason_counts),
        'random_unclosed_reasons': dict(random_reason_counts),
        'by_year_layer': {yr: dict(cnt) for yr, cnt in sorted(by_year_layer.items())},
        'paired_closed_draws': {
            **summarize_pairs(available),
            'coverage_rate': len(available) / total_ops if total_ops else None,
            'pairs': available,
        },
        'all_order_attempts_mtm': {
            **summarize_pairs(intent),
            'coverage_rate': len(intent) / total_ops if total_ops else None,
            'pairs': intent,
        },
    }


def _first_divergence(base_trades, new_trades):
    for a, b in zip(base_trades, new_trades):
        if a[:6] != b[:6]:
            return {'base': a[:6], 'scenario': b[:6]}
    if len(base_trades) != len(new_trades):
        return {'base_len': len(base_trades), 'scenario_len': len(new_trades)}
    return None


def run_group(m, opps, mode, group, stress=True):
    prepared, right_censored = prepare_with_censored(m, opps)
    base = simulate(m, m.days, queue_for(prepared), mode, detail=True)
    best = Counter()
    for t in base['trades']:
        best[t[2]] += t[3]
    # 并列按证券代码字典序稳定排序
    ranked_top = sorted(best.items(), key=lambda x: (-round(x[1], 6), x[0]))
    top = [s for s, _ in ranked_top[:3]]

    # 统计匹配池特征（含自身、候选不足5只、市值缺失层）
    pool_diag = Counter()
    for op in opps:
        pool_diag['total_opps'] += 1
        if op.sid in op.peers:
            pool_diag['includes_self'] += 1
        if len(op.peers) < 5:
            pool_diag['peers_lt_5'] += 1
        feat = m.features.get((group, op.date), {}).get(op.sid)
        if feat and feat[1] is None:
            pool_diag['missing_cap_tier'] += 1

    scenarios = {'main': (set(), set(), 1, 100000)}
    if stress:
        for years in [('2020',), ('2021',), ('2020', '2021')]:
            scenarios['omit_' + '_'.join(years)] = (set(years), set(), 1, 100000)
        annual = Counter()
        for t in base['trades']:
            annual[t[0][:4]] += t[3]
        if annual:
            best_yr = sorted(annual.items(), key=lambda x: (-round(x[1], 6), x[0]))[0][0]
            scenarios['omit_best_year'] = ({best_yr}, set(), 1, 100000)
        for k in (1, 3):
            scenarios[f'omit_top{k}'] = (set(), set(top[:k]), 1, 100000)
        scenarios['cost2'] = (set(), set(), 2, 100000)
        for cap in (30000, 300000):
            scenarios[f'capital{cap}'] = (set(), set(), 1, cap)
        for name, keep in [('2024_2025', {'2024', '2025'}), ('2026', {'2026'})]:
            scenarios[name] = ({d[:4] for d in m.days} - keep, set(), 1, 100000)

    results = {}
    for name, (years, banned, cost, capital) in scenarios.items():
        use = prepared
        if banned:
            new = []
            for op in opps:
                if op.sid in banned:
                    continue
                feats = {s: v for s, v in m.features[group, op.date].items() if s not in banned}
                if op.sid in feats:
                    new.append(op._replace(peers=match_pool(feats, op.sid)))
            use = prepare(m, new)
        days = m.days
        if years:
            use = [r for r in use if r[0][:4] not in years and r[3].date[:4] not in years]
            if name in ('2024_2025', '2026'):
                days = [d for d in days if d[:4] not in years]

        inv_failures = []

        def run(seed):
            keep_path = seed is None and name.startswith('omit_')
            # 抽样校验：规则路径及全部随机路径都执行账本恒等式验证（不保留全量 nav 以控内存）
            r = simulate(m, days, queue_for(use, seed), mode, cost, capital, detail=True)
            inv = verify_invariants(r, capital)
            if not inv['ok'] and len(inv_failures) < 3:
                inv_failures.append({'seed': seed, 'error': inv['first_error']})
            return r if keep_path else compact(r)

        rule = compact(base) if name == 'main' else run(None)
        if name == 'main' and not base['invariants']['ok']:
            inv_failures.append({'seed': None, 'error': base['invariants']['first_error']})
        rand = [run(i) for i in range(100)]
        first_div = _first_divergence(base['trades'], rule['trades']) if name.startswith('omit_') else None
        results[name] = dict(
            rule=rule,
            random100=rand,
            excluded=sorted(banned),
            excluded_entry_years=sorted(years),
            mean_random_return_pct=mean(x['return_pct'] for x in rand),
            invariants_ok=(len(inv_failures) == 0),
            invariants_first_error=inv_failures[0] if inv_failures else None,
            first_divergence=first_div,
        )
    return dict(
        base=base,
        top_ranking=[{'sid': s, 'net_pnl': round(v, 2)} for s, v in ranked_top[:5]],
        pool_diagnostics=dict(pool_diag),
        scenarios=results,
        events=paired_events(m, prepared, mode, right_censored=right_censored),
    )
