"""S5 唯一必需门槛集合与自动裁定模块（最终闭环版：共同窗归因与全部窗口可执行账户严格解耦）。

核心保证：
1. 裁定接口显式分离两套输入：
   - common_window_metrics（共同窗 4 组 G00/G01/G10/G11）：专用于季节与走势增量门槛（g10_beats_g00、g11_beats_g10_and_g01_mean/pf）；
   - executable_metrics（全部事前合格季节窗 G11 账户）：专用于账户样本、绝对收益、账户质量（CAGR/DD/Calmar）、成本压力、留一重放与有效样本门槛；
   - 新增未匹配季节窗口只改变可执行账户，绝不污染共同窗增量门槛；
2. 簇重采样门槛同时核验绝对收益与共同窗配对收益差（年份簇 + 股票簇敏感性），防止“策略与对照同步上涨但增量为零”被误判通过；
3. 永久保留 isAdoptedInProduction=false 与 liveTradingAuthorized=false。
"""

from __future__ import annotations

PASS = 'PASS'
FAIL = 'FAIL'
UNKNOWN = 'UNKNOWN'
NOT_APPLICABLE = 'NOT_APPLICABLE'
INSUFFICIENT_SAMPLE = 'INSUFFICIENT_SAMPLE'

REQUIRED_GATE_IDS = (
    'sufficient_closed_trades_ge30',
    'sufficient_active_years_ge10',
    'sufficient_effective_n_and_cluster_ci',
    'g10_beats_g00_mean_return',
    'g11_positive_net_return',
    'g11_beats_g10_and_g01_mean',
    'g11_beats_g10_and_g01_pf',
    'g11_account_quality_cagr_dd_calmar',
    'survives_20bp_cost_stress',
    'survives_drop_top1_trade_replay',
    'survives_loyo_replay_all_years',
    'survives_loso_replay_all_stocks',
    'both_halves_positive',
    'st_history_verified',
)


REQUIRED_PAIRED_CI_KEYS = (
    'vs_g00_year_cluster',
    'vs_g00_stock_cluster',
    'vs_g10_year_cluster',
    'vs_g01_year_cluster',
)


def _check_gate_status(gate_id: str, ctx: dict) -> tuple[str, str]:
    """根据严格解耦的共同窗归因与可执行账户上下文判定单个必需门槛。"""
    cw00, cw01, cw10, cw11 = ctx['cw']['G00'], ctx['cw']['G01'], ctx['cw']['G10'], ctx['cw']['G11']
    ex11 = ctx['exec_g11']
    rob = ctx['rob_replay']
    stress_20 = ctx['stress_20bp']
    st_known = ctx['st_history_known']
    paired_ci = ctx['paired_increment_ci']

    # --- A. 可执行账户样本与绝对收益门槛（基于全部事前合格季节窗）---
    if gate_id == 'sufficient_closed_trades_ge30':
        n = ex11.get('closed_trades')
        if n is None:
            return UNKNOWN, '可执行账户已平仓交易笔数缺失'
        return (PASS, f'可执行账户已平仓 {n} 笔 >= 30') if n >= 30 else (INSUFFICIENT_SAMPLE, f'可执行账户已平仓 {n} 笔 < 30')

    if gate_id == 'sufficient_active_years_ge10':
        yrs = rob.get('active_years')
        if yrs is None:
            return UNKNOWN, '独立年份数缺失'
        return (PASS, f'覆盖 {yrs} 年 >= 10') if yrs >= 10 else (INSUFFICIENT_SAMPLE, f'覆盖 {yrs} 年 < 10')

    if gate_id == 'sufficient_effective_n_and_cluster_ci':
        cs = rob.get('cluster_stats')
        if not isinstance(cs, dict):
            return UNKNOWN, '有效样本与绝对收益簇区间缺失'
        eff_n, k, ci_lo = cs.get('effective_n'), cs.get('cluster_count'), cs.get('ci95_low_pct')
        if eff_n is None or k is None:
            return UNKNOWN, '有效样本或年份簇数缺失'
        if eff_n < 30.0 or k < 5:
            return INSUFFICIENT_SAMPLE, f'相关性折算有效样本 effectiveN={eff_n} (<30) 或年份簇 {k} (<5)'
        if ci_lo is None:
            return UNKNOWN, '绝对收益年份簇 95% CI 缺失'
        if ci_lo <= 0:
            return FAIL, f'绝对收益年份簇 95% CI 下界 {ci_lo}% <= 0（effectiveN={eff_n}）'
        # 强制核验全部 4 项共同窗配对增量簇区间（G11-G00 年/股双簇 + G11-G10 + G11-G01），禁止缺项跳过
        if not isinstance(paired_ci, dict):
            return UNKNOWN, '共同窗配对增量簇 95% CI 缺失，禁止跳过增量检验'
        missing_keys = [
            key for key in REQUIRED_PAIRED_CI_KEYS
            if not isinstance(paired_ci.get(key), dict) or paired_ci[key].get('ci95_low_pp') is None
        ]
        if missing_keys:
            return UNKNOWN, f'共同窗配对增量簇 95% CI 缺失必需项: {", ".join(missing_keys)}'
        failed_items = [
            f'{key}={paired_ci[key]["ci95_low_pp"]}pp'
            for key in REQUIRED_PAIRED_CI_KEYS
            if paired_ci[key]['ci95_low_pp'] <= 0
        ]
        if failed_items:
            return FAIL, f'共同窗配对增量簇 95% CI 下界未全部大于 0: {", ".join(failed_items)}'
        return PASS, f'effectiveN={eff_n}>=30, 绝对CI下界={ci_lo}%>0, 四项配对增量CI下界全正'

    if gate_id == 'g11_positive_net_return':
        m11, pnl11 = ex11.get('mean_trade_return_pct'), ex11.get('total_net_pnl')
        if m11 is None or pnl11 is None:
            return UNKNOWN, '可执行 G11 单笔均收益或总净收益缺失'
        ok = (m11 > 0) and (pnl11 > 0)
        return (PASS, f'可执行 G11 单笔均收益 {m11}% / 净收益 {pnl11}') if ok else (FAIL, f'可执行 G11 单笔均收益 {m11}% / 净收益 {pnl11} 未双正')

    # --- B. 共同窗增量门槛（严格仅使用共同窗 1-to-1 同状态配对指标，不受未匹配窗口污染）---
    if gate_id == 'g10_beats_g00_mean_return':
        m10, m00 = cw10.get('mean_trade_return_pct'), cw00.get('mean_trade_return_pct')
        if m10 is None or m00 is None:
            return UNKNOWN, '共同窗 G10 或 G00 已成交单笔均收益缺失'
        return (PASS, f'共同窗 G10({m10}%) > G00({m00}%)') if m10 > m00 else (FAIL, f'共同窗 G10({m10}%) <= G00({m00}%)')

    if gate_id == 'g11_beats_g10_and_g01_mean':
        m11, m10, m01 = cw11.get('mean_trade_return_pct'), cw10.get('mean_trade_return_pct'), cw01.get('mean_trade_return_pct')
        if None in (m11, m10, m01):
            return UNKNOWN, '共同窗 G11/G10/G01 单笔均收益存在缺失'
        ok = m11 > max(m10, m01)
        return (PASS, f'共同窗 G11({m11}%) > max(G10 {m10}%, G01 {m01}%)') if ok else (FAIL, f'共同窗 G11({m11}%) <= max(G10 {m10}%, G01 {m01}%)')

    if gate_id == 'g11_beats_g10_and_g01_pf':
        p11, p10, p01 = cw11.get('profit_factor'), cw10.get('profit_factor'), cw01.get('profit_factor')
        if None in (p11, p10, p01):
            return UNKNOWN, '共同窗 G11/G10/G01 PF 存在缺失'
        ok = p11 > max(p10, p01)
        return (PASS, f'共同窗 G11 PF({p11}) > max(G10 {p10}, G01 {p01})') if ok else (FAIL, f'共同窗 G11 PF({p11}) <= max(G10 {p10}, G01 {p01})')

    # --- C. 可执行账户质量、成本与留一风险门槛（严格基于全部事前合格季节窗）---
    if gate_id == 'g11_account_quality_cagr_dd_calmar':
        if ex11.get('valuation_reliability') == 'UNKNOWN':
            return UNKNOWN, '可执行 G11 存在无法可靠估值的持仓日，回撤与 Calmar 标记未知'
        cagr, dd, cal = ex11.get('cagr_pct'), ex11.get('max_drawdown_pct'), ex11.get('calmar')
        cw_cal11 = cw11.get('calmar')
        cw_ref_cals = [v for v in (cw00.get('calmar'), cw01.get('calmar')) if v is not None]
        if cagr is None or dd is None or cal is None or cw_cal11 is None or not cw_ref_cals:
            return UNKNOWN, '可执行账户或共同窗 Calmar/年化/回撤缺失'
        ok = (cagr > 0) and (dd < 25.0) and (cal > 0) and (cw_cal11 > max(cw_ref_cals))
        return (
            (PASS, f'可执行 CAGR={cagr}%>0, DD={dd}%<25%, Calmar={cal}>0; 共同窗 Calmar={cw_cal11}>{max(cw_ref_cals)}')
            if ok
            else (FAIL, f'账户质量未达标: 可执行(CAGR={cagr}%, DD={dd}%, Calmar={cal}), 共同窗(Calmar={cw_cal11} vs {max(cw_ref_cals)})')
        )

    if gate_id == 'survives_20bp_cost_stress':
        m20, p20 = stress_20.get('mean_trade_return_pct'), stress_20.get('total_net_pnl')
        if m20 is None or p20 is None:
            return UNKNOWN, '20bp 成本压力指标缺失'
        ok = (m20 > 0) and (p20 > 0)
        return (PASS, f'20bp 均收益 {m20}% / 净收益 {p20}') if ok else (FAIL, f'20bp 压力转负: {m20}% / {p20}')

    if gate_id == 'survives_drop_top1_trade_replay':
        dt = rob.get('drop_top1_trade_replay')
        if not isinstance(dt, dict):
            return UNKNOWN, '最大盈利单剔除重放结果缺失'
        if dt.get('valuation_reliability') == 'UNKNOWN':
            return UNKNOWN, '最大盈利单剔除重放存在不可靠估值'
        pnl, pf, cagr, dd = dt.get('total_net_pnl'), dt.get('profit_factor'), dt.get('cagr_pct'), dt.get('max_drawdown_pct')
        if None in (pnl, pf, cagr, dd):
            return UNKNOWN, '最大盈利单剔除重放核心风险指标缺失'
        ok = (pnl > 0) and (pf > 1.0) and (cagr > 0) and (dd < 25.0)
        return (
            (PASS, f'剔最大单重放通过: 净收益={pnl}, PF={pf}, CAGR={cagr}%, DD={dd}%')
            if ok
            else (FAIL, f'剔最大单重放未通过: 净收益={pnl}, PF={pf}, CAGR={cagr}%, DD={dd}%')
        )

    if gate_id == 'survives_loyo_replay_all_years':
        pnl, pf, cagr, dd, cal = (
            rob.get('loyo_replay_min_pnl'), rob.get('loyo_replay_min_pf'),
            rob.get('loyo_replay_min_cagr_pct'), rob.get('loyo_replay_worst_dd_pct'),
            rob.get('loyo_replay_min_calmar'),
        )
        if None in (pnl, pf, cagr, dd, cal):
            return UNKNOWN, '年度留一重放风险质量指标缺失'
        ok = (pnl > 0) and (pf > 1.0) and (cagr > 0) and (dd < 25.0) and (cal > 0)
        return (
            (PASS, f'年度留一重放全过: 最差净收益={pnl}, PF={pf}, CAGR={cagr}%, DD={dd}%, Calmar={cal}')
            if ok
            else (FAIL, f'年度留一重放未全过: 最差净收益={pnl}, PF={pf}, CAGR={cagr}%, DD={dd}%, Calmar={cal}')
        )

    if gate_id == 'survives_loso_replay_all_stocks':
        pnl, pf, cagr, dd, cal = (
            rob.get('loso_replay_min_pnl'), rob.get('loso_replay_min_pf'),
            rob.get('loso_replay_min_cagr_pct'), rob.get('loso_replay_worst_dd_pct'),
            rob.get('loso_replay_min_calmar'),
        )
        if None in (pnl, pf, cagr, dd, cal):
            return UNKNOWN, '个股留一重放风险质量指标缺失'
        ok = (pnl > 0) and (pf > 1.0) and (cagr > 0) and (dd < 25.0) and (cal > 0)
        return (
            (PASS, f'个股留一重放全过: 最差净收益={pnl}, PF={pf}, CAGR={cagr}%, DD={dd}%, Calmar={cal}')
            if ok
            else (FAIL, f'个股留一重放未全过: 最差净收益={pnl}, PF={pf}, CAGR={cagr}%, DD={dd}%, Calmar={cal}')
        )

    if gate_id == 'both_halves_positive':
        e_m, l_m = rob.get('early_2010_2017_mean_pct'), rob.get('late_2018_2025_mean_pct')
        if e_m is None or l_m is None:
            return UNKNOWN, '前半段或后半段样本均值缺失'
        ok = (e_m > 0) and (l_m > 0)
        return (PASS, f'前半段 {e_m}% / 后半段 {l_m}% 双正') if ok else (FAIL, f'双段未同正: 前半段 {e_m}% / 后半段 {l_m}%')

    if gate_id == 'st_history_verified':
        if st_known is True:
            return PASS, '历史 ST 状态已核验'
        return UNKNOWN, '交付包全部 22 股历史 ST 状态未知，无法完成实盘成交限制确权'

    raise ValueError(f'未知必需门槛: {gate_id}')


def evaluate_direction_verdict(
    direction: str,
    template_id: str,
    g_metrics: dict,
    rob_replay: dict,
    stress_20bp: dict,
    st_history_known: bool = False,
    gate_overrides: dict[str, str] | None = None,
    pairing_audit: dict | None = None,
    common_window_metrics: dict | None = None,
    executable_g11_metrics: dict | None = None,
    paired_increment_ci: dict | None = None,
) -> dict:
    """使用严格解耦的共同窗指标与全部窗口可执行账户指标生成唯一门槛裁定。"""
    cw = common_window_metrics if common_window_metrics is not None else g_metrics
    exec_g11 = executable_g11_metrics if executable_g11_metrics is not None else g_metrics['G11']
    ctx = {
        'cw': cw,
        'exec_g11': exec_g11,
        'rob_replay': rob_replay,
        'stress_20bp': stress_20bp,
        'st_history_known': st_history_known,
        'paired_increment_ci': paired_increment_ci,
    }
    overrides = gate_overrides or {}
    gate_checks = {}
    for gid in REQUIRED_GATE_IDS:
        if gid in overrides:
            gate_checks[gid] = {'status': overrides[gid], 'detail': '由调用方覆盖测试状态'}
        else:
            st, detail = _check_gate_status(gid, ctx)
            gate_checks[gid] = {'status': st, 'detail': detail}

    lack_qualified_controls = bool(
        pairing_audit and pairing_audit.get('control_sufficiency_status') == 'INSUFFICIENT_QUALIFIED_CONTROLS'
    )
    if lack_qualified_controls and 'g10_beats_g00_mean_return' not in overrides:
        gate_checks['g10_beats_g00_mean_return'] = {
            'status': UNKNOWN, 'detail': '缺少合格同事前市场状态普通窗对照，证据不足',
        }

    statuses = {gid: gate_checks[gid]['status'] for gid in REQUIRED_GATE_IDS}
    insufficient_ids = [gid for gid in REQUIRED_GATE_IDS if statuses[gid] == INSUFFICIENT_SAMPLE]
    failed_ids = [gid for gid in REQUIRED_GATE_IDS if statuses[gid] == FAIL]
    unknown_ids = [gid for gid in REQUIRED_GATE_IDS if statuses[gid] == UNKNOWN]
    na_ids = [gid for gid in REQUIRED_GATE_IDS if statuses[gid] == NOT_APPLICABLE]

    if lack_qualified_controls:
        category = 'EVIDENCE_INCOMPLETE_UNKNOWN'
        zh_label = '证据不足（缺少合格的同事前市场状态普通窗对照，不判定为有效或失败）'
    elif insufficient_ids:
        category = 'INSUFFICIENT_SAMPLE'
        zh_label = '样本不足（已平仓笔数、独立年份或相关性折算有效样本未达门槛，仅约束当前已测样本）'
    elif failed_ids:
        category = 'NOT_SUPPORTED'
        zh_label = '不支持（存在必需增量、留一风险或簇区间门槛未通过；仅约束已测试样本、窗口与模板）'
    elif unknown_ids or na_ids:
        category = 'EVIDENCE_INCOMPLETE_UNKNOWN'
        zh_label = '证据不足／关键门槛未知（不判定为策略通过，也不把缺证据等同于策略失败）'
    else:
        category = 'HISTORICAL_STAGE_SUPPORT'
        zh_label = '历史阶段性支持（全部必需门槛通过；仍属离线研究结论，未获生产采纳与实盘授权）'

    return {
        'direction': direction, 'template_id': template_id, 'primary_horizon': 10,
        'required_gate_ids': list(REQUIRED_GATE_IDS),
        'category': category, 'zh_label': zh_label, 'gate_checks': gate_checks,
        'summary_counts': {
            'pass': sum(1 for s in statuses.values() if s == PASS),
            'fail': len(failed_ids), 'unknown': len(unknown_ids),
            'insufficient_sample': len(insufficient_ids), 'not_applicable': len(na_ids),
        },
        'failed_gate_ids': failed_ids, 'unknown_gate_ids': unknown_ids,
        'insufficient_gate_ids': insufficient_ids,
        'scope_disclaimer': '本裁定严格分离共同窗增量归因与全部季节窗可执行账户，仅约束当前已测固定22股、冻结窗口与两类模板。',
        'isAdoptedInProduction': False, 'liveTradingAuthorized': False,
    }
