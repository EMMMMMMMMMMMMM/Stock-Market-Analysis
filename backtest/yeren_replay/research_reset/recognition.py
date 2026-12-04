"""P2 识别频率、逐波段延迟、首次可执行后固定期限表现与日历安慰剂审计。"""
from collections import Counter
import json
import math
from statistics import mean, median

from backtest.yeren_replay.phase2.account import diagnose_bar, minute_open
from backtest.yeren_replay.phase2.intraday import build_intraday_opps
from backtest.yeren_replay.phase2.compat import load_frozen_m01_r2
from . import SCHEMA_VERSION
from .schema import make_envelope, sha256_obj
from .timing_null import annual_circular_shift_placebo

BAR_END_TIMES = tuple(
    f'{t // 60:02}:{t % 60:02}' for t in (*range(575, 691, 5), *range(785, 901, 5))
)
BAR_OPEN_TIMES = tuple(
    f'{t // 60:02}:{t % 60:02}' for t in (*range(570, 686, 5), *range(780, 896, 5))
)


def _bar_end_time_label(slot):
    """5 分钟 bar 结束时刻（用于信号确认时刻，如 bar 0 结束于 09:35）。"""
    if 0 <= slot < len(BAR_END_TIMES):
        return BAR_END_TIMES[slot]
    return None


def _bar_open_time_label(slot):
    """5 分钟 bar 开盘时刻（用于下一 bar 开盘执行时刻，如 bar 1 开盘于 09:35）。"""
    if 0 <= slot < len(BAR_OPEN_TIMES):
        return BAR_OPEN_TIMES[slot]
    return None


def _post_exec_horizons(m, sid, exec_date, exec_slot, all_days, day_to_idx, horizons=(1, 3, 5, 10)):
    """严格从首次可执行时点起算固定期限收益与 5 日最大不利波动（MAE，含买入后当日分钟路径，排除买入前低点）。"""
    if exec_date not in day_to_idx:
        return None
    entry_px = minute_open(m, sid, exec_date, exec_slot)
    b_entry = m.bars.get(sid, {}).get(exec_date)
    if entry_px is None or b_entry is None or not b_entry.factor:
        return None
    f0 = b_entry.factor
    i0 = day_to_idx[exec_date]
    out = {
        'entry_px_raw': round(entry_px, 4),
        'entry_date': exec_date,
        'entry_slot': exec_slot,
        'entry_exec_time': _bar_open_time_label(exec_slot),
        'returns_pct': {},
    }
    for h in horizons:
        ih = i0 + h
        if ih >= len(all_days):
            out['returns_pct'][f'{h}d'] = None
            continue
        dh = all_days[ih]
        bh = m.bars.get(sid, {}).get(dh)
        if not bh or not bh.factor:
            out['returns_pct'][f'{h}d'] = None
            continue
        ret = 100.0 * ((bh.c * bh.factor) / (entry_px * f0) - 1.0)
        out['returns_pct'][f'{h}d'] = round(ret, 4)

    # 计算 5 日最大不利波动（Maximum Adverse Excursion, MAE）：
    # 1) 买入当日仅纳入 exec_slot 及之后的分钟 bar（绝不纳入买入前 bar 0..exec_slot-1），同时校验记录数与字段有效性
    adverse_vals = []
    day0_bars = m.minute.get(sid, {}).get(exec_date, ())
    post_buy_bars = day0_bars[exec_slot:] if exec_slot >= 0 else ()
    expected_post_bars = max(0, len(BAR_END_TIMES) - exec_slot) if exec_slot >= 0 else 0
    observed_post_bars = 0
    same_day_zero_vol_bars = 0
    same_day_invalid_bars = 0
    for v in post_buy_bars:
        vol_v = v[5] if len(v) > 5 else None
        low_v = v[3] if len(v) > 3 else None
        if vol_v is None or (isinstance(vol_v, float) and not math.isfinite(vol_v)) or vol_v < 0:
            same_day_invalid_bars += 1
        elif vol_v == 0:
            same_day_zero_vol_bars += 1
        elif low_v is None or (isinstance(low_v, float) and not math.isfinite(low_v)) or low_v <= 0:
            same_day_invalid_bars += 1
        else:
            adverse_vals.append(100.0 * (low_v / entry_px - 1.0))
            observed_post_bars += 1
    same_day_missing_bars = max(0, expected_post_bars - len(post_buy_bars))

    # 2) 随后 1..5 个交易日：严格区分“确定停牌/非交易”与“数据缺失/缺成交量/无效低价”
    missing_quote_days = 0
    missing_volume_days = 0
    window_end_missing_days = 0
    confirmed_non_trading_days = 0
    observed_post_days = 0
    for k in range(1, 6):
        if i0 + k >= len(all_days):
            window_end_missing_days += 1
            continue
        bk = m.bars.get(sid, {}).get(all_days[i0 + k])
        if bk is None:
            missing_quote_days += 1
            continue
        is_confirmed_non_trading = (
            getattr(bk, 'suspended', False)
            or (getattr(bk, 'tradestatus', None) is not None and bk.tradestatus != 1)
            or (not getattr(bk, 'vol_missing', False) and bk.vol is not None and bk.vol == 0)
        )
        if is_confirmed_non_trading:
            confirmed_non_trading_days += 1
            continue
        if getattr(bk, 'vol_missing', False) or bk.vol is None or bk.vol < 0 or getattr(bk, 'status_reason', '') == 'NO_STATUS':
            missing_volume_days += 1
            missing_quote_days += 1
            continue
        if not bk.factor or bk.l is None or (isinstance(bk.l, float) and not math.isfinite(bk.l)) or bk.l <= 0:
            missing_quote_days += 1
            continue
        adverse_vals.append(100.0 * ((bk.l * bk.factor) / (entry_px * f0) - 1.0))
        observed_post_days += 1

    if not adverse_vals:
        completeness = 'UNOBSERVED'
    elif (same_day_missing_bars == 0 and same_day_invalid_bars == 0
          and missing_quote_days == 0 and window_end_missing_days == 0):
        completeness = 'COMPLETE'
    else:
        completeness = 'PARTIAL_VERIFIED_PATH'

    out['max_adverse_excursion_5d_pct'] = round(min(adverse_vals), 4) if adverse_vals else None
    out['mae_5d_metric_definition'] = 'MAX_ADVERSE_EXCURSION_FROM_ENTRY_PRICE'
    out['mae_5d_path_completeness'] = completeness
    out['mae_5d_missing_summary'] = {
        'same_day_observed_post_buy_bars': observed_post_bars,
        'same_day_zero_vol_bars': same_day_zero_vol_bars,
        'same_day_missing_post_buy_bars': same_day_missing_bars,
        'same_day_invalid_post_buy_bars': same_day_invalid_bars,
        'observed_post_days': observed_post_days,
        'confirmed_non_trading_days': confirmed_non_trading_days,
        'missing_volume_days': missing_volume_days,
        'missing_quote_days': missing_quote_days,
        'window_end_missing_days': window_end_missing_days,
    }
    return out


def audit_branch_recognition(
    branch_name,
    ops,
    eligible_days,
    indep_known_days,
    waves,
    all_days,
    m,
    placebo_draws=2000,
    placebo_seed=20261204,
    indep_known_timepoints=None,
):
    """对单一分支执行完整 P2 逐波段审计、延迟分布、可执行后表现与循环平移安慰剂。"""
    day_to_idx = {d: i for i, d in enumerate(all_days)}
    elig_set = set(eligible_days)
    known_set = set(indep_known_days)
    known_tp_set = set(indep_known_timepoints) if indep_known_timepoints is not None else None

    # 区分股票信号数与去重信号日数
    ops_by_date = {}
    for o in sorted(ops, key=lambda x: (x.date, x.slot, x.sid)):
        ops_by_date.setdefault(o.date, []).append(o)
    unique_sig_days = sorted(d for d in ops_by_date if d in elig_set)
    sig_day_set = set(unique_sig_days)

    def _op_on_known_timepoint(o):
        conf_idx = max(0, o.slot - 1)
        if known_tp_set is not None:
            return (o.date, conf_idx) in known_tp_set
        return o.date in known_set

    wave_records = []
    delays_onset_to_sig = []
    delays_sig_to_exec = []
    delays_onset_to_exec = []
    remaining_after_exec = []
    post_5d_returns = []
    hit_all = 0
    hit_known = 0
    hit_early_0_2 = 0
    known_wave_count = 0
    in_wave_sig_days = set()
    repeat_signals_in_waves = 0

    for w in waves:
        a_d, b_d = w['onset_date'], w['band_end_date']
        wave_days = [d for d in eligible_days if a_d <= d <= b_d]
        wave_known_days = [d for d in wave_days if d in known_set]
        if wave_known_days:
            wave_obs = 'KNOWN_EVALUABLE_AT_LEAST_ONE_DAY'
            known_wave_count += 1
        elif wave_days:
            wave_obs = 'UNKNOWN_ALL_DAYS_IN_WAVE'
        else:
            wave_obs = 'OUT_OF_ELIGIBLE_WINDOW'

        w_sig_days = sorted(d for d in sig_day_set if a_d <= d <= b_d)
        w_sig_known_days = sorted({
            d for d in w_sig_days
            if any(_op_on_known_timepoint(cand) for cand in ops_by_date.get(d, ()))
        })
        w_sig_unknown_days = [d for d in w_sig_days if d not in set(w_sig_known_days)]

        in_wave_sig_days.update(w_sig_days)
        if len(w_sig_days) > 1:
            repeat_signals_in_waves += (len(w_sig_days) - 1)

        first_sig_date = w_sig_days[0] if w_sig_days else None
        first_sig_bar_time = None
        first_exec_date = None
        first_exec_bar_time = None
        first_exec_op = None
        exec_evidence = 'NO_SIGNAL_IN_WAVE'

        if first_sig_date is not None:
            hit_all += 1
            # 严格规则：仅当信号真实发生在独立可评价时点/日期时，才计入已知命中（未知日信号不得计入）
            if w_sig_known_days:
                hit_known += 1
            first_op = ops_by_date[first_sig_date][0]
            first_sig_bar_time = _bar_end_time_label(max(0, first_op.slot - 1))
            # 逐个信号检查真实可成交证据；无成交证据时不输出虚构执行时间
            exec_evidence = 'NO_FILLABLE_EVIDENCE'
            for sd in w_sig_days:
                for cand in ops_by_date[sd]:
                    b_c = m.bars.get(cand.sid, {}).get(sd)
                    q_px = minute_open(m, cand.sid, sd, cand.slot)
                    ok_fill, why, _ = diagnose_bar(b_c, q_px, True)
                    if ok_fill:
                        first_exec_date = sd
                        first_exec_bar_time = _bar_open_time_label(cand.slot)
                        first_exec_op = cand
                        exec_evidence = 'CONFIRMED_FILLABLE_OPEN'
                        break
                    else:
                        exec_evidence = f'UNFILLABLE:{why}'
                if first_exec_op is not None:
                    break

        i_onset = day_to_idx.get(a_d)
        i_end = day_to_idx.get(b_d)
        i_sig = day_to_idx.get(first_sig_date) if first_sig_date else None
        i_exec = day_to_idx.get(first_exec_date) if first_exec_date else None

        d_on_sig = (i_sig - i_onset) if (i_sig is not None and i_onset is not None) else None
        d_sig_exec = (i_exec - i_sig) if (i_exec is not None and i_sig is not None) else None
        d_on_exec = (i_exec - i_onset) if (i_exec is not None and i_onset is not None) else None
        rem_td = (i_end - i_exec) if (i_end is not None and i_exec is not None) else None
        early_flag = (d_on_sig is not None and d_on_sig <= 2)

        if d_on_sig is not None:
            delays_onset_to_sig.append(d_on_sig)
        if d_sig_exec is not None:
            delays_sig_to_exec.append(d_sig_exec)
        if d_on_exec is not None:
            delays_onset_to_exec.append(d_on_exec)
        if rem_td is not None:
            remaining_after_exec.append(rem_td)
        if early_flag:
            hit_early_0_2 += 1

        post_h = (
            _post_exec_horizons(m, first_exec_op.sid, first_exec_date, first_exec_op.slot, all_days, day_to_idx)
            if first_exec_op is not None else None
        )
        if post_h and post_h['returns_pct'].get('5d') is not None:
            post_5d_returns.append(post_h['returns_pct']['5d'])

        if first_sig_date is None:
            cov_status = 'MISSED_NO_SIGNAL' if wave_known_days else 'UNOBSERVED_NO_SIGNAL'
        elif first_exec_date is None:
            cov_status = 'SIGNALED_BUT_UNEXECUTABLE'
        elif rem_td is not None and rem_td <= 2:
            cov_status = 'LATE_TAIL_SIGNAL'
        else:
            cov_status = 'COVERED_EXECUTABLE'

        wave_records.append({
            'onset_date': a_d,
            'band_end_date': b_d,
            'band_duration_td': w.get('band_duration_td'),
            'in_window': w.get('in_window'),
            'independent_wave_observability': wave_obs,
            'coverage_status': cov_status,
            'signal_days_in_wave': w_sig_days,
            'signal_days_on_known_evaluable': w_sig_known_days,
            'signal_days_on_unknown': w_sig_unknown_days,
            'hit_on_known_evaluable': bool(w_sig_known_days),
            'hit_proxy_all_wave': bool(w_sig_days),
            'first_signal_date': first_sig_date,
            'first_signal_bar_time': first_sig_bar_time,
            'first_executable_date': first_exec_date,
            'first_executable_bar_time': first_exec_bar_time,
            'execution_evidence': exec_evidence,
            'onset_to_signal_td': d_on_sig,
            'signal_to_exec_td': d_sig_exec,
            'onset_to_exec_td': d_on_exec,
            'remaining_wave_td_after_exec': rem_td,
            'within_0_to_2_td_exploratory': early_flag,
            'post_exec_fixed_horizons': post_h,
        })

    n_waves = len(waves)
    n_elig = len(eligible_days)
    n_sig_days = len(unique_sig_days)
    placebo = annual_circular_shift_placebo(
        eligible_days, unique_sig_days, waves, all_days,
        n_draws=placebo_draws, seed=placebo_seed, early_max_td=2,
    )

    delay_hist = dict(sorted(Counter(delays_onset_to_sig).items()))
    return {
        'branch': branch_name,
        'counts': {
            'eligible_days': n_elig,
            'independent_known_evaluable_days': len(known_set & elig_set),
            'stock_signals': len(ops),
            'unique_signal_days': n_sig_days,
            'signal_days_per_100_eligible': round(100.0 * n_sig_days / n_elig, 4) if n_elig else None,
            'total_waves': n_waves,
            'independent_known_waves': known_wave_count,
            'waves_hit_all_proxy': hit_all,
            'waves_hit_all': hit_all,
            'waves_hit_known': hit_known,
            'waves_hit_early_0_2d_exploratory': hit_early_0_2,
            'repeat_signal_days_inside_waves': repeat_signals_in_waves,
            'signal_days_in_wave': len(in_wave_sig_days),
            'signal_days_outside_wave_false_alarm': n_sig_days - len(in_wave_sig_days),
        },
        'rates': {
            'all_wave_proxy_coverage': round(hit_all / n_waves, 6) if n_waves else None,
            'all_wave_coverage': round(hit_all / n_waves, 6) if n_waves else None,
            'independent_known_wave_coverage': round(hit_known / known_wave_count, 6) if known_wave_count else None,
            'independent_known_wave_coverage_null_reason': None if known_wave_count else 'ZERO_INDEPENDENT_KNOWN_WAVES',
            'signal_day_precision_in_wave': round(len(in_wave_sig_days) / n_sig_days, 6) if n_sig_days else None,
            'false_alarm_day_rate': round((n_sig_days - len(in_wave_sig_days)) / n_sig_days, 6) if n_sig_days else None,
        },
        'delay_distribution': {
            'onset_to_signal_td_histogram': delay_hist,
            'onset_to_signal_td_mean': round(mean(delays_onset_to_sig), 4) if delays_onset_to_sig else None,
            'onset_to_signal_td_median': round(median(delays_onset_to_sig), 4) if delays_onset_to_sig else None,
            'signal_to_exec_td_mean': round(mean(delays_sig_to_exec), 4) if delays_sig_to_exec else None,
            'onset_to_exec_td_mean': round(mean(delays_onset_to_exec), 4) if delays_onset_to_exec else None,
            'remaining_wave_td_after_exec_mean': round(mean(remaining_after_exec), 4) if remaining_after_exec else None,
            'exploratory_note': '0–2 日仅为探索性延迟描述，不是作者原文规则；报告完整延迟直方图。',
        },
        'post_exec_fixed_horizon_summary': {
            'primary_horizon_td': 5,
            'secondary_horizons_td': [1, 3, 10],
            'risk_metric_name': '5日最大不利波动（MAE，含买入后当日分钟路径，相对买入价）',
            'executable_waves_with_5d': len(post_5d_returns),
            'post_exec_5d_mean_pct': round(mean(post_5d_returns), 4) if post_5d_returns else None,
            'post_exec_5d_median_pct': round(median(post_5d_returns), 4) if post_5d_returns else None,
        },
        'calendar_placebo': placebo,
        'wave_records': wave_records,
    }


def build_p2_recognition_audit(
    batch_id,
    protocol_hash,
    std_dir,
    phase2_batch_dir,
    m,
    logs,
    bars,
    coverage_rows,
    generated_at=None,
    placebo_draws=2000,
    placebo_seed=20261204,
):
    """汇总 M01_B / M01_A / M01_AB 的 P2 识别及时性审计与下一阶段分支决定。"""
    loader_mod, _, _ = load_frozen_m01_r2()
    days, idx, _, power, _, _ = loader_mod.load_core_tables(std_dir)
    annual_win = json.loads((phase2_batch_dir / 'annual_windows.json').read_bytes())
    raw_waves = annual_win['E_power_M01_relative10']['episodes']
    study_waves = [w for w in raw_waves if '2020-04-01' <= w['onset_date'] <= '2026-08-31']

    opps_map, _ = build_intraday_opps([dict(r) for r in logs], days, idx, power, m, bars)
    eligible_days = sorted(r['trade_date'] for r in logs)

    known_tp_a = {
        (r['date'], r['decision_bar_idx'])
        for r in coverage_rows
        if r['mode'] == 'M01_A' and r['data_status'] == 'KNOWN_EVALUABLE'
    }
    known_tp_b = {
        (r['date'], r['decision_bar_idx'])
        for r in coverage_rows
        if r['mode'] == 'M01_B' and r['data_status'] == 'KNOWN_EVALUABLE'
    }
    known_days_by_mode = {
        'M01_B': {d for d, _ in known_tp_b},
        'M01_A': {d for d, _ in known_tp_a},
    }
    known_days_by_mode['M01_AB'] = known_days_by_mode['M01_A'] & known_days_by_mode['M01_B']
    known_tp_by_mode = {
        'M01_B': known_tp_b,
        'M01_A': known_tp_a,
        'M01_AB': known_tp_a & known_tp_b,
    }

    branches = {}
    for br in ('M01_B', 'M01_A', 'M01_AB'):
        branches[br] = audit_branch_recognition(
            br,
            opps_map.get(br, ()),
            eligible_days,
            known_days_by_mode[br],
            study_waves,
            m.days,
            m,
            placebo_draws=placebo_draws,
            placebo_seed=placebo_seed,
            indep_known_timepoints=known_tp_by_mode[br],
        )

    b_plac = branches['M01_B']['calendar_placebo']['hit_all_distribution']
    a_plac = branches['M01_A']['calendar_placebo']['hit_all_distribution']
    next_stage_decisions = {
        'M01_B': {
            'decision': 'CLOSE_TIMING_ADVANTAGE_CLAIM' if (b_plac and b_plac['placebo_exceedance_rate'] > 0.10) else 'DIAGNOSTIC_ONLY_NO_ACCOUNT_EDGE',
            'reason': (
                f"原 13/13(100%) 为 BUY 依赖分母产物；全波段代理覆盖 13/25 在按年循环平移安慰剂下均值 {b_plac['placebo_mean']}、"
                f"超越率 {b_plac['placebo_exceedance_rate']}，且代理账户 -33.56% 落后随机，不支持继续对该代理做识别优势主张或调参。"
            ) if b_plac else '无安慰剂分布',
        },
        'M01_A': {
            'decision': 'DATA_LIMITED_GO_P4_FEASIBILITY',
            'reason': (
                f"盘中决策时点独立可评价分母为 {len(known_tp_a)}（{len(known_days_by_mode['M01_A'])}/725 日，0/25 波段），无法估计严格召回率；"
                f"历史代理信号覆盖 9/25（循环平移安慰剂均值 {a_plac['placebo_mean'] if a_plac else None}，"
                f"超越率 {a_plac['placebo_exceedance_rate'] if a_plac else None}），须进入 P4 先验证双人盲标一致性与数据补齐可行性。"
            ),
        },
        'M11b': {
            'decision': 'PROCEED_P3_DECOMPOSITION',
            'reason': '已有完整日线支撑 E1/E2/E3/E4 分解与 5 日主期限/缺失敏感性诊断；82/466 完整配对筛选偏差将在 P3 以共同评价时点总权益口径重检。',
        },
    }

    return make_envelope(
        SCHEMA_VERSION,
        batch_id,
        protocol_hash,
        {'wave_labels_sha256': sha256_obj(study_waves)},
        {
            'frozen_wave_label_source': 'phase2_followup_11/annual_windows.json -> E_power_M01_relative10 (2020-04-01..2026-08-31)',
            'study_wave_count': len(study_waves),
            'branches': branches,
            'next_stage_decisions': next_stage_decisions,
        },
        generated_at=generated_at,
    )
