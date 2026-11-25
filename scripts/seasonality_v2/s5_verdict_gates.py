"""S5 唯一必需门槛集合与自动裁定模块（R2 修复模块）。

核心硬约束：
1. 唯一门槛定义源 REQUIRED_GATES 同时生成逐项检查结果（gate_checks）和最终裁定（category），杜绝“输出了门槛但总判漏查”；
2. 严格区分五种门槛状态：PASS / FAIL / UNKNOWN / NOT_APPLICABLE / INSUFFICIENT_SAMPLE；
3. 缺证据（UNKNOWN）永不获得历史支持，也不与策略失败（FAIL）混为一谈；
4. 即使裁定为不支持，也仅约束已测试样本、窗口与模板，严禁外推为所有季节轮动无效；
5. 永久保留 isAdoptedInProduction=false 与 liveTradingAuthorized=false。
"""

from __future__ import annotations

# 门槛五态常量
PASS = 'PASS'
FAIL = 'FAIL'
UNKNOWN = 'UNKNOWN'
NOT_APPLICABLE = 'NOT_APPLICABLE'
INSUFFICIENT_SAMPLE = 'INSUFFICIENT_SAMPLE'

# 唯一必需门槛清单（顺序即审阅与裁定顺序）
REQUIRED_GATE_IDS = (
    'sufficient_closed_trades_ge30',
    'sufficient_active_years_ge10',
    'g10_beats_g00_mean_return',
    'g11_positive_net_return',
    'g11_beats_g10_and_g01_mean',
    'g11_beats_g10_and_g01_pf',
    'g11_account_quality_cagr_dd_calmar',
    'survives_20bp_cost_stress',
    'survives_loyo_replay_all_years',
    'survives_loso_replay_all_stocks',
    'both_halves_positive',
    'st_history_verified',
)


def _check_gate_status(gate_id: str, ctx: dict) -> tuple[str, str]:
    """根据统一上下文判定单个必需门槛的状态与简明理由。"""
    g00, g10, g01, g11 = ctx['g00'], ctx['g10'], ctx['g01'], ctx['g11']
    rob_replay = ctx['rob_replay']
    stress_20 = ctx['stress_20bp']
    st_known = ctx['st_history_known']

    if gate_id == 'sufficient_closed_trades_ge30':
        n = g11.get('closed_trades')
        if n is None:
            return UNKNOWN, '已平仓交易笔数缺失'
        return (PASS, f'已平仓 {n} 笔 >= 30') if n >= 30 else (INSUFFICIENT_SAMPLE, f'已平仓 {n} 笔 < 30')

    if gate_id == 'sufficient_active_years_ge10':
        yrs = rob_replay.get('active_years')
        if yrs is None:
            return UNKNOWN, '独立年份数缺失'
        return (PASS, f'覆盖 {yrs} 年 >= 10') if yrs >= 10 else (INSUFFICIENT_SAMPLE, f'覆盖 {yrs} 年 < 10')

    if gate_id == 'g10_beats_g00_mean_return':
        m10, m00 = g10.get('mean_trade_return_pct'), g00.get('mean_trade_return_pct')
        if m10 is None or m00 is None:
            return UNKNOWN, 'G10 或匹配普通窗 G00 单笔均收益缺失'
        return (PASS, f'G10({m10}%) > G00({m00}%)') if m10 > m00 else (FAIL, f'G10({m10}%) <= G00({m00}%)')

    if gate_id == 'g11_positive_net_return':
        m11, pnl11 = g11.get('mean_trade_return_pct'), g11.get('total_net_pnl')
        if m11 is None or pnl11 is None:
            return UNKNOWN, 'G11 单笔均收益或总净收益缺失'
        ok = (m11 > 0) and (pnl11 > 0)
        return (PASS, f'G11 均收益 {m11}% / 净收益 {pnl11}') if ok else (FAIL, f'G11 均收益 {m11}% / 净收益 {pnl11} 未双正')

    if gate_id == 'g11_beats_g10_and_g01_mean':
        m11, m10, m01 = g11.get('mean_trade_return_pct'), g10.get('mean_trade_return_pct'), g01.get('mean_trade_return_pct')
        if None in (m11, m10, m01):
            return UNKNOWN, 'G11/G10/G01 均收益存在缺失'
        ok = m11 > max(m10, m01)
        return (PASS, f'G11({m11}%) > max(G10 {m10}%, G01 {m01}%)') if ok else (FAIL, f'G11({m11}%) <= max(G10 {m10}%, G01 {m01}%)')

    if gate_id == 'g11_beats_g10_and_g01_pf':
        p11, p10, p01 = g11.get('profit_factor'), g10.get('profit_factor'), g01.get('profit_factor')
        if None in (p11, p10, p01):
            return UNKNOWN, 'G11/G10/G01 PF 存在缺失'
        ok = p11 > max(p10, p01)
        return (PASS, f'G11 PF({p11}) > max(G10 {p10}, G01 {p01})') if ok else (FAIL, f'G11 PF({p11}) <= max(G10 {p10}, G01 {p01})')

    if gate_id == 'g11_account_quality_cagr_dd_calmar':
        if g11.get('valuation_reliability') == 'UNKNOWN':
            return UNKNOWN, 'G11 存在无法可靠估值的持仓日，回撤与 Calmar 标记未知，禁止通过'
        cagr = g11.get('cagr_pct')
        dd = g11.get('max_drawdown_pct')
        cal = g11.get('calmar')
        cal00 = g00.get('calmar')
        cal01 = g01.get('calmar')
        if cagr is None or dd is None:
            return UNKNOWN, 'G11 年化或最大回撤缺失'
        if cal is None:
            return UNKNOWN, 'G11 Calmar 无法计算（零回撤或数据不足）'
        ref_cals = [v for v in (cal00, cal01) if v is not None]
        if not ref_cals:
            return UNKNOWN, '对照 G00/G01 Calmar 缺失'
        ok = (cagr > 0) and (dd < 25.0) and (cal > max(ref_cals))
        return (
            (PASS, f'CAGR={cagr}%>0, DD={dd}%<25%, Calmar={cal}>{max(ref_cals)}')
            if ok
            else (FAIL, f'账户质量未达标: CAGR={cagr}%, DD={dd}%, Calmar={cal} vs ref {max(ref_cals)}')
        )

    if gate_id == 'survives_20bp_cost_stress':
        m20, p20 = stress_20.get('mean_trade_return_pct'), stress_20.get('total_net_pnl')
        if m20 is None or p20 is None:
            return UNKNOWN, '20bp 成本压力指标缺失'
        ok = (m20 > 0) and (p20 > 0)
        return (PASS, f'20bp 均收益 {m20}% / 净收益 {p20}') if ok else (FAIL, f'20bp 压力转负: {m20}% / {p20}')

    if gate_id == 'survives_loyo_replay_all_years':
        loyo = rob_replay.get('loyo_replay_all_positive')
        if loyo is None:
            return UNKNOWN, '年度留一账户重放结果缺失'
        return (
            (PASS, f'年度留一重放全正（最差净收益 {rob_replay.get("loyo_replay_min_pnl")}, 最差PF {rob_replay.get("loyo_replay_min_pf")}）')
            if loyo
            else (FAIL, f'年度留一重放未全正（最差净收益 {rob_replay.get("loyo_replay_min_pnl")}, 最差PF {rob_replay.get("loyo_replay_min_pf")}）')
        )

    if gate_id == 'survives_loso_replay_all_stocks':
        loso = rob_replay.get('loso_replay_all_positive')
        if loso is None:
            return UNKNOWN, '个股留一账户重放结果缺失'
        return (
            (PASS, f'个股留一重放全正（最差净收益 {rob_replay.get("loso_replay_min_pnl")}, 最差PF {rob_replay.get("loso_replay_min_pf")}）')
            if loso
            else (FAIL, f'个股留一重放未全正（最差净收益 {rob_replay.get("loso_replay_min_pnl")}, 最差PF {rob_replay.get("loso_replay_min_pf")}）')
        )

    if gate_id == 'both_halves_positive':
        e_m, l_m = rob_replay.get('early_2010_2017_mean_pct'), rob_replay.get('late_2018_2025_mean_pct')
        if e_m is None or l_m is None:
            return UNKNOWN, '前半段或后半段样本均值缺失'
        ok = (e_m > 0) and (l_m > 0)
        return (PASS, f'前半段 {e_m}% / 后半段 {l_m}% 双正') if ok else (FAIL, f'双段未同正: 前半段 {e_m}% / 后半段 {l_m}%')

    if gate_id == 'st_history_verified':
        if st_known is True:
            return PASS, '历史 ST 状态已核验'
        if st_known is False:
            return UNKNOWN, '交付包全部 22 股历史 ST 状态未知，无法完成实盘成交限制确权'
        return UNKNOWN, '历史 ST 核验标记缺失'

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
) -> dict:
    """使用唯一必需门槛集合同步生成逐项检查表与最终裁定。"""
    ctx = {
        'g00': g_metrics['G00'],
        'g10': g_metrics['G10'],
        'g01': g_metrics['G01'],
        'g11': g_metrics['G11'],
        'rob_replay': rob_replay,
        'stress_20bp': stress_20bp,
        'st_history_known': st_history_known,
    }
    overrides = gate_overrides or {}
    gate_checks = {}
    for gid in REQUIRED_GATE_IDS:
        if gid in overrides:
            gate_checks[gid] = {'status': overrides[gid], 'detail': '由调用方覆盖测试状态'}
        else:
            st, detail = _check_gate_status(gid, ctx)
            gate_checks[gid] = {'status': st, 'detail': detail}

    # 缺少合格同事前市场状态对照时，明确标记证据不足（不混淆为策略有效或策略失败）
    lack_qualified_controls = bool(
        pairing_audit and pairing_audit.get('control_sufficiency_status') == 'INSUFFICIENT_QUALIFIED_CONTROLS'
    )
    if lack_qualified_controls and 'g10_beats_g00_mean_return' not in overrides:
        gate_checks['g10_beats_g00_mean_return'] = {
            'status': UNKNOWN,
            'detail': '缺少合格同事前市场状态普通窗对照，证据不足',
        }

    # 唯一裁定汇聚逻辑：直接遍历 REQUIRED_GATE_IDS，绝不另写子集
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
        zh_label = '样本不足（已平仓笔数或独立年份未达最低统计门槛，仅约束当前已测样本）'
    elif failed_ids:
        category = 'NOT_SUPPORTED'
        zh_label = '不支持（存在必需策略或稳健门槛未通过；仅约束已测试样本、窗口与模板，不外推所有季节轮动）'
    elif unknown_ids or na_ids:
        category = 'EVIDENCE_INCOMPLETE_UNKNOWN'
        zh_label = '证据不足／关键门槛未知（不判定为策略通过，也不把缺证据等同于策略失败）'
    else:
        category = 'HISTORICAL_STAGE_SUPPORT'
        zh_label = '历史阶段性支持（全部必需门槛通过；仍属离线研究结论，未获生产采纳与实盘授权）'

    return {
        'direction': direction,
        'template_id': template_id,
        'primary_horizon': 10,
        'required_gate_ids': list(REQUIRED_GATE_IDS),
        'category': category,
        'zh_label': zh_label,
        'gate_checks': gate_checks,
        'summary_counts': {
            'pass': sum(1 for s in statuses.values() if s == PASS),
            'fail': len(failed_ids),
            'unknown': len(unknown_ids),
            'insufficient_sample': len(insufficient_ids),
            'not_applicable': len(na_ids),
        },
        'failed_gate_ids': failed_ids,
        'unknown_gate_ids': unknown_ids,
        'insufficient_gate_ids': insufficient_ids,
        'scope_disclaimer': '本裁定仅约束当前已测试的固定22股样本、冻结观察窗口与两类走势模板，不能外推为所有A股季节轮动无效。',
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
    }
