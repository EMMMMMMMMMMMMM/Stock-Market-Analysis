/**
 * 实盘收益兑现总控面板 (ExecutionDisciplinePanel)
 * 挂载于 Workbench 页面心跳横幅下方、Tabs 上方
 * 
 * 核心设计红线：
 * 1. 纯观察与纪律总控，绝对不包含买入/卖出规则，不改变计划状态（除非用户明确确认处置动作）；
 * 2. AntD5 深色主题，骨架/数据/失败重试三态渲染，可靠识别所有依赖服务失败，严禁 mock 与空数据回退；
 * 3. 运营信号分三组：「今日必须处理」（红）、「待落定」（黄）、「已归档」（绿，可折叠）；
 * 4. 动作按钮在用户确认前不修改任何数据；
 * 5. 残差清单仅展示计划代码与数量，严禁输出金额或算法成败评定；
 * 6. 支持 SR_DISCIPLINE_PANEL_ENABLED 灰度回滚开关与 telemetry 异常观测。
 */

import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Tag, Modal, Space, Drawer, Table } from 'antd';
import {
  RightOutlined,
  ReloadOutlined,
  ExclamationCircleOutlined,
  SafetyCertificateOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons';
import { useWorkbench } from '../stores/workbench';
import { useAccount } from '../stores/account';
import { fetchEngineStatus, engineScan, type EngineStatus } from '../api/engine';
import { fetchKLine } from '../api/market';
import { todayStr } from '../api/workbench';
import { antd } from '../antd-static';
import {
  computeExecLedger,
  execWindowBars,
  isStructuredBsPlan,
  type ExecRow,
} from '../core/executionLedger';
import {
  buildDailyDisciplineSummary,
  buildMonthlyRealizationSummary,
  classifyControlSignal,
  type ControlActionSuggestion,
  type ControlSignalLevel,
} from '../core/profitRealization';
import { recordTelemetryMetric, setTelemetryMetric } from '../core/telemetry';

const LEVEL_COLOR: Record<ControlSignalLevel, string> = { red: '#ff4d4f', yellow: '#faad14', green: '#52c41a' };
const LEVEL_TAG_CLASS: Record<ControlSignalLevel, string> = { red: 'tag-down', yellow: 'tag-warn', green: 'tag-up' };

export const ExecutionDisciplinePanel: React.FC = () => {
  const navigate = useNavigate();

  // 灰度与回滚开关：默认开启，显式设为 'false' 时隐藏
  const isEnabled = typeof localStorage !== 'undefined'
    ? localStorage.getItem('SR_DISCIPLINE_PANEL_ENABLED') !== 'false'
    : true;

  // 只读灰度控制：显式设为 'true' 时进入第一轮只读总控模式，禁用服务端写操作与处置执行
  const isReadOnly = typeof localStorage !== 'undefined'
    ? localStorage.getItem('SR_DISCIPLINE_PANEL_READONLY') === 'true'
    : false;

  const plans = useWorkbench((s) => s.plans);
  const wbLoaded = useWorkbench((s) => s.loaded);
  const reloadWb = useWorkbench((s) => s.reload);

  const trades = useAccount((s) => s.trades);
  const accLoaded = useAccount((s) => s.loaded);
  const loadAcc = useAccount((s) => s.loadAll);

  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);
  const [engineLoading, setEngineLoading] = useState(true);
  const [engineFailed, setEngineFailed] = useState(false);
  const [wbFailed, setWbFailed] = useState(false);
  const [accFailed, setAccFailed] = useState(false);
  const [tradingDays, setTradingDays] = useState<string[]>([]);

  // 动作确认弹窗与残差清单抽屉
  const [confirmModal, setConfirmModal] = useState<ControlActionSuggestion | null>(null);
  const [showResidualDrawer, setShowResidualDrawer] = useState(false);

  /** 最早待执行计划 execDate：动态决定沪深300日K拉取根数（固定 40 根会截断久远计划，suspect 永不触发） */
  const earliestExec = useMemo(
    () => plans.filter((p) => isStructuredBsPlan(p) && p.execDate).map((p) => p.execDate as string).sort()[0],
    [plans],
  );

  const loadAllData = async () => {
    setEngineLoading(true);
    setEngineFailed(false);
    setWbFailed(false);
    setAccFailed(false);

    let hasErr = false;
    try {
      const s = await fetchEngineStatus();
      setEngineStatus(s);
    } catch {
      hasErr = true;
      setEngineFailed(true);
      setEngineStatus({ available: false });
    } finally {
      setEngineLoading(false);
    }

    try {
      await reloadWb();
    } catch {
      hasErr = true;
      setWbFailed(true);
    }

    try {
      await loadAcc();
    } catch {
      hasErr = true;
      setAccFailed(true);
    }

    if (hasErr) {
      recordTelemetryMetric('panelLoadFails');
    }
  };

  const [daysRetryKey, setDaysRetryKey] = useState(0);

  // 交易日序列专由 earliestExec 驱动，避免 loadAllData 定时器闭包用旧值覆盖长窗口
  useEffect(() => {
    let cancelled = false;
    fetchKLine('sh000300', 'day', execWindowBars(earliestExec))
      .then((k) => { if (!cancelled) setTradingDays(k.map((x) => x.date)); })
      .catch(() => { if (!cancelled) setTradingDays([]); });
    return () => { cancelled = true; };
  }, [earliestExec, daysRetryKey]);

  useEffect(() => {
    loadAllData();
    const interval = setInterval(loadAllData, 60_000);
    return () => clearInterval(interval);
  }, []);

  const handleRetryAll = () => {
    loadAllData();
    setDaysRetryKey((k) => k + 1);
  };

  const today = todayStr();
  const currentMonth = today.slice(0, 7);

  // 执行台账计算（必须透传 tradingDays 序列，确保 suspectMissed 疑未成交判定与动作建议正常工作）
  const execRows: ExecRow[] = useMemo(() => {
    return computeExecLedger(plans, trades, { tradingDays });
  }, [plans, trades, tradingDays]);

  // 每日总控看板数据
  const dailySummary = useMemo(() => {
    return buildDailyDisciplineSummary({
      plans,
      trades,
      rows: execRows,
      engineStatus,
      today,
    });
  }, [plans, trades, execRows, engineStatus, today]);

  // 本月收益兑现质量数据
  const monthlySummary = useMemo(() => {
    return buildMonthlyRealizationSummary({
      plans,
      trades,
      rows: execRows,
      month: currentMonth,
    });
  }, [plans, trades, execRows, currentMonth]);

  // 处置动作三组分桶（今日必须处理 / 待落定 / 已归档）
  const todayActions = useMemo(
    () => dailySummary.actions.filter((a) => a.bucket === 'today'),
    [dailySummary.actions],
  );
  const pendingActions = useMemo(
    () => dailySummary.actions.filter((a) => a.bucket === 'pending'),
    [dailySummary.actions],
  );
  const archivedActions = useMemo(
    () => dailySummary.actions.filter((a) => a.bucket === 'archived'),
    [dailySummary.actions],
  );
  const [showArchived, setShowArchived] = useState(false);

  // 生产观测指标联动写入（redOvernightCount、pendingClosureCrossMonth）
  useEffect(() => {
    if (!isEnabled || engineLoading || !wbLoaded || !accLoaded || engineFailed || wbFailed || accFailed) return;

    // 1. 统计历史红色信号过夜未处理数（计划日期小于今日但仍存在红色运营信号，含状态冲突）
    const overnightReds = plans.filter((p) => {
      if (!isStructuredBsPlan(p) || !p.date || p.date >= today) return false;
      const r = execRows.find((row) => row.planId === p.id);
      const relatedTrades = trades.filter((t) => t.planId === p.id);
      const hasConflict = p.riskReviewDecision === 'manual-skip' && relatedTrades.length > 0;
      const sig = classifyControlSignal({ plan: p, row: r, hasConflict });
      return sig.level === 'red';
    }).length;
    setTelemetryMetric('redOvernightCount', overnightReds);

    // 2. 统计待落定跨月数（当月之前的历史计划仍为 pending 状态）
    const crossMonthPendings = plans.filter((p) => {
      if (!isStructuredBsPlan(p) || !p.date) return false;
      const planMonth = p.date.slice(0, 7);
      if (planMonth >= currentMonth) return false;
      const r = execRows.find((row) => row.planId === p.id);
      return !r || r.status === 'pending';
    }).length;
    setTelemetryMetric('pendingClosureCrossMonth', crossMonthPendings);
  }, [plans, trades, execRows, isEnabled, engineLoading, wbLoaded, accLoaded, engineFailed, wbFailed, accFailed, today, currentMonth]);

  // 灰度开关关闭时不展示
  if (!isEnabled) {
    return null;
  }

  // 失败态判定：任一关键依赖明确失败，或加载完毕后仍有数据未加载
  const isFailed = engineFailed || wbFailed || accFailed || (!engineLoading && (!wbLoaded || !accLoaded));
  if (isFailed) {
    const failedServices = [
      engineFailed ? '本地引擎(3210)' : null,
      wbFailed || !wbLoaded ? '工作台数据' : null,
      accFailed || !accLoaded ? '账户资产数据' : null,
    ].filter(Boolean).join('、');

    return (
      <div className="panel sec" style={{ marginBottom: 14, padding: '16px 20px', borderLeft: '4px solid #ff4d4f' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <div style={{ fontWeight: 600, color: '#ff4d4f', fontSize: 14 }}>总控依赖数据加载失败</div>
            <div style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 4 }}>
              无法连接或拉取：{failedServices}。总控已阻断空数据误算，请检查 Node 数据服务后重试。
            </div>
          </div>
          <Button size="small" icon={<ReloadOutlined />} onClick={handleRetryAll}>
            重试连接
          </Button>
        </div>
      </div>
    );
  }

  // 骨架态判定：仍在初始化加载中
  const isLoading = engineLoading || !wbLoaded || !accLoaded;
  if (isLoading) {
    return (
      <div className="panel sec" style={{ marginBottom: 14, padding: '16px 20px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontSize: 14, color: 'var(--text-faint)' }}>实盘收益兑现与执行纪律总控加载中...</span>
          <span className="tag">加载中</span>
        </div>
      </div>
    );
  }

  const { engine, plans: planStats, ai: aiStats } = dailySummary;

  const handleActionClick = (action: ControlActionSuggestion) => {
    if (action.actionCode === 'view-ledger' || action.actionCode === 'mark-missed' || action.actionCode === 'fix-conflict') {
      navigate('/account?tab=execLedger');
      return;
    }
    setConfirmModal(action);
  };

  const handleModalConfirm = async () => {
    if (!confirmModal) return;
    const act = confirmModal;
    setConfirmModal(null);
    if (isReadOnly && (act.actionCode === 'rerun-engine' || act.actionCode === 'rerun-minutes-audit' || act.actionCode === 'rerun-sell-protocol' || act.actionCode === 'rerun-minutes')) {
      antd.message?.warning?.('当前处于总控只读灰度阶段，处置操作已受控禁用');
      return;
    }
    if (act.actionCode === 'risk-review') {
      document.querySelector('.wb-plan-list')?.scrollIntoView({ behavior: 'smooth' });
      return;
    }
    const scanMap: Record<string, { type: 'close' | 'audit' | 'sellproto' | 'minutes'; label: string }> = {
      'rerun-engine': { type: 'close', label: '收盘扫描' },
      'rerun-minutes-audit': { type: 'audit', label: '分钟巡检' },
      'rerun-sell-protocol': { type: 'sellproto', label: '卖出协议' },
      'rerun-minutes': { type: 'minutes', label: '补写分钟' },
    };
    if (scanMap[act.actionCode]) {
      const { type, label } = scanMap[act.actionCode];
      try {
        await engineScan(type);
        antd.message?.success(`${label}已触发并执行完成`);
        handleRetryAll();
      } catch (e: any) {
        antd.message?.error(`${label}执行失败: ${e.message || '服务异常'}`);
      }
      return;
    }
    if (act.actionCode === 'start-engine') {
      antd.message?.info('本地数据服务未启动，请在终端执行 npm start 启动 3210 引擎');
      return;
    }
    navigate('/account?tab=execLedger');
  };

  return (
    <div
      className="panel sec"
      style={{
        marginBottom: 16,
        padding: '14px 18px',
        border: '1px solid rgba(255, 255, 255, 0.08)',
        borderRadius: 8,
        background: 'rgba(26, 31, 44, 0.65)',
      }}
    >
      {/* 头部标题与跳转按钮 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SafetyCertificateOutlined style={{ fontSize: 16, color: 'var(--accent)' }} />
          <span style={{ fontWeight: 600, fontSize: 15, color: 'var(--text-bright)' }}>
            实盘收益兑现与执行纪律总控
          </span>
          <span className="tag tag-accent" style={{ fontSize: 11 }}>V4.1 纪律闭环</span>
          {isReadOnly && (
            <span className="tag tag-warn" style={{ fontSize: 11 }}>
              只读灰度中
            </span>
          )}
          {todayActions.length > 0 && (
            <span className="tag tag-down" style={{ fontSize: 11 }}>
              {todayActions.length} 项今日必办
            </span>
          )}
        </div>
        <Space>
          <Button
            size="small"
            type="link"
            style={{ fontSize: 12, padding: 0 }}
            onClick={() => navigate('/account?tab=execLedger')}
          >
            前往执行台账 <RightOutlined style={{ fontSize: 10 }} />
          </Button>
          <Button size="small" icon={<ReloadOutlined />} onClick={handleRetryAll} title="刷新总控指标" />
        </Space>
      </div>

      {/* 四大核心指标卡片 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10, marginBottom: 12 }}>
        {/* 1. 今日引擎完整性 */}
        <div style={{ background: '#141822', padding: '10px 12px', borderRadius: 6 }}>
          <div style={{ fontSize: 12, color: 'var(--text-faint)', marginBottom: 6, display: 'flex', justifyContent: 'space-between' }}>
            <span>今日引擎完整性</span>
            <span className={`tag ${LEVEL_TAG_CLASS[engine.level]}`}>{engine.level === 'green' ? '正常' : '滞后'}</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
            <Tag color={engine.closeScanOk ? 'green' : engine.tradingDay ? 'red' : 'default'}>
              收盘扫描: {engine.closeScanOk ? '完成' : '未跑'}
            </Tag>
            <Tag color={engine.minutesOk ? 'green' : engine.tradingDay ? 'orange' : 'default'}>
              分钟落盘: {engine.minutesOk ? '完成' : '未跑'}
            </Tag>
            <Tag color={engine.minutesAuditOk ? 'green' : engine.tradingDay ? 'red' : 'default'}>
              分钟巡检: {engine.minutesAuditOk ? '通过' : engine.laggedItems?.some((i) => i.includes('巡检未通过')) ? '未通过' : '未跑'}
            </Tag>
            <Tag color={engine.sellProtocolOk ? 'green' : engine.tradingDay ? 'red' : 'default'}>
              卖出协议: {engine.sellProtocolOk ? '完成' : '未跑'}
            </Tag>
          </div>
        </div>

        {/* 2. 今日计划闭环 */}
        <div style={{ background: '#141822', padding: '10px 12px', borderRadius: 6 }}>
          <div style={{ fontSize: 12, color: 'var(--text-faint)', marginBottom: 6, display: 'flex', justifyContent: 'space-between' }}>
            <span>今日结构化计划闭环</span>
            <span className="num" style={{ fontWeight: 600 }}>{planStats.total} 笔</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
            <Tag color={planStats.filled > 0 ? 'green' : 'default'}>已成交: {planStats.filled}</Tag>
            <Tag color={planStats.manualSkip > 0 ? 'purple' : 'default'}>人工跳过: {planStats.manualSkip}</Tag>
            <Tag color={planStats.missed + planStats.blocked > 0 ? 'red' : 'default'}>未成交: {planStats.missed + planStats.blocked}</Tag>
            <Tag color={planStats.pending > 0 ? 'gold' : 'default'}>待执行: {planStats.pending}</Tag>
            {planStats.needsFix > 0 && <Tag color="error">待修正: {planStats.needsFix}</Tag>}
          </div>
        </div>

        {/* 3. AI 风险复核 */}
        <div style={{ background: '#141822', padding: '10px 12px', borderRadius: 6 }}>
          <div style={{ fontSize: 12, color: 'var(--text-faint)', marginBottom: 6, display: 'flex', justifyContent: 'space-between' }}>
            <span>AI 排雷人工复核</span>
            <span className="tag tag-engine" style={{ fontSize: 11 }}>风险 {aiStats.totalRisks} 只</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
            <Tag color={aiStats.unreviewed > 0 ? 'red' : 'green'}>
              待人工复核: {aiStats.unreviewed}
            </Tag>
            {aiStats.expired > 0 && <Tag color="warning">复核过期: {aiStats.expired}</Tag>}
            <Tag color="cyan">已复核: {aiStats.reviewed}</Tag>
          </div>
        </div>

        {/* 4. 本月执行质量（完整指标展示：均值、P90、Top滑点、未成交率、待落定、AI未复核、残差） */}
        <div style={{ background: '#141822', padding: '10px 12px', borderRadius: 6 }}>
          <div style={{ fontSize: 12, color: 'var(--text-faint)', marginBottom: 6, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>本月执行质量 ({currentMonth})</span>
            <span className="num" style={{ fontSize: 11 }}>入账 {monthlySummary.totalPlans} 笔</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11, marginBottom: 4 }}>
            <span style={{ color: 'var(--text-faint)' }}>
              滑点均值: <span className="num" style={{ color: (monthlySummary.slipMean ?? 0) >= 150 ? 'var(--warn)' : 'inherit' }}>
                {monthlySummary.slipMean != null ? `${monthlySummary.slipMean} bp` : '—'}
              </span>
            </span>
            <span style={{ color: 'var(--text-faint)' }}>
              P90: <span className="num">{monthlySummary.slipP90 != null ? `${monthlySummary.slipP90} bp` : '—'}</span>
            </span>
            <span style={{ color: 'var(--text-faint)' }}>
              未成交率: <span className="num">{monthlySummary.missRate != null ? `${monthlySummary.missRate}%` : '—'}</span>
            </span>
            <span style={{ color: 'var(--text-faint)' }}>
              待落定: <span className="num" style={{ color: monthlySummary.pendingClosureCount > 0 ? 'var(--warn)' : 'inherit' }}>
                {monthlySummary.pendingClosureCount}
              </span>
            </span>
            <span style={{ color: 'var(--text-faint)' }}>
              AI未复核: <span className="num" style={{ color: monthlySummary.unreviewedRiskCount > 0 ? '#ff4d4f' : 'inherit' }}>
                {monthlySummary.unreviewedRiskCount}
              </span>
            </span>
          </div>
          <div style={{ fontSize: 11, display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid rgba(255,255,255,0.06)', paddingTop: 4 }}>
            <span style={{ color: 'var(--text-faint)' }}>
              Top滑点: {monthlySummary.topSlip ? `${monthlySummary.topSlip.code} (${monthlySummary.topSlip.slipBp}bp)` : '无'}
            </span>
            {monthlySummary.residualList.length > 0 ? (
              <Button
                size="small"
                type="link"
                style={{ fontSize: 11, padding: 0 }}
                icon={<UnorderedListOutlined />}
                onClick={() => setShowResidualDrawer(true)}
              >
                待复盘残差({monthlySummary.residualList.length})
              </Button>
            ) : (
              <span style={{ color: 'var(--text-faint)' }}>待复盘残差: 0</span>
            )}
          </div>
        </div>
      </div>

      {/* 处置动作分组看板 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {/* 今日必须处理 */}
        {todayActions.length > 0 && (
          <div style={{ background: 'rgba(255, 77, 79, 0.08)', border: '1px solid rgba(255, 77, 79, 0.3)', borderRadius: 6, padding: '8px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
              <ExclamationCircleOutlined style={{ color: '#ff4d4f' }} />
              <span style={{ fontWeight: 600, color: '#ff7875', fontSize: 13 }}>今日必须处理（{todayActions.length}）</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {todayActions.map((act, idx) => (
                <div key={idx} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, flexWrap: 'wrap', gap: 6 }}>
                  <div>
                    <span className="tag tag-down" style={{ marginRight: 6 }}>{act.signalName}</span>
                    {act.code && <span style={{ fontWeight: 600, marginRight: 6 }}>{act.code}</span>}
                    <span style={{ color: 'var(--text-faint)' }}>{act.detail || act.condition}</span>
                    <span style={{ fontSize: 11, color: '#ff7875', marginLeft: 8 }}>[限: {act.deadline}]</span>
                  </div>
                  <Button size="small" type="primary" danger onClick={() => handleActionClick(act)}>
                    {act.actionLabel}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 待落定 / 推进 */}
        {pendingActions.length > 0 && (
          <div style={{ background: 'rgba(250, 173, 20, 0.08)', border: '1px solid rgba(250, 173, 20, 0.25)', borderRadius: 6, padding: '8px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
              <span style={{ fontWeight: 600, color: '#ffd591', fontSize: 13 }}>待落定事项（{pendingActions.length}）</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {pendingActions.slice(0, 3).map((act, idx) => (
                <div key={idx} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, flexWrap: 'wrap', gap: 6 }}>
                  <div>
                    <span className="tag tag-warn" style={{ marginRight: 6 }}>{act.signalName}</span>
                    {act.code && <span style={{ fontWeight: 600, marginRight: 6 }}>{act.code}</span>}
                    <span style={{ color: 'var(--text-faint)' }}>{act.detail || act.condition}</span>
                    <span style={{ fontSize: 11, color: 'var(--warn)', marginLeft: 8 }}>[限: {act.deadline}]</span>
                  </div>
                  <Button size="small" onClick={() => handleActionClick(act)}>
                    {act.actionLabel}
                  </Button>
                </div>
              ))}
              {pendingActions.length > 3 && (
                <div style={{ fontSize: 11, color: 'var(--text-faint)', textAlign: 'right' }}>
                  另有 {pendingActions.length - 3} 项待落定，详见执行台账。
                </div>
              )}
            </div>
          </div>
        )}

        {/* 已归档事项（默认折叠） */}
        {archivedActions.length > 0 && (
          <div style={{ background: 'rgba(82, 196, 26, 0.05)', border: '1px solid rgba(82, 196, 26, 0.2)', borderRadius: 6, padding: '8px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer' }} onClick={() => setShowArchived((prev) => !prev)}>
              <span style={{ fontWeight: 600, color: '#95de64', fontSize: 13 }}>
                已归档事项（{archivedActions.length}）
              </span>
              <Button size="small" type="link" style={{ fontSize: 11, padding: 0 }}>
                {showArchived ? '收起' : '展开'}
              </Button>
            </div>
            {showArchived && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                {archivedActions.slice(0, 5).map((act, idx) => (
                  <div key={idx} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, flexWrap: 'wrap', gap: 6 }}>
                    <div>
                      <span className="tag tag-up" style={{ marginRight: 6 }}>{act.signalName}</span>
                      {act.code && <span style={{ fontWeight: 600, marginRight: 6 }}>{act.code}</span>}
                      <span style={{ color: 'var(--text-faint)' }}>{act.condition || '已正常闭环归档'}</span>
                    </div>
                    <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>[状态: 已闭环]</span>
                  </div>
                ))}
                {archivedActions.length > 5 && (
                  <div style={{ fontSize: 11, color: 'var(--text-faint)', textAlign: 'right' }}>
                    另有 {archivedActions.length - 5} 项已归档，详见执行台账。
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {todayActions.length === 0 && pendingActions.length === 0 && engine.level === 'green' && (
          <div style={{ fontSize: 12, color: 'var(--text-faint)', textAlign: 'center', padding: '6px 0' }}>
            🎉 今日暂无阻塞异常，执行纪律保持完备。
          </div>
        )}
      </div>

      {/* 确认处置弹窗 */}
      <Modal
        open={Boolean(confirmModal)}
        title={
          <Space>
            <ExclamationCircleOutlined style={{ color: LEVEL_COLOR[confirmModal?.level || 'yellow'] }} />
            <span>确认执行处置动作：{confirmModal?.actionLabel}</span>
          </Space>
        }
        onOk={handleModalConfirm}
        onCancel={() => setConfirmModal(null)}
        okText={isReadOnly ? '只读禁用' : '立即前往处理'}
        okButtonProps={{ disabled: isReadOnly }}
        cancelText="取消"
        width={440}
      >
        <div style={{ fontSize: 13, lineHeight: 1.6, marginTop: 8 }}>
          {isReadOnly && (
            <div
              style={{
                marginBottom: 10,
                padding: '6px 10px',
                background: 'rgba(250, 173, 20, 0.1)',
                border: '1px solid rgba(250, 173, 20, 0.3)',
                borderRadius: 4,
                color: '#ffd591',
                fontSize: 12,
              }}
            >
              当前处于总控只读灰度阶段（SR_DISCIPLINE_PANEL_READONLY=true），服务端处置操作已受控禁用。
            </div>
          )}
          <p><strong>异常项：</strong>{confirmModal?.signalName}</p>
          <p><strong>股票代码：</strong>{confirmModal?.code || '全局事项'}</p>
          <p><strong>最晚处理时限：</strong>{confirmModal?.deadline}</p>
          <p><strong>闭环要求：</strong>{confirmModal?.condition}</p>
          <p style={{ color: 'var(--text-faint)', fontSize: 12, marginTop: 8 }}>
            点击「立即前往处理」将跳转到对应功能卡片进行操作，操作确认前不会直接修改您的数据。
          </p>
        </div>
      </Modal>

      {/* 待复盘残差抽屉（严格零金额原则与非算法裁定） */}
      <Drawer
        title="待复盘残差清单（仅清单记录，不作金额与算法成败裁定）"
        open={showResidualDrawer}
        onClose={() => setShowResidualDrawer(false)}
        size={480}
      >
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--text-faint)' }}>
          已闭环但未被系统漏损、执行漏损、人工跳过或 AI 风险归因的主计划，仅列为待复盘线索，供后续抽样复核。
        </div>
        <Table
          size="small"
          rowKey="planId"
          dataSource={monthlySummary.residualList}
          pagination={false}
          columns={[
            { title: '计划 ID', dataIndex: 'planId', key: 'planId', width: 100, render: (v: string) => <span className="num" style={{ fontSize: 11 }}>{v}</span> },
            { title: '股票代码', dataIndex: 'code', key: 'code', width: 90, render: (v: string) => <span className="num">{v}</span> },
            { title: '股票名称', dataIndex: 'codeName', key: 'codeName', render: (v?: string) => v || '—' },
            { title: '状态说明', dataIndex: 'note', key: 'note', render: (v: string) => <span style={{ color: 'var(--text-faint)' }}>{v}</span> },
          ]}
        />
      </Drawer>
    </div>
  );
};
