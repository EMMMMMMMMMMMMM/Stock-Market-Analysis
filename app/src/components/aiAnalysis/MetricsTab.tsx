/**
 * 轻量量化 + AI 分析闭环 v2.2 - 指标明细 Tab (MetricsTab)
 * 依据 11_上层：展示收益矩阵、RS 超额矩阵、量比与板块宽度
 */

import React from 'react';
import { Card, Table, Typography, Row, Col, Statistic } from 'antd';
import type { AnalysisSnapshot } from '../../core/quant';

const { Text } = Typography;

interface MetricsTabProps {
  snapshot: AnalysisSnapshot;
}

export const MetricsTab: React.FC<MetricsTabProps> = ({ snapshot }) => {
  const m = snapshot.metrics || {};

  // 1. 收益与超额矩阵表格
  const horizons = [
    { key: '1d', label: '1日 (T-1)', ret: m.return1d, rs: m.rs1d },
    { key: '3d', label: '3日 (T-3)', ret: m.return3d, rs: m.rs3d },
    { key: '5d', label: '5日 (T-5)', ret: m.return5d, rs: m.rs5d },
    { key: '10d', label: '10日 (T-10)', ret: m.return10d, rs: m.rs10d },
    { key: '20d', label: '20日 (T-20)', ret: m.return20d, rs: m.rs20d },
  ];

  const columns = [
    {
      title: '时间跨度',
      dataIndex: 'label',
      key: 'label',
      render: (text: string) => <Text style={{ color: '#cbd5e0' }}>{text}</Text>,
    },
    {
      title: '区间累计收益',
      dataIndex: 'ret',
      key: 'ret',
      render: (val: number | null) => {
        if (val === null || val === undefined) return <Text style={{ color: '#718096' }}>--</Text>;
        const isUp = val >= 0;
        return (
          <span style={{ color: isUp ? '#f56565' : '#48bb78', fontWeight: 600 }}>
            {isUp ? '+' : ''}{val.toFixed(2)}%
          </span>
        );
      },
    },
    {
      title: '相对强弱 RS (超额基准)',
      dataIndex: 'rs',
      key: 'rs',
      render: (val: number | null) => {
        if (val === null || val === undefined) {
          return <Text style={{ color: '#718096', fontSize: 12 }}>-- (基准数据暂不可用)</Text>;
        }
        const isUp = val >= 0;
        return (
          <span className={`tag tag-sm ${isUp ? 'tag-fail' : 'tag-pass'}`}>
            <span className="num">{isUp ? '+' : ''}{val.toFixed(2)}</span> pp
          </span>
        );
      },
    },
  ];

  const vrClose = typeof m.volumeRatio5dClose === 'number' ? m.volumeRatio5dClose : null;
  const vrIntraday = typeof m.volumeRatioIntraday === 'number' ? m.volumeRatioIntraday : null;
  const session = snapshot.session || 'close';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 收益与超额矩阵 */}
      <Card
        title={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>收益率与 RS 超额矩阵</span>
            <span style={{ fontSize: 12, color: m.isBenchmarkAligned ? '#48bb78' : '#a0aec0', fontWeight: 'normal' }}>
              对照基准：{m.benchmarkName || '沪深300'} ({m.benchmarkCode || 'sh000300'}) {m.isBenchmarkAligned ? '· 已同日对齐' : '· 基准暂不可用'}
            </span>
          </div>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        <Table
          dataSource={horizons}
          columns={columns}
          pagination={false}
          size="small"
          rowKey="key"
          style={{ background: 'transparent' }}
        />
      </Card>

      {/* 量能强度与口径对比 */}
      <Card title={<span style={{ color: '#e2e8f0', fontSize: 14 }}>成交量能强弱 (双轨口径)</span>} style={{ background: '#1a1f2c', borderColor: '#2d3748' }}>
        <Row gutter={16}>
          <Col span={12}>
            <div style={{ padding: 12, background: '#141824', borderRadius: 6 }}>
              <Text style={{ color: '#a0aec0', fontSize: 12 }}>收盘全天量比 (5日均量)</Text>
              <div style={{ marginTop: 4 }}>
                <span style={{ fontSize: 18, fontWeight: 700, color: '#63b3ed' }}>
                  {session === 'intraday'
                    ? '盘中未收盘'
                    : vrClose !== null
                    ? `${vrClose.toFixed(2)}x`
                    : m.dailyKCompletionStatus === 'pending_close_data'
                    ? '待收盘数据'
                    : m.dailyKCompletionStatus === 'source_delayed'
                    ? `待更新(数据截至 ${m.dataCutoffDate || '前一日'})`
                    : '待收盘数据'}
                </span>
              </div>
              <Text style={{ color: '#718096', fontSize: 11 }}>
                {m.dataCutoffDate ? `当日完整日K / 前5日均额 (数据截至 ${m.dataCutoffDate})` : '当日完整日K / 前5日均额'}
              </Text>
            </div>
          </Col>
          <Col span={12}>
            <div style={{ padding: 12, background: '#141824', borderRadius: 6 }}>
              <Text style={{ color: '#a0aec0', fontSize: 12 }}>盘中分钟量比</Text>
              <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 20, fontWeight: 700, color: '#48bb78' }}>
                  {session === 'close' ? '已收盘归档' : (vrIntraday !== null ? `${vrIntraday.toFixed(2)}x` : '暂无数据')}
                </span>
              </div>
              <Text style={{ color: '#718096', fontSize: 11 }}>盘中累计额 / (均额 × 分钟进度)</Text>
            </div>
          </Col>
        </Row>
      </Card>

      {/* 板块内部宽度 */}
      {m.upRatio !== undefined && m.upRatio !== null && (
        <Card title={<span style={{ color: '#e2e8f0', fontSize: 14 }}>板块内部宽度与结构</span>} style={{ background: '#1a1f2c', borderColor: '#2d3748' }}>
          <Row gutter={16}>
            <Col span={8}>
              <Statistic
                title={<span style={{ color: '#a0aec0', fontSize: 12 }}>上涨家数占比</span>}
                value={m.upRatio as number}
                precision={1}
                suffix="%"
                styles={{ content: { color: (m.upRatio as number) >= 50 ? '#f56565' : '#48bb78', fontSize: 18 } }}
              />
            </Col>
            <Col span={8}>
              <Statistic
                title={<span style={{ color: '#a0aec0', fontSize: 12 }}>站上 MA20 比例</span>}
                value={typeof m.aboveMa20Ratio === 'number' ? m.aboveMa20Ratio : '--'}
                precision={1}
                suffix={typeof m.aboveMa20Ratio === 'number' ? '%' : ''}
                styles={{ content: { color: '#63b3ed', fontSize: 18 } }}
              />
            </Col>
            <Col span={8}>
              <Statistic
                title={<span style={{ color: '#a0aec0', fontSize: 12 }}>创20日新高比例</span>}
                value={typeof m.newHigh20dRatio === 'number' ? m.newHigh20dRatio : '--'}
                precision={1}
                suffix={typeof m.newHigh20dRatio === 'number' ? '%' : ''}
                styles={{ content: { color: '#9f7aea', fontSize: 18 } }}
              />
            </Col>
          </Row>
        </Card>
      )}
    </div>
  );
};
