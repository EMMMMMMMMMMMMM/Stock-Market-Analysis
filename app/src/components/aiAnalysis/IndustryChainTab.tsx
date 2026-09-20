/**
 * 轻量量化 + AI 分析闭环 v2.2 - 产业链 Tab (IndustryChainTab)
 * 依据 12_上层 与 17_上层：支持冷启动赛道映射；无数据时显示 unavailable 状态，不假造数据
 */

import React from 'react';
import { Card, Empty, Typography, Tag, Space } from 'antd';
import { NodeIndexOutlined } from '@ant-design/icons';
import type { AnalysisSnapshot } from '../../core/quant';

const { Text } = Typography;

interface IndustryChainTabProps {
  snapshot: AnalysisSnapshot;
}

export const IndustryChainTab: React.FC<IndustryChainTabProps> = ({ snapshot }) => {
  const chainNodeId = snapshot.chainNodeId;

  if (!chainNodeId) {
    return (
      <Card style={{ background: '#1a1f2c', borderColor: '#2d3748', textAlign: 'center', padding: '32px 0' }}>
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            <div style={{ color: '#a0aec0' }}>
              <p style={{ margin: 0, fontSize: 13 }}>当前标的未命中首批重点产业链核心节点库</p>
              <Text style={{ color: '#718096', fontSize: 11 }}>
                首批重点覆盖：人形机器人、光模块、低空经济、半导体设备、固态电池
              </Text>
            </div>
          }
        >
          <Tag color="default">status: unavailable</Tag>
        </Empty>
      </Card>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Card
        title={
          <Space>
            <NodeIndexOutlined style={{ color: '#9f7aea' }} />
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>产业链上下游拓扑节点</span>
          </Space>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        <div style={{ padding: 12, background: '#141824', borderRadius: 6 }}>
          <Text style={{ color: '#a0aec0', fontSize: 12 }}>关联节点</Text>
          <div style={{ marginTop: 4 }}>
            <Tag color="purple" style={{ fontSize: 13, padding: '3px 8px' }}>
              {chainNodeId}
            </Tag>
          </div>
        </div>
      </Card>
    </div>
  );
};
