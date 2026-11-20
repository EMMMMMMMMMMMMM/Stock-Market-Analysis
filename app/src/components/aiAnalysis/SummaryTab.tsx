/**
 * 轻量量化 + AI 分析闭环 v2.2 - 摘要 Tab (SummaryTab)
 * 依据 14_上层 与 17_上层：展示生命周期阶段、判定理由链、关键信号与关键词
 */

import React from 'react';
import { Card, Typography, Space, Descriptions, Divider } from 'antd';
import { CheckCircleOutlined, InfoCircleOutlined, FireOutlined } from '@ant-design/icons';
import type { AnalysisSnapshot } from '../../core/quant';

const { Title, Text } = Typography;

interface SummaryTabProps {
  snapshot: AnalysisSnapshot;
}

const STAGE_TAG_CONFIG: Record<string, { color: string; label: string }> = {
  starting: { color: 'cyan', label: '启动期' },
  strengthening: { color: 'blue', label: '强化期' },
  accelerating: { color: 'purple', label: '加速期' },
  climax: { color: 'gold', label: '高潮期' },
  weakening: { color: 'orange', label: '分化弱化期' },
  retreating: { color: 'red', label: '退潮期' },
  range: { color: 'default', label: '震荡整理' },
  unknown: { color: 'default', label: '观察态' },
};

export const SummaryTab: React.FC<SummaryTabProps> = ({ snapshot }) => {
  const stage = snapshot.stage || 'unknown';
  const stageConfig = STAGE_TAG_CONFIG[stage] || STAGE_TAG_CONFIG.unknown;
  const dq = snapshot.dataQuality;
  const hasValidScore = dq && typeof dq.score === 'number' && Number.isFinite(dq.score);
  const isComplete = dq?.status === 'complete';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 阶段大卡片 */}
      <Card
        style={{
          background: 'linear-gradient(135deg, #1f293d 0%, #161e2e 100%)',
          borderColor: '#2d3748',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <Text style={{ color: '#a0aec0', fontSize: 12 }}>量化生命周期阶段</Text>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 }}>
              <Title level={4} style={{ color: '#f7fafc', margin: 0 }}>
                {stageConfig.label}
              </Title>
              <span className="tag tag-accent" style={{ fontSize: 12, padding: '2px 8px' }}>
                {stageConfig.label}
              </span>
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <Text style={{ color: '#a0aec0', fontSize: 12 }}>数据质量评估</Text>
            <div style={{ marginTop: 4 }}>
              {hasValidScore ? (
                <span className={`tag ${isComplete ? 'tag-pass' : 'tag-warn'}`}>
                  <span className="num">{dq.score}</span>分 · {isComplete ? '完整' : '部分'}
                </span>
              ) : (
                <span className="tag tag-neutral">数据不足 · 未知</span>
              )}
            </div>
          </div>
        </div>

        <Divider style={{ borderColor: '#2d3748', margin: '14px 0' }} />

        {/* 触发与时间元数据 */}
        <Descriptions column={2} size="small">
          <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>交易时段</span>}>
            <Text style={{ color: '#e2e8f0' }}>{snapshot.session === 'close' ? '收盘盘后' : '盘中运行'}</Text>
          </Descriptions.Item>
          <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>基准时点</span>}>
            <Text style={{ color: '#e2e8f0' }}>{snapshot.tradeDate}</Text>
          </Descriptions.Item>
          <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>数据截止</span>}>
            <Text style={{ color: '#e2e8f0' }}>{snapshot.dataAsOf}</Text>
          </Descriptions.Item>
          {snapshot.triggerPrice && (
            <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>触发基准价</span>}>
              <Text style={{ color: '#63b3ed', fontWeight: 600 }}>¥{snapshot.triggerPrice.toFixed(2)}</Text>
            </Descriptions.Item>
          )}
          <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>版本规范</span>}>
            <Text style={{ color: '#718096' }}>{snapshot.schemaVersion}</Text>
          </Descriptions.Item>
        </Descriptions>
      </Card>

      {/* 判据依据证据链 */}
      <Card title={<span style={{ color: '#e2e8f0', fontSize: 14 }}>判定事实依据</span>} style={{ background: '#1a1f2c', borderColor: '#2d3748' }}>
        <Space orientation="vertical" style={{ width: '100%' }}>
          {snapshot.signals && snapshot.signals.length > 0 ? (
            snapshot.signals.map((s, idx) => (
              <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <CheckCircleOutlined style={{ color: '#48bb78', fontSize: 14 }} />
                <Text style={{ color: '#cbd5e0' }}>{s}</Text>
              </div>
            ))
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <InfoCircleOutlined style={{ color: '#63b3ed' }} />
              <Text style={{ color: '#a0aec0' }}>基于5日超额收益、成交量比及宽度多维指标判定</Text>
            </div>
          )}
        </Space>
      </Card>

      {/* 量化关键词 */}
      {snapshot.keywords && snapshot.keywords.length > 0 && (
        <Card title={<span style={{ color: '#e2e8f0', fontSize: 14 }}>核心量化标签</span>} style={{ background: '#1a1f2c', borderColor: '#2d3748' }}>
          <Space wrap size={[8, 8]}>
            {snapshot.keywords.map((k, i) => (
              <span key={i} className="tag tag-accent" style={{ fontSize: 12, padding: '3px 8px' }}>
                <FireOutlined style={{ marginRight: 4 }} />
                {k}
              </span>
            ))}
          </Space>
        </Card>
      )}

      {/* 降级警示提示 */}
      {dq?.warnings && dq.warnings.length > 0 ? (
        <div style={{ padding: 10, background: 'rgba(237, 137, 54, 0.1)', borderRadius: 6, border: '1px solid #ed8936' }}>
          <Text style={{ color: '#ed8936', fontSize: 12 }}>
            ⚠️ 提示：{dq.warnings.join('；')}
          </Text>
        </div>
      ) : dq?.missingFields && dq.missingFields.length > 0 ? (
        <div style={{ padding: 10, background: 'rgba(237, 137, 54, 0.08)', borderRadius: 6, border: '1px solid #4a5568' }}>
          <Text style={{ color: '#a0aec0', fontSize: 12 }}>
            缺项字段：{dq.missingFields.join('、')}
          </Text>
        </div>
      ) : null}
    </div>
  );
};
