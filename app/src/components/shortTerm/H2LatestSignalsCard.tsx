/**
 * H2 最新交易日研究买点与个股盈亏排行展示卡片（单文件 <= 220 行，纯中文注释）
 * 严格职责：
 * 1. 展示所选策略在最新交易日（及近 3 日）刚触发的研究买点（B 点）；
 * 2. 醒目标注「研究买点，非周 K 生产 B 信号」；
 * 3. 点击最新买点个股联动右侧 K 线图复盘；
 * 4. 无买点时展示真实空态文案，严禁伪造信号；
 * 5. 提供轻量 Tab 切换查看已计算的个股胜率与盈亏贡献排行。
 */

import React from 'react';
import { Card, Empty, Table, Tabs, Tag, Typography, Button, Alert } from 'antd';
import { AimOutlined, TrophyOutlined } from '@ant-design/icons';
import type { H2LatestSignal, H2StockRanking } from '../../api/shortTermH2';

const { Text } = Typography;

export interface H2LatestSignalsCardProps {
  latestSignals: H2LatestSignal[];
  stockRankings: H2StockRanking[];
  dataEndDate?: string;
  variantKey?: string | null;
  selectedCode?: string | null;
  onSelectLatestSignal: (signal: H2LatestSignal) => void;
  onSelectRankStock?: (ranking: H2StockRanking) => void;
}

export const H2LatestSignalsCard: React.FC<H2LatestSignalsCardProps> = ({
  latestSignals,
  stockRankings,
  dataEndDate,
  variantKey,
  selectedCode,
  onSelectLatestSignal,
  onSelectRankStock,
}) => {
  const signalColumns = [
    {
      title: '标的名称',
      key: 'name',
      render: (_: any, r: H2LatestSignal) => (
        <div>
          <Text strong style={{ color: selectedCode === r.code ? '#1890ff' : '#e6e6e6' }}>
            {r.name}
          </Text>
          <div style={{ color: '#888', fontSize: 11 }}>{r.code}</div>
        </div>
      ),
    },
    {
      title: '触发日期',
      dataIndex: 'signalDate',
      key: 'signalDate',
      render: (d: string) => <Tag color="error">{d}</Tag>,
    },
    {
      title: '收盘 / MA20',
      key: 'price',
      render: (_: any, r: H2LatestSignal) => (
        <div>
          <Text style={{ color: '#ff4d4f', fontWeight: 600 }}>¥{r.close}</Text>
          <div style={{ color: '#888', fontSize: 11 }}>MA20: ¥{r.ma20}</div>
        </div>
      ),
    },
    {
      title: '触发理由',
      dataIndex: 'triggerReason',
      key: 'triggerReason',
      render: (text: string) => <Tag color="geekblue">{text}</Tag>,
    },
    {
      title: '操作',
      key: 'action',
      render: (_: any, r: H2LatestSignal) => (
        <Button
          size="small"
          type={selectedCode === r.code ? 'primary' : 'default'}
          onClick={() => onSelectLatestSignal(r)}
        >
          查看 K 线
        </Button>
      ),
    },
  ];

  const rankColumns = [
    {
      title: '标的',
      key: 'name',
      render: (_: any, r: H2StockRanking) => (
        <div>
          <Text strong style={{ color: selectedCode === r.code ? '#1890ff' : '#ddd' }}>
            {r.name}
          </Text>
          <span style={{ color: '#888', fontSize: 11, marginLeft: 6 }}>{r.code}</span>
        </div>
      ),
    },
    {
      title: '交易笔数',
      dataIndex: 'tradeCount',
      key: 'tradeCount',
      align: 'right' as const,
      width: 70,
    },
    {
      title: '胜率',
      dataIndex: 'winRatePct',
      key: 'winRatePct',
      align: 'right' as const,
      width: 80,
      render: (v: number) => `${v}%`,
    },
    {
      title: '累计净盈亏',
      dataIndex: 'totalPnlYuan',
      key: 'totalPnlYuan',
      align: 'right' as const,
      render: (v: number) => (
        <span style={{ color: v >= 0 ? '#ff4d4f' : '#52c41a', fontWeight: 600 }}>
          {v >= 0 ? `+${v}` : v} 元
        </span>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 85,
      render: (_: any, r: H2StockRanking) => (
        <Button size="small" onClick={() => onSelectRankStock?.(r)}>
          联动
        </Button>
      ),
    },
  ];

  return (
    <Card
      size="small"
      style={{ background: '#1f1f1f', borderColor: '#303030' }}
      title={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>
            最新交易日研究买点扫描 & 个股盈亏排行
          </span>
          <Tag color="purple" style={{ margin: 0, fontSize: 11 }}>
            研究买点 · 非周 K 生产 B 信号
          </Tag>
        </div>
      }
    >
      <Alert
        type="warning"
        showIcon
        message="模型试算说明"
        description="本区块信号仅基于 1～5 日短线量化模型生成，仅供技术研究复盘，严禁直接作为实盘下单依据。"
        style={{ marginBottom: 12, background: '#2b2111', borderColor: '#594214', color: '#d4b106' }}
      />

      <Tabs
        defaultActiveKey="signals"
        size="small"
        items={[
          {
            key: 'signals',
            label: (
              <span>
                <AimOutlined />
                最新买点 ({latestSignals.length})
              </span>
            ),
            children:
              latestSignals.length > 0 ? (
                <Table
                  size="small"
                  rowKey="code"
                  dataSource={latestSignals}
                  columns={signalColumns}
                  pagination={false}
                  onRow={(record) => ({
                    onClick: () => onSelectLatestSignal(record),
                    style: { cursor: 'pointer' },
                  })}
                />
              ) : (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={
                    <span style={{ color: '#888' }}>
                      截至 {dataEndDate || '最新交易日'}，当前策略（{variantKey || '当前变体'}）近 3 个交易日无新增研究买点
                    </span>
                  }
                />
              ),
          },
          {
            key: 'rankings',
            label: (
              <span>
                <TrophyOutlined />
                个股盈亏排行 ({stockRankings.length})
              </span>
            ),
            children: (
              <Table
                size="small"
                rowKey="code"
                dataSource={stockRankings}
                columns={rankColumns}
                pagination={{ pageSize: 6, size: 'small' }}
              />
            ),
          },
        ]}
      />
    </Card>
  );
};
