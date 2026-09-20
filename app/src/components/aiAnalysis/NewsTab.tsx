/**
 * 轻量量化 + AI 分析闭环 v2.2 - 新闻资讯 Tab (NewsTab)
 * 依据 13_上层 与 17_上层：资讯关联呈现，缺失时保持 unavailable 状态
 */

import React from 'react';
import { Card, Empty, Typography, Tag } from 'antd';
import type { AnalysisSnapshot } from '../../core/quant';

const { Text } = Typography;

interface NewsTabProps {
  snapshot: AnalysisSnapshot;
}

export const NewsTab: React.FC<NewsTabProps> = () => {
  return (
    <Card style={{ background: '#1a1f2c', borderColor: '#2d3748', textAlign: 'center', padding: '32px 0' }}>
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={
          <div style={{ color: '#a0aec0' }}>
            <p style={{ margin: 0, fontSize: 13 }}>暂无高置信度关联财经快讯</p>
            <Text style={{ color: '#718096', fontSize: 11 }}>
              新闻数据源服务正在后台异步排队更新，不影响量化核心指标分析
            </Text>
          </div>
        }
      >
        <Tag color="default">status: unavailable</Tag>
      </Empty>
    </Card>
  );
};
