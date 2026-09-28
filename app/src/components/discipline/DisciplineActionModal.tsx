/**
 * 处置动作确认弹窗组件 (DisciplineActionModal.tsx)
 * 职责：
 * 1. 展示异常项详细处置对象、时限与闭环条件；
 * 2. 识别只读灰度状态，在只读阶段物理禁用写操作并展示防护横幅；
 * 3. 正常放行阶段调用引擎扫描接口或导航至对应卡片。
 */

import React from 'react';
import { Modal, Space } from 'antd';
import { ExclamationCircleOutlined } from '@ant-design/icons';
import { antd } from '../../antd-static';
import { engineScan } from '../../api/engine';
import type { ControlActionSuggestion, ControlSignalLevel } from '../../core/profitRealization';
import { isDisciplinePanelReadOnly } from '../../core/rolloutStages';
import { useRolloutStage } from '../../hooks/useRolloutStage';

const LEVEL_COLOR: Record<ControlSignalLevel, string> = {
  red: '#ff4d4f',
  yellow: '#faad14',
  green: '#52c41a',
};

interface DisciplineActionModalProps {
  confirmModal: ControlActionSuggestion | null;
  isReadOnly: boolean;
  onClose: () => void;
  onRetry: () => void;
  onNavigateAccount: () => void;
}

export const DisciplineActionModal: React.FC<DisciplineActionModalProps> = ({
  confirmModal,
  isReadOnly,
  onClose,
  onRetry,
  onNavigateAccount,
}) => {
  // 响应式订阅当前灰度阶段变更（保证弹窗已打开时发生回滚即时响应重渲染）
  useRolloutStage();

  if (!confirmModal) return null;

  const effectiveReadOnly = isReadOnly || isDisciplinePanelReadOnly();

  const handleConfirm = async () => {
    // 提交时实时二次强校验（防止弹窗已打开时阶段回滚导致旧弹窗闭包绕过）
    const currentReadOnly = isDisciplinePanelReadOnly();
    if (effectiveReadOnly || currentReadOnly) {
      onClose();
      antd.message?.warning?.('当前处于总控只读灰度阶段，处置操作已受控禁用');
      return;
    }
    onClose();
    if (confirmModal.actionCode === 'risk-review') {
      document.querySelector('.wb-plan-list')?.scrollIntoView({ behavior: 'smooth' });
      return;
    }
    const scanMap: Record<string, { type: 'close' | 'audit' | 'sellproto' | 'minutes'; label: string }> = {
      'rerun-engine': { type: 'close', label: '收盘扫描' },
      'rerun-minutes-audit': { type: 'audit', label: '分钟巡检' },
      'rerun-sell-protocol': { type: 'sellproto', label: '卖出协议' },
      'rerun-minutes': { type: 'minutes', label: '补写分钟' },
    };
    if (scanMap[confirmModal.actionCode]) {
      const { type, label } = scanMap[confirmModal.actionCode];
      try {
        await engineScan(type);
        antd.message?.success(`${label}已触发并执行完成`);
        onRetry();
      } catch (e: any) {
        antd.message?.error(`${label}执行失败: ${e.message || '服务异常'}`);
      }
      return;
    }
    if (confirmModal.actionCode === 'start-engine') {
      antd.message?.info('本地数据服务未启动，请在终端执行 npm start 启动 3210 引擎');
      return;
    }
    onNavigateAccount();
  };

  return (
    <Modal
      open={Boolean(confirmModal)}
      title={
        <Space>
          <ExclamationCircleOutlined style={{ color: LEVEL_COLOR[confirmModal.level || 'yellow'] }} />
          <span>确认执行处置动作：{confirmModal.actionLabel}</span>
        </Space>
      }
      onOk={handleConfirm}
      onCancel={onClose}
      okText={effectiveReadOnly ? '只读禁用' : '立即前往处理'}
      okButtonProps={{ disabled: effectiveReadOnly }}
      cancelText="取消"
      width={440}
    >
      <div style={{ fontSize: 13, lineHeight: 1.6, marginTop: 8 }}>
        {effectiveReadOnly && (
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
            当前处于总控只读灰度阶段，服务端处置操作已受控禁用。
          </div>
        )}
        <p><strong>异常项：</strong>{confirmModal.signalName}</p>
        <p><strong>股票代码：</strong>{confirmModal.code || '全局事项'}</p>
        <p><strong>最晚处理时限：</strong>{confirmModal.deadline}</p>
        <p><strong>闭环要求：</strong>{confirmModal.condition}</p>
        <p style={{ color: 'var(--text-faint)', fontSize: 12, marginTop: 8 }}>
          点击「立即前往处理」将跳转到对应功能卡片进行操作，操作确认前不会直接修改您的数据。
        </p>
      </div>
    </Modal>
  );
};
