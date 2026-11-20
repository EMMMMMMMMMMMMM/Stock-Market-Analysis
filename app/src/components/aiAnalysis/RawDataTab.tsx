/**
 * 轻量量化 + AI 分析闭环 v2.2 - 原始数据 Tab (RawDataTab)
 * 依据 01_共享 与 14_上层：展示完整不可变快照 JSON、签名哈希与 DataQuality 评分
 */

import React from 'react';
import { Card, Descriptions, Typography, Button, message } from 'antd';
import { CopyOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import type { AnalysisSnapshot } from '../../core/quant';

const { Text } = Typography;

interface RawDataTabProps {
  snapshot: AnalysisSnapshot;
}

export const RawDataTab: React.FC<RawDataTabProps> = ({ snapshot }) => {
  const dq = snapshot.dataQuality;

  const handleCopy = () => {
    navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
    message.success('快照 JSON 已复制到剪贴板');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 签名防篡改卡片 */}
      <Card
        title={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>
              <SafetyCertificateOutlined style={{ marginRight: 6, color: '#48bb78' }} />
              防篡改快照哈希与版本
            </span>
            <Button size="small" icon={<CopyOutlined />} onClick={handleCopy}>
              复制 JSON
            </Button>
          </div>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        <Descriptions column={1} size="small">
          <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>快照 ID (SnapshotId)</span>}>
            <Text code style={{ color: '#63b3ed' }}>{snapshot.snapshotId}</Text>
          </Descriptions.Item>
          <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>条件签名 (conditionHash)</span>}>
            <Text code style={{ color: '#48bb78' }}>{snapshot.conditionHash}</Text>
          </Descriptions.Item>
          <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>Schema / 规则版本</span>}>
            <Text style={{ color: '#cbd5e0' }}>{snapshot.schemaVersion} / {snapshot.ruleVersion}</Text>
          </Descriptions.Item>
          <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>生成时间 / 时区</span>}>
            <Text style={{ color: '#cbd5e0' }}>{snapshot.generatedAt} ({snapshot.timezone})</Text>
          </Descriptions.Item>
        </Descriptions>
      </Card>

      {/* 数据质量细节 */}
      {dq && (
        <Card title={<span style={{ color: '#e2e8f0', fontSize: 14 }}>数据质量评估详情</span>} style={{ background: '#1a1f2c', borderColor: '#2d3748' }}>
          <Descriptions column={2} size="small">
            <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>质量评分</span>}>
              <span className={`tag tag-sm ${(dq.score ?? 0) >= 85 ? 'tag-pass' : 'tag-warn'}`}>
                <span className="num">{dq.score ?? '--'}</span> 分
              </span>
            </Descriptions.Item>
            <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>可信状态</span>}>
              <Text style={{ color: '#cbd5e0' }}>{dq.status ? String(dq.status).toUpperCase() : '--'}</Text>
            </Descriptions.Item>
            <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>数据时点 (asOf)</span>}>
              <Text style={{ color: '#cbd5e0' }}>{dq.dataAsOf || '--'}</Text>
            </Descriptions.Item>
            <Descriptions.Item label={<span style={{ color: '#a0aec0' }}>来源渠道</span>}>
              <Text style={{ color: '#cbd5e0' }}>{Array.isArray(dq.sources) ? dq.sources.join(', ') : '--'}</Text>
            </Descriptions.Item>
          </Descriptions>
        </Card>
      )}

      {/* 原始 JSON 预览 */}
      <Card title={<span style={{ color: '#e2e8f0', fontSize: 14 }}>快照原始数据包</span>} style={{ background: '#141824', borderColor: '#2d3748' }}>
        <pre
          style={{
            maxHeight: 280,
            overflow: 'auto',
            color: '#a0aec0',
            fontSize: 11,
            margin: 0,
            lineHeight: 1.5,
          }}
        >
          {JSON.stringify(snapshot, null, 2)}
        </pre>
      </Card>
    </div>
  );
};
