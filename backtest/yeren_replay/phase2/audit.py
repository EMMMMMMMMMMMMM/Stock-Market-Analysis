"""旧 487 笔归因、M01_A 翻转拆解、M07a 排队审计、全族门槛与四栏裁定（§8.2 & §9）。"""
import importlib.util
import json
import sys
from collections import Counter
from .account import STOPS, verify_invariants
from .compat import load_frozen_m01_r2
from .comparison import bh
from .run import ROOT, seasonal, save


def old_events(std):
    path = ROOT / 'backtest/yeren_replay/run_m04_m07_m11b_local_replay.py'
    spec = importlib.util.spec_from_file_location('frozen_m11b', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.STD = str(std)
    batches = []

    def capture(frame, event, result):
        if event == 'return' and frame.f_code.co_name == 'sim_swing' and frame.f_code.co_filename == str(path):
            batches.append(frame.f_locals['trades'])

    prior = sys.getprofile()
    try:
        sys.setprofile(capture)
        module.run_m11b_swing_535([], {})
    finally:
        sys.setprofile(prior)
    if len(batches) != 2 or len(batches[1]) != 487:
        raise ValueError('冻结487笔锚点变化')
    return batches[1]


def attribution(m, std, out):
    baseline = old_events(std)
    old = {(r['signal_date'], r['sid']): r for r in baseline}
    new = {}
    for g in ('E', 'C'):
        for op in m.signals[g]:
            if seasonal(g, op.date):
                new[op.date, op.sid] = g
    next_day = dict(zip(m.days, m.days[1:]))
    old_new = {}
    for mode in STOPS:
        fills = {}
        rejections = {}
        for g in ('E', 'C'):
            res = json.loads((out / f'{g}_{mode}_season.json').read_bytes())['base']
            for t in res['trades']:
                fills[t[6], t[2]] = t
            for e in res['ledger']:
                if e[1] == 'REJECT':
                    rejections[e[0], e[2]] = e[3]
        detail = []
        for d, s in sorted(old.keys() | new.keys()):
            fill = fills.get((d, s))
            why = 'CLOSED' if fill else rejections.get((next_day.get(d), s))
            if not why:
                if (d, s) in new:
                    why = 'END_OR_OPEN'
                else:
                    feats = next(
                        (m.features[g, d][s] for g in ('E', 'C')
                         if seasonal(g, d) and s in m.features.get((g, d), {})),
                        None,
                    )
                    if feats is None:
                        why = 'PIT_OR_COMPARABLE_HISTORY_UNAVAILABLE'
                    else:
                        why = 'ADJUSTED_POSITION' if feats[2] > 0.45 else 'TURNOVER_OR_CANDLE'
            detail.append(dict(
                date=d, sid=s, old=old.get((d, s)), new_group=new.get((d, s)),
                closed=fill, status=why,
            ))
        old_new[mode] = dict(rows=detail, counts=dict(Counter(x['status'] for x in detail)))
    save(out, 'old487_attribution', old_new)


def m01_r2_reconciliation(std, minute, out):
    """§8.2 逐笔对比旧 M01 R2（36/73/97 笔，A=-14.03%）与新账户（28/70/88 笔，A=+32.38%）。"""
    loader_mod, decisions_mod, settle_mod = load_frozen_m01_r2()
    days, idx, _, power, cap, _ = loader_mod.load_core_tables(std)
    daily, limits, factors, bars, _ = loader_mod.load_stock_caches(std, minute, {r[0] for r in power})
    logs = decisions_mod.generate_decisions(days, idx, power, cap, daily, limits, bars)

    report = {}
    for br in ('M01_A', 'M01_B', 'M01_AB'):
        old_res = settle_mod.simulate_orders_and_nav_r2(
            logs, br, 'E_MODE', days, idx, daily, limits, factors, bars, include_details=True
        )
        old_orders = old_res['orders']
        new_data = json.loads((out / f'{br}.json').read_bytes())['base']
        new_trades = new_data['trades']
        new_rejects = {(e[0], e[2]): e[3] for e in new_data['ledger'] if e[1] == 'REJECT'}

        old_map = {(o['entry_date'], o['sid']): o for o in old_orders}
        new_map = {(t[6], t[2]): t for t in new_trades}
        rows_diff = []
        cat_counts = Counter()
        for k in sorted(set(old_map) | set(new_map)):
            o = old_map.get(k)
            n = new_map.get(k)
            if o and n:
                pnl_diff = round(n[3] - o['net_pnl'], 2)
                if o['exit_date'] != n[1] or o['exit_reason'] != n[5]:
                    cat = 'EXIT_MODE_OR_DATE_CHANGED'
                elif abs(pnl_diff) > 1.0:
                    cat = 'CAPITAL_OR_PRICE_BASIS_DIFF'
                else:
                    cat = 'MATCHED'
                cat_counts[cat] += 1
                rows_diff.append(dict(
                    signal_date=k[0], sid=k[1], category=cat,
                    old_exit=o['exit_date'], new_exit=n[1],
                    old_reason=o['exit_reason'], new_reason=n[5],
                    old_pnl=round(o['net_pnl'], 2), new_pnl=round(n[3], 2),
                    pnl_diff=pnl_diff,
                ))
            elif o and not n:
                rej = new_rejects.get(k, 'SIGNAL_OR_PATH_SHIFT')
                cat = f'REMOVED_BY_{rej}'
                cat_counts[cat] += 1
                rows_diff.append(dict(
                    signal_date=k[0], sid=k[1], category=cat,
                    old_exit=o['exit_date'], new_exit=None,
                    old_reason=o['exit_reason'], new_reason=rej,
                    old_pnl=round(o['net_pnl'], 2), new_pnl=0.0,
                    pnl_diff=round(-o['net_pnl'], 2),
                ))
            else:
                cat = 'ADDED_NEW_PATH'
                cat_counts[cat] += 1
                rows_diff.append(dict(
                    signal_date=k[0], sid=k[1], category=cat,
                    old_exit=None, new_exit=n[1],
                    old_reason=None, new_reason=n[5],
                    old_pnl=0.0, new_pnl=round(n[3], 2),
                    pnl_diff=round(n[3], 2),
                ))

        top3_pos = sorted(rows_diff, key=lambda x: x['pnl_diff'], reverse=True)[:3]
        top3_abs = sorted(rows_diff, key=lambda x: abs(x['pnl_diff']), reverse=True)[:3]
        old_ret = old_res.get('total_return_pct')
        if old_ret is None:
            old_ret = 100.0 * (old_res.get('final_equity', old_res.get('ending_equity', 100000.0)) / 100000.0 - 1.0)
        report[br] = dict(
            old_n=len(old_orders),
            new_n=len(new_trades),
            old_return_pct=round(old_ret, 2),
            new_return_pct=round(new_data['return_pct'], 2),
            delta_pp=round(new_data['return_pct'] - old_ret, 2),
            category_counts=dict(cat_counts),
            top3_positive_contributors=top3_pos,
            top3_abs_contributors=top3_abs,
            note='复利仓位缩放与前序现金路径改变存在不可唯一分摊的交互效应',
            rows=rows_diff,
        )
    save(out, 'm01_r2_reconciliation', report)
    return report


def m07a_queue_audit(out):
    """§8.2 逐笔核查 M07a 带 LIMIT_QUEUE 标记的平仓订单及排队记录。"""
    base = json.loads((out / 'M07a.json').read_bytes())['base']
    q_events = [e for e in base['ledger'] if e[1] == 'EXIT_QUEUE']
    q_trades = []
    for t in base['trades']:
        if t[7] is not None:
            related = [e for e in q_events if e[2] == t[2] and t[0] <= e[0] <= t[1]]
            q_trades.append(dict(
                entry=t[0], exit=t[1], sid=t[2], pnl=t[3], ret_pct=round(t[4], 2),
                reason=t[5], unknown_tag=t[7], queue_events=related,
            ))
    audit_obj = dict(count=len(q_trades), trades=q_trades, all_exit_queue_events=q_events)
    save(out, 'm07a_queue_audit', audit_obj)
    return audit_obj


def _gate_status(val, applicable=True):
    if not applicable:
        return 'NOT_APPLICABLE'
    if val is None:
        return 'INSUFFICIENT_EVIDENCE'
    return 'PASS' if val else 'FAIL'


def family_checks(out, ps, qs):
    """§9 持久化主检验族、两个探索族、四态门槛明细与四栏裁定表。"""
    reports = {}
    sens_p = {'all_order_attempts_mtm': {}, 'paired_closed_draws': {}}

    for key, p in ps.items():
        if key == 'M04':
            m04 = json.loads((out / 'M04.json').read_bytes())
            sens_p['all_order_attempts_mtm'][key] = m04['stats']['p']
            sens_p['paired_closed_draws'][key] = m04['stats']['p']
            reports[key] = dict(
                index_only=True, primary_p=p, q=qs[key],
                gates={
                    'q_le_005': _gate_status(qs[key] is not None and qs[key] <= 0.05),
                    'minimum_effect_frozen': 'INSUFFICIENT_EVIDENCE',
                    'account_execution': 'NOT_APPLICABLE',
                },
                historical_pass=False,
            )
            continue

        r = json.loads((out / (key + '.json')).read_bytes())
        sc = r['scenarios']
        b = r['base']
        inv = verify_invariants(b, 100000)
        if not inv['ok']:
            raise ValueError((key, '主账户未勾稽', inv['first_error']))

        for ep in ('all_order_attempts_mtm', 'paired_closed_draws'):
            sens_p[ep][key] = r['events'][ep]['p']

        def advantage(name):
            s = sc[name]
            return s['rule']['return_pct'] - s['mean_random_return_pct']

        rs = sc['main']['random100']

        def improved(metric):
            vals = [v[metric] for v in rs if v[metric] is not None]
            return b[metric] > sum(vals) / len(vals) if b[metric] is not None and vals else None

        ev_main = r['events']
        ci_yr = ev_main.get('year', {}).get('ci95')
        ci_pos = (ci_yr[0] > 0) if ci_yr else None
        cov = ev_main.get('coverage_rate')
        gates = {
            'primary_q_le_005': _gate_status(qs[key] <= 0.05 if qs[key] is not None else None),
            'year_ci95_above_zero': _gate_status(ci_pos),
            'endpoint_coverage_ge_80pct': _gate_status(cov >= 0.80 if cov is not None else None),
            'minimum_effect_frozen': 'INSUFFICIENT_EVIDENCE',
            'win_pct_gt_random': _gate_status(improved('win_pct')),
            'expectancy_gt_random': _gate_status(improved('expectancy_pct')),
            'cash_pf_gt_random': _gate_status(improved('cash_pf')),
            'cagr_gt_random': _gate_status(improved('cagr_pct')),
            'calmar_gt_random': _gate_status(improved('calmar')),
            'omit_best_year_gt_random': _gate_status(advantage('omit_best_year') > 0 if 'omit_best_year' in sc else None, applicable=('omit_best_year' in sc)),
            'omit_top3_gt_random': _gate_status(advantage('omit_top3') > 0 if 'omit_top3' in sc else None, applicable=('omit_top3' in sc)),
            'cost2_gt_random': _gate_status(advantage('cost2') > 0 if 'cost2' in sc else None, applicable=('cost2' in sc)),
            'all_scenarios_invariants_ok': _gate_status(all(v.get('invariants_ok', True) for v in sc.values())),
        }
        applicable_gates = [v for v in gates.values() if v != 'NOT_APPLICABLE']
        reports[key] = dict(
            gates=gates,
            gate_counts=dict(Counter(gates.values())),
            historical_pass=bool(applicable_gates) and all(v == 'PASS' for v in applicable_gates),
            rawN=b['n'],
            hitN=sum(t[3] > 0 for t in b['trades']),
            stockN=len({t[2] for t in b['trades']}),
            eventN=len({t[6] for t in b['trades']}),
            primary_coverage_rate=cov,
            account_reconciled=True,
            account_delta_pp={s: round(advantage(s), 4) for s in sc},
        )

    for g in ('E', 'C'):
        for mode in STOPS:
            key = f'{g}_{mode}_annual'
            e = json.loads((out / (key + '.json')).read_bytes())['events']['pairs']
            a = [x['diff'] for x in e if seasonal(g, x['date'])]
            b_vals = [x['diff'] for x in e if not seasonal(g, x['date'])]
            reports[key]['season_minus_offseason_paired_pp'] = (
                (sum(a) / len(a) - sum(b_vals) / len(b_vals)) if a and b_vals else None
            )
            reports[key]['season_minus_annual_account_increment_pp'] = round(
                reports[f'{g}_{mode}_season']['account_delta_pp']['main'] - reports[key]['account_delta_pp']['main'], 4
            )

    save(out, 'checks', reports)
    family_payload = {
        'p': ps,
        'q': qs,
        'confirmatory': False,
        'sensitivity_families': {
            ep: {'p': sens_p[ep], 'q': bh(sens_p[ep])}
            for ep in ('all_order_attempts_mtm', 'paired_closed_draws')
        },
    }
    save(out, 'family', family_payload)
    return reports, family_payload
