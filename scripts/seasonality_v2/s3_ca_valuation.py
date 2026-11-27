"""S3 共享除权除息参考价与缺报价期间公司行动累计模块（P2-3 / P2-4 单一事实源）。

由 s3_execution_engine.py 与 s3_portfolio_replay.py 共同调用，确保：
1. 涨跌停价计算累计“最近有报价日（不含）至判断日（含）”期间全部公司行动，避免停牌/缺报价期间送转导致复牌日误判跌停；
2. 单笔账本（OPEN_MTM_AT_END）与账户账本（每日/期末估值）采用完全一致的除权调整公式与可靠性判定。
"""

from __future__ import annotations

import math


def round_fen(val: float) -> float:
    """A股价格四舍五入至分（0.01 元）。"""
    return math.floor(val * 100.0 + 0.5 + 1e-12) / 100.0


def collect_ca_between(
    corp_actions_by_date: dict[str, list[dict]],
    after_date: str,
    up_to_date: str,
) -> list[dict]:
    """按日期升序收集 after_date < ex_date <= up_to_date 期间的全部公司行动。"""
    if not corp_actions_by_date or not after_date or not up_to_date or after_date >= up_to_date:
        return []
    events = []
    for ex_d in sorted(corp_actions_by_date.keys()):
        if after_date < ex_d <= up_to_date:
            events.extend(corp_actions_by_date[ex_d])
    return events


def apply_ca_chain_to_price(base_price: float, ca_events: list[dict]) -> tuple[float | None, bool]:
    """依次对基准价应用公司行动链，返回 (除权参考价, 是否可靠估值)。

    若基准价非正、送转分母非正、或扣息后参考价 <= 0，返回 (None, False) 标不可靠。
    """
    if not (math.isfinite(base_price) and base_price > 0):
        return None, False
    px = float(base_price)
    for ca in ca_events:
        c_per_share = float(ca.get('cash_per_10', 0.0) or 0.0) / 10.0
        b_per_share = float(ca.get('bonus_per_10', 0.0) or 0.0) / 10.0
        s_per_share = float(ca.get('split_per_10', 0.0) or 0.0) / 10.0
        ratio = 1.0 + b_per_share + s_per_share
        if ratio <= 0:
            return None, False
        px = (px - c_per_share) / ratio
        if not (math.isfinite(px) and px > 0):
            return None, False
    return px, True


def calc_ex_reference_price(prev_close: float, ca_events: list[dict]) -> float:
    """计算涨跌停判定使用的除权除息参考价（四舍五入至分）。"""
    px, ok = apply_ca_chain_to_price(prev_close, ca_events)
    if not ok or px is None:
        return 0.01
    return round_fen(max(0.01, px))


def calc_limit_prices(prev_close: float, ca_events: list[dict], limit_pct: float = 0.10) -> tuple[float, float]:
    """计算主板近似涨停价与跌停价（支持累计多日公司行动）。"""
    ref = calc_ex_reference_price(prev_close, ca_events)
    return round_fen(ref * (1.0 + limit_pct)), round_fen(ref * (1.0 - limit_pct))
