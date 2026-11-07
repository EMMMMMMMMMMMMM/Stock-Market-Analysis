/**
 * 板块成分股列表组件 (components/sector/SectorConstituentsTable.tsx)
 * 职责：
 * 1. 展示成分股涨跌排序列表 (AC002)
 * 2. 成分股点击继续进入个股详情 /stock/:code (AC003)
 * 3. 截取前若干名时显式标注范围，不称全量 (AC004)
 * 4. 三态渲染：骨架屏 / 真实数据 / 失败重试
 */
import React, { useMemo, useState } from 'react';
import { Card, Table, Tag, Button, Skeleton, Radio, Space } from 'antd';
import { ReloadOutlined, ArrowUpOutlined, ArrowDownOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import type { ColumnsType } from 'antd/es/table';
import type {
  SectorConstituentItem,
  SectorConstituentsResult,
} from '../../api/sectorDetail';

export interface SectorConstituentsTableProps {
  status: 'idle' | 'loading' | 'success' | 'error';
  data: SectorConstituentsResult | null;
  error: string | null;
  onRetry?: () => void;
}

type TabFilter = 'all' | 'up' | 'down';

export const SectorConstituentsTable: React.FC<SectorConstituentsTableProps> = ({
  status,
  data,
  error,
  onRetry,
}) => {
  const [filter, setFilter] = useState<TabFilter>('all');

  // 成分股合并与筛选排序 (AC002)
  const dataSource = useMemo(() => {
    if (!data) return [];
    if (filter === 'up') return [...data.up];
    if (filter === 'down') return [...data.down];

    // 全部成分：合并 up, down, flat 并默认按涨跌幅降序
    const all = [...data.up, ...data.down, ...data.flat];
    return all.sort((a, b) => {
      const pA = a.changePct ?? -999;
      const pB = b.changePct ?? -999;
      return pB - pA;
    });
  }, [data, filter]);

  const columns: ColumnsType<SectorConstituentItem> = [
    {
      title: '序号',
      key: 'index',
      width: 70,
      align: 'center',
      render: (_, __, idx) => (
        <span style={{ color: 'var(--text-dim)', fontFamily: 'var(--font-num)' }}>
          {idx + 1}
        </span>
      ),
    },
    {
      title: '代码 / 名称',
      key: 'stock',
      render: (_, record) => (
        // AC003: 成分股点击可继续进入个股详情
        <Link
          to={`/stock/${record.code}`}
          style={{ textDecoration: 'none', display: 'inline-flex', flexDirection: 'column' }}
        >
          <span style={{ color: 'var(--accent)', fontWeight: 600 }}>{record.name}</span>
          <span style={{ color: 'var(--text-dim)', fontSize: 12, fontFamily: 'var(--font-num)' }}>
            {record.code}
          </span>
        </Link>
      ),
    },
    {
      title: '最新价',
      dataIndex: 'price',
      key: 'price',
      align: 'right',
      sorter: (a, b) => (a.price ?? 0) - (b.price ?? 0),
      render: (price: number | null) => (
        <span style={{ fontFamily: 'var(--font-num)', color: 'var(--text)' }}>
          {price !== null ? price.toFixed(2) : '—'}
        </span>
      ),
    },
    {
      title: '今日涨跌幅',
      dataIndex: 'changePct',
      key: 'changePct',
      align: 'right',
      sorter: (a, b) => (a.changePct ?? -999) - (b.changePct ?? -999),
      render: (pct: number | null) => {
        if (pct === null) {
          return <span style={{ color: 'var(--text-dim)' }}>—</span>;
        }
        const isUp = pct > 0;
        const isDown = pct < 0;
        const color = isUp ? 'var(--up)' : isDown ? 'var(--down)' : 'var(--text)';
        const sign = isUp ? '+' : '';
        return (
          <span
            className="num"
            style={{
              color,
              fontWeight: 600,
              fontFamily: 'var(--font-num)',
            }}
          >
            {sign}{pct.toFixed(2)}%
          </span>
        );
      },
    },
  ];

  if (status === 'loading' || status === 'idle') {
    return (
      <Card style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
        <Skeleton active paragraph={{ rows: 6 }} />
      </Card>
    );
  }

  if (status === 'error' || !data) {
    return (
      <Card style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
        <div style={{ textAlign: 'center', padding: '24px 0' }}>
          <div style={{ color: 'var(--text-dim)', marginBottom: 12 }}>
            成分股数据获取失败：{error || '未获取到成分股数据'}
          </div>
          {onRetry && (
            <Button
              type="primary"
              icon={<ReloadOutlined />}
              onClick={onRetry}
              style={{ background: 'var(--accent)', borderColor: 'var(--accent)' }}
            >
              重试成分股
            </Button>
          )}
        </div>
      </Card>
    );
  }

  return (
    <Card
      style={{
        background: 'var(--panel)',
        borderColor: 'var(--border)',
        borderRadius: 'var(--radius)',
      }}
      styles={{ body: { padding: '20px 24px' } }}
    >
      {/* 头部工具栏：筛选标签 + 截取范围显式说明 (AC004) */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
          marginBottom: 16,
        }}
      >
        <Space size={16}>
          <span style={{ fontSize: 16, fontWeight: 600, color: 'var(--text)' }}>
            板块成分股
          </span>
          <Radio.Group
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            size="small"
            buttonStyle="solid"
          >
            <Radio.Button value="all">
              全部 ({data.up.length + data.down.length + data.flat.length})
            </Radio.Button>
            <Radio.Button value="up">
              <ArrowUpOutlined style={{ color: 'var(--up)', marginRight: 2 }} />
              领涨 ({data.up.length})
            </Radio.Button>
            <Radio.Button value="down">
              <ArrowDownOutlined style={{ color: 'var(--down)', marginRight: 2 }} />
              领跌 ({data.down.length})
            </Radio.Button>
          </Radio.Group>
        </Space>

        {/* AC004 核心要求：列表截取前若干名时显式标注范围，不称全量 */}
        <div>
          <Tag
            color={data.isTruncated ? 'warning' : 'default'}
            style={{
              fontSize: 12,
              padding: '2px 8px',
              borderRadius: 'var(--radius-sm)',
            }}
          >
            {data.sampleSummary}
          </Tag>
        </div>
      </div>

      <Table<SectorConstituentItem>
        rowKey="code"
        columns={columns}
        dataSource={dataSource}
        pagination={{
          pageSize: 20,
          showSizeChanger: false,
          hideOnSinglePage: false,
          size: 'small',
        }}
        size="middle"
        locale={{ emptyText: '暂无成分股数据' }}
      />
    </Card>
  );
};

export default SectorConstituentsTable;
