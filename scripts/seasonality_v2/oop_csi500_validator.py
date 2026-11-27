"""seasonality-v2 独立扩池零样本重叠验证核心模块（中证 500 PIT 成分池，TR 总回报口径）。

核心保证：
1. 严格剔除原 22 只代表股（zero_overlap_verified=True），杜绝样本重叠；
2. 严格按中证 500 PIT 历史成分区间过滤每个观察窗的 anchor_signal_date（effectiveFrom < date <= effectiveTo）；
3. 冻结上一阶段显露的 3 条链条（电力-7月/前10日温和回踩、煤炭-9月/前10日走强、零售-国庆前5日）及 3 组反面对照，
   零参数寻优，统一输出观测等权/年度等权均值、双基准超额、同状态普通窗 1-to-1 配对差、年/股双簇 CI、前后段及 LOYO/LOSO。
"""

from __future__ import annotations

import bisect
import statistics

from seasonality_v2.s1_seasonality_map import _calc_window_return
from seasonality_v2.s2_window_matcher import build_matched_observation_windows
from seasonality_v2.diag_subwindow_analyzer import _safe_mean, _safe_median, _sensitivity_from_obs

OOP_INDUSTRY_RULES = {
    'power_summer': ('电力',),
    'coal_heating': ('煤炭开采', '焦炭'),
    'retail_holiday': ('一般零售', '专业连锁', '旅游及景区', '酒店餐饮'),
}

# 冻结的 3 条正向待验链条 + 3 条反面对照（零参数寻优）
FROZEN_CHAINS = (
    ('power_M07_h10_all', '电力-7月（10日全锚点）', 'power_summer', 'M07', 10, None),
    ('power_M07_h10_pre10d_mild_dip', '电力-7月（10日·买前10日温和回踩 -5%~0%）', 'power_summer', 'M07', 10, 'PRE10D_MILD_DIP'),
    ('power_M06_h10_control', '电力-6月（10日反面对照）', 'power_summer', 'M06', 10, None),
    ('coal_M09_h10_all', '煤炭-9月（10日全锚点）', 'coal_heating', 'M09', 10, None),
    ('coal_M09_h10_pre10d_up', '煤炭-9月（10日·买前10日走强 >0%）', 'coal_heating', 'M09', 10, 'PRE10D_UP'),
    ('coal_M10_h10_control', '煤炭-10月（10日反面对照）', 'coal_heating', 'M10', 10, None),
    ('retail_national_h5_all', '零售出行-国庆前（5日短窗锚点）', 'retail_holiday', '国庆', 5, None),
    ('retail_national_h10_all', '零售出行-国庆前（10日衰减对照）', 'retail_holiday', '国庆', 10, None),
    ('retail_spring_h10_control', '零售出行-春节前（10日反面对照）', 'retail_holiday', '春节', 10, None),
)


def is_pit_member_at(intervals: list[dict], date_str: str) -> bool:
    """中证 500 PIT 边界日硬约束：调整日收市后生效，调入端严格小于确认日，调出端含当日。"""
    for iv in intervals:
        eff_from = iv.get('effectiveFrom') or ''
        eff_to = iv.get('effectiveTo')
        if eff_from < date_str and (eff_to is None or eff_to >= date_str):
            return True
    return False


def select_zero_overlap_oop_codes(industry_rows: list[dict], orig_22_codes: set[str]) -> dict[str, list[str]]:
    """按冻结行业规则筛选零重叠独立股票池并强制断言与原 22 股交集为空。"""
    out = {d: [] for d in OOP_INDUSTRY_RULES}
    for row in industry_rows:
        code = str(row.get('code', '')).strip()
        ind = str(row.get('industry') or '').strip()
        if not code or code in orig_22_codes:
            continue
        for direction, allowed in OOP_INDUSTRY_RULES.items():
            if ind in allowed:
                out[direction].append(code)
    for d in out:
        out[d] = sorted(set(out[d]))
        if set(out[d]) & orig_22_codes:
            raise ValueError(f'独立扩池 {d} 出现与原 22 股重叠代码')
    return out


def _match_pre10d_filter(
    bars: dict[str, dict],
    calendar: list[str],
    cal_index: dict[str, int],
    signal_date: str,
    filter_kind: str | None,
) -> bool:
    """严格事前已知：按 signal_date 当日收盘相对前 10 个交易日收盘涨跌幅筛选（零前视）。"""
    if filter_kind is None:
        return True
    if signal_date not in cal_index:
        return False
    s_idx = cal_index[signal_date]
    if s_idx < 10:
        return False
    d_prev10 = calendar[s_idx - 10]
    if signal_date not in bars or d_prev10 not in bars:
        return False
    c0, c10 = bars[signal_date]['close'], bars[d_prev10]['close']
    if c10 <= 0 or c0 <= 0:
        return False
    pre10_pct = 100.0 * (c0 / c10 - 1.0)
    if filter_kind == 'PRE10D_MILD_DIP':
        return -5.0 < pre10_pct <= 0.0
    if filter_kind == 'PRE10D_UP':
        return pre10_pct > 0.0
    raise ValueError(f'未知事前状态过滤: {filter_kind}')


def _classify_oop_verdict(obs_mean: float | None, spread_mean: float | None, sens_ord: dict) -> tuple[str, str]:
    """根据独立扩池实测配对超额与稳健性输出客观复现结论。"""
    if obs_mean is None or spread_mean is None:
        return 'INSUFFICIENT_DATA', '独立扩池有效配对样本不足'
    if obs_mean <= 0 or spread_mean <= 0:
        return 'NOT_REPLICATED_IN_OOP', '在零重叠独立池未复现（绝对收益或相对同状态普通窗超额 <= 0）'
    ci_pos = bool(sens_ord['year_cluster_ci95'].get('ci95_positive'))
    both_pos = bool(sens_ord.get('both_halves_positive'))
    loyo_pos = bool(sens_ord.get('loyo_all_positive'))
    loso_pos = bool(sens_ord.get('loso_all_positive'))
    if ci_pos and both_pos and loyo_pos and loso_pos:
        return 'REPLICATED_STRONG', '在零重叠独立池强复现（配对超额前后段、LOYO、LOSO 与年份簇 95% CI 全正）'
    if both_pos and loyo_pos:
        return 'REPLICATED_MODERATE_CI_CROSSES_ZERO', '在零重叠独立池部分复现（配对超额前后段与留一年均为正，但年份簇 95% CI 仍跨零）'
    return 'REPLICATED_WEAK_OR_PERIOD_UNSTABLE', '在零重叠独立池均值虽正，但配对超额前后段或留一不稳健，未证实跨时段稳定规律'


def evaluate_oop_chains(
    oop_codes_by_dir: dict[str, list[str]],
    orig_22_codes: set[str],
    membership_by_code: dict[str, list[dict]],
    tr_prices: dict[str, dict[str, dict]],
    tr_seqs: dict[str, list[dict]],
    calendar: list[str],
    bench_300: dict[str, dict],
    bench_985: dict[str, dict],
    holiday_rows: list[dict],
) -> dict:
    """在零重叠中证 500 PIT 股票池上执行全部冻结链条的一次性验证。"""
    cal_index = {d: i for i, d in enumerate(calendar)}

    # 强制再验零重叠
    all_oop = {c for codes in oop_codes_by_dir.values() for c in codes}
    if all_oop & orig_22_codes:
        raise ValueError(f'检测到与原 22 股重叠: {sorted(all_oop & orig_22_codes)}')

    win_cache = {
        d: build_matched_observation_windows(
            d, codes, calendar, cal_index, tr_seqs, holiday_rows, 2010, 2025, bench_300=bench_300
        )
        for d, codes in oop_codes_by_dir.items()
    }

    chain_results = []
    for chain_id, zh_name, direction, sub_label, horizon, pre_filter in FROZEN_CHAINS:
        wset = win_cache[direction]
        sub_all = [w for w in wset['all_eligible_seasonal_windows'] if w['label'] == sub_label]
        sub_paired_sw = [w for w in wset['seasonal_windows'] if w['label'] == sub_label]
        paired_ow_by_id = {w['pair_id']: w for w in wset['ordinary_windows'] if w.get('pair_id')}

        # 1. PIT 过滤 + 事前状态过滤后的绝对价格观测
        obs_rows = []
        pit_excluded_cnt = 0
        for w in sub_all:
            c, sd = w['code'], w['anchor_signal_date']
            if not is_pit_member_at(membership_by_code.get(c, []), sd):
                pit_excluded_cnt += 1
                continue
            bars = tr_prices.get(c, {})
            if not _match_pre10d_filter(bars, calendar, cal_index, sd, pre_filter):
                continue
            if sd not in cal_index:
                continue
            entry_idx = cal_index[sd] + 1
            r = _calc_window_return(bars, calendar, entry_idx, horizon)
            if r is None:
                continue
            b3 = _calc_window_return(bench_300, calendar, entry_idx, horizon)
            b9 = _calc_window_return(bench_985, calendar, entry_idx, horizon)
            obs_rows.append({
                'window_id': w['window_id'], 'code': c, 'year': int(w['year']),
                'ret_pct': r,
                'ex300_pp': (r - b3) if b3 is not None else None,
                'ex985_pp': (r - b9) if b9 is not None else None,
            })

        # 2. PIT 过滤 + 事前状态过滤后的同状态普通窗 1-to-1 配对对照
        paired_rows = []
        for sw in sub_paired_sw:
            c, sd = sw['code'], sw['anchor_signal_date']
            if not is_pit_member_at(membership_by_code.get(c, []), sd):
                continue
            bars = tr_prices.get(c, {})
            if not _match_pre10d_filter(bars, calendar, cal_index, sd, pre_filter):
                continue
            ow = paired_ow_by_id.get(sw.get('pair_id'))
            if not ow or sd not in cal_index or ow['anchor_signal_date'] not in cal_index:
                continue
            rs = _calc_window_return(bars, calendar, cal_index[sd] + 1, horizon)
            ro = _calc_window_return(bars, calendar, cal_index[ow['anchor_signal_date']] + 1, horizon)
            if rs is None or ro is None:
                continue
            paired_rows.append({
                'pair_id': sw['pair_id'], 'code': c, 'year': int(sw['year']),
                'seasonal_pct': rs, 'ordinary_pct': ro, 'spread_pp': rs - ro,
            })

        yr_groups: dict[int, list[float]] = {}
        for r in obs_rows:
            yr_groups.setdefault(r['year'], []).append(r['ret_pct'])
        yr_means = [statistics.mean(yr_groups[y]) for y in sorted(yr_groups.keys())]
        pos_years = sorted(y for y, vs in yr_groups.items() if statistics.mean(vs) > 0)
        neg_years = sorted(y for y, vs in yr_groups.items() if statistics.mean(vs) <= 0)

        rets = [r['ret_pct'] for r in obs_rows]
        ex300 = [r['ex300_pp'] for r in obs_rows if r['ex300_pp'] is not None]
        ex985 = [r['ex985_pp'] for r in obs_rows if r['ex985_pp'] is not None]
        spreads = [r['spread_pp'] for r in paired_rows]

        sens_abs = _sensitivity_from_obs(obs_rows, 'ret_pct', seed_base=20261600 + horizon)
        sens_ord = _sensitivity_from_obs(paired_rows, 'spread_pp', seed_base=20261700 + horizon)
        obs_mean = _safe_mean(rets)
        spread_mean = _safe_mean(spreads)
        verdict_code, verdict_zh = _classify_oop_verdict(obs_mean, spread_mean, sens_ord)

        chain_results.append({
            'chain_id': chain_id,
            'zh_name': zh_name,
            'direction': direction,
            'subwindow_label': sub_label,
            'horizon': horizon,
            'pre_state_filter': pre_filter or 'NONE_ALL_ANCHOR',
            'zero_overlap_verified': True,
            'pit_excluded_non_member_windows': pit_excluded_cnt,
            'obs_count': len(obs_rows),
            'unique_stock_count': len({r['code'] for r in obs_rows}),
            'year_count': len(yr_groups),
            'positive_years': pos_years,
            'negative_years': neg_years,
            'win_rate_years_pct': round(100.0 * len(pos_years) / len(yr_groups), 2) if yr_groups else None,
            'win_rate_obs_pct': round(100.0 * sum(1 for v in rets if v > 0) / len(rets), 2) if rets else None,
            'observation_equal_weight_mean_pct': obs_mean,
            'yearly_equal_weight_mean_pct': _safe_mean(yr_means),
            'median_return_pct': _safe_median(rets),
            'excess_000300_mean_pp': _safe_mean(ex300),
            'excess_000985_mean_pp': _safe_mean(ex985),
            'paired_same_state_count': len(paired_rows),
            'paired_seasonal_mean_pct': _safe_mean([r['seasonal_pct'] for r in paired_rows]),
            'paired_ordinary_mean_pct': _safe_mean([r['ordinary_pct'] for r in paired_rows]),
            'paired_spread_vs_ordinary_pp': spread_mean,
            'sensitivity_absolute': sens_abs,
            'sensitivity_paired_vs_ordinary': sens_ord,
            'oop_verdict': verdict_code,
            'oop_verdict_zh': verdict_zh,
        })

    return {
        'protocol_version': 'seasonality_v2_oop_csi500_20261125',
        'zero_overlap_with_orig22': True,
        'orig_22_excluded_count': len(orig_22_codes),
        'oop_pool_counts': {d: len(codes) for d, codes in oop_codes_by_dir.items()},
        'oop_pool_codes': oop_codes_by_dir,
        'scope_caveats': [
            '中证 500 成分区间为 Point-in-Time（有效隔离调入边界日），但 industry_map.json 为东财 f127 当前行业快照且不含历史 ST 状态。',
            '本验证为 TR 总回报价格层独立扩池验真，不代替原始价扣费账户与 ST 确权。',
        ],
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
        'chains': chain_results,
    }
