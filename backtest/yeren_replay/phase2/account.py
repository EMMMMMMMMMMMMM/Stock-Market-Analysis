"""单仓事件队列（§4 F03 状态拆分 + §5 登记日独立权益账、机会闭环判定与独立勾稽）。"""
from collections import Counter
from datetime import date
from statistics import mean

CAPITAL = 100000
STOPS = ('intraday', 'close_next')
KNOWN_UNFILLABLE_REASONS = frozenset({
    'SUSPENDED', 'TRADESTATUS_NON1', 'ZERO_VOLUME', 'LIMIT_UP_QUEUE', 'OCCUPIED', 'CASH',
})
UNKNOWN_FILL_REASONS = frozenset({
    'MISSING_BAR', 'MISSING_QUOTE_OR_MINUTE', 'NO_STATUS',
    'MISSING_PRICE_LIMIT', 'MISSING_VOLUME',
})


def diagnose_bar(b, px, buy):
    """返回 (可成交布尔, 原因代码, 确定性等级)。"""
    if not b:
        return False, 'MISSING_BAR', 'UNKNOWN_DATA_GAP'
    if px is None or px <= 0:
        return False, 'MISSING_QUOTE_OR_MINUTE', 'UNKNOWN_DATA_GAP'
    reason = getattr(b, 'status_reason', 'OK')
    if not b.ready:
        if reason == 'OK':
            reason = 'MISSING_PRICE_LIMIT'
        cert = 'CONFIRMED_REJECT' if reason in KNOWN_UNFILLABLE_REASONS else 'UNKNOWN_DATA_GAP'
        return False, reason, cert
    if getattr(b, 'vol_missing', False):
        return False, 'MISSING_VOLUME', 'UNKNOWN_DATA_GAP'
    if b.vol <= 0:
        return False, 'ZERO_VOLUME', 'CONFIRMED_REJECT'
    if buy:
        if b.up and px >= b.up - 0.0049:
            return False, 'LIMIT_UP_QUEUE', 'CONFIRMED_REJECT'
        return True, 'OK', 'CONFIRMED_FILL'
    if b.down and px <= b.down + 0.0049:
        cert = 'UNKNOWN_QUEUE_ORDER' if b.h > b.down + 0.0049 else 'CONFIRMED_REJECT'
        return False, 'LIMIT_DOWN_QUEUE', cert
    return True, 'OK', 'CONFIRMED_FILL'


def fillable(b, px, buy):
    return diagnose_bar(b, px, buy)[0]


def minute_open(m, s, d, slot):
    bars = m.minute.get(s, {}).get(d, ())
    if not 0 <= slot < len(bars):
        return None
    b = bars[slot]
    return b[1] if b[5] > 0 else None


def exit_order(m, p, b, d, age, mode):
    """生成当日卖单候选 (slot, quote, reason)；不可交易日返回 None 并由调用方延后。"""
    sid = p['sid']
    if not b or not b.ready or getattr(b, 'vol_missing', False) or b.vol <= 0:
        return None
    entry = p['basis']
    if mode in STOPS:
        stop = round(entry * 0.95, 2)
        if p['pending']:
            return (0, b.o, 'PENDING_CLOSE_STOP' if mode == 'close_next' else 'PENDING_OR_GAP')
        if mode == 'intraday' and b.o <= stop:
            return (0, b.o, 'GAP_STOP')
        if mode == 'intraday' and b.l <= stop:
            return (48, stop, 'STOP_TOUCH')
        if age >= 20:
            return (49, b.c, 'HOLD20')
        return None
    bars = m.minute.get(sid, {}).get(d, ())
    if p['pending']:
        return (0, b.o, 'QUEUED_OPEN')
    if mode == 'M07b':
        return (49, b.c, 'NEXT_CLOSE')
    if mode == 'M07a':
        if b.o < entry * 0.98:
            return (0, b.o, 'GAP')
        target = min(entry * 1.05, b.up or float('inf'))
        for j, v in enumerate(bars):
            if v[5] > 0 and v[2] >= target:
                return (j + 0.5, max(target, v[1]), 'TARGET')
        if not bars and b.h >= target:
            p['unknown'] = 'MISSING_INTRADAY_ORDER'
        return (49, b.c, 'NEXT_CLOSE')
    if mode == 'M01' and age == 1 and b.o < p['mark'] * 0.99 and fillable(b, b.o, False):
        return (0, b.o, 'T1_WEAK')
    if mode == 'M01':
        for j, v in enumerate(bars[:-1]):
            p['peak'] = max(p['peak'], v[2] / entry - 1)
            if ((p['peak'] >= 0.025 and v[4] <= entry) or
                    (age == 1 and v[0] == '10:30' and v[4] < min(entry, p['mark']))):
                px = minute_open(m, sid, d, j + 1)
                if fillable(b, px, False):
                    return (j + 1, px, 'MINUTE_STOP')
    if age >= 5:
        return (49, b.c, 'HOLD5')
    return None


def verify_invariants(result, capital=CAPITAL):
    """独立勾稽单条账户路径：现金非负、资产恒等、T+1 与空仓含售后股息损益对账。"""
    for row in result.get('nav', ()):
        d, c, v, rec, eq = row[0], row[1], row[2], row[3], row[4]
        if c < -0.005:
            return {'ok': False, 'first_error': {'date': d, 'kind': 'NEGATIVE_CASH', 'cash': c}}
        if abs(c + v + rec - eq) > 0.015:
            return {'ok': False, 'first_error': {'date': d, 'kind': 'NAV_IDENTITY', 'diff': round(c + v + rec - eq, 4)}}
    for t in result.get('trades', ()):
        if t[1] <= t[0]:
            return {'ok': False, 'first_error': {'entry': t[0], 'exit': t[1], 'sid': t[2], 'kind': 'T1_VIOLATION'}}
    if (result.get('open_sid') is None and not result.get('pending_bonus_shares', 0)
            and not result.get('pending_entitlements_count', 0)):
        closed_pnl = sum(t[3] for t in result.get('trades', ()))
        extra_div = result.get('post_sell_dividend_total', 0.0)
        if abs(capital + closed_pnl + extra_div - result['ending_equity']) > 0.03:
            return {
                'ok': False,
                'first_error': {
                    'kind': 'CLOSED_PNL_MISMATCH',
                    'expected': round(capital + closed_pnl + extra_div, 2),
                    'actual': result['ending_equity'],
                },
            }
    return {'ok': True, 'first_error': None}


def simulate(m, days, queue, mode, cost=1, capital=CAPITAL, detail=False, one=False, snapshot_cut=None):
    cash = float(capital)
    pos = None
    cut_snapshot = None
    cut_td, cut_slot, cut_label = snapshot_cut if snapshot_cut else (None, None, None)
    # 独立权益分账：登记日确权队列 entitlements（脱离 pos 独立结算）、应收股息 claims、遗留待到账红股 orphan_bonus
    entitlements = []
    claims = []       # [(pay_date, amount, sid, ex_date)]
    orphan_bonus = [] # [dict(sid, shares, credit_date, ex_date, mark, paid_alloc, income_alloc, entry, signal, slot, unknown)]
    rights_disclosures = []
    post_sell_dividend_total = 0.0
    first_entry_paid = None
    trades, curve, journal = [], [], []
    rejects = Counter()
    certainty_counts = Counter()
    peak = float(capital)
    dd = weight = held = 0.0
    final = float(capital)

    def note(d, kind, sid, *values):
        if detail:
            journal.append((d, kind, sid, *values))

    def reject(d, why, sid, slot, cert='CONFIRMED_REJECT'):
        rejects[why] += 1
        certainty_counts[cert] += 1
        note(d, 'REJECT', sid, why, slot, cert)

    def commission(gross):
        return round(max(5.0, gross * 0.0003) * cost, 2)

    def sell_shares(d, sid, shares_to_sell, quote, b, reason, slot, meta):
        nonlocal cash
        px = max(b.down or 0.0, quote * (1 - 0.001 * cost))
        gross = round(px * shares_to_sell, 2)
        stamp = round(gross * (0.0005 if d >= '2023-08-28' else 0.001) * cost, 2)
        comm = commission(gross)
        cash = round(cash + gross - comm - stamp, 2)
        paid_alloc = meta['paid_alloc']
        income_alloc = meta['income_alloc']
        pnl = round(gross - comm - stamp + income_alloc - paid_alloc, 2)
        ret_pct = 100.0 * pnl / paid_alloc if paid_alloc > 0 else 0.0
        trades.append((
            meta['entry'], d, sid, pnl, ret_pct, reason,
            meta['signal'], meta.get('unknown'), meta['slot'], slot,
        ))
        certainty_counts['CONFIRMED_FILL'] += 1
        note(d, 'SELL', sid, slot, px, shares_to_sell, cash, reason)
        return px

    def settle_entitlement(d, ent):
        """在除权日独立结算登记日已确权权益（不依赖当日是否仍持有该股）。"""
        nonlocal post_sell_dividend_total
        sid = ent['sid']
        q_ent = ent['entitled_shares']
        a = ent['action']
        cash_ps = a.get('cash_per_share') or 0.0
        cash_right = round(q_ent * cash_ps, 2)
        same_pos = (pos is not None and pos['sid'] == sid and pos['lot_id'] == ent['lot_id'])
        if cash_right:
            claims.append((a.get('pay_date') or '9999', cash_right, sid, d))
            if same_pos:
                pos['income'] += cash_right
            else:
                # 原股已在登记日后、除权日前卖出或换仓，股息仍归账户应收并单独记账
                post_sell_dividend_total = round(post_sell_dividend_total + cash_right, 2)
        ratio = (a.get('bonus_ratio') or 0.0) + (a.get('split_ratio') or 0.0)
        if ratio:
            qnew = int(round(q_ent * ratio))
            if qnew > 0:
                credit_d = a.get('shares_credit_date') or '9999'
                if same_pos:
                    if credit_d <= d:
                        pos['sellable_shares'] += qnew
                    else:
                        pos['pending_bonus'].append({'shares': qnew, 'credit_date': credit_d, 'ex_date': d})
                else:
                    # 原股已卖出，送转红股挂入独立待到账批次；开盘前参考价严格取除权日前最近有效收盘价除权折算
                    sid_bars = m.bars.get(sid, {})
                    prior_dates = [t for t in sid_bars if t < d]
                    if prior_dates:
                        ref_dt = max(prior_dates)
                        ref_px = sid_bars[ref_dt].c
                    else:
                        ref_dt = ent.get('ref_mark_date', ent.get('record_date'))
                        ref_px = ent['ref_mark']
                    adj_ref = (ref_px - cash_ps) / (1.0 + ratio) if ref_px else 0.0
                    orphan_bonus.append({
                        'sid': sid, 'shares': qnew, 'credit_date': credit_d, 'ex_date': d,
                        'mark': adj_ref, 'mark_date': ref_dt,
                        'paid_alloc': 0.0, 'income_alloc': 0.0,
                        'entry': ent['entry'], 'signal': ent['signal'], 'slot': ent['slot'],
                        'unknown': None,
                    })
        if a.get('rights_ratio'):
            rr = a['rights_ratio']
            rp = a.get('rights_price')
            req_cash = round(q_ent * rr * rp, 2) if rp else None
            rights_disclosures.append({
                'sid': sid, 'ex_date': d, 'eligible_shares': q_ent,
                'rights_ratio': rr, 'rights_price': rp, 'required_cash': req_cash,
                'cash_available': cash,
                'cash_sufficient': (cash >= req_cash) if req_cash is not None else None,
                'status': 'UNKNOWN_NO_PREDEFINED_SUBSCRIPTION_RULE',
            })
            if same_pos:
                pos['unknown'] = 'RIGHTS_ENTITLEMENT_UNKNOWN'
        note(d, 'EX_RIGHT', sid, cash_right, q_ent, same_pos)

    lot_seq = 0
    for i, d in enumerate(days):
        # 1. 解锁当日到账的待到账红股（持仓内 + 独立遗留批次）
        if pos and pos['pending_bonus']:
            still = []
            for lot in pos['pending_bonus']:
                if lot['credit_date'] <= d:
                    pos['sellable_shares'] += lot['shares']
                    note(d, 'BONUS_CREDIT', pos['sid'], lot['shares'])
                else:
                    still.append(lot)
            pos['pending_bonus'] = still

        # 2. 独立结算当日除权的登记日已确权权益（即使此时已空仓或换仓）
        rem_ent = []
        settled_pairs = set()
        for ent in entitlements:
            if ent['ex_date'] <= d:
                settle_entitlement(d, ent)
                settled_pairs.add((ent['sid'], id(ent['action'])))
            else:
                rem_ent.append(ent)
        entitlements = rem_ent

        # 源表缺 record_date 时兜底按除权日开盘前持仓确权，并对当日除权持仓调整参考成本价
        if pos:
            sid_p = pos['sid']
            for a in m.actions.get((sid_p, d), ()):
                if not a.get('record_date') and pos['entry'] < d and (sid_p, id(a)) not in settled_pairs:
                    tot_q = pos['sellable_shares'] + sum(x['shares'] for x in pos['pending_bonus'])
                    settle_entitlement(d, {
                        'sid': sid_p, 'ex_date': d, 'entitled_shares': tot_q,
                        'action': a, 'lot_id': pos['lot_id'], 'ref_mark': pos['mark'],
                        'entry': pos['entry'], 'signal': pos['signal'], 'slot': pos['slot'],
                    })
                if pos['entry'] < d:
                    cash_ps = a.get('cash_per_share') or 0.0
                    ratio = (a.get('bonus_ratio') or 0.0) + (a.get('split_ratio') or 0.0)
                    pos['basis'] = (pos['basis'] - cash_ps) / (1.0 + ratio)
                    pos['mark'] = (pos['mark'] - cash_ps) / (1.0 + ratio)

        # 独立待到账红股在到账日自动按开盘可成交卖出（收盘估值延后至日终步骤 7 更新，避免污染盘中快照）
        remaining_orphans = []
        for ob in orphan_bonus:
            b_ob = m.bars.get(ob['sid'], {}).get(d)
            if d >= ob['credit_date'] and d > ob['entry'] and b_ob and fillable(b_ob, b_ob.o, False):
                sell_shares(d, ob['sid'], ob['shares'], b_ob.o, b_ob, 'BONUS_UNLOCK_SELL', 0, ob)
            else:
                remaining_orphans.append(ob)
        orphan_bonus = remaining_orphans

        # 3. 卖单检查（仅可卖股数 > 0 且满足 T+1）
        ev = None
        b_pos = None
        if pos and pos['sellable_shares'] > 0 and i > pos['idx']:
            b_pos = m.bars.get(pos['sid'], {}).get(d)
            ev = exit_order(m, pos, b_pos, d, i - pos['idx'], mode)
            if ev:
                ok_sell, why_sell, cert_sell = diagnose_bar(b_pos, ev[1], False)
                if not ok_sell:
                    pos['pending'] = True
                    pos['unknown'] = 'LIMIT_QUEUE' if why_sell == 'LIMIT_DOWN_QUEUE' else why_sell
                    certainty_counts[cert_sell] += 1
                    q_tag = ('UNLOCK_TIME_UNKNOWN' if (b_pos and b_pos.down and b_pos.h > b_pos.down + 0.0049)
                             else 'LOCKED_LIMIT_DOWN')
                    note(d, 'EXIT_QUEUE', pos['sid'], ev[0], ev[1], q_tag,
                         [b_pos.down, b_pos.h] if (b_pos and b_pos.down) else None)
                    ev = None
            elif i - pos['idx'] >= 20 and mode in STOPS:
                pos['pending'] = True
                note(d, 'HOLD20_DEFERRED', pos['sid'], getattr(b_pos, 'status_reason', 'MISSING_BAR'))

        def execute_pos_sell(cur_ev):
            nonlocal pos
            sell_q = pos['sellable_shares']
            pend_q = sum(x['shares'] for x in pos['pending_bonus'])
            tot_q = sell_q + pend_q
            paid_sell = round(pos['paid'] * sell_q / tot_q, 2) if tot_q else pos['paid']
            sell_shares(d, pos['sid'], sell_q, cur_ev[1], b_pos, cur_ev[2], cur_ev[0], {
                'entry': pos['entry'], 'signal': pos['signal'], 'slot': pos['slot'],
                'unknown': pos.get('unknown'), 'paid_alloc': paid_sell, 'income_alloc': pos['income'],
            })
            if pend_q > 0:
                rem_paid = round(pos['paid'] - paid_sell, 2)
                for lot in pos['pending_bonus']:
                    lot_paid = round(rem_paid * lot['shares'] / pend_q, 2)
                    orphan_bonus.append({
                        'sid': pos['sid'], 'shares': lot['shares'],
                        'credit_date': lot['credit_date'], 'ex_date': lot['ex_date'],
                        'mark': pos['mark'], 'paid_alloc': lot_paid, 'income_alloc': 0.0,
                        'entry': pos['entry'], 'signal': pos['signal'], 'slot': pos['slot'],
                        'unknown': pos.get('unknown'),
                    })
            pos = None

        def capture_cut_snapshot():
            nonlocal cut_snapshot
            if cut_snapshot is not None or d != cut_td:
                return
            holdings = {}
            def add_h(h_sid, sellable_q, pend_q, ref_mark):
                rec_h = holdings.setdefault(h_sid, {'sellable_shares': 0, 'pending_bonus_shares': 0, 'mark': ref_mark})
                rec_h['sellable_shares'] += sellable_q
                rec_h['pending_bonus_shares'] += pend_q
                rec_h['mark'] = ref_mark
            if pos:
                add_h(pos['sid'], pos['sellable_shares'], sum(x['shares'] for x in pos['pending_bonus']), pos['mark'])
            for ob in orphan_bonus:
                add_h(ob['sid'], 0, ob['shares'], ob['mark'])
            pos_val_cut = 0.0
            by_sid = {}
            for h_sid, info in sorted(holdings.items()):
                mb = [v for v in m.minute.get(h_sid, {}).get(d, ()) if v[0] <= cut_label]
                px_h = mb[-1][4] if mb else info['mark']
                tot_h = info['sellable_shares'] + info['pending_bonus_shares']
                val_h = round(tot_h * (px_h or 0.0), 2)
                pos_val_cut += val_h
                by_sid[h_sid] = {
                    'sellable_shares': info['sellable_shares'],
                    'pending_bonus_shares': info['pending_bonus_shares'],
                    'mtm_price': round(px_h, 4) if px_h is not None else None,
                    'value': val_h,
                }
            rec_cut = round(sum(c[1] for c in claims), 2)
            cut_snapshot = {
                'date': d, 'cut_slot': cut_slot, 'cut_time': cut_label,
                'cash': round(cash, 2),
                'receivable': rec_cut,
                'holdings': by_sid,
                'pos_sid': pos['sid'] if pos else None,
                'sellable_shares': pos['sellable_shares'] if pos else 0,
                'pending_bonus_shares': (sum(x['shares'] for x in pos['pending_bonus']) if pos else 0) + sum(x['shares'] for x in orphan_bonus),
                'mtm_equity': round(cash + pos_val_cut + rec_cut, 2),
            }

        # 4. 买单队列（按真实事件槽位顺序交错执行；在截点边界 cut_slot + 1 前精确抓取盘中账户快照）
        for slot, sid, signal in queue.get(d, ()):
            if d == cut_td and cut_snapshot is None and slot >= cut_slot + 1:
                if ev and ev[0] < cut_slot + 1:
                    execute_pos_sell(ev)
                    ev = None
                capture_cut_snapshot()
            if ev and ev[0] < slot:
                execute_pos_sell(ev)
                ev = None
            if pos:
                reject(d, 'OCCUPIED', sid, slot, 'CONFIRMED_REJECT')
                continue
            bar = m.bars.get(sid, {}).get(d)
            quote = minute_open(m, sid, d, slot) if mode not in STOPS else (bar.o if bar else None)
            ok_buy, why_buy, cert_buy = diagnose_bar(bar, quote, True)
            if not ok_buy:
                reject(d, why_buy, sid, slot, cert_buy)
                continue
            px = min(bar.up or float('inf'), quote * (1 + 0.001 * cost))
            q = int(cash * 0.98 // (100 * px)) * 100
            gross = round(px * q, 2)
            paid = round(gross + commission(gross), 2)
            if q < 100 or paid > cash:
                reject(d, 'CASH', sid, slot, 'CONFIRMED_REJECT')
                continue
            cash = round(cash - paid, 2)
            lot_seq += 1
            if first_entry_paid is None:
                first_entry_paid = paid
            pos = dict(
                lot_id=lot_seq, sid=sid, idx=i, entry=d, signal=signal,
                sellable_shares=q, pending_bonus=[],
                paid=paid, basis=px, mark=px, peak=0.0,
                slot=slot, income=0.0, pending=False, unknown=None,
            )
            note(d, 'BUY', sid, slot, px, q, cash)

        if d == cut_td and cut_snapshot is None:
            if ev and ev[0] < cut_slot + 1:
                execute_pos_sell(ev)
                ev = None
            capture_cut_snapshot()

        if ev:
            execute_pos_sell(ev)

        # 5. 登记日收盘建立独立权益记录（锁定当日收盘持股数量与当日收盘参考价，不误用买入价）
        if pos:
            sid_p = pos['sid']
            tot_q_rec = pos['sellable_shares'] + sum(x['shares'] for x in pos['pending_bonus'])
            b_rec_eod = m.bars.get(sid_p, {}).get(d)
            rec_px = b_rec_eod.c if b_rec_eod else pos['mark']
            for a_rec in m.actions_by_record.get((sid_p, d), ()):
                ex_d = a_rec.get('ex_date') or ''
                if ex_d:
                    entitlements.append({
                        'sid': sid_p, 'record_date': d, 'ex_date': ex_d,
                        'entitled_shares': tot_q_rec, 'action': a_rec,
                        'lot_id': pos['lot_id'], 'ref_mark': rec_px, 'ref_mark_date': d,
                        'entry': pos['entry'], 'signal': pos['signal'], 'slot': pos['slot'],
                    })
                    note(d, 'RECORD_ENTITLEMENT', sid_p, tot_q_rec, ex_d)

        # 6. 付款日收盘股息到账
        next_claims = []
        for due, amount, c_sid, c_ex in claims:
            if due <= d:
                cash = round(cash + amount, 2)
                note(d, 'DIVIDEND', c_sid, amount, cash)
            else:
                next_claims.append((due, amount, c_sid, c_ex))
        claims = next_claims

        # 7. 日终估值与收盘确认止损判定
        val = 0.0
        if pos:
            b_eod = m.bars.get(pos['sid'], {}).get(d)
            if b_eod:
                pos['mark'] = b_eod.c
                stop_px = round(pos['basis'] * 0.95, 2)
                if mode == 'close_next' and b_eod.c <= stop_px:
                    pos['pending'] = True
                    note(d, 'CLOSE_STOP_TRIGGERED', pos['sid'], b_eod.c, stop_px)
                if mode == 'intraday' and i == pos['idx'] and b_eod.l <= stop_px:
                    note(d, 'T1_BLOCK', pos['sid'], b_eod.l, stop_px, b_eod.c <= stop_px)
            tot_q = pos['sellable_shares'] + sum(x['shares'] for x in pos['pending_bonus'])
            val += tot_q * pos['mark']
        for ob in orphan_bonus:
            b_ob_eod = m.bars.get(ob['sid'], {}).get(d)
            if b_ob_eod:
                ob['mark'] = b_ob_eod.c
            val += ob['shares'] * ob['mark']
        receivable = round(sum(c[1] for c in claims), 2)
        final = round(cash + val + receivable, 2)
        peak = max(peak, final)
        dd = max(dd, 1.0 - final / peak) if peak > 0 else dd
        weight += val / final if final > 0 else 0.0
        held += bool(pos or orphan_bonus)
        if detail:
            pend_cnt = (sum(x['shares'] for x in pos['pending_bonus']) if pos else 0) + sum(
                x['shares'] for x in orphan_bonus
            )
            curve.append((d, cash, round(val, 2), receivable, final, pos['sid'] if pos else None, pend_cnt))
        if one and (trades or rejects) and not pos and not orphan_bonus and not claims and not entitlements:
            break

    pnl = [t[3] for t in trades]
    ret = [t[4] for t in trades]
    span = (date.fromisoformat(days[-1]) - date.fromisoformat(days[0])).days if days else 0
    cagr = (final / capital) ** (365.2425 / span) - 1 if span and final > 0 else None

    def pf(xs):
        loss = -sum(x for x in xs if x < 0)
        return sum(x for x in xs if x > 0) / loss if loss else None

    pend_end = (sum(x['shares'] for x in pos['pending_bonus']) if pos else 0) + sum(
        x['shares'] for x in orphan_bonus
    )
    rec_end = round(sum(c[1] for c in claims), 2)
    opp_fully_closed = (
        len(trades) > 0 and pos is None and pend_end == 0 and rec_end == 0 and len(entitlements) == 0
    )
    opp_net_ret_pct = (
        100.0 * (cash - capital) / first_entry_paid
        if (opp_fully_closed and first_entry_paid and first_entry_paid > 0)
        else None
    )
    out = dict(
        return_pct=100.0 * (final / capital - 1.0),
        cagr_pct=100.0 * cagr if cagr is not None else None,
        mdd_pct=dd * 100.0,
        calmar=cagr / dd if dd and cagr is not None else None,
        cash_pf=pf(pnl),
        event_pf=pf(ret),
        expectancy_pct=mean(ret) if ret else None,
        n=len(ret),
        win_pct=100.0 * sum(x > 0 for x in ret) / len(ret) if ret else None,
        time_exposure=held / len(days) if days else None,
        capital_exposure=weight / len(days) if days else None,
        cash=cash,
        ending_equity=final,
        open_sid=pos['sid'] if pos else None,
        pending_bonus_shares=pend_end,
        receivable_end=rec_end,
        pending_entitlements_count=len(entitlements),
        post_sell_dividend_total=post_sell_dividend_total,
        opportunity_fully_closed=opp_fully_closed,
        opportunity_net_ret_pct=opp_net_ret_pct,
        rejects=dict(rejects),
        certainty_counts=dict(certainty_counts),
        rights_disclosures=rights_disclosures,
        trades=trades,
        nav=curve,
        ledger=journal,
        snapshot_at_cut=cut_snapshot,
    )
    out['invariants'] = verify_invariants(out, capital) if detail else {'ok': True, 'first_error': None}
    return out
