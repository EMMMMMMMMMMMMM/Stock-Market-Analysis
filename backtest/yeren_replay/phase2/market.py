"""只读快照与事前机会。保留原始交易状态、涨跌停与公司行动字段，不依赖下一交易日。"""
import hashlib
import json
import math
import re
from bisect import bisect_right
from collections import defaultdict, deque
from dataclasses import dataclass, field
from typing import NamedTuple, Optional

SID = re.compile(r'(SSE|SZSE|BSE)_[0-9]{6}')
START = '2020-01-01'
END = '2026-11-26'


def rows(path, required, manifest=None):
    data = path.read_bytes()
    if manifest is not None:
        manifest[str(path)] = hashlib.sha256(data).hexdigest()
    obj = json.loads(data)
    fields = obj['fields']
    if len(set(fields)) != len(fields) or not set(required) <= set(fields) or not obj['rows']:
        raise ValueError(f'空表或字段不符 {path} {required}')
    for row in obj['rows']:
        if len(row) != len(fields):
            raise ValueError(f'字段数不符 {path}')
        yield dict(zip(fields, row))


def stock(r):
    sid = r['exchange'] + '_' + r['code']
    if not SID.fullmatch(sid):
        raise ValueError(sid)
    return sid


class Bar(NamedTuple):
    """单日行情与可交易状态事实（向后兼容旧 10 字段构造）。"""
    o: float
    h: float
    l: float
    c: float
    vol: float
    amount: float
    up: Optional[float]
    down: Optional[float]
    ready: bool
    factor: Optional[float]
    suspended: bool = False
    tradestatus: Optional[int] = 1
    is_st: Optional[bool] = False
    no_limit: bool = False
    has_limit: bool = True
    vol_missing: bool = False
    amt_missing: bool = False
    status_reason: str = 'OK'


class Opp(NamedTuple):
    date: str
    sid: str
    peers: tuple
    slot: int = -1  # -1 为次日开盘，其余为当日五分钟 bar 序号


@dataclass
class Market:
    days: list
    bars: dict = field(default_factory=dict)
    actions: dict = field(default_factory=dict)
    actions_by_record: dict = field(default_factory=dict)
    features: dict = field(default_factory=lambda: defaultdict(dict))
    signals: dict = field(default_factory=lambda: defaultdict(list))
    manifest: dict = field(default_factory=dict)
    bench: dict = field(default_factory=dict)
    minute: dict = field(default_factory=dict)


def classify_bar_status(is_suspended, st_row, lim_row, vol_raw):
    """将停牌、交易状态、涨跌停与成交量拆分为明确可知类别，不混为一谈。"""
    tradestatus = st_row.get('tradestatus') if st_row else None
    is_st = lim_row.get('is_st') if lim_row else None
    no_limit = bool(lim_row.get('no_limit')) if lim_row else False
    has_limit = bool(lim_row and lim_row.get('limit_up') and lim_row.get('limit_down'))
    vol_missing = vol_raw is None

    if is_suspended:
        return False, 'SUSPENDED', tradestatus, is_st, no_limit, has_limit, vol_missing
    if st_row is None or tradestatus is None:
        return False, 'NO_STATUS', tradestatus, is_st, no_limit, has_limit, vol_missing
    if tradestatus != 1:
        return False, 'TRADESTATUS_NON1', tradestatus, is_st, no_limit, has_limit, vol_missing
    if not no_limit and (is_st is None or not has_limit):
        # 当日 tradestatus=1 但 ST 或上下限缺失：属限价事实缺口，不可断言停牌。
        return False, 'MISSING_PRICE_LIMIT', tradestatus, is_st, no_limit, has_limit, vol_missing
    if vol_missing:
        return True, 'MISSING_VOLUME', tradestatus, is_st, no_limit, has_limit, vol_missing
    if vol_raw <= 0:
        return True, 'ZERO_VOLUME', tradestatus, is_st, no_limit, has_limit, vol_missing
    return True, 'OK', tradestatus, is_st, no_limit, has_limit, vol_missing


def match_pool(features, sid):
    """同日同行业，按成交额及流通市值对数距离选最近五名，允许抽回规则股。"""
    a, cap = features[sid][:2]
    def distance(other):
        b, c = features[other][:2]
        return abs(math.log(b / a)) + (abs(math.log(c / cap)) if cap and c else 0)
    comparable = [s for s in features if bool(features[s][1]) == bool(cap)]
    return tuple(sorted(comparable, key=lambda s: (distance(s), s))[:5])


def load_market(std, cutoff=END, perturb_after=None, perturb_status_after=None):
    manifest = {}
    def read(rel, *fields):
        return rows(std / rel, fields, manifest)
    days = sorted({r['date'] for r in read('pack_A/calendar.json', 'date', 'is_open')
                   if r['is_open'] and START <= r['date'] <= cutoff})
    m = Market(days, manifest=manifest)
    m.bench = {r['date']: (r['open'], r['close']) for r in
               read('pack_A/index_daily/000985.json', 'open', 'close') if r['date'] <= cutoff}
    intervals, caps = defaultdict(list), defaultdict(list)
    events, events_rec = defaultdict(list), defaultdict(list)
    for r in read('pack_B/industry_membership.json', 'effective_from', 'group_id'):
        if r['group_id'] in ('E', 'C') and (r['effective_from'] or '') <= cutoff:
            intervals[stock(r)].append((
                r['group_id'],
                max(r['effective_from'] or '', r['announcement_date'] or ''),
                r['effective_to'] or '9999',
            ))
    for r in read('pack_B/capital.json', 'float_shares', 'effective_from'):
        if r['float_shares'] and r['effective_from']:
            d = max(r['effective_from'], r['announcement_date'] or '')
            if d <= cutoff:
                caps[stock(r)].append((d, r['float_shares']))
    for r in read('pack_B/corporate_actions.json', 'ex_date', 'cash_per_share', 'rights_ratio'):
        sid_a = stock(r)
        ex_d = r.get('ex_date')
        rec_d = r.get('record_date')
        if ex_d and ex_d <= cutoff:
            events[sid_a, ex_d].append(r)
        if rec_d and rec_d <= cutoff:
            events_rec[sid_a, rec_d].append(r)
    suspended = defaultdict(set)
    for r in read('pack_B/suspension_records.json', 'suspend_date', 'suspend_end', 'is_suspended'):
        if r['is_suspended'] and r['suspend_date'] and r['suspend_date'] <= cutoff:
            end = r['suspend_end'] or r['suspend_date']
            suspended[stock(r)].update(d for d in days if r['suspend_date'] <= d <= end)
    m.actions = events
    m.actions_by_record = events_rec

    for sid, spans in sorted(intervals.items()):
        def dated(folder, fields):
            p = f'{folder}/{sid}.json'
            result = {}
            for r in read(p, 'date', *fields):
                d = r['date']
                if d <= cutoff:
                    if d in result:
                        raise ValueError(f'{p} 重复交易日 {d}')
                    result[d] = r
            return result
        factors = []
        if (std / f'pack_A/adjustment_factors/{sid}.json').exists():
            factors = sorted((d, r['factor']) for d, r in dated('pack_A/adjustment_factors', ['factor']).items())
        limits = dated('pack_B/price_limits', ['limit_up', 'limit_down', 'no_limit', 'is_st'])
        status = dated('pack_B/st_daily', ['tradestatus'])
        bars = m.bars[sid] = {}
        hist, amounts = deque(maxlen=120), deque(maxlen=20)
        cap = sorted(caps[sid])
        raw = dated('pack_A/raw_daily', ['open', 'high', 'low', 'close', 'volume', 'amount'])
        for d, r in sorted(raw.items()):
            o, h, l, c = [r[k] for k in ('open', 'high', 'low', 'close')]
            if not all(x and math.isfinite(x) and x > 0 for x in (o, h, l, c)):
                raise ValueError(f'{sid} {d} 非法价格')
            if perturb_after and d > perturb_after:
                o, h, l, c = (x * 1.37 for x in (o, h, l, c))
            is_susp = d in suspended[sid]
            st_row = status.get(d)
            lim_row = limits.get(d)
            if perturb_status_after and d > perturb_status_after:
                # 对抗扰动截点后的交易状态与限价，验证截点前完全不受影响。
                is_susp = True
                st_row = {'tradestatus': 0}
                lim_row = {'limit_up': None, 'limit_down': None, 'no_limit': False, 'is_st': None}
            vol_raw = r.get('volume')
            amt_raw = r.get('amount')
            ready, reason, ts, is_st, no_lim, has_lim, vol_miss = classify_bar_status(
                is_susp, st_row, lim_row, vol_raw
            )
            i = bisect_right(factors, (d, math.inf)) - 1
            f = factors[i][1] if i >= 0 else None
            amt = amt_raw if amt_raw is not None else 0.0
            vol = vol_raw if vol_raw is not None else 0.0
            bar = Bar(
                o, h, l, c, vol, amt,
                lim_row.get('limit_up') if lim_row else None,
                lim_row.get('limit_down') if lim_row else None,
                bool(ready), f,
                suspended=is_susp, tradestatus=ts, is_st=is_st,
                no_limit=no_lim, has_limit=has_lim,
                vol_missing=vol_miss, amt_missing=(amt_raw is None),
                status_reason=reason,
            )
            if d >= START:
                bars[d] = bar
            if len(hist) == 120 and f and amt > 0 and d >= START:
                lo, hi = min(x[0] for x in hist), max(x[1] for x in hist)
                avg = sum(amounts) / 20
                j = bisect_right(cap, (d, math.inf)) - 1
                if avg > 0 and hi > lo:
                    pos = (c * f - lo) / (hi - lo)
                    for group in {g for g, a, b in spans if a <= d <= b}:
                        m.features[group, d][sid] = (avg, cap[j][1] * c if j >= 0 else None, pos, amt / avg, c > o and h > l)
            if f:
                hist.append((l * f, h * f))
                amounts.append(amt)
    for (g, d), feats in sorted(m.features.items()):
        for sid, (_, _, pos, ratio, green) in sorted(feats.items()):
            if pos <= 0.45 and ratio >= 2.5 and green:
                m.signals[g].append(Opp(d, sid, match_pool(feats, sid)))
    return m
