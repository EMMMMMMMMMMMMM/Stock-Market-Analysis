"""复用冻结 M01 的因果判断；全历史盘中截点验证（含五分钟内成交与待到账红股）及分支级可观察分母。"""
import copy
import random
from collections import Counter, defaultdict
from statistics import mean
from .compat import load_frozen_m01_r2
from .market import Opp, rows
from .comparison import run_group, prepare, queue_for, summarize_pairs, compact
from .account import simulate
from .run import save


def index_study(m, std, out):
    """M04 行业主线代理：同端点宽基，拆解全部 unknown 原因与受影响日期。"""
    tables = {}
    manifest = {}
    for p in sorted((std / 'pack_A/index_daily/sw_l1').glob('*.json')):
        if p.stem.isdecimal() and len(p.stem) == 6:
            tables[p.stem] = {r['date']: r for r in rows(p, ['open', 'close', 'amount'], manifest)}
    bench = {r['date']: r for r in rows(std / 'pack_A/index_daily/000985.json', ['open', 'close', 'amount'], manifest)}
    days = sorted(d for d in bench if d <= '2026-11-26')
    ranks, pairs = [], []
    reserved = -1
    unknown_records = []
    unknown_counts = Counter()

    for i, d in enumerate(days):
        pool = [s for s, v in tables.items() if d in v and v[d]['amount'] > 0 and i and days[i - 1] in v]
        ranked = sorted(pool, key=lambda s: (-tables[s][d]['amount'], s))[:5]
        ranks.append({s for s in ranked if tables[s][d]['close'] > tables[s][days[i - 1]]['close']})
        if d < '2020' or i < 20 or not pool or i <= reserved:
            continue
        hit = sorted(set.intersection(*ranks[-3:]))
        if not hit or bench[d]['amount'] <= sorted(bench[t]['amount'] for t in days[i - 20:i])[10]:
            continue
        sid = hit[0]
        samples = [random.Random(f'{seed}/{d}').choice(sorted(pool)) for seed in range(20261202, 20261302)]
        if i + 5 >= len(days):
            unknown_counts['right_censored_end'] += 1
            unknown_records.append({'date': d, 'sid': sid, 'reason': 'right_censored_end'})
            continue
        a, b = days[i + 1], days[i + 5]
        reserved = i + 5
        if a not in bench or b not in bench:
            unknown_counts['missing_benchmark'] += 1
            unknown_records.append({'date': d, 'sid': sid, 'entry': a, 'exit': b, 'reason': 'missing_benchmark'})
            continue
        if a not in tables[sid] or b not in tables[sid]:
            unknown_counts['rule_industry_missing_endpoint'] += 1
            unknown_records.append({'date': d, 'sid': sid, 'entry': a, 'exit': b, 'reason': 'rule_industry_missing_endpoint'})
            continue
        miss_rand = [s for s in set(samples) if a not in tables[s] or b not in tables[s]]
        if miss_rand:
            unknown_counts['random_industry_missing_endpoint'] += 1
            unknown_records.append({
                'date': d, 'sid': sid, 'entry': a, 'exit': b,
                'reason': 'random_industry_missing_endpoint', 'missing_random_sids': sorted(miss_rand),
            })
            continue

        def net(s):
            return 100.0 * (tables[s][b]['close'] / tables[s][a]['open'] - 1.0) - 0.3

        nr = net(sid)
        bm = 100.0 * (bench[b]['close'] / bench[a]['open'] - 1.0)
        ctrl = mean(net(s) for s in samples)
        pairs.append(dict(
            sid=sid, year=d[:4], date=d, entry=a, exit=b,
            rule=nr, random=ctrl, diff=nr - ctrl, excess_benchmark=nr - bm,
        ))

    stats = summarize_pairs(pairs)
    save(out, 'M04', dict(
        stats=stats, pairs=pairs, unknown=len(unknown_records),
        unknown_breakdown=dict(unknown_counts), unknown_records=unknown_records,
        signal_only=True, manifest=manifest,
    ))
    return stats['p']


def _has_unobserved_seal_candidate(d, pool, m, bars, req_bars, prev_day=None):
    """严格按判定时刻可知证据校验：有分钟前缀只读前缀；缺分钟线时仅凭停牌/非交易状态排除，绝不读全天高价或全天成交量。"""
    for s in pool:
        b = m.bars.get(s, {}).get(d)
        mb = bars.get(s, {}).get(d, ())
        if len(mb) >= req_bars:
            prefix_bars = mb[:req_bars]
            if sum(v[5] for v in prefix_bars) <= 0:
                continue
            if b and b.up is None and not b.no_limit:
                prev_b = m.bars.get(s, {}).get(prev_day) if prev_day else None
                prev_c = prev_b.c if prev_b else None
                p_o = prefix_bars[0][1]
                p_h = max(v[2] for v in prefix_bars)
                p_l = min(v[3] for v in prefix_bars)
                p_c = prefix_bars[-1][4]
                one_line = (p_o == p_h == p_l == p_c)
                if (prev_c and p_h >= prev_c * 1.045) or (p_o > 0 and p_h / p_o >= 1.045) or one_line:
                    return True
        else:
            # 截点前缺少必需分钟线：仅当事前可确认停牌或非交易状态(tradestatus!=1)才可排除，否则一律记未知（不回退读全天高价/量）。
            if b and (getattr(b, 'suspended', False) or (getattr(b, 'tradestatus', None) is not None and b.tradestatus != 1)):
                continue
            return True
    return False


def branch_day_observability(rec, branch, m, bars, pool=(), prev_day=None):
    """按分支必需的首封候选池、限价依据与候选中军响应窗口判定当日可观察性。"""
    d = rec['trade_date']
    cores = rec.get('top2_core') or []
    if not cores:
        return 'UNKNOWN_OBSERVABILITY'
    lead = rec.get('earliest_seal')
    check_pool = tuple(pool) if pool else tuple(c['sid'] for c in cores)

    def stock_ready_and_bars(sid, min_idx):
        b_day = m.bars.get(sid, {}).get(d)
        if not b_day or not b_day.ready:
            return False
        return len(bars.get(sid, {}).get(d, ())) > min_idx

    def check_a():
        dec = rec['M01_A']['decision']
        if 'UNKNOWN' in dec or 'DATA_GAP' in dec:
            return False
        if dec == 'EMPTY_NO_LEADER':
            if _has_unobserved_seal_candidate(d, check_pool, m, bars, 48, prev_day):
                return False
            return stock_ready_and_bars(cores[0]['sid'], 0)
        if dec in ('ABORT_NO_RESPONSE', 'CONFIRM_TOO_LATE'):
            if not lead:
                return False
            bi0, lead_sid = lead['bar_idx'], lead.get('sid')
            if _has_unobserved_seal_candidate(d, check_pool, m, bars, bi0 + 1, prev_day):
                return False
            req_last = min(bi0 + 3, 47)
            cands = [c['sid'] for c in cores if c['sid'] != lead_sid]
            return bool(cands) and all(stock_ready_and_bars(s, req_last) for s in cands)
        bi0 = lead['bar_idx'] if lead else 0
        if bi0 > 0 and _has_unobserved_seal_candidate(d, check_pool, m, bars, bi0, prev_day):
            return False
        target = rec['M01_A'].get('target_sid') or cores[0]['sid']
        req_idx = rec['M01_A'].get('confirm_bar_idx')
        if req_idx is None:
            req_idx = bi0
        return stock_ready_and_bars(target, req_idx)

    def check_b():
        dec = rec['M01_B']['decision']
        if 'UNKNOWN' in dec or 'DATA_GAP' in dec:
            return False
        if dec == 'BUY_SIGNAL':
            target = rec['M01_B'].get('target_sid') or cores[0]['sid']
            req_idx = rec['M01_B'].get('confirm_bar_idx')
            return stock_ready_and_bars(target, 0 if req_idx is None else req_idx)
        if _has_unobserved_seal_candidate(d, check_pool, m, bars, 1, prev_day):
            return False
        return stock_ready_and_bars(cores[0]['sid'], 0)

    if branch == 'M01_A':
        return 'KNOWN_OBSERVABLE' if check_a() else 'UNKNOWN_OBSERVABILITY'
    if branch == 'M01_B':
        return 'KNOWN_OBSERVABLE' if check_b() else 'UNKNOWN_OBSERVABILITY'
    a_ok, b_ok = check_a(), check_b()
    if (rec['M01_A']['decision'] == 'BUY_SIGNAL' and a_ok) or (rec['M01_B']['decision'] == 'BUY_SIGNAL' and b_ok):
        return 'KNOWN_OBSERVABLE'
    return 'KNOWN_OBSERVABLE' if (a_ok and b_ok) else 'UNKNOWN_OBSERVABILITY'


def capture(ops, logs, branch, tags, days, idx, m, bars, power, base_result):
    """按分支重算已知/未知/全部波段分母，并拆分“可观察日确认命中”与“波段内任意日代理信号命中”。"""
    loader_mod, _, _ = load_frozen_m01_r2()
    obs_known, obs_unknown = set(), set()
    unobs_seal_days = []
    for r in logs:
        d = r['trade_date']
        di = idx.get(d, 0)
        prev_d = days[di - 1] if di > 0 else None
        pool = tuple(sorted(loader_mod.get_pit_power(power, d)))
        st = branch_day_observability(r, branch, m, bars, pool, prev_day=prev_d)
        if st == 'KNOWN_OBSERVABLE':
            obs_known.add(d)
        else:
            obs_unknown.add(d)
            if r['M01_A']['decision'] == 'EMPTY_NO_LEADER' and _has_unobserved_seal_candidate(d, pool, m, bars, 48, prev_d):
                unobs_seal_days.append(d)

    all_season_days = obs_known | obs_unknown
    eligible_known = [e for e in tags if any(e['onset_date'] <= d <= e['band_end_date'] for d in obs_known)]
    known_onsets = {e['onset_date'] for e in eligible_known}
    eligible_unknown = [
        e for e in tags
        if e['onset_date'] not in known_onsets
        and any(e['onset_date'] <= d <= e['band_end_date'] for d in all_season_days)
    ]

    # 逐波段审计全部 25 段：保留每段观测状态与信号日期，使三个汇总分子均可直接从该表核对
    study_waves = [e for e in tags if days[0] <= e['onset_date'] and '2020-04-01' <= e['onset_date'] <= '2026-08-31']
    unk_onsets = {e['onset_date'] for e in eligible_unknown}
    wave_signal_audit = []
    hit_known_day = 0
    hit_any_day = 0
    all_wave_hits = 0
    delays_known = []
    delays_any = []
    for e in study_waves:
        a_d, b_d = e['onset_date'], e['band_end_date']
        is_known_wave = a_d in known_onsets
        obs_status = 'KNOWN_OBSERVABLE' if is_known_wave else ('UNKNOWN_OBSERVABILITY' if a_d in unk_onsets else 'OUT_OF_SEASON_WINDOW')
        sigs_in_wave = [o.date for o in ops if a_d <= o.date <= b_d]
        sigs_known = sorted({d for d in sigs_in_wave if d in obs_known})
        sigs_unk = sorted({d for d in sigs_in_wave if d not in obs_known})
        hit_k = is_known_wave and bool(sigs_known)
        hit_a = is_known_wave and bool(sigs_in_wave)
        hit_all = bool(sigs_in_wave)
        if hit_k:
            hit_known_day += 1
            delays_known.append(days.index(sigs_known[0]) - days.index(a_d))
        if hit_a:
            hit_any_day += 1
            delays_any.append(days.index(min(sigs_in_wave)) - days.index(a_d))
        if hit_all:
            all_wave_hits += 1
        wave_signal_audit.append({
            'onset_date': a_d,
            'band_end_date': b_d,
            'wave_observability': obs_status,
            'signal_dates_known_day': sigs_known,
            'signal_dates_unknown_day': sigs_unk,
            'hit_on_known_day': hit_k,
            'hit_on_any_day_in_known_wave': hit_a,
            'hit_in_all_waves': hit_all,
        })

    counts = Counter()
    seal_to_confirm, confirm_to_order = [], []
    for r in logs:
        if branch == 'M01_AB':
            sig = r['M01_A'] if r['M01_A']['decision'] == 'BUY_SIGNAL' else (
                r['M01_B'] if r['M01_B']['decision'] == 'BUY_SIGNAL' else r['M01_A']
            )
        else:
            sig = r[branch]
        dec = sig['decision']
        counts[dec] += 1
        if dec == 'BUY_SIGNAL' and r.get('earliest_seal'):
            lead_idx = r['earliest_seal']['bar_idx']
            c_idx = sig.get('confirm_bar_idx', lead_idx)
            o_idx = sig.get('order_bar_idx', c_idx + 1)
            seal_to_confirm.append(c_idx - lead_idx)
            confirm_to_order.append(o_idx - c_idx)

    all_waves = sum(
        days[0] <= e['onset_date'] and '2020-04-01' <= e['onset_date'] <= '2026-08-31'
        for e in tags
    )
    n_known = len(eligible_known)
    return dict(
        days=len(logs),
        days_known_observable=len(obs_known),
        days_unknown_observability=len(obs_unknown),
        unobserved_seal_empty_days=len(unobs_seal_days),
        counts=dict(counts),
        days_reconciled=(sum(counts.values()) == len(logs)),
        signals=len(ops),
        filled_trades=base_result['n'],
        rejects=base_result['rejects'],
        waves_observable_known=n_known,
        waves_unknown_observability=len(eligible_unknown),
        waves_observable=n_known,
        all_waves_2020_to_cut=all_waves,
        hit_known_observable_day=hit_known_day,
        hit_any_day_in_known_wave=hit_any_day,
        hit=hit_known_day,
        hit_all_waves=all_wave_hits,
        precision=hit_known_day / len(ops) if ops else None,
        precision_any_day=hit_any_day / len(ops) if ops else None,
        post_fill_win_pct=base_result['win_pct'],
        recall=hit_known_day / n_known if n_known else None,
        recall_known_observable_day=hit_known_day / n_known if n_known else None,
        recall_any_day_in_known_wave=hit_any_day / n_known if n_known else None,
        recall_all_waves=all_wave_hits / all_waves if all_waves else None,
        unknown_rate=sum(v for k, v in counts.items() if 'UNKNOWN' in k) / len(logs) if logs else None,
        onset_to_signal_td=delays_known,
        onset_to_signal_td_any_day=delays_any,
        seal_to_confirm_bars=seal_to_confirm,
        confirm_to_order_bars=confirm_to_order,
        confirmation_bar_indices=[o.slot - 1 for o in ops],
        wave_signal_audit=wave_signal_audit,
    )


def build_intraday_opps(logs, days, idx, power, m, bars):
    """实际研究入口共用的 M01_A/B/AB 与 M07a/b 盘中机会构造器，同步返回确认 bar 映射。"""
    loader_mod, _, _ = load_frozen_m01_r2()
    for r in logs:
        lead = r.get('earliest_seal')
        if lead and lead['bar_idx'] == 0 and r.get('top2_core'):
            r['M01_B'] = dict(
                decision='BUY_SIGNAL', target_sid=r['top2_core'][0]['sid'],
                confirm_bar_idx=0, confirm_bar_time=lead['bar_time'], order_bar_idx=1,
            )
    opps = defaultdict(list)
    confirm_map = {}
    for rec in logs:
        d = rec['trade_date']
        pool = tuple(sorted(loader_mod.get_pit_power(power, d)))

        def add_op(br, sid, exec_slot, conf_slot):
            op_obj = Opp(d, sid, pool, exec_slot)
            opps[br].append(op_obj)
            confirm_map[br, d, exec_slot, sid] = conf_slot

        for name in ('M01_A', 'M01_B', 'M01_AB'):
            sig = rec[name] if name != 'M01_AB' else (
                rec['M01_A'] if rec['M01_A']['decision'] == 'BUY_SIGNAL' else rec['M01_B']
            )
            if sig['decision'] == 'BUY_SIGNAL':
                c_idx = sig.get('confirm_bar_idx')
                if c_idx is None:
                    c_idx = max(0, sig['order_bar_idx'] - 1)
                add_op(name, sig['target_sid'], sig['order_bar_idx'], c_idx)
        i = idx[d]
        if i < 2:
            continue
        prev, before_d = days[i - 1], days[i - 2]
        for s in pool:
            b = m.bars.get(s, {}).get(d)
            a = m.bars.get(s, {}).get(prev)
            hist = bars.get(s, {}).get(d, ())
            if not (a and b and b.up and a.up and hist):
                continue
            if len(hist) >= 46 and a.c >= a.up - 0.005:
                tail = hist[45]
                if tail[4] < b.up - 0.005 and sum(x[6] for x in hist[:46]) >= 1.1 * a.amount and abs(tail[4] / a.c - 1) <= 0.02:
                    add_op('M07a', s, 46, 45)
            before = m.bars.get(s, {}).get(before_d)
            if before and before.up and before.c >= before.up - 0.005 and a.c < a.up - 0.005 and a.amount >= 1.1 * before.amount:
                slot = next((j + 1 for j, x in enumerate(hist[:47]) if x[4] <= a.c * 0.95), None)
                if slot is not None:
                    add_op('M07b', s, slot, slot - 1)
    return opps, confirm_map


def _project_account_prefix(m_view, full_m_days, opps_map, confirm_map, td, cut_slot, cut_label):
    """经正式历史起点模拟：按确认时刻查信号、按 < cut_slot + 1 查刚完成五分钟内成交与精确账户快照。"""
    proj = {}
    for name in ('M01_A', 'M01_B', 'M01_AB', 'M07a', 'M07b'):
        ops = sorted(opps_map.get(name, ()), key=lambda o: (o.date, o.slot, o.sid))
        mode = 'M01' if name.startswith('M01') else name
        prep = prepare(m_view, ops)

        confirmed_signals = []
        pending_orders = []
        for o, p_row in zip(ops, prep):
            c_slot = confirm_map.get((name, o.date, o.slot, o.sid), max(0, o.slot - 1))
            if o.date < td or (o.date == td and c_slot <= cut_slot):
                confirmed_signals.append((o.date, c_slot, o.slot, o.sid, o.peers, p_row[4][0]))
            if o.date == td and c_slot <= cut_slot < o.slot:
                pending_orders.append((o.date, c_slot, o.slot, o.sid, o.peers, p_row[4][0]))

        branch_proj = {'confirmed_signals': confirmed_signals, 'pending_orders': pending_orders}
        for seed_lbl, seed in (('rule', None), ('rand0', 0)):
            res = simulate(
                m_view, full_m_days, queue_for(prep, seed), mode,
                detail=True, snapshot_cut=(td, cut_slot, cut_label),
            )
            ev_before = []
            for ev in res['ledger']:
                ed, kind = ev[0], ev[1]
                if ed < td:
                    ev_before.append(ev)
                elif ed == td and kind in ('BUY', 'SELL', 'REJECT'):
                    ev_slot = ev[3] if kind in ('BUY', 'SELL') else ev[4]
                    # 刚完成的五分钟内成交（如 M07a 09:30-09:35 槽位 0.5）满足 ev_slot < cut_slot + 1
                    if isinstance(ev_slot, (int, float)) and ev_slot < cut_slot + 1:
                        ev_before.append(ev)
            branch_proj[seed_lbl] = {
                'ledger': ev_before,
                'nav_before_td': [row for row in res['nav'] if row[0] < td],
                'snapshot_at_cut': res['snapshot_at_cut'],
            }
        proj[name] = branch_proj
    return proj


def _first_prefix_diff(ref, got):
    for br in sorted(set(ref) | set(got)):
        if ref.get(br) != got.get(br):
            r_b, g_b = ref.get(br, {}), got.get(br, {})
            for k in ('confirmed_signals', 'pending_orders', 'rule', 'rand0'):
                if r_b.get(k) != g_b.get(k):
                    return {'branch': br, 'field': k, 'expected': r_b.get(k), 'actual': g_b.get(k)}
    return None


def intraday_prefix_check(m, days, idx, power, cap, daily, limits, bars, official_bases=None, test_dates=None):
    """§6 完整历史起点盘中截点验证：先与正式批次前一日账户逐项对平，再比较删除/扰动前缀。"""
    _, decisions_mod, _ = load_frozen_m01_r2()
    sample_dates = test_dates or ['2021-05-18', '2021-07-19', '2023-06-30', '2025-08-29']
    cut_times = [('09:35', 0), ('09:40', 1), ('11:30', 23), ('14:50', 45), ('14:55', 46)]
    results = []

    for td in sample_dates:
        if td not in idx:
            continue
        i_td = idx[td]
        full_m_days = [d for d in m.days if d <= td]
        if not full_m_days:
            continue
        sub_days_td = days[max(0, i_td - 25):i_td + 1]
        sub_idx_td = {d: j for j, d in enumerate(sub_days_td)}

        # 从正式起点 2020-04-01 生成截至 td 的完整历史决策日志（不重开 25 日新户）
        base_bars = {s: {d: vs for d, vs in mp.items() if d <= td} for s, mp in bars.items()}
        full_logs_upto_td = decisions_mod.generate_decisions(days, idx, power, cap, daily, limits, base_bars, cutoff_date=td)
        logs_before_td = [r for r in full_logs_upto_td if r['trade_date'] < td]

        def run_view(view_bars, logs_td_view):
            m_v = copy.copy(m)
            m_v.days = full_m_days
            m_v.minute = view_bars
            # 深拷贝 logs_before_td 避免 build_intraday_opps 原地改写相互影响
            combined_logs = copy.deepcopy(logs_before_td) + logs_td_view
            opps_v, cmap_v = build_intraday_opps(combined_logs, days, idx, power, m_v, view_bars)
            return m_v, opps_v, cmap_v

        td_log_full = [r for r in full_logs_upto_td if r['trade_date'] == td]
        m_full, opps_full, cmap_full = run_view(base_bars, td_log_full)

        # 核对截点前一日账户与正式批次逐项相等（现金、持仓市值、应收、净值、持仓标的、待到账红股）
        prev_day_matched = True
        if official_bases:
            p_check = _project_account_prefix(m_full, full_m_days, opps_full, cmap_full, td, 0, '09:35')
            for br, off_base in official_bases.items():
                off_prev = [row for row in off_base['nav'] if row[0] < td]
                got_prev = p_check[br]['rule']['nav_before_td']
                if off_prev != got_prev:
                    prev_day_matched = False
                    raise AssertionError(f'截点前一日账户与正式批次不一致: {td} {br} {off_prev[-1]} != {got_prev[-1]}')

        for label, cut_slot in cut_times:
            del_bars, mut_bars = {}, {}
            for s, mp in base_bars.items():
                d_mp, m_mp = dict(mp), dict(mp)
                if td in mp:
                    vs = mp[td]
                    d_mp[td] = [v for v in vs if v[0] <= label]
                    m_mp[td] = [
                        v if v[0] <= label else (v[0], v[1] * 1.25, v[2] * 1.25, v[3] * 0.75, v[4] * 1.2, v[5] * 3, v[6] * 3)
                        for v in vs
                    ]
                del_bars[s] = d_mp
                mut_bars[s] = m_mp

            td_log_del = [
                r for r in decisions_mod.generate_decisions(sub_days_td, sub_idx_td, power, cap, daily, limits, del_bars, cutoff_date=td)
                if r['trade_date'] == td
            ]
            td_log_mut = [
                r for r in decisions_mod.generate_decisions(sub_days_td, sub_idx_td, power, cap, daily, limits, mut_bars, cutoff_date=td)
                if r['trade_date'] == td
            ]
            m_del, opps_del, cmap_del = run_view(del_bars, td_log_del)
            m_mut, opps_mut, cmap_mut = run_view(mut_bars, td_log_mut)

            p_ref = _project_account_prefix(m_full, full_m_days, opps_full, cmap_full, td, cut_slot, label)
            p_del = _project_account_prefix(m_del, full_m_days, opps_del, cmap_del, td, cut_slot, label)
            p_mut = _project_account_prefix(m_mut, full_m_days, opps_mut, cmap_mut, td, cut_slot, label)

            diff_del = _first_prefix_diff(p_ref, p_del)
            diff_mut = _first_prefix_diff(p_ref, p_mut)
            ok = (diff_del is None) and (diff_mut is None) and prev_day_matched
            results.append({
                'date': td, 'cut_time': label, 'cut_slot': cut_slot,
                'prev_day_matches_official': prev_day_matched,
                'pending_orders_seen': sum(len(v['pending_orders']) for v in p_ref.values()),
                'delete_match': (diff_del is None),
                'mutate_match': (diff_mut is None),
                'first_diff': diff_del or diff_mut,
                'pass': ok,
            })
            if not ok:
                raise AssertionError(f'盘中全入口前缀截点差异: {td} {label} {diff_del or diff_mut}')
    return results


def intraday(m, std, minute, out, tags):
    ps = {'M04': index_study(m, std, out)}
    loader_mod, decisions_mod, _ = load_frozen_m01_r2()
    days, idx, _, power, cap, core = loader_mod.load_core_tables(std)
    daily, limits, _, bars, files = loader_mod.load_stock_caches(std, minute, {r[0] for r in power})
    if not bars:
        raise ValueError(f'无发电分钟输入 {minute}')

    partial = []
    standard = [f'{t // 60:02}:{t % 60:02}' for t in (*range(575, 691, 5), *range(785, 901, 5))]
    for sid, mp in bars.items():
        for d, vs in mp.items():
            times = [v[0] for v in vs]
            if times != sorted(set(times)) or not set(times) <= set(standard):
                raise ValueError(f'分钟时间轴非法 {sid} {d}')
            if times != standard:
                keep = next((i for i, t in enumerate(standard) if i >= len(times) or times[i] != t), 48)
                partial.append((sid, d, len(times), keep))
                mp[d] = vs[:keep]
    save(out, 'minute_partial_days', partial)

    m.minute = bars
    m.days = [d for d in m.days if '2020-04-01' <= d <= '2026-09-15']

    logs = decisions_mod.generate_decisions(days, idx, power, cap, daily, limits, bars)
    opps, _ = build_intraday_opps(logs, days, idx, power, m, bars)
    save(out, 'minute_inputs', {str(p): loader_mod.file_sha256(p) for p in core + sum(files.values(), [])})
    save(out, 'minute_decisions', logs)

    official_bases = {}
    for name in ('M01_A', 'M01_B', 'M01_AB', 'M07a', 'M07b'):
        ops = sorted(opps[name], key=lambda o: (o.date, o.slot, o.sid))
        mode = 'M01' if name.startswith('M01') else name
        result = run_group(m, ops, mode, 'E', stress=False)
        q = queue_for(prepare(m, ops))
        result['cost2'] = compact(simulate(m, m.days, q, mode, cost=2))
        result['opportunities'] = ops
        if mode == 'M01':
            result['fixed5'] = compact(simulate(m, m.days, q, 'FIXED5'))
            result['capture'] = capture(ops, logs, name, tags, days, idx, m, bars, power, result['base'])
        save(out, name, result)
        official_bases[name] = result['base']
        ps[name] = result['events']['p']

    # 在正式批次账户落盘后执行完整历史起点盘中前缀验证，强制校验前一日账本逐项相等
    ip_audit = intraday_prefix_check(m, days, idx, power, cap, daily, limits, bars, official_bases=official_bases)
    save(out, 'intraday_prefix', ip_audit)
    return ps
