"""固定季节观察期路径与可参与空间诊断辅助模块（纯事后诊断标签，严禁作交易信号）。

核心保证：
1. 实际观察期严格按完整市场交易日历定义（月窗为该自然月全部交易日；节日窗为节前最后交易日回溯 20 个实际交易日），
   绝不包含观察期前一日，也不遗漏观察期最后一个交易日；
2. 观察期内若存在缺报价日期，显式标记 path_complete=False 与缺失日期列表，绝不默默跳过；
3. 严格区分“信号收盘后价格空间（含次日跳空）”与“次日实际开盘后可参与空间（剔除入场前跳空）”；
4. 保存目标波段起止日期（rally_start_date, rally_end_date）；“捕获目标波段”要求交易净盈利、
   持仓区间与波段区间存在实质重叠（entry_date < rally_end_date 且 exit_date > rally_start_date）且重叠段价格上涨。
"""

from __future__ import annotations

import bisect


def get_actual_obs_trading_dates(
    direction: str,
    year: int,
    label: str,
    calendar: list[str],
    cal_index: dict[str, int],
    holiday_ltd_map: dict[tuple[int, str], str],
) -> list[str]:
    """按完整市场日历返回该窗口的实际观察期交易日列表（不含观察期前一日，含实际末日）。"""
    if direction in ('power_summer', 'coal_heating'):
        month = int(label[1:])
        prefix = f'{year}-{month:02d}'
        idx = bisect.bisect_left(calendar, f'{prefix}-01')
        out = []
        while idx < len(calendar) and calendar[idx].startswith(prefix):
            out.append(calendar[idx])
            idx += 1
        return out
    ltd = holiday_ltd_map.get((int(year), label))
    if not ltd or ltd not in cal_index:
        return []
    ltd_idx = cal_index[ltd]
    return [calendar[i] for i in range(max(0, ltd_idx - 19), ltd_idx + 1)]


def compute_obs_window_path(
    bars: dict[str, dict],
    obs_trading_dates: list[str],
    rally_threshold_pct: float = 5.0,
) -> dict:
    """计算完整观察期内的实际路径、缺报价完整性及最大低到高波段起止日期。"""
    missing_dates = [
        d for d in obs_trading_dates
        if d not in bars or bars[d].get('close', 0.0) <= 0 or bars[d].get('open', 0.0) <= 0
    ]
    pts = [
        (d, float(bars[d]['open']), float(bars[d]['close']))
        for d in obs_trading_dates
        if d in bars and bars[d].get('close', 0.0) > 0 and bars[d].get('open', 0.0) > 0
    ]
    path_complete = (len(obs_trading_dates) > 0 and len(missing_dates) == 0)

    if not pts:
        return {
            'obs_start_date': obs_trading_dates[0] if obs_trading_dates else None,
            'obs_end_date': obs_trading_dates[-1] if obs_trading_dates else None,
            'obs_calendar_days': len(obs_trading_dates),
            'quoted_days': 0,
            'missing_quote_count': len(missing_dates),
            'missing_quote_dates': missing_dates,
            'path_complete': False,
            'obs_open_to_close_pct': None,
            'obs_low_to_high_rally_pct': None,
            'rally_start_date': None,
            'rally_end_date': None,
            'has_rally_ge5pct': False,
            'pts': [],
        }

    first_open = pts[0][1]
    last_close = pts[-1][2]
    open_to_close_pct = 100.0 * (last_close / first_open - 1.0) if first_open > 0 else None

    # 严格在观察期实际交易日内计算低到高波段（不把观察期前一日收盘混入 min_so_far）
    min_px, min_date = pts[0][2], pts[0][0]
    best_rally = 0.0
    best_start, best_end = None, None
    # 同时检查首日盘中（首日开盘 -> 首日收盘）是否本身在观察期内拉升
    if first_open > 0:
        day1_intra = 100.0 * (pts[0][2] / first_open - 1.0)
        if day1_intra > best_rally:
            best_rally = day1_intra
            best_start, best_end = pts[0][0], pts[0][0]
        if first_open < min_px:
            min_px, min_date = first_open, pts[0][0]

    for d, op, cl in pts[1:]:
        if min_px > 0:
            rally = 100.0 * (cl / min_px - 1.0)
            if rally > best_rally:
                best_rally = rally
                best_start, best_end = min_date, d
        if cl < min_px:
            min_px, min_date = cl, d

    return {
        'obs_start_date': obs_trading_dates[0],
        'obs_end_date': obs_trading_dates[-1],
        'obs_calendar_days': len(obs_trading_dates),
        'quoted_days': len(pts),
        'missing_quote_count': len(missing_dates),
        'missing_quote_dates': missing_dates,
        'path_complete': path_complete,
        'obs_open_to_close_pct': round(open_to_close_pct, 4) if open_to_close_pct is not None else None,
        'obs_low_to_high_rally_pct': round(best_rally, 4),
        'rally_start_date': best_start,
        'rally_end_date': best_end,
        'has_rally_ge5pct': best_rally >= rally_threshold_pct,
        'pts': pts,
    }


def compute_trade_space_metrics(
    bars: dict[str, dict],
    anchor_signal_date: str,
    signal_date: str,
    entry_date: str,
    w_path: dict,
) -> dict:
    """区分计算：信号前已涨幅、信号收盘后价格空间（含跳空）、次日实际开盘后可参与空间。"""
    pts = w_path['pts']
    p_anc = bars.get(anchor_signal_date, {}).get('close', 0.0)
    p_sig = bars.get(signal_date, {}).get('close', 0.0)
    p_entry_open = bars.get(entry_date, {}).get('open', 0.0)

    pre_runup = round(100.0 * (p_sig / p_anc - 1.0), 4) if (p_anc > 0 and p_sig > 0) else None

    after_sig_closes = [cl for d, _, cl in pts if d > signal_date]
    post_sig_close_space = (
        round(max(0.0, 100.0 * (max(after_sig_closes) / p_sig - 1.0)), 4)
        if (p_sig > 0 and after_sig_closes) else (0.0 if p_sig > 0 else None)
    )

    from_entry_closes = [cl for d, _, cl in pts if d >= entry_date]
    post_entry_open_space = (
        round(max(0.0, 100.0 * (max(from_entry_closes) / p_entry_open - 1.0)), 4)
        if (p_entry_open > 0 and from_entry_closes) else None
    )

    return {
        'pre_signal_runup_pct': pre_runup,
        'post_signal_close_remaining_upside_pct': post_sig_close_space,
        'post_entry_open_participable_upside_pct': post_entry_open_space,
    }


def did_trade_capture_target_rally(trade: dict, w_path: dict, bars: dict[str, dict]) -> bool:
    """严格判定交易是否实质捕获目标波段：净盈利 + 持仓与波段区间实质重叠 + 重叠段价格上涨。"""
    if not w_path.get('has_rally_ge5pct'):
        return False
    r_start = w_path.get('rally_start_date')
    r_end = w_path.get('rally_end_date')
    if not r_start or not r_end:
        return False
    if trade.get('net_return_pct', 0.0) <= 0:
        return False

    t_entry = trade.get('entry_date')
    t_exit = trade.get('actual_exit_date') or trade.get('exit_date')
    if not t_entry or not t_exit:
        return False

    # 单日盘中波段（r_start == r_end）需当日开盘已持有且收盘未离场；多日波段需 entry < r_end 且 exit > r_start
    if r_start == r_end:
        if not (t_entry <= r_start <= t_exit):
            return False
        start_px = bars.get(r_start, {}).get('open', 0.0)
        end_px = bars.get(r_end, {}).get('close', 0.0)
        return start_px > 0 and end_px > start_px

    if not (t_entry < r_end and t_exit > r_start):
        return False

    ov_start = max(t_entry, r_start)
    ov_end = min(t_exit, r_end)
    start_px = bars.get(ov_start, {}).get('open' if ov_start == t_entry else 'close', 0.0)
    end_px = bars.get(ov_end, {}).get('close', 0.0)
    return start_px > 0 and end_px > start_px
