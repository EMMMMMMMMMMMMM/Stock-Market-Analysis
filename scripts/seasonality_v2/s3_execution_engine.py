"""S3 个股原始价撮合、公司行动入账与交易限制执行引擎（含 R1 截止日强隔离）。

严格遵守口径：
1. 信号日 t 收盘决策，次一实际交易日 t+1 原始开盘买入（买入日计第 1 日），第 H 个实际交易日原始收盘卖出；
2. 严禁跳过停牌/缺 bar 压缩持有期；缺 bar 不直接断言停牌，标明原因未知；
3. 原始价撮合现金流水，公司行动（分红/送股/转增）按除权除息日独立入账，不用后复权价充当现金账；
4. 截止日强隔离：传入 cutoff_date 时，严禁读取 > cutoff_date 的任何日历日、行情或公司行动；
5. 主板 10% 涨跌停代理检查：开盘涨停拒单，收盘跌停或退出日缺 bar 延迟退出，样本末未平仓保留估值。
"""

from __future__ import annotations

import bisect
import math

from seasonality_v2.s3_portfolio_replay import simulate_portfolio_account


def round_fen(val: float) -> float:
    """A股价格四舍五入至分（0.01 元）。"""
    return math.floor(val * 100.0 + 0.5 + 1e-12) / 100.0


def calc_ex_reference_price(prev_close: float, ca_list: list[dict]) -> float:
    """根据除权除息事件计算当日涨跌停参考前收盘价。"""
    ref = prev_close
    for ca in ca_list:
        cash = ca.get('cash_per_10', 0.0) / 10.0
        bonus = ca.get('bonus_per_10', 0.0) / 10.0
        split = ca.get('split_per_10', 0.0) / 10.0
        denom = 1.0 + bonus + split
        if denom > 0:
            ref = max(0.01, (ref - cash) / denom)
    return round_fen(ref)


def calc_limit_prices(prev_close: float, ca_list: list[dict], limit_pct: float = 0.10) -> tuple[float, float]:
    """计算主板近似涨停价与跌停价（基于前一日原始收盘与当日除权参考价）。"""
    ref = calc_ex_reference_price(prev_close, ca_list)
    return round_fen(ref * (1.0 + limit_pct)), round_fen(ref * (1.0 - limit_pct))


def get_prev_raw_close(raw_bars: dict, raw_dates: list[str], target_date: str):
    """获取 target_date 之前最近一个有原始行情的交易日收盘价。"""
    idx = bisect.bisect_left(raw_dates, target_date) - 1
    if idx < 0:
        return None
    return raw_bars[raw_dates[idx]]['close']


def calc_buy_cost(notional: float, comm_rate: float = 0.00025, min_comm: float = 5.0, transfer_rate: float = 0.00001) -> float:
    """计算买入交易费用（佣金最低 5 元 + 过户费）。"""
    comm = max(min_comm, notional * comm_rate)
    transfer = notional * transfer_rate
    return comm + transfer


def calc_sell_cost(notional: float, exit_date: str, comm_rate: float = 0.00025, min_comm: float = 5.0, transfer_rate: float = 0.00001) -> float:
    """计算卖出交易费用（佣金最低 5 元 + 过户费 + 历史分段印花税）。"""
    comm = max(min_comm, notional * comm_rate)
    transfer = notional * transfer_rate
    stamp_rate = 0.0005 if exit_date >= '2023-08-28' else 0.001
    stamp = notional * stamp_rate
    return comm + transfer + stamp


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
    """执行单笔事前信号的原始价撮合，严格遵守 cutoff_date 截止日隔离。"""
    if horizon not in (5, 10, 15):
        raise ValueError(f'不支持的持有期: {horizon}')

    # 截止日隔离：构造有效日历边界，绝不读取 > cutoff_date 的任何信息
    if cutoff_date is not None:
        eff_len = bisect.bisect_right(calendar, cutoff_date)
    else:
        eff_len = len(calendar)
    if eff_len <= 0:
        return {'status': 'RIGHT_CENSORED_ENTRY', 'code': code, 'signal_date': signal_date}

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
    entry_bar = raw_bars[entry_date]
    raw_open = entry_bar['open']
    if not (math.isfinite(raw_open) and raw_open > 0):
        return {'status': 'REJECT_INVALID_PRICE', 'code': code, 'signal_date': signal_date, 'entry_date': entry_date}

    # 入场日涨停限制检查（仅使用 < entry_date 的历史原始价）
    prev_close = get_prev_raw_close(raw_bars, raw_dates, entry_date)
    if prev_close is not None and prev_close > 0:
        limit_up, _ = calc_limit_prices(prev_close, corp_actions_by_date.get(entry_date, []))
        if raw_open >= limit_up - 1e-6:
            return {
                'status': 'REJECT_LIMIT_UP_OPEN',
                'code': code, 'signal_date': signal_date, 'entry_date': entry_date,
                'raw_open': raw_open, 'est_limit_up': limit_up, 'horizon': horizon,
            }

    # 整手撮合买入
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

    # 仅在 <= eff_len - 1（即 <= cutoff_date）内寻找可退出日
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
            p_close = get_prev_raw_close(raw_bars, raw_dates, d)
            if p_close is not None and p_close > 0:
                _, limit_down = calc_limit_prices(p_close, corp_actions_by_date.get(d, []))
                if bar['close'] <= limit_down + 1e-6:
                    delay_reasons.append(f'{d}:LIMIT_DOWN_CLOSE')
                    actual_exit_idx += 1
                    continue
            break
    else:
        missing_during_hold = [d for d in calendar[entry_idx:eff_len] if d not in raw_bars]

    # 持有期间公司行动独立入账（仅限 entry_date < ex_date <= min(actual_exit, cutoff)）
    cur_shares = float(shares)
    cash_dividends = 0.0
    ca_applied = []
    end_idx_for_ca = min(actual_exit_idx, eff_len - 1)
    for idx_d in range(entry_idx + 1, end_idx_for_ca + 1):
        d = calendar[idx_d]
        for ca in corp_actions_by_date.get(d, []):
            c10 = ca.get('cash_per_10', 0.0)
            b10 = ca.get('bonus_per_10', 0.0)
            s10 = ca.get('split_per_10', 0.0)
            if c10 > 0:
                cash_dividends += cur_shares * (c10 / 10.0)
            if b10 > 0 or s10 > 0:
                cur_shares = cur_shares * (1.0 + (b10 + s10) / 10.0)
            ca_applied.append({'ex_date': d, 'cash_per_10': c10, 'bonus_per_10': b10, 'split_per_10': s10})

    # 若计划或延迟退出超出截止日，则在截止日按最后可知原始收盘价估值，绝不使用截止日后数据
    if actual_exit_idx >= eff_len:
        last_known_price = raw_open
        last_known_date = entry_date
        for d in calendar[entry_idx:eff_len]:
            if d in raw_bars:
                last_known_price = raw_bars[d]['close']
                last_known_date = d
        mtm_val = cur_shares * last_known_price + cash_dividends
        return {
            'status': 'OPEN_MTM_AT_END',
            'code': code, 'signal_date': signal_date, 'entry_date': entry_date,
            'scheduled_exit_date': calendar[scheduled_exit_idx] if scheduled_exit_idx < eff_len else None,
            'mtm_date': last_known_date,
            'year': int(entry_date[:4]),
            'horizon': horizon,
            'delay_reasons': delay_reasons,
            'missing_during_hold': missing_during_hold,
            'shares_entry': shares,
            'shares_current': round(cur_shares, 4),
            'raw_open_entry': round(raw_open, 4),
            'buy_fill_price': round(buy_fill_price, 6),
            'mtm_price': round(last_known_price, 4),
            'cash_dividends': round(cash_dividends, 4),
            'total_cost': round(total_cost, 4),
            'mtm_value': round(mtm_val, 4),
            'unrealized_pnl': round(mtm_val - total_cost, 4),
            'unrealized_return_pct': round(100.0 * (mtm_val / total_cost - 1.0), 4),
        }

    actual_exit_date = calendar[actual_exit_idx]
    actual_held_days = actual_exit_idx - entry_idx + 1
    raw_close_exit = raw_bars[actual_exit_date]['close']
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
        'status': status,
        'code': code,
        'signal_date': signal_date,
        'entry_date': entry_date,
        'scheduled_exit_date': calendar[scheduled_exit_idx],
        'actual_exit_date': actual_exit_date,
        'year': int(entry_date[:4]),
        'horizon': horizon,
        'actual_held_trading_days': actual_held_days,
        'delayed_days': actual_held_days - horizon,
        'delay_reasons': delay_reasons,
        'missing_during_hold': missing_during_hold,
        'shares_entry': shares,
        'shares_exit': round(cur_shares, 4),
        'raw_open_entry': round(raw_open, 4),
        'raw_close_exit': round(raw_close_exit, 4),
        'buy_fill_price': round(buy_fill_price, 6),
        'sell_fill_price': round(sell_fill_price, 6),
        'buy_fee': round(buy_fee, 4),
        'sell_fee': round(sell_fee, 4),
        'total_fee': round(buy_fee + sell_fee, 4),
        'cash_dividends': round(cash_dividends, 4),
        'corp_actions_count': len(ca_applied),
        'total_cost': round(total_cost, 4),
        'net_proceeds': round(net_proceeds, 4),
        'net_pnl': round(net_pnl, 4),
        'net_return_pct': round(net_return_pct, 4),
        'hfq_price_return_pct': hfq_ret_pct,
        'max_adverse_price_pct': mae_pct,
        'bench_000300_pct': b300_ret,
        'bench_000985_pct': b985_ret,
        'excess_000300_pp': round(net_return_pct - b300_ret, 4) if b300_ret is not None else None,
        'excess_000985_pp': round(net_return_pct - b985_ret, 4) if b985_ret is not None else None,
    }


__all__ = [
    'round_fen', 'calc_ex_reference_price', 'calc_limit_prices',
    'get_prev_raw_close', 'calc_buy_cost', 'calc_sell_cost',
    'execute_single_signal', 'simulate_portfolio_account',
]
