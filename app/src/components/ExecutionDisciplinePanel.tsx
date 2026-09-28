/**
 * 实盘收益兑现与执行纪律总控面板 (ExecutionDisciplinePanel.tsx)
 * 依据 docs/待实现的计划/设计方案_实盘收益兑现总控与执行纪律闭环.md
 * 
 * 核心设计与架构守则：
 * 1. 外层 Gate 模式：未启用时直接返回 null，严禁在禁用状态下注册轮询或网络请求；
 * 2. 灰度与回滚支持：由 rolloutStages 统一纳管阶段与只读安全防御；
 * 3. 三态防伪：骨架/数据/失败重试，严禁在依赖或交易日历缺失时静默伪造绿灯；
 * 4. 纯展示与装配层：业务逻辑与数据流交由 Hook 与子组件负责，本文件保持 ≤ 300 行。
 */

import React, { useState } from 'react';
import { Button, Space } from 'antd';
import {
  SafetyCertificateOutlined,
  ReloadOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import {
  isDisciplinePanelEnabled,
  isDisciplinePanelReadOnly,
} from '../core/rolloutStages';
import { useRolloutStage } from '../hooks/useRolloutStage';
import type { ControlActionSuggestion } from '../core/profitRealization';
import { useExecutionDisciplineData } from '../hooks/useExecutionDisciplineData';
import { DisciplineActionList } from './discipline/DisciplineActionList';
import { DisciplineActionModal } from './discipline/DisciplineActionModal';
import { DisciplineResidualDrawer } from './discipline/DisciplineResidualDrawer';

/** 内层总控内容组件：仅在 Gate 放行后挂载，执行 Hooks 与轮询 */
const ExecutionDisciplinePanelContent: React.FC = () => {
  const navigate = useNavigate();
  useRolloutStage();
  const isReadOnly = isDisciplinePanelReadOnly();

  const {
    engineLoading,
    wbLoaded,
    accLoaded,
    isFailed,
    failedServices,
    dailySummary,
    monthlySummary,
    todayActions,
    pendingActions,
    archivedActions,
    handleRetryAll,
  } = useExecutionDisciplineData();

  const [confirmModal, setConfirmModal] = useState<ControlActionSuggestion | null>(null);
  const [showResidualDrawer, setShowResidualDrawer] = useState(false);

  // 1. 骨架态：初始加载且无任何致命错误
  if (engineLoading && !wbLoaded && !accLoaded) {
    return (
      <div className="panel sec" style={{ marginBottom: 16, padding: '14px 18px', opacity: 0.7 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <SafetyCertificateOutlined style={{ fontSize: 16, color: 'var(--accent)' }} />
          <span style={{ fontWeight: 600, fontSize: 14 }}>实盘收益兑现与执行纪律总控加载中...</span>
          <span className="tag tag-warn" style={{ fontSize: 11 }}>加载中</span>
        </div>
      </div>
    );
  }

  // 2. 失败态判定：任一关键依赖明确失败（含交易日历拉取失败）
  if (isFailed) {
    return (
      <div className="panel sec" style={{ marginBottom: 14, padding: '16px 20px', borderLeft: '4px solid #ff4d4f' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <div style={{ fontWeight: 600, color: '#ff4d4f', fontSize: 14 }}>总控依赖数据加载失败</div>
            <div style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 4 }}>
              无法连接或拉取：{failedServices}。总控已阻断空数据误算，请检查 Node 数据服务后重试。
            </div>
          </div>
          <Button size="small" type="primary" danger icon={<ReloadOutlined />} onClick={handleRetryAll}>
            重试连接
          </Button>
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
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={handleRetryAll}
            title="刷新总控指标"
            aria-label="刷新总控指标"
          />
        </Space>
      </div>

      {/* 四大核心指标卡片 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10, marginBottom: 12 }}>
        {/* 卡片 1: 引擎完整性 */}
        <div style={{ background: 'rgba(255, 255, 255, 0.03)', borderRadius: 6, padding: '10px 12px', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>今日引擎完整性</span>
            <span className={`tag ${engine.level === 'red' ? 'tag-down' : engine.level === 'yellow' ? 'tag-warn' : 'tag-up'}`}>
              {engine.level === 'red' ? '漏扫告警' : engine.level === 'yellow' ? '存在滞后' : '扫描完整'}
            </span>
          </div>
          <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>收盘扫描:</span>
              <span style={{ color: engine.closeScanOk ? 'var(--up)' : 'var(--warn)' }}>{engine.closeScanOk ? '已落盘' : '未落盘'}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>分钟巡检:</span>
              <span style={{ color: engine.minutesAuditOk ? 'var(--up)' : 'var(--warn)' }}>{engine.minutesAuditOk ? '通过' : '未通过'}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>卖出协议:</span>
              <span style={{ color: engine.sellProtocolOk ? 'var(--up)' : 'var(--warn)' }}>{engine.sellProtocolOk ? '已运行' : '待运行'}</span>
            </div>
          </div>
        </div>

        {/* 卡片 2: 今日计划闭环 */}
        <div style={{ background: 'rgba(255, 255, 255, 0.03)', borderRadius: 6, padding: '10px 12px', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>今日计划闭环</span>
            <span style={{ fontSize: 12, fontWeight: 600 }}>{planStats.total} 笔</span>
          </div>
          <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>已成交/部分:</span>
              <span style={{ color: 'var(--up)' }}>{planStats.filled + planStats.partial} 笔</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>未成交/跳过:</span>
              <span>{planStats.missed + planStats.manualSkip} 笔</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>待执行/落定:</span>
              <span style={{ color: planStats.pending > 0 ? 'var(--warn)' : 'var(--text-muted)' }}>{planStats.pending} 笔</span>
            </div>
          </div>
        </div>

        {/* 卡片 3: AI 排雷复核 */}
        <div style={{ background: 'rgba(255, 255, 255, 0.03)', borderRadius: 6, padding: '10px 12px', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>AI 风险人工复核</span>
            <span className={`tag ${aiStats.unreviewed > 0 ? 'tag-warn' : 'tag-up'}`}>
              {aiStats.unreviewed > 0 ? `${aiStats.unreviewed} 待复核` : '全部已复核'}
            </span>
          </div>
          <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>总风险计划:</span>
              <span>{aiStats.totalRisks} 笔</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>已人工复核:</span>
              <span style={{ color: 'var(--up)' }}>{aiStats.reviewed} 笔</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>快照已过期:</span>
              <span style={{ color: aiStats.expired > 0 ? 'var(--warn)' : 'var(--text-muted)' }}>{aiStats.expired} 笔</span>
            </div>
          </div>
        </div>

        {/* 卡片 4: 本月执行质量与残差入口 */}
        <div style={{ background: 'rgba(255, 255, 255, 0.03)', borderRadius: 6, padding: '10px 12px', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>本月执行质量</span>
            <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
              未成交率: {monthlySummary.missRate != null ? `${monthlySummary.missRate}%` : '0%'}
            </span>
          </div>
          <div style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>实际滑点均值:</span>
              <span style={{ color: (monthlySummary.slipMean ?? 0) > 100 ? 'var(--warn)' : 'inherit' }}>
                {monthlySummary.slipMean != null ? `${monthlySummary.slipMean > 0 ? '+' : ''}${monthlySummary.slipMean} bp` : '--'}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-faint)' }}>P90 滑点 / 最大:</span>
              <span>
                {monthlySummary.slipP90 != null ? `${monthlySummary.slipP90 > 0 ? '+' : ''}${monthlySummary.slipP90} bp` : '--'}
                {monthlySummary.topSlip ? ` (${monthlySummary.topSlip.code})` : ''}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: 'var(--text-faint)' }}>待落定/残差:</span>
              <Space size={6}>
                <span style={{ color: monthlySummary.pendingClosureCount > 0 ? 'var(--warn)' : 'inherit' }}>
                  {monthlySummary.pendingClosureCount} 待落定
                </span>
                {monthlySummary.residualList.length > 0 && (
                  <Button
                    size="small"
                    type="link"
                    style={{ fontSize: 11, padding: 0 }}
                    onClick={() => setShowResidualDrawer(true)}
                  >
                    残差({monthlySummary.residualList.length})
                  </Button>
                )}
              </Space>
            </div>
          </div>
        </div>
      </div>

      {/* 处置动作三组看板 (今日必办 / 待落定 / 已归档) */}
      <DisciplineActionList
        todayActions={todayActions}
        pendingActions={pendingActions}
        archivedActions={archivedActions}
        engineLevel={engine.level}
        onActionClick={handleActionClick}
      />

      {/* 确认处置弹窗 */}
      <DisciplineActionModal
        confirmModal={confirmModal}
        isReadOnly={isReadOnly}
        onClose={() => setConfirmModal(null)}
        onRetry={handleRetryAll}
        onNavigateAccount={() => navigate('/account?tab=execLedger')}
      />

      {/* 待复盘残差抽屉 */}
      <DisciplineResidualDrawer
        open={showResidualDrawer}
        onClose={() => setShowResidualDrawer(false)}
        residualList={monthlySummary.residualList}
      />
    </div>
  );
};

/**
 * 外部导出的总控 Gate 组件
 * 核心安全硬约束：未启用时直接返回 null，绝对不挂载内层组件及其 Hooks 与定时器！
 */
export const ExecutionDisciplinePanel: React.FC = () => {
  useRolloutStage();
  const isEnabled = isDisciplinePanelEnabled();
  if (!isEnabled) {
    return null;
  }
  return <ExecutionDisciplinePanelContent />;
};
