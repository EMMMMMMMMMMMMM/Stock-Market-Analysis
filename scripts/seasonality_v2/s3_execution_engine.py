"""S3 个股原始价撮合、公司行动入账与交易限制执行引擎（R1 + P2-3 + P2-4 完整修复）。

核心保证：
1. 涨跌停判定累计“最近有报价日（不含）至判断日（含）”期间全部公司行动，消除缺报价期间送转导致的复牌日误判跌停；
2. 期末未平仓（OPEN_MTM_AT_END）调用共享 s3_ca_valuation.apply_ca_chain_to_price，与账户账本估值逐项一致；
3. 严格遵守 cutoff_date 截止日隔离，不读取 > cutoff_date 的任何日历日、行情或公司行动。
"""

from __future__ import annotations

import bisect
import math

from seasonality_v2.s3_ca_valuation import (
    apply_ca_chain_to_price, calc_ex_reference_price, calc_limit_prices, collect_ca_between, round_fen,
)
from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account


def get_prev_raw_bar(raw_bars: dict, raw_dates: list[str], target_date: str) -> tuple[str, float] | None:
    """获取 target_date 之前最近一个有原始行情的 (交易日, 收盘价)。"""
    idx = bisect.bisect_left(raw_dates, target_date) - 1
    if idx < 0:
        return None
    prev_d = raw_dates[idx]
    return prev_d, float(raw_bars[prev_d]['close'])


def get_prev_raw_close(raw_bars: dict, raw_dates: list[str], target_date: str):
    """兼容接口：仅返回最近原始收盘价。"""
    bar = get_prev_raw_bar(raw_bars, raw_dates, target_date)
    return bar[1] if bar else None


def calc_buy_cost(notional: float, comm_rate: float = 0.00025, min_comm: float = 5.0, transfer_rate: float = 0.00001) -> float:
    """计算买入交易费用（佣金最低 5 元 + 过户费）。"""
    return max(min_comm, notional * comm_rate) + notional * transfer_rate


def calc_sell_cost(notional: float, exit_date: str, comm_rate: float = 0.00025, min_comm: float = 5.0, transfer_rate: float = 0.00001) -> float:
    """计算卖出交易费用（佣金最低 5 元 + 过户费 + 历史分段印花税）。"""
    stamp_rate = 0.0005 if exit_date >= '2023-08-28' else 0.001
    return max(min_comm, notional * comm_rate) + notional * transfer_rate + notional * stamp_rate


def execute_single_signal(
    code: str,
    signal_date: str,
    horizon: int,
    calendar: list[str],
    cal_index: dict[str, int],
    raw_bars: dict[str, dict],
    raw_dates: list[str],
    hfq_bars: dict[str, dict],
    corp_actions_by_date: dict[str, list[dict]],
    bench_300: dict[str, dict],
    bench_985: dict[str, dict],
    notional_budget: float = 30000.0,
    slippage_bps: float = 10.0,
    lot_size: int = 100,
    cutoff_date: str | None = None,
) -> dict:
    """执行单笔事前信号的原始价撮合，严格遵守 cutoff_date 截止日隔离与多日除权累计。"""
    if horizon not in (5, 10, 15):
        raise ValueError(f'不支持的持有期: {horizon}')

    eff_len = bisect.bisect_right(calendar, cutoff_date) if cutoff_date is not None else len(calendar)
    if eff_len <= 0:
        return {'status': 'RIGHT_CENSORED_ENTRY', 'code': code, 'signal_date': signal_date}
    eff_end = calendar[eff_len - 1]

    sig_idx = cal_index.get(signal_date)
    if sig_idx is None or sig_idx >= eff_len:
        return {'status': 'REJECT_INVALID_SIGNAL_DATE', 'code': code, 'signal_date': signal_date}
    entry_idx = sig_idx + 1
    if entry_idx >= eff_len:
        return {'status': 'RIGHT_CENSORED_ENTRY', 'code': code, 'signal_date': signal_date}

    entry_date = calendar[entry_idx]
    if entry_date not in raw_bars:
        return {
            'status': 'REJECT_MISSING_BAR_ENTRY',
            'reason_detail': 'MISSING_BAR_REASON_UNKNOWN',
            'code': code, 'signal_date': signal_date, 'entry_date': entry_date, 'horizon': horizon,
        }
    raw_open = float(raw_bars[entry_date]['open'])
    if not (math.isfinite(raw_open) and raw_open > 0):
        return {'status': 'REJECT_INVALID_PRICE', 'code': code, 'signal_date': signal_date, 'entry_date': entry_date}

    # 入场日涨停限制检查：累计最近有报价日至入场日之间的全部公司行动
    prev_entry = get_prev_raw_bar(raw_bars, raw_dates, entry_date)
    if prev_entry is not None and prev_entry[1] > 0:
        ca_span = collect_ca_between(corp_actions_by_date, prev_entry[0], entry_date)
        limit_up, _ = calc_limit_prices(prev_entry[1], ca_span)
        if raw_open >= limit_up - 1e-6:
            return {
                'status': 'REJECT_LIMIT_UP_OPEN',
                'code': code, 'signal_date': signal_date, 'entry_date': entry_date,
                'raw_open': raw_open, 'est_limit_up': limit_up, 'horizon': horizon,
            }

    buy_fill_price = raw_open * (1.0 + slippage_bps / 10000.0)
    shares = int(notional_budget // (buy_fill_price * lot_size)) * lot_size
    if shares < lot_size:
        return {
            'status': 'REJECT_INSUFFICIENT_LOT_BUDGET',
            'code': code, 'signal_date': signal_date, 'entry_date': entry_date,
            'raw_open': raw_open, 'notional_budget': notional_budget, 'horizon': horizon,
        }
    buy_notional = shares * buy_fill_price
    buy_fee = calc_buy_cost(buy_notional)
    total_cost = buy_notional + buy_fee

    scheduled_exit_idx = entry_idx + horizon - 1
    actual_exit_idx = scheduled_exit_idx
    delay_reasons = []

    if scheduled_exit_idx < eff_len:
        missing_during_hold = [d for d in calendar[entry_idx:scheduled_exit_idx + 1] if d not in raw_bars]
        while actual_exit_idx < eff_len:
            d = calendar[actual_exit_idx]
            if d not in raw_bars:
                delay_reasons.append(f'{d}:MISSING_BAR_REASON_UNKNOWN')
                actual_exit_idx += 1
                continue
            bar = raw_bars[d]
            # P2-4 修复：累计最近有报价日 prev_d 到判断日 d 期间全部公司行动，避免停牌除权复牌误判跌停
            prev_bar = get_prev_raw_bar(raw_bars, raw_dates, d)
            if prev_bar is not None and prev_bar[1] > 0:
                ca_span = collect_ca_between(corp_actions_by_date, prev_bar[0], d)
                _, limit_down = calc_limit_prices(prev_bar[1], ca_span)
                if float(bar['close']) <= limit_down + 1e-6:
                    delay_reasons.append(f'{d}:LIMIT_DOWN_CLOSE')
                    actual_exit_idx += 1
                    continue
            break
    else:
        missing_during_hold = [d for d in calendar[entry_idx:eff_len] if d not in raw_bars]

    # 持有期间公司行动独立入账（严格 entry_date < ex_date <= min(actual_exit, cutoff)）
    cur_shares = float(shares)
    cash_dividends = 0.0
    ca_applied = []
    end_idx_for_ca = min(actual_exit_idx, eff_len - 1)
    for idx_d in range(entry_idx + 1, end_idx_for_ca + 1):
        d = calendar[idx_d]
        for ca in corp_actions_by_date.get(d, []):
            c10 = float(ca.get('cash_per_10', 0.0) or 0.0)
            b10 = float(ca.get('bonus_per_10', 0.0) or 0.0)
            s10 = float(ca.get('split_per_10', 0.0) or 0.0)
            if c10 > 0:
                cash_dividends += cur_shares * (c10 / 10.0)
            if b10 > 0 or s10 > 0:
                cur_shares = cur_shares * (1.0 + (b10 + s10) / 10.0)
            ca_applied.append({'ex_date': d, 'cash_per_10': c10, 'bonus_per_10': b10, 'split_per_10': s10})

    # P2-3 修复：期末未平仓与账户回放共用除权参考价链，确保单笔账本与账户账本估值逐项一致
    if actual_exit_idx >= eff_len:
        last_known_price = raw_open
        last_known_date = entry_date
        for d in calendar[entry_idx:eff_len]:
            if d in raw_bars and float(raw_bars[d]['close']) > 0:
                last_known_price = float(raw_bars[d]['close'])
                last_known_date = d
        ca_after_quote = collect_ca_between(corp_actions_by_date, last_known_date, eff_end)
        adj_mtm_px, val_ok = apply_ca_chain_to_price(last_known_price, ca_after_quote)
        mtm_val = (cur_shares * adj_mtm_px + cash_dividends) if (val_ok and adj_mtm_px is not None) else None
        return {
            'status': 'OPEN_MTM_AT_END',
            'code': code, 'signal_date': signal_date, 'entry_date': entry_date,
            'scheduled_exit_date': calendar[scheduled_exit_idx] if scheduled_exit_idx < eff_len else None,
            'mtm_date': last_known_date,
            'valuation_reliable': val_ok,
            'year': int(entry_date[:4]),
            'horizon': horizon,
            'delay_reasons': delay_reasons,
            'missing_during_hold': missing_during_hold,
            'shares_entry': shares,
            'shares_current': round(cur_shares, 4),
            'raw_open_entry': round(raw_open, 4),
            'buy_fill_price': round(buy_fill_price, 6),
            'mtm_price': round(adj_mtm_px, 4) if (val_ok and adj_mtm_px is not None) else None,
            'market_value': round(cur_shares * adj_mtm_px, 2) if (val_ok and adj_mtm_px is not None) else None,
            'cash_dividends': round(cash_dividends, 4),
            'total_cost': round(total_cost, 4),
            'mtm_value': round(mtm_val, 4) if mtm_val is not None else None,
            'unrealized_pnl': round(mtm_val - total_cost, 4) if mtm_val is not None else None,
            'unrealized_return_pct': round(100.0 * (mtm_val / total_cost - 1.0), 4) if mtm_val is not None else None,
        }

    actual_exit_date = calendar[actual_exit_idx]
    actual_held_days = actual_exit_idx - entry_idx + 1
    raw_close_exit = float(raw_bars[actual_exit_date]['close'])
    sell_fill_price = raw_close_exit * (1.0 - slippage_bps / 10000.0)
    sell_notional = cur_shares * sell_fill_price
    sell_fee = calc_sell_cost(sell_notional, actual_exit_date)
    net_proceeds = sell_notional - sell_fee + cash_dividends
    net_pnl = net_proceeds - total_cost
    net_return_pct = 100.0 * (net_proceeds / total_cost - 1.0)

    hfq_ret_pct, mae_pct = None, None
    if entry_date in hfq_bars and actual_exit_date in hfq_bars:
        h_open = hfq_bars[entry_date]['open']
        h_close = hfq_bars[actual_exit_date]['close']
        if h_open > 0:
            hfq_ret_pct = round(100.0 * (h_close / h_open - 1.0), 4)
            lows = [hfq_bars[d]['low'] for d in calendar[entry_idx:actual_exit_idx + 1] if d in hfq_bars]
            if lows:
                mae_pct = round(100.0 * (min(lows) / h_open - 1.0), 4)

    b300_ret, b985_ret = None, None
    if entry_date in bench_300 and actual_exit_date in bench_300 and bench_300[entry_date]['open'] > 0:
        b300_ret = round(100.0 * (bench_300[actual_exit_date]['close'] / bench_300[entry_date]['open'] - 1.0), 4)
    if entry_date in bench_985 and actual_exit_date in bench_985 and bench_985[entry_date]['open'] > 0:
        b985_ret = round(100.0 * (bench_985[actual_exit_date]['close'] / bench_985[entry_date]['open'] - 1.0), 4)

    status = 'FILLED_DELAYED_EXIT' if delay_reasons else 'FILLED'
    return {
        'status': status, 'code': code, 'signal_date': signal_date, 'entry_date': entry_date,
        'scheduled_exit_date': calendar[scheduled_exit_idx], 'actual_exit_date': actual_exit_date,
        'year': int(entry_date[:4]), 'horizon': horizon,
        'actual_held_trading_days': actual_held_days, 'delayed_days': actual_held_days - horizon,
        'delay_reasons': delay_reasons, 'missing_during_hold': missing_during_hold,
        'shares_entry': shares, 'shares_exit': round(cur_shares, 4),
        'raw_open_entry': round(raw_open, 4), 'raw_close_exit': round(raw_close_exit, 4),
        'buy_fill_price': round(buy_fill_price, 6), 'sell_fill_price': round(sell_fill_price, 6),
        'buy_fee': round(buy_fee, 4), 'sell_fee': round(sell_fee, 4), 'total_fee': round(buy_fee + sell_fee, 4),
        'cash_dividends': round(cash_dividends, 4), 'corp_actions_count': len(ca_applied),
        'total_cost': round(total_cost, 4), 'net_proceeds': round(net_proceeds, 4),
        'net_pnl': round(net_pnl, 4), 'net_return_pct': round(net_return_pct, 4),
        'hfq_price_return_pct': hfq_ret_pct, 'max_adverse_price_pct': mae_pct,
        'bench_000300_pct': b300_ret, 'bench_000985_pct': b985_ret,
        'excess_000300_pp': round(net_return_pct - b300_ret, 4) if b300_ret is not None else None,
        'excess_000985_pp': round(net_return_pct - b985_ret, 4) if b985_ret is not None else None,
    }


__all__ = [
    'round_fen', 'calc_ex_reference_price', 'calc_limit_prices',
    'get_prev_raw_bar', 'get_prev_raw_close', 'calc_buy_cost', 'calc_sell_cost',
    'execute_single_signal', 'simulate_portfolio_account',
]
