"""M11b 全量事前 PIT 候选覆盖、独立机会模拟分类与正式单账户账本结清索引。"""
from collections import Counter, defaultdict
import json
from statistics import mean, median

from backtest.yeren_replay.phase2.account import diagnose_bar
from backtest.yeren_replay.phase2.market import END, START, rows, stock

M11B_ACCOUNT_SPECS = (
    ('E_intraday_annual', 'E', 'annual', 'intraday'),
    ('E_intraday_season', 'E', 'season', 'intraday'),
    ('E_close_next_annual', 'E', 'annual', 'close_next'),
    ('E_close_next_season', 'E', 'season', 'close_next'),
    ('C_intraday_annual', 'C', 'annual', 'intraday'),
    ('C_intraday_season', 'C', 'season', 'intraday'),
    ('C_close_next_annual', 'C', 'annual', 'close_next'),
    ('C_close_next_season', 'C', 'season', 'close_next'),
)


def _safe_mean(xs):
    return round(mean(xs), 4) if xs else None


def _safe_median(xs):
    return round(median(xs), 4) if xs else None


def evaluate_m11b_candidate_ex_ante(d, group, sid, m):
    """严格仅凭信号日 d 15:00 可知事实评估 M11b 事前覆盖状态，绝不读取次日限价、成交或结算结果。"""
    b = m.bars.get(sid, {}).get(d)
    feat_ok = sid in m.features.get((group, d), {})
    if b is None:
        return 'MISSING_FIELD', 'MISSING_BAR', ['daily_bar']
    if b.suspended:
        return 'KNOWN_NOT_APPLICABLE', 'SUSPENDED', []
    if b.status_reason == 'NO_STATUS':
        return 'MISSING_FIELD', 'NO_STATUS', ['tradestatus']
    if b.status_reason == 'TRADESTATUS_NON1':
        return 'KNOWN_NOT_APPLICABLE', 'TRADESTATUS_NON1', []
    if b.status_reason == 'MISSING_PRICE_LIMIT':
        return 'MISSING_FIELD', 'MISSING_PRICE_LIMIT', ['signal_day_price_limit']
    if b.vol_missing:
        return 'MISSING_FIELD', 'MISSING_VOLUME', ['volume']
    if b.vol <= 0:
        return 'KNOWN_NOT_APPLICABLE', 'ZERO_VOLUME', []
    if b.factor is None:
        return 'MISSING_FIELD', 'MISSING_FACTOR', ['adjustment_factor']
    if not feat_ok:
        return 'KNOWN_NOT_APPLICABLE', 'INSUFFICIENT_120D_HISTORY', []
    return 'KNOWN_EVALUABLE', 'OK', []


def classify_standalone_sim(sim_result, m=None, last_day=None):
    """严格从独立机会模拟结果（simulate(..., one=True)）读取执行与结清状态，禁止按固定日期推断。"""
    if sim_result is None:
        return 'NOT_APPLICABLE', 'RIGHT_CENSORED_END', 'RIGHT_CENSORED_NO_NEXT_OPEN'
    if sim_result.get('rejects'):
        why = next(iter(sim_result['rejects']))
        cert = next(iter(sim_result.get('certainty_counts', {})), 'CONFIRMED_REJECT')
        if str(cert).startswith('UNKNOWN'):
            return 'FILL_UNCERTAIN', 'OUTCOME_MISSING', why
        return 'CONFIRMED_UNFILLABLE', 'NOT_APPLICABLE', why

    has_fill = bool(sim_result.get('trades')) or (sim_result.get('open_sid') is not None)
    if not has_fill:
        return 'NOT_APPLICABLE', 'NOT_APPLICABLE', 'NO_ORDER_ATTEMPT'

    if (sim_result.get('pending_bonus_shares', 0) > 0
            or sim_result.get('receivable_end', 0) > 0
            or sim_result.get('pending_entitlements_count', 0) > 0):
        return 'FILLED', 'KNOWN_MTM_UNSETTLED', 'PENDING_BONUS_OR_ENTITLEMENT'

    if sim_result.get('open_sid') is not None:
        open_sid = sim_result['open_sid']
        for ev in reversed(sim_result.get('ledger') or ()):
            if len(ev) >= 4 and ev[1] in ('HOLD20_DEFERRED', 'EXIT_QUEUE'):
                reason_tag = str(ev[3])
                if any(k in reason_tag for k in ('MISSING', 'NO_STATUS', 'LIMIT', 'QUEUE')):
                    return 'FILLED', 'OUTCOME_MISSING', f'OPEN_EXIT_BLOCKED:{reason_tag}'
        if m is not None and last_day is not None:
            b_end = m.bars.get(open_sid, {}).get(last_day)
            if b_end is None or b_end.c is None or b_end.c <= 0:
                return 'FILLED', 'OUTCOME_MISSING', 'MISSING_EXIT_PRICE'
        return 'FILLED', 'RIGHT_CENSORED_END', 'OPEN_AT_WINDOW_END'

    trades = sim_result.get('trades') or ()
    unk = next((t[7] for t in trades if len(t) > 7 and t[7] is not None), None)
    if unk is not None:
        return 'FILLED', 'OUTCOME_MISSING', str(unk)
    if sim_result.get('opportunity_fully_closed'):
        return 'FILLED', 'SETTLED', 'OK'
    return 'FILLED', 'OUTCOME_MISSING', 'UNCLOSED_UNKNOWN'


def index_formal_account_ledger(base_result):
    """按登记日、证券与原始买入批次精确追踪权益归属；无法唯一定位则标 OUTCOME_MISSING，绝不猜测最后一笔交易。"""
    if not base_result:
        return {}
    trades_by_key = defaultdict(list)
    for t in base_result.get('trades', ()):
        trades_by_key[(t[0], t[2], t[8])].append(t)

    # 1) 按时间顺序回放账本事件，将 RECORD_ENTITLEMENT / EX_RIGHT / DIVIDEND / BONUS 精确绑定到原始买入批次
    active_lot = None
    pending_record = defaultdict(list)   # sid -> [(lot_key, ex_date, rec_date)]
    unpaid_dividends = defaultdict(list) # sid -> [(lot_key, amount)]
    ex_right_events = defaultdict(list)  # sid -> [(lot_key, ex_date)]
    buy_lots = []
    reject_entries = {}

    for ev in base_result.get('ledger', ()):
        d, kind, sid = ev[0], ev[1], ev[2]
        if kind == 'REJECT':
            why, slot, cert = ev[3], ev[4], ev[5]
            if str(cert).startswith('UNKNOWN'):
                reject_entries[(d, sid, slot)] = ('FILL_UNCERTAIN', 'OUTCOME_MISSING', why)
            else:
                reject_entries[(d, sid, slot)] = ('CONFIRMED_UNFILLABLE', 'NOT_APPLICABLE', why)
        elif kind == 'BUY':
            lot_key = (d, sid, ev[3])
            active_lot = lot_key
            buy_lots.append(lot_key)
        elif kind == 'RECORD_ENTITLEMENT':
            ex_d = ev[4] if len(ev) > 4 else ''
            lot_k = active_lot if (active_lot and active_lot[1] == sid) else None
            pending_record[sid].append((lot_k, ex_d, d))
        elif kind == 'EX_RIGHT':
            cash_right = float(ev[3]) if len(ev) > 3 and ev[3] else 0.0
            lot_k = None
            recs = pending_record.get(sid)
            if recs:
                match_i = next((i for i, item in enumerate(recs) if not item[1] or item[1] <= d), 0)
                lot_k = recs.pop(match_i)[0]
            elif active_lot and active_lot[1] == sid:
                lot_k = active_lot
            if cash_right > 0.0:
                unpaid_dividends[sid].append((lot_k, round(cash_right, 2)))
            ex_right_events[sid].append((lot_k, d))
        elif kind == 'DIVIDEND':
            amt = round(float(ev[3]), 2) if len(ev) > 3 and ev[3] else 0.0
            divs = unpaid_dividends.get(sid)
            if divs:
                match_i = next((i for i, item in enumerate(divs) if abs(item[1] - amt) <= 0.02), 0)
                divs.pop(match_i)
        elif kind == 'BONUS_CREDIT':
            if ex_right_events.get(sid):
                ex_right_events[sid].pop(0)
        elif kind == 'SELL':
            reason = ev[7] if len(ev) > 7 else ''
            if reason == 'BONUS_UNLOCK_SELL':
                if ex_right_events.get(sid):
                    ex_right_events[sid].pop(0)
            elif active_lot and active_lot[1] == sid:
                active_lot = None

    # 2) 归集各批次未结权益与不可定位情形
    lot_unsettled = defaultdict(list)
    lot_ambiguous = set()
    unattributed_global = False

    tracked_pending_ent = 0
    for sid, items in pending_record.items():
        for lot_k, _, _ in items:
            tracked_pending_ent += 1
            if lot_k is not None:
                lot_unsettled[lot_k].append('PENDING_EX_RIGHT_ENTITLEMENT')
            else:
                unattributed_global = True
    if (base_result.get('pending_entitlements_count', 0) or 0) > tracked_pending_ent:
        unattributed_global = True

    tracked_unpaid_div = 0.0
    for sid, items in unpaid_dividends.items():
        for lot_k, amt in items:
            tracked_unpaid_div = round(tracked_unpaid_div + amt, 2)
            if lot_k is not None:
                lot_unsettled[lot_k].append('UNPAID_DIVIDEND')
            else:
                unattributed_global = True
    rec_end = round(float(base_result.get('receivable_end', 0.0) or 0.0), 2)
    if rec_end > 0.02 and abs(tracked_unpaid_div - rec_end) > 0.02:
        unattributed_global = True

    pend_bonus = base_result.get('pending_bonus_shares', 0) or 0
    if pend_bonus > 0:
        cand_lots = sorted({lot_k for items in ex_right_events.values() for lot_k, _ in items if lot_k is not None})
        if len(cand_lots) == 1:
            lot_unsettled[cand_lots[0]].append('PENDING_BONUS_SHARES')
        elif len(cand_lots) > 1:
            lot_ambiguous.update(cand_lots)
        else:
            unattributed_global = True

    # 3) 生成最终逐批次索引
    open_sid = base_result.get('open_sid')
    out = dict(reject_entries)
    for lot_key in buy_lots:
        d, sid, slot = lot_key
        matched = trades_by_key.get(lot_key, [])
        reasons = lot_unsettled.get(lot_key)
        if matched:
            unk = next((t[7] for t in matched if len(t) > 7 and t[7] is not None), None)
            if unk is not None:
                out[lot_key] = ('FILLED', 'OUTCOME_MISSING', str(unk))
            elif reasons:
                out[lot_key] = ('FILLED', 'KNOWN_MTM_UNSETTLED', '+'.join(dict.fromkeys(reasons)))
            elif lot_key in lot_ambiguous:
                out[lot_key] = ('FILLED', 'OUTCOME_MISSING', 'AMBIGUOUS_PENDING_BONUS_ATTRIBUTION')
            elif unattributed_global:
                out[lot_key] = ('FILLED', 'OUTCOME_MISSING', 'UNATTRIBUTED_PENDING_ENTITLEMENT')
            else:
                out[lot_key] = ('FILLED', 'SETTLED', 'OK')
        elif open_sid == sid and active_lot == lot_key:
            if reasons:
                out[lot_key] = ('FILLED', 'KNOWN_MTM_UNSETTLED', '+'.join(dict.fromkeys(reasons)))
            elif lot_key in lot_ambiguous or unattributed_global:
                out[lot_key] = ('FILLED', 'OUTCOME_MISSING', 'UNATTRIBUTED_PENDING_ENTITLEMENT')
            else:
                out[lot_key] = ('FILLED', 'RIGHT_CENSORED_END', 'OPEN_AT_WINDOW_END')
        else:
            out[lot_key] = ('FILLED', 'OUTCOME_MISSING', 'NO_MATCHING_EXIT_TRADE')
    return out


def _map_standalone_from_mtm(row_mtm, next_d):
    if row_mtm is None:
        return ('NOT_APPLICABLE', 'RIGHT_CENSORED_END', 'RIGHT_CENSORED_NO_NEXT_OPEN') if next_d is None else ('NOT_APPLICABLE', 'OUTCOME_MISSING', 'NOT_IN_EVENT_TABLE')
    st, why = row_mtm['rule_status'], row_mtm['rule_reason']
    if st == 'CLOSED':
        return 'FILLED', 'SETTLED', 'OK'
    if st == 'CLOSED_WITH_UNKNOWN':
        return 'FILLED', 'OUTCOME_MISSING', why
    if st == 'CONFIRMED_REJECT':
        return 'CONFIRMED_UNFILLABLE', 'NOT_APPLICABLE', why
    if st == 'UNKNOWN_FILLABLE':
        return 'FILL_UNCERTAIN', 'OUTCOME_MISSING', why
    if st == 'OPEN_MTM':
        return 'FILLED', 'RIGHT_CENSORED_END', why
    if st == 'UNSETTLED_ENTITLEMENT':
        return 'FILLED', 'KNOWN_MTM_UNSETTLED', why
    return 'NOT_APPLICABLE', 'OUTCOME_MISSING', why


def build_m11b_full_candidates_and_audit(std_dir, phase2_batch_dir, m):
    """先生成 M11b 公共事前 PIT 候选表，再按 account_id/window/stop_mode 分别关联全部 8 个正式账户并逐账户对账。"""
    spans = defaultdict(list)
    for r in rows(std_dir / 'pack_B/industry_membership.json', ['effective_from', 'group_id']):
        if r['group_id'] in ('E', 'C') and (r['effective_from'] or '') <= END:
            spans[stock(r)].append((
                r['group_id'],
                max(r['effective_from'] or '', r['announcement_date'] or ''),
                r['effective_to'] or '9999',
            ))

    # 1) 预加载全部 8 个 M11b 正式账户与独立机会结果（仅用于阶段二按 account_id 显式关联）
    acct_data = {}
    for acc_id, grp, win, smode in M11B_ACCOUNT_SPECS:
        doc = json.loads((phase2_batch_dir / f'{acc_id}.json').read_bytes())
        acct_data[acc_id] = {
            'group': grp, 'window': win, 'stop_mode': smode,
            'base': doc['base'],
            'events': doc['events'],
            'mtm_map': {(p['date'], p['sid']): p for p in doc['events']['all_order_attempts_mtm']['pairs']},
            'ledger_index': index_formal_account_ledger(doc['base']),
        }

    day_to_next = {m.days[i]: (m.days[i + 1] if i + 1 < len(m.days) else None) for i in range(len(m.days))}
    sig_keys = {
        'E': {(op.date, op.sid) for op in m.signals.get('E', ())},
        'C': {(op.date, op.sid) for op in m.signals.get('C', ())},
    }

    # 2) 阶段一：严格事前生成公共 PIT 候选表；阶段二：按 account_id/window/stop_mode 分别关联各账户
    denom_counts = {'E': Counter(), 'C': Counter()}
    denom_season = {'E': Counter(), 'C': Counter()}
    candidate_rows = []
    acct_reconcile = {acc_id: {'filled': 0, 'rejects': Counter(), 'standalone': Counter(), 'quote': Counter()} for acc_id, *_ in M11B_ACCOUNT_SPECS}

    for sid, ivs in sorted(spans.items()):
        for d in m.days:
            if not (START <= d <= END):
                continue
            groups = sorted({g for g, a, b in ivs if a <= d <= b})
            if not groups:
                continue
            month = int(d[5:7])
            next_d = day_to_next.get(d)
            for g in groups:
                in_season = (4 <= month <= 8) if g == 'E' else (7 <= month <= 12)
                d_stat, p_reason, miss_f = evaluate_m11b_candidate_ex_ante(d, g, sid, m)
                denom_counts[g]['theoretical'] += 1
                denom_counts[g][p_reason if p_reason != 'OK' else 'KNOWN_EVALUABLE'] += 1
                if in_season:
                    denom_season[g]['theoretical'] += 1
                    denom_season[g][p_reason if p_reason != 'OK' else 'KNOWN_EVALUABLE'] += 1

                if (d, sid) in sig_keys[g]:
                    sig_act = 'BUY'
                    b_next = m.bars.get(sid, {}).get(next_d) if next_d else None
                    if next_d is None:
                        q_exec, q_why = 'NOT_APPLICABLE', 'RIGHT_CENSORED_NO_NEXT_OPEN'
                    else:
                        ok_q, q_why, q_cert = diagnose_bar(b_next, b_next.o if b_next else None, True)
                        q_exec = 'QUOTE_FILLABLE' if ok_q else ('CONFIRMED_UNFILLABLE' if q_cert == 'CONFIRMED_REJECT' else 'FILL_UNCERTAIN')

                    acct_execs = []
                    for acc_id, grp, win, smode in M11B_ACCOUNT_SPECS:
                        if grp != g or (win == 'season' and not in_season):
                            continue
                        ad = acct_data[acc_id]
                        s_exec, s_out, s_why = _map_standalone_from_mtm(ad['mtm_map'].get((d, sid)), next_d)
                        a_exec, a_out, a_why = ad['ledger_index'].get(
                            (next_d, sid, 0), ('NOT_APPLICABLE', 'NOT_APPLICABLE', 'NOT_IN_ACCOUNT_LEDGER'),
                        )
                        acct_execs.append({
                            'account_id': acc_id,
                            'window': win,
                            'stop_mode': smode,
                            'standalone_execution_status': s_exec,
                            'standalone_outcome_status': s_out,
                            'standalone_reason': s_why,
                            'execution_status': a_exec,
                            'outcome_status': a_out,
                            'account_reject_reason': a_why if a_exec != 'FILLED' else None,
                        })
                        rc = acct_reconcile[acc_id]
                        rc['quote'][q_exec] += 1
                        rc['standalone'][f'{s_exec}|{s_out}'] += 1
                        if a_exec == 'FILLED':
                            rc['filled'] += 1
                        elif a_exec in ('CONFIRMED_UNFILLABLE', 'FILL_UNCERTAIN'):
                            rc['rejects'][a_why] += 1

                    row = {
                        'mode': f'M11b_{g}',
                        'universe_version': f'PIT_{g}_DAILY_V1',
                        'date': d,
                        'decision_at': '15:00',
                        'sid_or_basket': sid,
                        'in_season': in_season,
                        'data_status': d_stat,
                        'signal_action': sig_act,
                        'quote_executability': q_exec,
                        'quote_reason': q_why,
                        'execution_status': None,
                        'outcome_status': None,
                        'execution_status_null_reason': 'MULTI_ACCOUNT_COMMON_CANDIDATE_TABLE',
                        'account_executions': acct_execs,
                        'primary_reason': p_reason,
                        'reason_tags': [p_reason],
                        'missing_fields': miss_f,
                        'source_as_of': f'{d}T15:00:00+08:00',
                    }
                else:
                    sig_act = 'KNOWN_NOT_MET' if d_stat in ('KNOWN_EVALUABLE', 'KNOWN_NOT_APPLICABLE') else 'UNKNOWN'
                    row = {
                        'mode': f'M11b_{g}',
                        'universe_version': f'PIT_{g}_DAILY_V1',
                        'date': d,
                        'decision_at': '15:00',
                        'sid_or_basket': sid,
                        'in_season': in_season,
                        'data_status': d_stat,
                        'signal_action': sig_act,
                        'quote_executability': 'NOT_APPLICABLE',
                        'quote_reason': 'NO_SIGNAL',
                        'execution_status': 'NOT_APPLICABLE',
                        'outcome_status': 'NOT_APPLICABLE',
                        'execution_status_null_reason': None,
                        'account_executions': [],
                        'primary_reason': p_reason,
                        'reason_tags': [p_reason],
                        'missing_fields': miss_f,
                        'source_as_of': f'{d}T15:00:00+08:00',
                    }
                candidate_rows.append(row)

    # 3) 强制逐账户对平全部 8 个 M11b 正式账户的成交数与拒单明细
    m11b_account_reconciliation = {}
    for acc_id, grp, win, smode in M11B_ACCOUNT_SPECS:
        base = acct_data[acc_id]['base']
        rc = acct_reconcile[acc_id]
        expected_filled = sum(1 for e in base['ledger'] if e[1] == 'BUY')
        expected_rejects = dict(base['rejects'])
        got_rejects = dict(rc['rejects'])
        if rc['filled'] != expected_filled or got_rejects != expected_rejects:
            raise AssertionError(
                f'M11b 账户对账不平 {acc_id}: filled {rc["filled"]} vs {expected_filled}, '
                f'rejects {got_rejects} vs {expected_rejects}'
            )
        m11b_account_reconciliation[acc_id] = {
            'account_id': acc_id,
            'group': grp,
            'window': win,
            'stop_mode': smode,
            'formal_filled_count': rc['filled'],
            'formal_rejects_total': sum(got_rejects.values()),
            'formal_rejects_by_reason': got_rejects,
            'quote_executability_counts': dict(rc['quote']),
            'standalone_counts': dict(rc['standalone']),
            'reconciled_with_formal_base': True,
        }

    reconciled_denom = {}
    for label, bag in (('E_annual', denom_counts['E']), ('E_season', denom_season['E']),
                       ('C_annual', denom_counts['C']), ('C_season', denom_season['C'])):
        c = dict(bag)
        if c.get('theoretical', 0) != sum(v for k, v in c.items() if k != 'theoretical'):
            raise AssertionError(f'M11b 理论分母加总不平: {label} {c}')
        reconciled_denom[label] = c

    # 4) 82/466 拆解（基于 E_intraday_season 466 笔机会）
    ev_e_season = acct_data['E_intraday_season']['events']
    complete_keys = {(p['date'], p['sid']) for p in ev_e_season['pairs']}
    bucket_counts = Counter()
    rule_unclosed_reasons = Counter()
    cov_buckets = defaultdict(lambda: {'amount': [], 'cap': [], 'pos': [], 'ratio': [], 'mtm_diff': [], 'years': Counter(), 'stocks': set()})
    for row in ev_e_season['all_order_attempts_mtm']['pairs']:
        d, sid = row['date'], row['sid']
        st, why = row['rule_status'], row['rule_reason']
        feat = m.features.get(('E', d), {}).get(sid)
        if (d, sid) in complete_keys:
            bucket = 'COMPLETE_100_PAIRED'
        elif st in ('CLOSED', 'CLOSED_WITH_UNKNOWN'):
            bucket = 'RULE_CLOSED_RANDOM_INCOMPLETE'
        else:
            bucket = 'RULE_UNCLOSED'
            rule_unclosed_reasons[why] += 1
        bucket_counts[bucket] += 1
        cb = cov_buckets[bucket]
        cb['mtm_diff'].append(row['diff'])
        cb['years'][d[:4]] += 1
        cb['stocks'].add(sid)
        if feat:
            cb['amount'].append(feat[0])
            if feat[1] is not None:
                cb['cap'].append(feat[1])
            cb['pos'].append(feat[2])
            cb['ratio'].append(feat[3])

    if sum(bucket_counts.values()) != ev_e_season['opportunities']:
        raise AssertionError(f'82/466 拆解总数不平: {bucket_counts} vs {ev_e_season["opportunities"]}')

    covariate_balance = {}
    for bname, cb in sorted(cov_buckets.items()):
        covariate_balance[bname] = {
            'n': len(cb['mtm_diff']),
            'stock_count': len(cb['stocks']),
            'by_year': dict(sorted(cb['years'].items())),
            'prior_20d_avg_amount_mean': _safe_mean(cb['amount']),
            'prior_20d_avg_amount_median': _safe_median(cb['amount']),
            'float_cap_mean': _safe_mean(cb['cap']),
            'float_cap_missing_count': len(cb['mtm_diff']) - len(cb['cap']),
            'pos_120d_mean': _safe_mean(cb['pos']),
            'vol_ratio_mean': _safe_mean(cb['ratio']),
            'all_attempts_mtm_diff_pp_mean': _safe_mean(cb['mtm_diff']),
        }

    audit_82 = {
        'opportunities_total': ev_e_season['opportunities'],
        'complete_100_paired': ev_e_season['n'],
        'complete_coverage_rate': round(ev_e_season['n'] / ev_e_season['opportunities'], 6) if ev_e_season['opportunities'] else None,
        'bucket_reconciliation': dict(bucket_counts),
        'rule_unclosed_reasons': dict(rule_unclosed_reasons),
        'random_draw_unclosed_reasons': dict(ev_e_season.get('random_unclosed_reasons', {})),
        'complete_pairs_avg_pp': round(ev_e_season['avg_pp'], 4),
        'all_attempts_mtm_avg_pp': round(ev_e_season['all_order_attempts_mtm']['avg_pp'], 4),
        'pre_missingness_covariate_balance': covariate_balance,
        'm11b_account_reconciliation': m11b_account_reconciliation,
        'selection_bias_note': '该对比仅用于提示完整配对子集与缺失子集的事前特征及探索性 MTM 差异，不能证明缺失随机（MAR/MCAR），且非完整子集包含缺限价等成交未知记录。',
    }
    return reconciled_denom, audit_82, candidate_rows
