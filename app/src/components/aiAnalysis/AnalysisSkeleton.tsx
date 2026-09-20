/**
 * 轻量量化 + AI 分析闭环 v2.2 - 骨架屏组件
 * 严格三态渲染之 Loading 态，严禁页面白屏或 mock 数据过渡
 */

import React from 'react';
import { Skeleton, Card, Space } from 'antd';

export const AnalysisSkeleton: React.FC = () => {
  return (
    <div style={{ padding: '16px 8px', display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 顶部标题与状态骨架 */}
      <Card style={{ background: '#1a1f2c', borderColor: '#2d3748' }}>
        <Space orientation="vertical" style={{ width: '100%' }}>
          <Skeleton.Input active style={{ width: 180, height: 28 }} />
          <Skeleton active paragraph={{ rows: 2, width: ['100%', '60%'] }} title={false} />
        </Space>
      </Card>

      {/* 指标矩阵骨架 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
        {[1, 2, 3].map((k) => (
          <Card key={k} style={{ background: '#1a1f2c', borderColor: '#2d3748' }}>
            <Skeleton.Input active style={{ width: 60, height: 16 }} />
            <Skeleton.Input active style={{ width: 90, height: 24, marginTop: 8 }} />
          </Card>
        ))}
      </div>

      {/* 详细内容段落骨架 */}
      <Card style={{ background: '#1a1f2c', borderColor: '#2d3748' }}>
        <Skeleton active paragraph={{ rows: 6 }} />
      </Card>
    </div>
  );
};
