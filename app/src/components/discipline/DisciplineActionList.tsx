/**
 * 处置动作列表展示组件 (DisciplineActionList.tsx)
 * 职责：
 * 1. 分组展示「今日必须处理」、「待落定」与「已归档」处置卡片；
 * 2. 交互无障碍规范：折叠交互采用标准 <button> 并具备 aria-expanded 属性，符合 Web Interface Guidelines。
 */

import React, { useState } from 'react';
import { Button } from 'antd';
import { ExclamationCircleOutlined, DownOutlined, UpOutlined } from '@ant-design/icons';
import type { ControlActionSuggestion } from '../../core/profitRealization';

interface DisciplineActionListProps {
  todayActions: ControlActionSuggestion[];
  pendingActions: ControlActionSuggestion[];
  archivedActions: ControlActionSuggestion[];
  engineLevel: 'red' | 'yellow' | 'green';
  onActionClick: (act: ControlActionSuggestion) => void;
}

export const DisciplineActionList: React.FC<DisciplineActionListProps> = ({
  todayActions,
  pendingActions,
  archivedActions,
  engineLevel,
  onActionClick,
}) => {
  const [showArchived, setShowArchived] = useState(false);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* 今日必须处理 (Red) */}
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
                <Button size="small" type="primary" danger onClick={() => onActionClick(act)}>
                  {act.actionLabel}
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 待落定 / 推进 (Yellow) */}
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
                <Button size="small" onClick={() => onActionClick(act)}>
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

      {/* 已归档事项 (Green，默认折叠，按钮式无障碍展开) */}
      {archivedActions.length > 0 && (
        <div style={{ background: 'rgba(82, 196, 26, 0.05)', border: '1px solid rgba(82, 196, 26, 0.2)', borderRadius: 6, padding: '8px 12px' }}>
          <button
            type="button"
            aria-expanded={showArchived}
            onClick={() => setShowArchived((prev) => !prev)}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              width: '100%',
              background: 'none',
              border: 'none',
              padding: 0,
              cursor: 'pointer',
              textAlign: 'left',
              font: 'inherit',
            }}
          >
            <span style={{ fontWeight: 600, color: '#95de64', fontSize: 13 }}>
              已归档事项（{archivedActions.length}）
            </span>
            <span style={{ fontSize: 12, color: 'var(--text-faint)', display: 'flex', alignItems: 'center', gap: 4 }}>
              {showArchived ? '收起' : '展开'}
              {showArchived ? <UpOutlined style={{ fontSize: 10 }} /> : <DownOutlined style={{ fontSize: 10 }} />}
            </span>
          </button>
          {showArchived && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
              {archivedActions.map((act, idx) => (
                <div key={idx} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, opacity: 0.85 }}>
                  <div>
                    <span className="tag tag-up" style={{ marginRight: 6 }}>{act.signalName}</span>
                    {act.code && <span style={{ fontWeight: 600, marginRight: 6 }}>{act.code}</span>}
                    <span style={{ color: 'var(--text-faint)' }}>{act.condition}</span>
                  </div>
                  <span style={{ fontSize: 11, color: '#52c41a' }}>已闭环</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {todayActions.length === 0 && pendingActions.length === 0 && engineLevel === 'green' && (
        <div style={{ fontSize: 12, color: 'var(--text-faint)', textAlign: 'center', padding: '6px 0' }}>
          🎉 今日暂无阻塞异常，执行纪律保持完备。
        </div>
      )}
    </div>
  );
};
