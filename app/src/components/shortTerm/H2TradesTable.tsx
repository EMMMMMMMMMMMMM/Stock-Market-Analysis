/**
 * H2 个股逐笔买卖点清单表格组件（单文件 <= 400 行，纯中文注释）
 * 支持按股票代码/名称模糊搜索、全部/盈利/亏损分类筛选、行点击联动右侧 K 线复盘、跳转股票详情页。
 */

import React, { useState, useMemo } from 'react';
import { Card, Input, Radio, Table, Tag, Button } from 'antd';
import { ExportOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import type { H2TradeItem } from '../../api/shortTermH2';

interface H2TradesTableProps {
  trades: H2TradeItem[];
  selectedTrade: H2TradeItem | null;
  onSelectTrade: (trade: H2TradeItem) => void;
}

export const H2TradesTable: React.FC<H2TradesTableProps> = ({
  trades,
  selectedTrade,
  onSelectTrade,
}) => {
  const navigate = useNavigate();
  const [searchKeyword, setSearchKeyword] = useState('');
  const [filterType, setFilterType] = useState<'all' | 'win' | 'loss'>('all');

  // 个股买点明细过滤
  const filteredTrades = useMemo(() => {
    return trades.filter((t) => {
      const matchSearch =
        !searchKeyword ||
        t.code.includes(searchKeyword) ||
        t.name.includes(searchKeyword);
      const matchFilter =
        filterType === 'all' ||
        (filterType === 'win' && t.pnlYuan > 0) ||
        (filterType === 'loss' && t.pnlYuan <= 0);
      return matchSearch && matchFilter;
    });
  }, [trades, searchKeyword, filterType]);

  return (
    <Card
      title={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>
            个股逐笔买卖点清单 ({filteredTrades.length} 笔)
          </span>
          <Radio.Group
            size="small"
            value={filterType}
            onChange={(e) => setFilterType(e.target.value)}
          >
            <Radio.Button value="all">全部</Radio.Button>
            <Radio.Button value="win">盈利</Radio.Button>
            <Radio.Button value="loss">亏损</Radio.Button>
          </Radio.Group>
        </div>
      }
      size="small"
      style={{ background: '#1f1f1f', borderColor: '#303030' }}
    >
      <Input.Search
        placeholder="搜索代码或名称"
        size="small"
        allowClear
        value={searchKeyword}
        onChange={(e) => setSearchKeyword(e.target.value)}
        style={{ marginBottom: 8 }}
      />

      <Table<H2TradeItem>
        rowKey="sigId"
        size="small"
        dataSource={filteredTrades}
        pagination={{ pageSize: 6, showSizeChanger: false, size: 'small' }}
        scroll={{ y: 290 }}
        onRow={(record) => ({
          onClick: () => onSelectTrade(record),
          style: {
            cursor: 'pointer',
            background: selectedTrade?.sigId === record.sigId ? '#2a2a2a' : undefined,
          },
        })}
        columns={[
          {
            title: '标的',
            dataIndex: 'code',
            key: 'code',
            width: 95,
            render: (code: string, row: H2TradeItem) => (
              <div>
                <div style={{ fontWeight: 600, color: '#fff' }}>{row.name}</div>
                <div style={{ fontSize: 10, color: '#888' }}>{code}</div>
              </div>
            ),
          },
          {
            title: '入场日',
            dataIndex: 'entryDate',
            key: 'entryDate',
            width: 85,
            render: (d: string) => <span style={{ fontSize: 11 }}>{d}</span>,
          },
          {
            title: '持有/退出',
            key: 'exit',
            width: 95,
            render: (_: any, r: H2TradeItem) => (
              <div style={{ fontSize: 11 }}>
                <div>{r.heldDays}天 · {r.exitDate}</div>
                <Tag
                  color={r.reason.includes('止损') ? 'red' : 'blue'}
                  style={{ fontSize: 9, padding: '0 4px', margin: 0 }}
                >
                  {r.reason}
                </Tag>
              </div>
            ),
          },
          {
            title: '盈亏',
            dataIndex: 'pnlYuan',
            key: 'pnlYuan',
            align: 'right',
            width: 85,
            render: (pnl: number, r: H2TradeItem) => (
              <div
                style={{
                  color: pnl >= 0 ? '#ff4d4f' : '#52c41a',
                  fontWeight: 600,
                  fontSize: 11,
                }}
              >
                <div>{pnl >= 0 ? `+${pnl}` : pnl}元</div>
                <div style={{ fontSize: 10 }}>{(r.netReturn * 100).toFixed(1)}%</div>
              </div>
            ),
          },
          {
            title: '操作',
            key: 'action',
            width: 45,
            align: 'center',
            render: (_: any, r: H2TradeItem) => (
              <Button
                type="text"
                size="small"
                icon={<ExportOutlined />}
                title="打开股票详情页"
                onClick={(e) => {
                  e.stopPropagation();
                  navigate(`/stock/${r.code}`);
                }}
              />
            ),
          },
        ]}
      />
    </Card>
  );
};
