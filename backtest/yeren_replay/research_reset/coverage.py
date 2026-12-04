"""P1 独立覆盖分母与四维状态表（严格时间隔离、按决策时点前缀检查、三层执行与账本结清分离）。"""
from collections import Counter, defaultdict
import json

from backtest.yeren_replay.phase2.account import diagnose_bar, minute_open, simulate
from backtest.yeren_replay.phase2.compat import load_frozen_m01_r2
from backtest.yeren_replay.phase2.intraday import branch_day_observability, build_intraday_opps
from . import SCHEMA_VERSION
from .coverage_m11b import (
    build_m11b_full_candidates_and_audit,
    classify_standalone_sim,
    evaluate_m11b_candidate_ex_ante,
    index_formal_account_ledger,
)
from .schema import make_envelope, sha256_obj

STANDARD_5M_TIMES = tuple(
    f'{t // 60:02}:{t % 60:02}' for t in (*range(575, 691, 5), *range(785, 901, 5))
)
M01_A_DECISION_SLOTS = tuple(range(47))  # 09:35..14:55（47 个盘中决策时刻）

__all__ = [
    'STANDARD_5M_TIMES',
    'M01_A_DECISION_SLOTS',
    'evaluate_m01_at_timepoint',
    'evaluate_m01_day_independent',
    'evaluate_m11b_candidate_ex_ante',
    'classify_standalone_sim',
    'index_formal_account_ledger',
    'build_p1_coverage',
]


def _check_pool_at_prefix(d, pool, m, bars, req_bars, prev_day=None):
    """严格仅凭截点前 req_bars 根分钟线检验 PIT 池完整性（绝不读截点后数据或信号）。"""
    missing_bar_sids = []
    missing_limit_sids = []
    suspended_sids = []
    for s in pool:
        b = m.bars.get(s, {}).get(d)
        mb = bars.get(s, {}).get(d, ())
        if b and (getattr(b, 'suspended', False) or (getattr(b, 'tradestatus', None) is not None and b.tradestatus != 1)):
            suspended_sids.append(s)
            continue
        if len(mb) < req_bars:
            missing_bar_sids.append(s)
            continue
        prefix_bars = mb[:req_bars]
        if sum(v[5] for v in prefix_bars) <= 0:
            continue
        if b is None or (b.up is None and not b.no_limit):
            missing_limit_sids.append(s)
    return {
        'pool_size': len(pool),
        'suspended_count': len(suspended_sids),
        'missing_bar_sids': missing_bar_sids,
        'missing_limit_sids': missing_limit_sids,
    }


def evaluate_m01_at_timepoint(
    d, mode, decision_bar_idx, pool, top2_core, m, bars, prev_day=None, earliest_seal=None,
):
    """严格按单个决策时刻 decision_bar_idx 评估覆盖状态，仅检查截至该时刻的前缀。"""
    if mode == 'M01_B':
        idx_eff = 0
    elif mode == 'M01_A_FULLDAY_NO_SIGNAL':
        idx_eff = 47
    else:
        idx_eff = int(decision_bar_idx)
    req_bars = idx_eff + 1
    chk = _check_pool_at_prefix(d, pool, m, bars, req_bars, prev_day=prev_day)
    tags = []
    missing_fields = []

    if not pool:
        tags.append('EMPTY_PIT_POOL')
        missing_fields.append('pit_membership')
    if not top2_core:
        tags.append('MISSING_PREOPEN_CORE')
        missing_fields.append('preopen_top2_core')
    else:
        c0 = top2_core[0]['sid']
        b0 = m.bars.get(c0, {}).get(d)
        if not b0 or not b0.ready:
            tags.append('CORE_NOT_READY')
            missing_fields.append(f'core_status_or_limit:{c0}')
        if len(bars.get(c0, {}).get(d, ())) < req_bars:
            tags.append('CORE_MISSING_0935_BAR' if req_bars == 1 else 'CORE_MISSING_PREFIX_BAR')
            missing_fields.append(f'core_bars_{req_bars}:{c0}')

    if chk['missing_bar_sids']:
        if req_bars == 1:
            tags.append('POOL_MISSING_0935_BAR')
        elif req_bars == 48:
            tags.append('POOL_MISSING_FULLDAY_5M')
        else:
            tags.append('POOL_MISSING_PREFIX_5M')
        missing_fields.append(f'minute_bars_{req_bars}({len(chk["missing_bar_sids"])})')
    if chk['missing_limit_sids']:
        tags.append('POOL_MISSING_PRICE_LIMIT')
        missing_fields.append(f'price_limit({len(chk["missing_limit_sids"])})')

    if mode in ('M01_A', 'M01_A_FULLDAY_NO_SIGNAL') and earliest_seal is not None:
        es_idx = earliest_seal.get('bar_idx')
        if es_idx == 0 and es_idx <= idx_eff:
            tags.append('FIRST_BAR_ORDER_UNKNOWN')

    if not pool:
        data_status, primary = 'KNOWN_NOT_APPLICABLE', 'EMPTY_PIT_POOL'
    elif 'POOL_MISSING_0935_BAR' in tags:
        data_status, primary = 'MISSING_FIELD', 'POOL_MISSING_0935_BAR'
    elif 'POOL_MISSING_PREFIX_5M' in tags:
        data_status, primary = 'MISSING_FIELD', 'POOL_MISSING_PREFIX_5M'
    elif 'POOL_MISSING_FULLDAY_5M' in tags:
        data_status, primary = 'MISSING_FIELD', 'POOL_MISSING_FULLDAY_5M'
    elif 'POOL_MISSING_PRICE_LIMIT' in tags:
        data_status, primary = 'MISSING_FIELD', 'POOL_MISSING_PRICE_LIMIT'
    elif any(t in tags for t in ('CORE_NOT_READY', 'CORE_MISSING_0935_BAR', 'CORE_MISSING_PREFIX_BAR', 'MISSING_PREOPEN_CORE')):
        data_status, primary = 'MISSING_FIELD', tags[0]
    elif 'FIRST_BAR_ORDER_UNKNOWN' in tags:
        data_status, primary = 'ORDER_UNKNOWN', 'FIRST_BAR_ORDER_UNKNOWN'
    else:
        data_status, primary = 'KNOWN_EVALUABLE', 'OK'

    return {
        'decision_bar_idx': idx_eff,
        'decision_at': STANDARD_5M_TIMES[idx_eff],
        'req_bars': req_bars,
        'data_status': data_status,
        'primary_reason': primary,
        'reason_tags': tags if tags else ['OK'],
        'missing_fields': missing_fields,
        'pool_size': chk['pool_size'],
        'suspended_count': chk['suspended_count'],
        'missing_bar_count': len(chk['missing_bar_sids']),
        'missing_limit_count': len(chk['missing_limit_sids']),
    }


def evaluate_m01_day_independent(
    d, mode, pool, top2_core, m, bars, prev_day=None, earliest_seal=None, decision_bar_idx=None,
):
    """兼容入口：M01_B 固定 09:35；M01_A 传入 decision_bar_idx 时按前缀评估，未传则评估全天无信号口径。"""
    idx_eff = 0 if mode == 'M01_B' else (47 if decision_bar_idx is None else decision_bar_idx)
    return evaluate_m01_at_timepoint(
        d, mode, idx_eff, pool, top2_core, m, bars, prev_day=prev_day, earliest_seal=earliest_seal,
    )


def _map_signal_action(dec):
    if dec == 'BUY_SIGNAL':
        return 'BUY'
    if dec in ('EMPTY_NO_LEADER', 'NOT_FAST_OPEN_SEAL', 'ABORT_NO_RESPONSE', 'CONFIRM_TOO_LATE'):
        return 'KNOWN_NOT_MET'
    if 'WAIT' in dec:
        return 'WAIT'
    return 'UNKNOWN'


def build_p1_coverage(batch_id, protocol_hash, std_dir, minute_dir, phase2_batch_dir, m, generated_at=None, logs_override=None):
    """构建独立覆盖分母（coverage_rows.jsonl + coverage_summary.json），先于信号读取完成覆盖判定。"""
    loader_mod, decisions_mod, _ = load_frozen_m01_r2()
    days, idx, _, power, cap, _ = loader_mod.load_core_tables(std_dir)
    daily, limits, _, bars, _ = loader_mod.load_stock_caches(std_dir, minute_dir, {r[0] for r in power})

    for sid, mp in bars.items():
        for d, vs in list(mp.items()):
            times = [v[0] for v in vs]
            if times != list(STANDARD_5M_TIMES):
                keep = next((i for i, t in enumerate(STANDARD_5M_TIMES) if i >= len(times) or times[i] != t), 48)
                mp[d] = vs[:keep]

    logs = logs_override if logs_override is not None else decisions_mod.generate_decisions(days, idx, power, cap, daily, limits, bars)
    m.minute = bars
    opps_map, confirm_map = build_intraday_opps([dict(r) for r in logs], days, idx, power, m, bars)
    opps_by_key = {(br, o.date): o for br in ('M01_A', 'M01_B', 'M01_AB') for o in opps_map.get(br, ())}

    acct_index = {}
    for br in ('M01_A', 'M01_B'):
        p_br = phase2_batch_dir / f'{br}.json'
        acct_index[br] = index_formal_account_ledger(json.loads(p_br.read_bytes()).get('base')) if p_br.exists() else {}

    m01_days_window = [d for d in m.days if '2020-04-01' <= d <= '2026-09-15']
    m01_day_idx = {d: i for i, d in enumerate(m01_days_window)}
    last_m01_day = m01_days_window[-1] if m01_days_window else None

    def _resolve_m01_exec(br, op):
        if op is None:
            return ('NOT_APPLICABLE', 'NO_SIGNAL', 'NOT_APPLICABLE', 'NOT_APPLICABLE', 'NO_SIGNAL', 'NOT_APPLICABLE', 'NOT_APPLICABLE', None)
        b_ord = m.bars.get(op.sid, {}).get(op.date)
        q_px = minute_open(m, op.sid, op.date, op.slot)
        ok_q, q_why, q_cert = diagnose_bar(b_ord, q_px, True)
        q_exec = 'QUOTE_FILLABLE' if ok_q else ('CONFIRMED_UNFILLABLE' if q_cert == 'CONFIRMED_REJECT' else 'FILL_UNCERTAIN')

        i0 = m01_day_idx.get(op.date)
        if i0 is None:
            s_exec, s_out, s_why = 'NOT_APPLICABLE', 'RIGHT_CENSORED_END', 'OUT_OF_SIM_WINDOW'
        else:
            sim_r = simulate(m, m01_days_window[i0:], {op.date: [(op.slot, op.sid, op.date)]}, 'M01', detail=True, one=True)
            s_exec, s_out, s_why = classify_standalone_sim(sim_r, m=m, last_day=last_m01_day)

        a_exec, a_out, a_why = acct_index[br].get((op.date, op.sid, op.slot), ('NOT_APPLICABLE', 'NOT_APPLICABLE', 'NOT_IN_ACCOUNT_LEDGER'))
        return (q_exec, q_why, s_exec, s_out, s_why, a_exec, a_out, a_why if a_exec != 'FILLED' else None)

    coverage_rows = []
    mode_totals = defaultdict(Counter)
    by_year_mode = defaultdict(lambda: defaultdict(Counter))
    exec_reconcile = defaultdict(Counter)
    m01_b_150_diff = []
    m01_b_150_stats = Counter()

    for r in logs:
        d = r['trade_date']
        yr = d[:4]
        di = idx.get(d, 0)
        prev_d = days[di - 1] if di > 0 else None
        pool = tuple(sorted(loader_mod.get_pit_power(power, d)))
        top2 = r.get('top2_core') or []

        # 1) M01_B: 固定 09:35 决策时刻
        indep_b = evaluate_m01_at_timepoint(d, 'M01_B', 0, pool, top2, m, bars, prev_day=prev_d)
        sig_dec_b = 'BUY_SIGNAL' if (r.get('earliest_seal') and r['earliest_seal']['bar_idx'] == 0 and top2) else r['M01_B']['decision']
        sig_act_b = _map_signal_action(sig_dec_b)
        op_b = opps_by_key.get(('M01_B', d))
        q_exec, q_why, s_exec, s_out, s_why, a_exec, a_out, a_rej = _resolve_m01_exec('M01_B', op_b)
        if op_b is not None:
            exec_reconcile['M01_B'][f'quote:{q_exec}'] += 1
            exec_reconcile['M01_B'][f'standalone:{s_exec}|{s_out}'] += 1
            exec_reconcile['M01_B'][f'account:{a_exec}|{a_out}|{a_rej or "OK"}'] += 1

        coverage_rows.append({
            'mode': 'M01_B', 'universe_version': 'PIT_E_POWER_5M_V1', 'date': d,
            'decision_at': '09:35', 'decision_bar_idx': 0,
            'sid_or_basket': op_b.sid if op_b else 'BASKET:PIT_E',
            'account_id': 'M01_B', 'window': 'season', 'stop_mode': 'm01_intraday',
            'data_status': indep_b['data_status'], 'signal_action': sig_act_b,
            'quote_executability': q_exec, 'quote_reason': q_why,
            'standalone_execution_status': s_exec, 'standalone_outcome_status': s_out, 'standalone_reason': s_why,
            'execution_status': a_exec, 'outcome_status': a_out, 'account_reject_reason': a_rej,
            'primary_reason': indep_b['primary_reason'], 'reason_tags': indep_b['reason_tags'],
            'missing_fields': indep_b['missing_fields'], 'source_as_of': f'{d}T09:35:00+08:00',
            'pool_size': indep_b['pool_size'], 'suspended_count': indep_b['suspended_count'],
            'missing_bar_count': indep_b['missing_bar_count'], 'missing_limit_count': indep_b['missing_limit_count'],
            'raw_phase2_decision': sig_dec_b,
        })
        mode_totals['M01_B']['theoretical'] += 1
        mode_totals['M01_B'][indep_b['data_status']] += 1
        mode_totals['M01_B'][f'reason:{indep_b["primary_reason"]}'] += 1
        by_year_mode['M01_B'][yr]['theoretical'] += 1
        by_year_mode['M01_B'][yr][indep_b['data_status']] += 1

        rec_for_p2 = dict(r)
        if sig_dec_b == 'BUY_SIGNAL':
            rec_for_p2['M01_B'] = dict(decision='BUY_SIGNAL', target_sid=top2[0]['sid'], confirm_bar_idx=0)
        old_st = branch_day_observability(rec_for_p2, 'M01_B', m, bars, pool, prev_day=prev_d)
        if old_st == 'KNOWN_OBSERVABLE':
            m01_b_150_stats['old_known_total'] += 1
            m01_b_150_stats[f'old_known_signal:{sig_act_b}'] += 1
            m01_b_150_stats[f'indep_status_on_old_known:{indep_b["data_status"]}'] += 1
        if (old_st == 'KNOWN_OBSERVABLE') != (indep_b['data_status'] == 'KNOWN_EVALUABLE'):
            m01_b_150_diff.append({
                'date': d, 'phase2_old_status': old_st, 'independent_data_status': indep_b['data_status'],
                'signal_action': sig_act_b, 'independent_primary_reason': indep_b['primary_reason'],
                'missing_bar_count': indep_b['missing_bar_count'], 'missing_limit_count': indep_b['missing_limit_count'],
            })

        # 2) M01_A: 按 47 个盘中决策时刻（09:35..14:55）逐时点前缀检查
        op_a = opps_by_key.get(('M01_A', d))
        conf_a = confirm_map.get(('M01_A', op_a.date, op_a.slot, op_a.sid)) if op_a else None
        exec_a_tuple = _resolve_m01_exec('M01_A', op_a)
        if op_a is not None:
            exec_reconcile['M01_A'][f'quote:{exec_a_tuple[0]}'] += 1
            exec_reconcile['M01_A'][f'standalone:{exec_a_tuple[2]}|{exec_a_tuple[3]}'] += 1
            exec_reconcile['M01_A'][f'account:{exec_a_tuple[5]}|{exec_a_tuple[6]}|{exec_a_tuple[7] or "OK"}'] += 1

        for k in M01_A_DECISION_SLOTS:
            indep_ak = evaluate_m01_at_timepoint(
                d, 'M01_A', k, pool, top2, m, bars, prev_day=prev_d, earliest_seal=r.get('earliest_seal'),
            )
            is_buy_slot = (op_a is not None and conf_a == k)
            if is_buy_slot:
                sig_ak = 'BUY'
                qa, qwa, sa, soa, swa, aa, aoa, arja = exec_a_tuple
            else:
                sig_ak = 'WAIT' if indep_ak['data_status'] == 'KNOWN_EVALUABLE' else 'UNKNOWN'
                qa, qwa, sa, soa, swa, aa, aoa, arja = (
                    'NOT_APPLICABLE', 'NO_SIGNAL', 'NOT_APPLICABLE', 'NOT_APPLICABLE', 'NO_SIGNAL',
                    'NOT_APPLICABLE', 'NOT_APPLICABLE', None,
                )
            coverage_rows.append({
                'mode': 'M01_A', 'universe_version': 'PIT_E_POWER_5M_V1', 'date': d,
                'decision_at': indep_ak['decision_at'], 'decision_bar_idx': k,
                'sid_or_basket': op_a.sid if is_buy_slot else 'BASKET:PIT_E',
                'account_id': 'M01_A', 'window': 'season', 'stop_mode': 'm01_intraday',
                'data_status': indep_ak['data_status'], 'signal_action': sig_ak,
                'quote_executability': qa, 'quote_reason': qwa,
                'standalone_execution_status': sa, 'standalone_outcome_status': soa, 'standalone_reason': swa,
                'execution_status': aa, 'outcome_status': aoa, 'account_reject_reason': arja,
                'primary_reason': indep_ak['primary_reason'], 'reason_tags': indep_ak['reason_tags'],
                'missing_fields': indep_ak['missing_fields'], 'source_as_of': f'{d}T{indep_ak["decision_at"]}:00+08:00',
                'pool_size': indep_ak['pool_size'], 'suspended_count': indep_ak['suspended_count'],
                'missing_bar_count': indep_ak['missing_bar_count'], 'missing_limit_count': indep_ak['missing_limit_count'],
            })
            mode_totals['M01_A']['theoretical'] += 1
            mode_totals['M01_A'][indep_ak['data_status']] += 1
            mode_totals['M01_A'][f'reason:{indep_ak["primary_reason"]}'] += 1
            by_year_mode['M01_A'][yr]['theoretical'] += 1
            by_year_mode['M01_A'][yr][indep_ak['data_status']] += 1

        # 3) M01_A 全天无信号判断单独列示（15:00，需全日 48 根）
        indep_af = evaluate_m01_at_timepoint(
            d, 'M01_A_FULLDAY_NO_SIGNAL', 47, pool, top2, m, bars, prev_day=prev_d, earliest_seal=r.get('earliest_seal'),
        )
        sig_dec_a = r['M01_A']['decision']
        coverage_rows.append({
            'mode': 'M01_A_FULLDAY_NO_SIGNAL', 'universe_version': 'PIT_E_POWER_5M_V1', 'date': d,
            'decision_at': '15:00', 'decision_bar_idx': 47, 'sid_or_basket': 'BASKET:PIT_E',
            'data_status': indep_af['data_status'], 'signal_action': _map_signal_action(sig_dec_a),
            'quote_executability': 'NOT_APPLICABLE', 'quote_reason': 'FULLDAY_NO_SIGNAL_CHECK',
            'standalone_execution_status': 'NOT_APPLICABLE', 'standalone_outcome_status': 'NOT_APPLICABLE',
            'standalone_reason': 'FULLDAY_NO_SIGNAL_CHECK', 'execution_status': 'NOT_APPLICABLE',
            'outcome_status': 'NOT_APPLICABLE', 'account_reject_reason': None,
            'primary_reason': indep_af['primary_reason'], 'reason_tags': indep_af['reason_tags'],
            'missing_fields': indep_af['missing_fields'], 'source_as_of': f'{d}T15:00:00+08:00',
            'pool_size': indep_af['pool_size'], 'suspended_count': indep_af['suspended_count'],
            'missing_bar_count': indep_af['missing_bar_count'], 'missing_limit_count': indep_af['missing_limit_count'],
            'raw_phase2_decision': sig_dec_a,
        })
        mode_totals['M01_A_FULLDAY_NO_SIGNAL']['theoretical'] += 1
        mode_totals['M01_A_FULLDAY_NO_SIGNAL'][indep_af['data_status']] += 1
        mode_totals['M01_A_FULLDAY_NO_SIGNAL'][f'reason:{indep_af["primary_reason"]}'] += 1
        by_year_mode['M01_A_FULLDAY_NO_SIGNAL'][yr]['theoretical'] += 1
        by_year_mode['M01_A_FULLDAY_NO_SIGNAL'][yr][indep_af['data_status']] += 1

    # M11b 全量事前 PIT 候选与 82/466 机会拆解
    m11b_denom, audit_82, m11b_rows = build_m11b_full_candidates_and_audit(std_dir, phase2_batch_dir, m)
    coverage_rows.extend(m11b_rows)
    for row in m11b_rows:
        md, yr = row['mode'], row['date'][:4]
        mode_totals[md]['theoretical'] += 1
        mode_totals[md][row['data_status']] += 1
        mode_totals[md][f'reason:{row["primary_reason"]}'] += 1
        by_year_mode[md][yr]['theoretical'] += 1
        by_year_mode[md][yr][row['data_status']] += 1

    reconciliation = {}
    for mode, cnt in mode_totals.items():
        theo = cnt['theoretical']
        by_st = {k: cnt[k] for k in ('KNOWN_EVALUABLE', 'KNOWN_NOT_APPLICABLE', 'MISSING_FIELD', 'ORDER_UNKNOWN') if cnt[k]}
        by_rs = {k.split(':', 1)[1]: v for k, v in cnt.items() if k.startswith('reason:')}
        if sum(by_st.values()) != theo or sum(by_rs.values()) != theo:
            raise AssertionError(f'{mode} 覆盖恒等式不平: theo={theo} st={by_st} rs={by_rs}')
        reconciliation[mode] = {
            'theoretical': theo, 'by_data_status': by_st, 'by_primary_reason': by_rs,
            'evaluable_rate': round(cnt['KNOWN_EVALUABLE'] / theo, 6) if theo else None,
            'identity_ok': True, 'by_year': {yr: dict(c) for yr, c in sorted(by_year_mode[mode].items())},
        }

    summary = make_envelope(
        SCHEMA_VERSION, batch_id, protocol_hash,
        {'coverage_rows_sha256_preview': sha256_obj({'count': len(coverage_rows)})},
        {
            'independent_coverage_reconciliation': reconciliation,
            'execution_layer_reconciliation': {k: dict(v) for k, v in exec_reconcile.items()},
            'm01_b_150_known_days_audit': {
                'summary': dict(m01_b_150_stats), 'diff_day_count': len(m01_b_150_diff),
                'explanation': (
                    'phase2 中 branch_day_observability(M01_B) 在 BUY_SIGNAL 日跳过全池缺 bar/缺限价检查，'
                    '而在非 BUY 日执行全池检查；由于绝大多数交易日池内均有非停牌个股缺少首根 09:35 分钟线或涨跌停价，'
                    '导致 phase2 的 150 个“已知日”全部为 BUY 日，13/13(100%) 是信号筛选分母的产物。'
                ),
                'day_diffs': m01_b_150_diff,
            },
            'm01_a_0_of_0_audit': {
                'intraday_timepoints_evaluable': reconciliation['M01_A']['by_data_status'].get('KNOWN_EVALUABLE', 0),
                'intraday_timepoints_theoretical': reconciliation['M01_A']['theoretical'],
                'intraday_primary_reason_breakdown': reconciliation['M01_A']['by_primary_reason'],
                'fullday_no_signal_evaluable_days': reconciliation['M01_A_FULLDAY_NO_SIGNAL']['by_data_status'].get('KNOWN_EVALUABLE', 0),
                'fullday_no_signal_theoretical_days': reconciliation['M01_A_FULLDAY_NO_SIGNAL']['theoretical'],
                'fullday_no_signal_primary_reason_breakdown': reconciliation['M01_A_FULLDAY_NO_SIGNAL']['by_primary_reason'],
                'explanation': 'M01_A 已拆分为盘中 47 个决策时刻前缀分母（09:35..14:55）与 15:00 全天无信号分母；两个口径分别按截至该时刻所需前缀独立核验。',
            },
            'm11b_theoretical_stock_days': m11b_denom,
            'm11b_82_of_466_audit': audit_82,
            'coverage_rows_count': len(coverage_rows),
        },
        generated_at=generated_at,
    )
    return coverage_rows, summary, logs, bars
