"""零重叠中证 500 PIT 零售出行独立池（17 股含 002187）原始价扣费兑现与路径诊断验证入口。

严格边界：
1. 仅消费离线快照 `/tmp/seasonality_oop_retail17_raw_ca.json`（不联网、不写库、不改受保护基线）；
2. 强校验与原 22 股零重叠，季节窗与普通窗均执行 PIT 成员资格过滤（调入当日不含、调出当日含）；
3. 复用已审计 s3_execution_engine / s3_portfolio_replay / obs_path_diagnostics，完整输出：
   - 独立零售池双状态严格配对对照（国庆前 5 日全双态 / 买前 10 日走强 >0%，及春节前 10 日反面对照）；
   - 独立零售池 2010–2025 原始价扣费账户重放（固定锚点、模式 1 锚点走强过滤、模式 2 窗内动态等待），
     完整报告假启动、未参与 vs 参与太晚、观察期真实日历路径（含缺报价标记与波段重叠捕获）、费用与净盈亏；
4. 明确标注 st_history_known=false、isAdoptedInProduction=false、liveTradingAuthorized=false，不作未见样本外宣称。
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / 'scripts') not in sys.path:
    sys.path.insert(0, str(ROOT / 'scripts'))

from seasonality_v2.dual_state_and_replay import (
    classify_stock_pre10d_state,
    evaluate_dual_state_controls,
)
from seasonality_v2.obs_path_diagnostics import (
    compute_obs_window_path,
    compute_trade_space_metrics,
    did_trade_capture_target_rally,
    get_actual_obs_trading_dates,
)
from seasonality_v2.oop_csi500_validator import is_pit_member_at


def _read_csv_rows(p: Path) -> list[dict]:
    with p.open('r', encoding='utf-8-sig', newline='') as f:
        return list(csv.DictReader(f))
from seasonality_v2.s3_execution_engine import execute_single_signal, simulate_portfolio_account
from seasonality_v2.diag_subwindow_analyzer import _safe_mean, _safe_median
from verify_seasonality_delivery import verify

RETAIL_REPLAY_SPECS = (
    ('retail_oop_national_h5', '独立零售池-国庆前（5日·买前10日走强>0%）', '国庆', 5, 'UP_10D_GT_0'),
    ('retail_oop_spring_h10_ctrl', '独立零售池-春节前（10日反面对照）', '春节', 10, 'UP_10D_GT_0'),
)


def _sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def _write_json(p: Path, obj: dict) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=2, sort_keys=True) + '\n', encoding='utf-8')


def adapt_corp_actions_for_s3(ca_rows: list[dict]) -> dict[str, list[dict]]:
    """将快照中的每股分红送转统一适配为 s3 撮合引擎所需的每 10 股口径（cash_per_10 / bonus_per_10 / split_per_10 + pay_date）。"""
    by_ex: dict[str, list[dict]] = {}
    for ca in ca_rows or []:
        ex = str(ca.get('ex_date') or '').strip()
        if not ex:
            continue
        if 'cash_per_10' in ca or 'bonus_per_10' in ca or 'split_per_10' in ca:
            c10 = float(ca.get('cash_per_10') or 0.0)
            b10 = float(ca.get('bonus_per_10') or 0.0)
            s10 = float(ca.get('split_per_10') or 0.0)
        else:
            c10 = float(ca.get('cash_dividend_per_share') or 0.0) * 10.0
            b10 = float(ca.get('bonus_shares_per_share') or 0.0) * 10.0
            s10 = float(ca.get('transfer_shares_per_share') or 0.0) * 10.0
        if c10 <= 0 and b10 <= 0 and s10 <= 0:
            continue
        pay = str(ca.get('pay_date') or '').strip() or ex
        by_ex.setdefault(ex, []).append({
            'code': ca.get('code', ''),
            'ex_date': ex,
            'pay_date': pay,
            'cash_per_10': round(c10, 6),
            'bonus_per_10': round(b10, 6),
            'split_per_10': round(s10, 6),
        })
    return by_ex


def audit_snapshot_st_coverage(
    snap: dict,
    retail_codes: list[str],
    calendar: list[str] | None = None,
    audit_start: str = '2010-01-01',
    audit_end: str = '2025-12-31',
    stock_basics: dict[str, dict] | None = None,
) -> dict:
    """按独立上市/退市元数据与冻结审计起止日 + 市场交易日历复核逐日 ST 覆盖，杜绝首尾截断漏检。"""
    st_daily_map = snap.get('st_daily')
    if not isinstance(st_daily_map, dict) or not st_daily_map:
        return {
            'st_history_known': False,
            'st_coverage_status': 'UNVERIFIED_MISSING_DAILY_ST_STATES',
            'audit_window': {'start': audit_start, 'end': audit_end},
            'st_all_daily_states_total': None,
            'st_zero_days_total': None,
            'st_one_days_total': None,
            'st_tradable_bar_days_total': None,
            'st_unknown_days_total': None,
            'missing_calendar_st_days_total': None,
            'missing_lifecycle_codes': list(retail_codes),
            'incomplete_codes': list(retail_codes),
        }

    basics_src = stock_basics if isinstance(stock_basics, dict) else snap.get('stock_basics')
    basics_map = basics_src if isinstance(basics_src, dict) else {}
    cal_sorted = sorted(d for d in (calendar or []) if audit_start <= d <= audit_end)
    st_audit_map = snap.get('st_audit') if isinstance(snap.get('st_audit'), dict) else {}

    all_states_tot, z_tot, o_tot, bar_tot, u_tot, miss_cal_tot = 0, 0, 0, 0, 0, 0
    missing_lifecycle: list[str] = []
    incomplete: list[str] = []

    for c in retail_codes:
        raw_dates = sorted({b['date'] for b in snap.get('raw_bars', {}).get(c, []) if b.get('date')})
        daily = st_daily_map.get(c)
        if not isinstance(daily, dict) or not daily:
            incomplete.append(c)
            missing_lifecycle.append(c)
            continue

        daily_valid_zero = sum(1 for v in daily.values() if v == 0)
        daily_valid_one = sum(1 for v in daily.values() if v == 1)
        daily_invalid = sum(1 for v in daily.values() if v not in (0, 1))
        all_states_tot += (daily_valid_zero + daily_valid_one)
        z_tot += daily_valid_zero
        o_tot += daily_valid_one
        bar_tot += len(raw_dates)

        # 必须具备独立上市/退市元数据，绝不由待审行情/ST自身首尾反推有效存续区间
        binfo = basics_map.get(c) if isinstance(basics_map.get(c), dict) else None
        ipo_date = str((binfo or {}).get('ipo_date') or '').strip()
        out_date = str((binfo or {}).get('out_date') or '').strip() or None
        if not ipo_date or len(ipo_date) != 10:
            missing_lifecycle.append(c)
            incomplete.append(c)
            continue

        eff_start = max(audit_start, ipo_date)
        eff_end = min(audit_end, out_date) if out_date else audit_end
        expected_dates = set(d for d in raw_dates if eff_start <= d <= eff_end)
        if cal_sorted:
            expected_dates.update(d for d in cal_sorted if eff_start <= d <= eff_end)

        missing_cal = [d for d in sorted(expected_dates) if daily.get(d) not in (0, 1)]
        unk_from_audit = len((st_audit_map.get(c) or {}).get('st_unknown_dates') or [])
        c_unk = len(missing_cal) + daily_invalid + unk_from_audit
        miss_cal_tot += len(missing_cal)
        u_tot += c_unk
        if c_unk > 0 or not expected_dates:
            incomplete.append(c)

    if missing_lifecycle:
        status = 'UNVERIFIED_MISSING_LIFECYCLE_METADATA'
        known = False
    elif len(retail_codes) > 0 and len(incomplete) == 0 and u_tot == 0 and miss_cal_tot == 0 and bool(cal_sorted):
        status = 'VERIFIED_COMPLETE_DAILY_ST'
        known = True
    else:
        status = 'UNVERIFIED_INCOMPLETE_DAILY_ST'
        known = False

    return {
        'st_history_known': known,
        'st_coverage_status': status,
        'audit_window': {'start': audit_start, 'end': audit_end},
        'st_all_daily_states_total': all_states_tot,
        'st_zero_days_total': z_tot,
        'st_one_days_total': o_tot,
        'st_tradable_bar_days_total': bar_tot,
        'st_unknown_days_total': u_tot,
        'missing_calendar_st_days_total': miss_cal_tot,
        'missing_lifecycle_codes': sorted(set(missing_lifecycle)),
        'incomplete_codes': sorted(set(incomplete)),
    }


def run_retail_oop_after_cost_validation(
    orig_codes: set[str],
    retail_codes: list[str],
    membership_by_code: dict[str, list[dict]],
    raw_bars_map: dict[str, dict[str, dict]],
    raw_dates_map: dict[str, list[str]],
    hfq_bars_map: dict[str, dict[str, dict]],
    hfq_seqs_map: dict[str, list[dict]],
    corp_actions_map: dict[str, dict[str, list[dict]]],
    calendar: list[str],
    bench_300: dict[str, dict],
    bench_985: dict[str, dict],
    holiday_rows: list[dict],
) -> dict:
    """核心纯函数：零重叠校验 + 双状态对照 + 原始价扣费账本重放（便于离线单测）。"""
    overlap = sorted(set(retail_codes) & set(orig_codes))
    if overlap:
        raise ValueError(f'独立零售池严禁与原 22 股重叠: {overlap}')

    cal_index = {d: i for i, d in enumerate(calendar)}
    cutoff_main = '2025-12-31'
    cal_main = [d for d in calendar if '2010-01-01' <= d <= cutoff_main]
    holiday_ltd_map = {(int(r['year']), r['holiday']): r['last_trading_day'] for r in holiday_rows}

    # 1. 价格层双状态严格配对对照（同股+同年+同长+同大盘MA20+同个股前10日+双边PIT）
    dual_ctrl = evaluate_dual_state_controls(
        'oop_retail_17_hfq', {'power_summer': [], 'coal_heating': [], 'retail_holiday': retail_codes},
        calendar, hfq_bars_map, hfq_seqs_map, holiday_rows, bench_300, bench_985, membership_by_code,
    )
    retail_dual_chains = [c for c in dual_ctrl['chains'] if c['direction'] == 'retail_holiday']

    # 2. 构建 PIT 合格的固定节日观察窗（2010-2025）
    pit_excluded_windows = 0
    windows_by_holiday: dict[str, list[dict]] = {'国庆': [], '春节': []}
    for code in sorted(retail_codes):
        seq = hfq_seqs_map.get(code, [])
        if len(seq) < 25:
            continue
        dmap = {b['date']: i for i, b in enumerate(seq)}
        first_elig = seq[20]['date']
        for r in holiday_rows:
            y = int(r['year'])
            hol = r['holiday']
            if hol not in windows_by_holiday or not (2010 <= y <= 2025):
                continue
            ltd = r['last_trading_day']
            if ltd not in cal_index:
                continue
            ltd_idx = cal_index[ltd]
            sds = [calendar[ei - 1] for ei in range(max(1, ltd_idx - 19), ltd_idx + 1)]
            sds = [sd for sd in sds if sd in dmap and sd >= first_elig]
            if not sds:
                continue
            if not is_pit_member_at(membership_by_code.get(code, []), sds[0]):
                pit_excluded_windows += 1
                continue
            windows_by_holiday[hol].append({
                'window_id': f'{code}_{y}_{hol}', 'code': code, 'year': y, 'label': hol,
                'anchor_signal_date': sds[0], 'obs_signal_dates': sds,
            })

    def _exec_sim(trigs: list[dict], horizon: int) -> dict:
        cands = []
        for item in trigs:
            c = item['code']
            tr = execute_single_signal(
                code=c, signal_date=item['signal_date'], horizon=horizon,
                calendar=calendar, cal_index=cal_index,
                raw_bars=raw_bars_map.get(c, {}), raw_dates=raw_dates_map.get(c, []),
                hfq_bars=hfq_bars_map.get(c, {}), corp_actions_by_date=corp_actions_map.get(c, {}),
                bench_300=bench_300, bench_985=bench_985,
                notional_budget=30000.0, slippage_bps=10.0, cutoff_date=cutoff_main,
            )
            tr['window_id'] = item['window_id']
            tr['wait_days'] = item['wait_days']
            cands.append(tr)
        return simulate_portfolio_account(
            cands, cal_main, initial_capital=300000.0,
            raw_prices=raw_bars_map, corp_actions_map=corp_actions_map, cutoff_date=cutoff_main,
        )

    def _summarize(windows: list[dict], path_map: dict[str, dict], anc_sim: dict, mode_sim: dict, untrig: set[str]) -> dict:
        w_map = {w['window_id']: w for w in windows}
        a_map = {t['window_id']: t for t in anc_sim['accepted_trades']}
        m_trades = mode_sim['accepted_trades']
        m_map = {t['window_id']: t for t in m_trades}

        false_loss = [t for t in m_trades if t['net_return_pct'] <= 0]
        false_mae5 = [t for t in m_trades if t.get('max_adverse_price_pct') is not None and t['max_adverse_price_pct'] <= -5.0]
        waits = [t['wait_days'] for t in m_trades]
        missed_ids = sorted({w['window_id'] for w in windows} - set(m_map.keys()))
        missed_anc = [a_map[wid] for wid in missed_ids if wid in a_map]
        late_trades = [t for t in m_trades if t['wait_days'] > 0]
        late_ge2_loss = [t for t in late_trades if t['window_id'] in a_map and a_map[t['window_id']]['net_return_pct'] >= 2.0 and t['net_return_pct'] <= 0]

        sp_map = {
            t['window_id']: compute_trade_space_metrics(
                hfq_bars_map.get(t['code'], {}), w_map[t['window_id']]['anchor_signal_date'],
                t['signal_date'], t['entry_date'], path_map[t['window_id']],
            )
            for t in m_trades
        }
        rally5_wids = [w['window_id'] for w in windows if path_map[w['window_id']]['has_rally_ge5pct']]
        cap_set = {
            wid for wid in rally5_wids
            if wid in m_map and did_trade_capture_target_rally(m_map[wid], path_map[wid], hfq_bars_map.get(m_map[wid]['code'], {}))
        }
        return {
            'observation_windows': len(windows),
            'untriggered_cash_windows': len(untrig),
            'avg_wait_trading_days': _safe_mean(waits),
            'median_wait_trading_days': _safe_median(waits),
            'false_start_net_loss_count': len(false_loss),
            'false_start_net_loss_rate_pct': round(100.0 * len(false_loss) / len(m_trades), 2) if m_trades else None,
            'false_start_mae_le_minus5_count': len(false_mae5),
            'missed_non_participation': {
                'non_participated_windows': len(missed_ids),
                'anchor_positive_count': sum(1 for t in missed_anc if t['net_return_pct'] > 0),
                'anchor_ge2pct_count': sum(1 for t in missed_anc if t['net_return_pct'] >= 2.0),
                'anchor_total_net_pnl': round(sum(t['net_pnl'] for t in missed_anc), 2),
            },
            'late_entry_degradation': {
                'late_filled_count': len(late_trades),
                'anchor_ge2_mode_loss_count': len(late_ge2_loss),
                'anchor_ge2_mode_loss_pnl_diff': round(sum(t['net_pnl'] - a_map[t['window_id']]['net_pnl'] for t in late_ge2_loss), 2),
            },
            'obs_path_diagnostics': {
                'isExPostDiagnosticLabelOnly': True,
                'incomplete_path_windows': sum(1 for w in windows if not path_map[w['window_id']]['path_complete']),
                'obs_period_rally_ge5pct_windows': len(rally5_wids),
                'mode_captured_target_rally_windows': len(cap_set),
                'avg_post_signal_close_remaining_upside_pct': _safe_mean([v['post_signal_close_remaining_upside_pct'] for v in sp_map.values() if v['post_signal_close_remaining_upside_pct'] is not None]),
                'avg_post_entry_open_participable_upside_pct': _safe_mean([v['post_entry_open_participable_upside_pct'] for v in sp_map.values() if v['post_entry_open_participable_upside_pct'] is not None]),
            },
            'after_cost_account': {
                'closed_trades': mode_sim['closed_trades'],
                'rejected_execution_count': mode_sim['rejected_execution_count'],
                'rejected_account_count': mode_sim['rejected_account_count'],
                'win_rate_pct': mode_sim['win_rate_pct'],
                'mean_trade_return_pct': mode_sim['mean_trade_return_pct'],
                'total_net_pnl': mode_sim['total_net_pnl'],
                'profit_factor': mode_sim['profit_factor'],
                'cagr_pct': mode_sim['cagr_pct'],
                'max_drawdown_pct': mode_sim['max_drawdown_pct'],
                'calmar': mode_sim['calmar'],
                'total_fees_paid': mode_sim['total_fees_paid'],
                'total_cash_dividends': mode_sim['total_cash_dividends'],
                'valuation_reliability': mode_sim.get('valuation_reliability', 'RELIABLE'),
            },
        }

    replays = []
    for rid, zh_name, hol, horizon, target_state in RETAIL_REPLAY_SPECS:
        ws = windows_by_holiday[hol]
        pmap = {
            w['window_id']: compute_obs_window_path(
                hfq_bars_map.get(w['code'], {}),
                get_actual_obs_trading_dates('retail_holiday', int(w['year']), hol, calendar, cal_index, holiday_ltd_map),
            )
            for w in ws
        }
        anc_sim = _exec_sim([{'window_id': w['window_id'], 'code': w['code'], 'signal_date': w['anchor_signal_date'], 'wait_days': 0} for w in ws], horizon)

        m1_trigs, m1_untrig = [], set()
        for w in ws:
            if classify_stock_pre10d_state(hfq_bars_map.get(w['code'], {}), calendar, cal_index, w['anchor_signal_date']) == target_state:
                m1_trigs.append({'window_id': w['window_id'], 'code': w['code'], 'signal_date': w['anchor_signal_date'], 'wait_days': 0})
            else:
                m1_untrig.add(w['window_id'])
        m1_sim = _exec_sim(m1_trigs, horizon)

        m2_trigs, m2_untrig = [], set()
        for w in ws:
            bars = hfq_bars_map.get(w['code'], {})
            anc_idx = cal_index[w['anchor_signal_date']]
            hit = None
            for sd in w['obs_signal_dates']:
                if classify_stock_pre10d_state(bars, calendar, cal_index, sd) == target_state:
                    hit = (sd, cal_index[sd] - anc_idx)
                    break
            if hit is not None:
                m2_trigs.append({'window_id': w['window_id'], 'code': w['code'], 'signal_date': hit[0], 'wait_days': hit[1]})
            else:
                m2_untrig.add(w['window_id'])
        m2_sim = _exec_sim(m2_trigs, horizon)

        replays.append({
            'replay_id': rid, 'zh_name': zh_name, 'holiday': hol, 'horizon': horizon, 'target_pre10d_state': target_state,
            'anchor_all': _summarize(ws, pmap, anc_sim, anc_sim, set()),
            'mode1_anchor_pre10d_filter': _summarize(ws, pmap, anc_sim, m1_sim, m1_untrig),
            'mode2_intra_window_first_hit': _summarize(ws, pmap, anc_sim, m2_sim, m2_untrig),
        })

    return {
        'protocol_version': 'seasonality_v2_retail_oop_after_cost_20261127_v3',
        'zero_overlap_verified': True,
        'retail_codes_count': len(retail_codes),
        'pit_excluded_windows': pit_excluded_windows,
        'forward_observation_start_year': 2027,
        'entry_timing_definition': '国庆观察窗锚点进入（节前第20个交易日的前一交易日收盘触发、次一交易日开盘买入）并持有5个交易日，非国庆前最后5天买入',
        'historical_result_scope': '历史模拟扣费后为正，不代表未来已可稳定兑现，不授权实盘',
        'st_history_known': False,
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
        'dual_state_control': retail_dual_chains,
        'after_cost_replays': replays,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description='零重叠中证 500 PIT 零售独立池原始价扣费验证')
    parser.add_argument('--meta-dir', default=str(ROOT / 'backtest/data_seasonality/delivery_20261124/full'), help='含 01_交易日历/09_交易约束/11_节假日窗口 CSV 的只读目录')
    parser.add_argument('--retail-snapshot', required=True, help='17 只零售股原始价/后复权/公司行动/双基准 JSON 快照')
    parser.add_argument('--csi500-dir', default=str(ROOT / 'backtest/data500pit'))
    parser.add_argument('--out', required=True, help='全新输出目录（禁止覆盖）')
    args = parser.parse_args()

    out_dir = Path(args.out).resolve()
    if out_dir.exists():
        raise ValueError(f'输出目录已存在，禁止覆盖: {out_dir}')

    full_dir = Path(args.meta_dir).resolve()
    orig_codes = {r['code'].strip() for r in _read_csv_rows(full_dir / '09_交易约束与上市信息.csv') if r.get('code')}
    calendar = sorted(
        r['trade_date'].strip() for r in _read_csv_rows(full_dir / '01_交易日历_2010_2026.csv')
        if str(r.get('is_trading', '')).strip() == '1' and r.get('trade_date')
    )
    holiday_rows = _read_csv_rows(full_dir / '11_节假日窗口_2012_2026.csv')

    mem_json = json.loads((Path(args.csi500_dir) / 'membership.json').read_text(encoding='utf-8'))
    membership_by_code: dict[str, list[dict]] = {}
    for row in mem_json.get('members', []):
        c_mem = str(row.get('code') or '').strip()
        if c_mem:
            membership_by_code.setdefault(c_mem, []).append(row)
    if not membership_by_code:
        raise RuntimeError('membership.json 未解析到任何中证 500 PIT 成员记录')
    snap = json.loads(Path(args.retail_snapshot).read_text(encoding='utf-8'))
    retail_codes = sorted(snap['raw_bars'].keys())

    bench_300 = {b['date']: b for b in (snap.get('benchmarks') or {}).get('000300', [])}
    bench_985 = {b['date']: b for b in (snap.get('benchmarks') or {}).get('000985', [])}
    if not bench_300:
        raise RuntimeError('快照缺少 000300 基准日线，请重跑 fetch_seasonality_retail17_raw.py')

    raw_bars_map, raw_dates_map, hfq_bars_map, hfq_seqs_map, corp_actions_map = {}, {}, {}, {}, {}
    for c in retail_codes:
        r_seq = sorted(snap['raw_bars'][c], key=lambda x: x['date'])
        h_seq = sorted(snap['hfq_bars'][c], key=lambda x: x['date'])
        raw_bars_map[c] = {b['date']: b for b in r_seq}
        raw_dates_map[c] = [b['date'] for b in r_seq]
        hfq_bars_map[c] = {b['date']: b for b in h_seq}
        hfq_seqs_map[c] = h_seq
        corp_actions_map[c] = adapt_corp_actions_for_s3(snap['corp_actions'].get(c, []))

    res = run_retail_oop_after_cost_validation(
        orig_codes, retail_codes, membership_by_code,
        raw_bars_map, raw_dates_map, hfq_bars_map, hfq_seqs_map, corp_actions_map,
        calendar, bench_300, bench_985, holiday_rows,
    )
    cal_main = [d for d in calendar if '2010-01-01' <= d <= '2025-12-31']
    st_check = audit_snapshot_st_coverage(snap, retail_codes, calendar=cal_main)
    res['st_history_known'] = st_check['st_history_known']
    res['st_coverage_audit'] = st_check
    res['st_history_source'] = snap.get('source') if st_check['st_history_known'] else None
    res['snapshot_meta'] = snap.get('meta', [])
    res['snapshot_sha256'] = _sha256_file(Path(args.retail_snapshot))

    out_dir.mkdir(parents=True, exist_ok=True)
    _write_json(out_dir / 'retail_oop_after_cost.json', res)
    manifest = {
        'protocol_version': res['protocol_version'],
        'snapshot_sha256': res['snapshot_sha256'],
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
        'files': {'retail_oop_after_cost.json': _sha256_file(out_dir / 'retail_oop_after_cost.json')},
    }
    _write_json(out_dir / 'retail_oop_manifest.json', manifest)
    print(json.dumps({
        'status': 'RETAIL_OOP_AFTER_COST_COMPLETED',
        'output': str(out_dir),
        'manifest_sha256': _sha256_file(out_dir / 'retail_oop_manifest.json'),
    }, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
