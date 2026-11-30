"""S3 模拟账户逐日真实市价估值与回放引擎（R1 修复模块）。

核心硬约束：
1. 持仓按每日真实股数 × 当日原始收盘价估值（缺报价沿用最近可知原始价，严禁以成本代替市值）；
2. 现金、送转股与现金分红（含除权日至派息日之间的应收分红）独立入账，净值每日连续勾稽；
3. 严格遵守 cutoff_date 截止日隔离：仅使用 <= cutoff_date 的日历、行情与公司行动；
4. 输出逐日现金、应收分红、持仓市值、净值、回撤与资金占用，供账户指标与 R4 留一重放复用。
"""

from __future__ import annotations

import statistics


def _normalize_pay_date(ca: dict, ex_date: str) -> str:
    """规范化派息日；缺失或早于除权日时默认除权日当日到账。"""
    pay_d = (ca.get('pay_date') or '').strip()
    if len(pay_d) == 10 and pay_d >= ex_date:
        return pay_d
    return ex_date


def _settle_exited_position(
    pos: dict,
    t: dict,
    d: str,
    still_active: list[dict],
    accepted: list[dict],
    closed_uids: set[str],
) -> float:
    """结算平仓主仓位并把尚未到账/未卖出的应收送转股转入在途列表，返回应入账现金。"""
    if 'net_proceeds_at_exit' in t:
        cash_delta = float(t['net_proceeds_at_exit'])
        # 延迟到账送股在 sale_date 前必须以「应收股份」形态逐日按当日已知市价估值，禁止提前记入未来卖出净额
        for ds in t.get('delayed_share_sales', []):
            still_active.append({
                'code': pos['code'],
                'entry_date': d,  # 防止 Step B 重复对历史除权日复算
                'shares': float(ds['shares']),
                'cost_basis': 0.0,
                'last_known_price': pos['last_known_price'],
                'last_known_date': pos['last_known_date'],
                'valuation_unknown': bool(pos.get('valuation_unknown')),
                'dividends_accrued': 0.0,
                'trade_ref': {
                    'status': 'RECEIVABLE_SHARE_LOT',
                    'code': pos['code'],
                    'sale_date': ds.get('sale_date'),
                    'net_proceeds': float(ds['net_proceeds']),
                },
            })
        for us in t.get('unsettled_receivable_shares', []):
            still_active.append({
                'code': pos['code'],
                'entry_date': d,
                'shares': float(us['shares']),
                'cost_basis': 0.0,
                'last_known_price': pos['last_known_price'],
                'last_known_date': pos['last_known_date'],
                'valuation_unknown': bool(pos.get('valuation_unknown')),
                'dividends_accrued': 0.0,
                'trade_ref': {'status': 'UNSETTLED_RECEIVABLE_SHARES', 'code': pos['code']},
            })
    else:
        cash_delta = float(t['net_proceeds']) - float(t.get('cash_dividends', 0.0))
    accepted.append(t)
    if t.get('trade_uid'):
        closed_uids.add(t['trade_uid'])
    return cash_delta


def simulate_portfolio_account(
    trades: list[dict],
    calendar: list[str],
    initial_capital: float = 300000.0,
    raw_prices: dict[str, dict] | None = None,
    corp_actions_map: dict[str, dict[str, list[dict]]] | None = None,
    cutoff_date: str | None = None,
    include_daily_series: bool = False,
    require_parent_accepted: bool = False,
) -> dict:
    """将单笔执行候选按时间序回放到独立模拟账户，逐日按原始市价估值并输出完整风险指标。"""
    raw_prices = raw_prices or {}
    corp_actions_map = corp_actions_map or {}

    # 1. 严格按截止日截断日历，杜绝截止日后数据泄漏
    eff_calendar = [d for d in calendar if cutoff_date is None or d <= cutoff_date]
    if not eff_calendar:
        raise ValueError('有效回放日历为空')
    eff_end = eff_calendar[-1]

    # 2. 按入场日与代码确定性排序，分离可执行候选与执行层拒单
    ordered = sorted(trades, key=lambda x: (x.get('entry_date') or '9999-99-99', x.get('code', '')))
    by_entry = {}
    other_rejected = []
    for t in ordered:
        st = t.get('status')
        ed = t.get('entry_date')
        if st in ('FILLED', 'FILLED_DELAYED_EXIT', 'OPEN_MTM_AT_END', 'OPEN_UNVERIFIABLE_EXIT') and ed and ed <= eff_end:
            by_entry.setdefault(ed, []).append(t)
        elif st != 'RIGHT_CENSORED_ENTRY':
            other_rejected.append(t)

    cash = float(initial_capital)
    # 应收分红队列：[{'pay_date': str, 'amount': float, 'code': str, 'ex_date': str}]
    receivables = []
    # 活跃持仓列表
    active = []
    accepted = []
    closed_uids = set()
    rejected_account = []
    daily_series = []

    peak_nav = float(initial_capital)
    max_dd = 0.0
    total_capital_days = 0.0
    active_days_count = 0
    total_dividends_accrued = 0.0
    valuation_unknown_days = 0

    for d in eff_calendar:
        # Step A: 到账日结转应收分红入现金
        still_rec = []
        for rec in receivables:
            if rec['pay_date'] <= d:
                cash += rec['amount']
            else:
                still_rec.append(rec)
        receivables = still_rec

        # Step B: 除权除息独立入账（仅对 entry_date < d 的在途持仓生效），同步调整缺报价估值价
        for pos in active:
            st_pos = pos['trade_ref'].get('status')
            if st_pos in ('RECEIVABLE_SHARE_LOT', 'UNSETTLED_RECEIVABLE_SHARES'):
                continue
            if st_pos == 'OPEN_UNVERIFIABLE_EXIT' and d >= (pos['trade_ref'].get('unverifiable_exit_date') or ''):
                continue
            if pos['entry_date'] >= d:
                continue
            ca_list = corp_actions_map.get(pos['code'], {}).get(d, [])
            for ca in ca_list:
                c10 = float(ca.get('cash_per_10', 0.0) or 0.0)
                b10 = float(ca.get('bonus_per_10', 0.0) or 0.0)
                s10 = float(ca.get('split_per_10', 0.0) or 0.0)
                c_per_share = c10 / 10.0
                ratio = 1.0 + (b10 + s10) / 10.0
                if c10 > 0:
                    div_amt = pos['shares'] * c_per_share
                    total_dividends_accrued += div_amt
                    pos['dividends_accrued'] += div_amt
                    pay_d = _normalize_pay_date(ca, d)
                    if pay_d <= d:
                        cash += div_amt
                    else:
                        receivables.append({'pay_date': pay_d, 'amount': div_amt, 'code': pos['code'], 'ex_date': d})
                if b10 > 0 or s10 > 0:
                    pos['shares'] = pos['shares'] * ratio
                # 共用 s3_ca_valuation 除权参考价链，确保与单笔账本口径逐位一致
                if c10 > 0 or b10 > 0 or s10 > 0:
                    from seasonality_v2.s3_ca_valuation import apply_ca_chain_to_price
                    adj_px, val_ok = apply_ca_chain_to_price(pos['last_known_price'], [ca])
                    if val_ok and adj_px is not None:
                        pos['last_known_price'] = adj_px
                    else:
                        pos['valuation_unknown'] = True

        # Step C: 开盘撮合当日新买入（同股不可重叠持仓，资金不足拒单；开启父单校验时首轮未成交平仓则拦截第二轮）
        active_codes = {pos['code'] for pos in active}
        for t in by_entry.get(d, []):
            parent_uid = t.get('parent_trade_uid')
            if require_parent_accepted and parent_uid and parent_uid not in closed_uids:
                rejected_account.append({**t, 'account_reject_reason': 'REJECT_ROUND1_NOT_FILLED_IN_ACCOUNT'})
                continue
            if t['code'] in active_codes:
                rejected_account.append({**t, 'account_reject_reason': 'OVERLAPPING_POSITION_SAME_STOCK'})
                continue
            cost = float(t['total_cost'])
            if cash >= cost - 1e-9:
                cash -= cost
                init_px = float(t.get('raw_open_entry') or t.get('buy_fill_price') or 0.0)
                active.append({
                    'code': t['code'],
                    'entry_date': d,
                    'shares': float(t['shares_entry']),
                    'cost_basis': cost,
                    'last_known_price': init_px,
                    'last_known_date': d,
                    'valuation_unknown': init_px <= 0,
                    'dividends_accrued': 0.0,
                    'trade_ref': t,
                })
                active_codes.add(t['code'])
            else:
                rejected_account.append({**t, 'account_reject_reason': 'REJECT_INSUFFICIENT_CASH'})

        # Step C2: 仅处理显式 exit_phase=='OPEN' 的开盘平仓（默认 CLOSE 保持零变化，避免当日开盘资金瞬间回转与虚增暴露）
        still_after_open_exit = []
        for pos in active:
            t = pos['trade_ref']
            st = t.get('status')
            exit_d = t.get('actual_exit_date')
            if (
                t.get('exit_phase') == 'OPEN'
                and pos['entry_date'] < d
                and st in ('FILLED', 'FILLED_DELAYED_EXIT')
                and exit_d == d
                and exit_d <= eff_end
            ):
                cash += _settle_exited_position(pos, t, d, still_after_open_exit, accepted, closed_uids)
            else:
                still_after_open_exit.append(pos)
        active = still_after_open_exit

        # Step D: 刷新当日收盘可知原始市价（缺报价沿用已同步除权调整的最近可知价，严禁用成本替代）
        for pos in active:
            t = pos['trade_ref']
            if t.get('status') == 'OPEN_UNVERIFIABLE_EXIT':
                unv_d = t.get('unverifiable_exit_date')
                if unv_d and d >= unv_d:
                    pos['valuation_unknown'] = True
                    continue
            bar = raw_prices.get(pos['code'], {}).get(d)
            if bar and bar.get('close', 0.0) > 0:
                pos['last_known_price'] = float(bar['close'])
                pos['last_known_date'] = d
                pos['valuation_unknown'] = False

        day_has_unknown_val = any(pos.get('valuation_unknown') for pos in active)
        if day_has_unknown_val:
            valuation_unknown_days += 1

        # Step E: 记录当日收盘前持仓市值暴露（含当日到期单的盘中持有占用）
        day_mkt_val_pre_exit = sum(pos['shares'] * pos['last_known_price'] for pos in active if not pos.get('valuation_unknown'))
        if active:
            active_days_count += 1
        total_capital_days += day_mkt_val_pre_exit

        # Step F: 收盘处理当日到期的平仓与延迟到账送股卖出（严格禁止未来卖出价提前进入历史净值）
        still_active = []
        for pos in active:
            t = pos['trade_ref']
            st = t.get('status')
            if st == 'RECEIVABLE_SHARE_LOT':
                sale_d = t.get('sale_date')
                if sale_d and sale_d == d and sale_d <= eff_end:
                    cash += float(t['net_proceeds'])
                else:
                    still_active.append(pos)
                continue

            exit_d = t.get('actual_exit_date')
            if st in ('FILLED', 'FILLED_DELAYED_EXIT') and exit_d == d and exit_d <= eff_end:
                cash += _settle_exited_position(pos, t, d, still_active, accepted, closed_uids)
            else:
                still_active.append(pos)
        active = still_active

        # Step G: 计算当日收盘真实净值与回撤（存在无法可靠估值持仓时标未知）
        post_unknown = any(pos.get('valuation_unknown') for pos in active)
        holdings_mv = sum(pos['shares'] * pos['last_known_price'] for pos in active if not pos.get('valuation_unknown'))
        rec_total = sum(r['amount'] for r in receivables)
        nav = None if post_unknown else (cash + rec_total + holdings_mv)
        if nav is not None:
            if nav > peak_nav:
                peak_nav = nav
            dd = (peak_nav - nav) / peak_nav if peak_nav > 0 else 0.0
            if dd > max_dd:
                max_dd = dd
        else:
            dd = None

        if include_daily_series:
            daily_series.append({
                'date': d,
                'cash': round(cash, 2),
                'receivable_dividends': round(rec_total, 2),
                'holdings_count': len(active),
                'market_value': None if post_unknown else round(holdings_mv, 2),
                'nav': None if nav is None else round(nav, 2),
                'drawdown_pct': None if dd is None else round(100.0 * dd, 4),
                'exposure_pct': None if nav is None else round(100.0 * day_mkt_val_pre_exit / max(nav, 1.0), 4),
                'valuation_reliable': not (day_has_unknown_val or post_unknown),
            })

    # 期末仍未平仓的持仓按截止日真实原始市价 + 已计提分红汇总
    open_mtm_list = []
    for pos in active:
        unk = bool(pos.get('valuation_unknown'))
        mv = None if unk else pos['shares'] * pos['last_known_price']
        tot_val = None if unk else (mv + pos['dividends_accrued'])
        pos_status = pos['trade_ref'].get('status') if pos['trade_ref'].get('status') in ('OPEN_UNVERIFIABLE_EXIT', 'UNSETTLED_RECEIVABLE_SHARES', 'RECEIVABLE_SHARE_LOT') else 'OPEN_MTM_AT_END'
        open_mtm_list.append({
            'status': pos_status,
            'code': pos['code'],
            'entry_date': pos['entry_date'],
            'mtm_date': None if unk else pos['last_known_date'],
            'valuation_reliable': not unk,
            'shares_current': round(pos['shares'], 4),
            'mtm_price': None if unk else round(pos['last_known_price'], 4),
            'market_value': None if mv is None else round(mv, 2),
            'dividends_accrued': round(pos['dividends_accrued'], 2),
            'cost_basis': round(pos['cost_basis'], 2),
            'unrealized_pnl': None if tot_val is None else round(tot_val - pos['cost_basis'], 2),
            'unrealized_return_pct': None if (tot_val is None or pos['cost_basis'] <= 0) else round(100.0 * (tot_val / pos['cost_basis'] - 1.0), 4),
        })

    valuation_reliable = (valuation_unknown_days == 0)
    end_unknown = any(pos.get('valuation_unknown') for pos in active)
    holdings_mv_end = None if end_unknown else sum(pos['shares'] * pos['last_known_price'] for pos in active)
    rec_end = sum(r['amount'] for r in receivables)
    final_nav = None if end_unknown else (cash + rec_end + holdings_mv_end)
    total_return_pct = None if final_nav is None else 100.0 * (final_nav / initial_capital - 1.0)
    n_years = max(len(eff_calendar) / 243.0, 1.0 / 243.0)
    cagr_pct = None if final_nav is None else (100.0 * ((final_nav / initial_capital) ** (1.0 / n_years) - 1.0) if final_nav > 0 else -100.0)

    # 存在无法可靠估值日时，回撤与 Calmar 强制置 None，禁止风险指标通过裁定
    max_dd_pct = round(100.0 * max_dd, 4) if valuation_reliable else None
    calmar = (
        round(cagr_pct / max_dd_pct, 4)
        if (valuation_reliable and cagr_pct is not None and max_dd_pct is not None and max_dd_pct > 1e-6)
        else None
    )

    rets = [t['net_return_pct'] for t in accepted]
    pnls = [t['net_pnl'] for t in accepted]
    gross_win = sum(p for p in pnls if p > 0)
    gross_loss = abs(sum(p for p in pnls if p < 0))
    pf = round(gross_win / gross_loss, 4) if gross_loss > 1e-9 else (999.0 if gross_win > 0 else 0.0)
    win_rate = round(100.0 * sum(1 for r in rets if r > 0) / len(rets), 2) if rets else None

    avg_exposure_pct = round(100.0 * (total_capital_days / (initial_capital * max(len(eff_calendar), 1))), 4)
    time_in_market_pct = round(100.0 * active_days_count / max(len(eff_calendar), 1), 2)

    out = {
        'cutoff_date': eff_end,
        'valuation_reliability': 'RELIABLE' if valuation_reliable else 'UNKNOWN',
        'valuation_unknown_days': valuation_unknown_days,
        'initial_capital': initial_capital,
        'final_cash': round(cash, 2),
        'final_receivable_dividends': round(rec_end, 2),
        'final_holdings_market_value': None if holdings_mv_end is None else round(holdings_mv_end, 2),
        'final_nav': None if final_nav is None else round(final_nav, 2),
        'total_net_pnl': None if final_nav is None else round(final_nav - initial_capital, 2),
        'total_return_pct': None if total_return_pct is None else round(total_return_pct, 4),
        'cagr_pct': None if cagr_pct is None else round(cagr_pct, 4),
        'max_drawdown_pct': max_dd_pct,
        'calmar': calmar,
        'closed_trades': len(accepted),
        'open_mtm_trades': len(open_mtm_list),
        'delayed_exit_trades': sum(1 for t in accepted if t['status'] == 'FILLED_DELAYED_EXIT'),
        'rejected_execution_count': len(other_rejected),
        'rejected_account_count': len(rejected_account),
        'win_rate_pct': win_rate,
        'mean_trade_return_pct': round(statistics.mean(rets), 4) if rets else None,
        'median_trade_return_pct': round(statistics.median(rets), 4) if rets else None,
        'profit_factor': pf,
        'total_fees_paid': round(sum(t['total_fee'] for t in accepted), 2),
        'total_cash_dividends': round(total_dividends_accrued, 2),
        'capital_days': round(total_capital_days, 2),
        'active_days_count': active_days_count,
        'avg_capital_exposure_pct': avg_exposure_pct,
        'time_in_market_pct': time_in_market_pct,
        'accepted_trades': accepted,
        'open_mtm_list': open_mtm_list,
        'rejected_execution_list': other_rejected,
        'rejected_account_list': rejected_account,
    }
    if include_daily_series:
        out['daily_nav_series'] = daily_series
    return out
