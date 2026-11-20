/**
 * H2 个股逐笔买卖点清单表格组件（单文件 <= 180 行，纯中文注释）
 * 支持按股票代码/名称模糊搜索、全部/盈利/亏损分类筛选、行点击联动上方 K 线复盘、跳转股票详情页。
 * 表格采用 Flex 弹性布局自适应撑满卡片整体高度，滚动区与底部分页器与右侧绝对对齐。
 */

import React, { useState, useMemo } from 'react';
import { Card, Input, Radio, Table, Button } from 'antd';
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
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 3, height: 13, background: 'var(--accent)', borderRadius: 2 }} />
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
              个股逐笔买卖点清单 (<span className="num">{filteredTrades.length}</span> 笔)
            </span>
          </div>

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
      style={{
        background: 'var(--panel)',
        borderColor: 'var(--border-soft)',
        borderRadius: 'var(--radius)',
        height: 520,
        display: 'flex',
        flexDirection: 'column',
      }}
      styles={{
        body: {
          padding: '10px 12px 10px',
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
        },
      }}
    >
      {/* 顶部搜索框：高度 28px，mb 8px，与右侧模型试算说明 1:1 绝对平齐 */}
      <div style={{ height: 28, marginBottom: 8, flexShrink: 0, display: 'flex', alignItems: 'center' }}>
        <Input.Search
          placeholder="搜索代码或名称"
          size="small"
          allowClear
          value={searchKeyword}
          onChange={(e) => setSearchKeyword(e.target.value)}
          style={{ width: '100%' }}
        />
      </div>

      {/* 表格容器弹性撑满，内部滚动区扩大至 315px，自适应撑满卡片整体高度 */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <Table<H2TradeItem>
          rowKey="sigId"
          size="small"
          dataSource={filteredTrades}
          pagination={{ pageSize: 7, showSizeChanger: false, size: 'small' }}
          scroll={{ x: 415, y: 315 }}
          onRow={(record) => ({
            onClick: () => onSelectTrade(record),
            style: {
              cursor: 'pointer',
              background: selectedTrade?.sigId === record.sigId ? 'var(--accent-soft)' : undefined,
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
                  <div style={{ fontWeight: 600, color: 'var(--text)' }}>{row.name}</div>
                  <div className="num" style={{ fontSize: 11, color: 'var(--text-dim)' }}>{code}</div>
                </div>
              ),
            },
            {
              title: '入场日',
              dataIndex: 'entryDate',
              key: 'entryDate',
              width: 85,
              render: (d: string) => <span className="num" style={{ fontSize: 11, color: 'var(--text-dim)' }}>{d}</span>,
            },
            {
              title: '持有/退出',
              key: 'exit',
              width: 105,
              render: (_: any, r: H2TradeItem) => (
                <div style={{ fontSize: 11 }}>
                  <div className="num" style={{ color: 'var(--text-dim)', marginBottom: 2 }}>{r.heldDays}天 · {r.exitDate}</div>
                  <span
                    className={`tag tag-sm ${r.reason.includes('止损') ? 'tag-fail' : 'tag-neutral'}`}
                  >
                    {r.reason}
                  </span>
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
                  className="num"
                  style={{
                    color: pnl >= 0 ? 'var(--up)' : 'var(--down)',
                    fontWeight: 600,
                    fontSize: 11,
                  }}
                >
                  <div>{pnl >= 0 ? `+${pnl.toFixed(2)}` : pnl.toFixed(2)}元</div>
                  <div style={{ fontSize: 11, opacity: 0.85 }}>{(r.netReturn * 100).toFixed(1)}%</div>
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
      </div>
    </Card>
  );
};
