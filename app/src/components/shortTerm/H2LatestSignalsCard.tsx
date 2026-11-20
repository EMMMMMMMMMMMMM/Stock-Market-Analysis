/**
 * H2 最新交易日研究买点与个股盈亏排行展示卡片（单文件 <= 230 行，纯中文注释）
 * 严格职责：
 * 1. 结构与左侧「逐笔买卖清单」保持镜像对称，Header 右侧放置 Tab 单选切换；
 * 2. 内部顶部说明条与左侧搜索框等高对齐（高 28px，mb 8px）；
 * 3. 采用 Flex 弹性布局让表格自适应撑满卡片整体高度（520px），滚动体 y: 315 与底部分页器严格水平对齐；
 * 4. 彻底去除任何硬编码 fontFamily，严格继承全局字体与 className="num"。
 */

import React, { useState } from 'react';
import { Card, Empty, Radio, Table, Button } from 'antd';
import { AimOutlined, TrophyOutlined, InfoCircleOutlined } from '@ant-design/icons';
import type { H2LatestSignal, H2StockRanking } from '../../api/shortTermH2';
import { formatH2VariantKey } from '../../core/shortTerm/strategyFormatter';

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
  const [activeTab, setActiveTab] = useState<'signals' | 'rankings'>('signals');

  const signalColumns = [
    {
      title: '标的',
      key: 'name',
      width: 95,
      render: (_: any, r: H2LatestSignal) => (
        <div>
          <span style={{ fontWeight: 600, color: selectedCode === r.code ? 'var(--accent)' : 'var(--text)' }}>
            {r.name}
          </span>
          <div className="num" style={{ color: 'var(--text-dim)', fontSize: 11 }}>{r.code}</div>
        </div>
      ),
    },
    {
      title: '触发日',
      dataIndex: 'signalDate',
      key: 'signalDate',
      width: 85,
      render: (d: string) => <span className="num" style={{ fontSize: 11, color: 'var(--text-dim)' }}>{d}</span>,
    },
    {
      title: '收盘 / MA20',
      key: 'price',
      width: 105,
      render: (_: any, r: H2LatestSignal) => (
        <div>
          <span className="num" style={{ color: 'var(--up)', fontWeight: 600, fontSize: 11 }}>¥{r.close}</span>
          <div className="num" style={{ color: 'var(--text-dim)', fontSize: 11 }}>MA20: ¥{r.ma20}</div>
        </div>
      ),
    },
    {
      title: '触发理由',
      dataIndex: 'triggerReason',
      key: 'triggerReason',
      render: (text: string) => (
        <span
          className="tag tag-sm tag-neutral"
          style={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', display: 'inline-block' }}
          title={text}
        >
          {text}
        </span>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 65,
      align: 'center' as const,
      render: (_: any, r: H2LatestSignal) => (
        <Button
          size="small"
          type={selectedCode === r.code ? 'primary' : 'default'}
          onClick={() => onSelectLatestSignal(r)}
          style={{ fontSize: 11, padding: '0 6px' }}
        >
          K线
        </Button>
      ),
    },
  ];

  const rankColumns = [
    {
      title: '标的',
      key: 'name',
      width: 95,
      render: (_: any, r: H2StockRanking) => (
        <div>
          <span style={{ fontWeight: 600, color: selectedCode === r.code ? 'var(--accent)' : 'var(--text)' }}>
            {r.name}
          </span>
          <div className="num" style={{ color: 'var(--text-dim)', fontSize: 11 }}>{r.code}</div>
        </div>
      ),
    },
    {
      title: '交易笔数',
      dataIndex: 'tradeCount',
      key: 'tradeCount',
      align: 'right' as const,
      width: 75,
      render: (v: number) => <span className="num" style={{ fontSize: 11 }}>{v} <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>笔</span></span>,
    },
    {
      title: '胜率',
      dataIndex: 'winRatePct',
      key: 'winRatePct',
      align: 'right' as const,
      width: 75,
      render: (v: number) => <span className="num" style={{ fontSize: 11 }}>{v.toFixed(1)}%</span>,
    },
    {
      title: '累计净盈亏',
      dataIndex: 'totalPnlYuan',
      key: 'totalPnlYuan',
      align: 'right' as const,
      render: (v: number) => (
        <span className="num" style={{ color: v >= 0 ? 'var(--up)' : 'var(--down)', fontWeight: 600, fontSize: 11 }}>
          {v >= 0 ? `+${v.toFixed(1)}` : v.toFixed(1)} <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>元</span>
        </span>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 55,
      align: 'center' as const,
      render: (_: any, r: H2StockRanking) => (
        <Button size="small" onClick={() => onSelectRankStock?.(r)} style={{ fontSize: 11, padding: '0 6px' }}>
          联动
        </Button>
      ),
    },
  ];

  return (
    <Card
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
      title={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 3, height: 13, background: 'var(--accent)', borderRadius: 2 }} />
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
              最新买点扫描 & 个股盈亏排行
            </span>
          </div>

          <Radio.Group
            size="small"
            value={activeTab}
            onChange={(e) => setActiveTab(e.target.value)}
          >
            <Radio.Button value="signals">
              <AimOutlined style={{ marginRight: 4 }} />
              最新买点 ({latestSignals.length})
            </Radio.Button>
            <Radio.Button value="rankings">
              <TrophyOutlined style={{ marginRight: 4 }} />
              盈亏排行 ({stockRankings.length})
            </Radio.Button>
          </Radio.Group>
        </div>
      }
    >
      {/* 顶部精致说明条：高度 28px，与左侧搜索框 1:1 绝对平齐 */}
      <div
        style={{
          height: 28,
          marginBottom: 8,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '0 10px',
          background: 'rgba(76, 141, 255, 0.06)',
          border: '1px solid rgba(76, 141, 255, 0.18)',
          borderRadius: 'var(--radius-sm)',
          fontSize: 11.5,
          color: 'var(--text-dim)',
          overflow: 'hidden',
          whiteSpace: 'nowrap',
          textOverflow: 'ellipsis',
        }}
      >
        <InfoCircleOutlined style={{ color: 'var(--accent)', fontSize: 12, flexShrink: 0 }} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
          <strong style={{ color: 'var(--text)', marginRight: 4 }}>模型试算:</strong>
          基于 1～5 日量化模型，仅供研究复盘，非实盘下单依据。
        </span>
      </div>

      {/* 内容区域：弹性撑满，内部滚动区扩大至 315px，自适应撑满卡片整体高度 */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {activeTab === 'signals' ? (
          latestSignals.length > 0 ? (
            <Table
              size="small"
              rowKey="code"
              dataSource={latestSignals}
              columns={signalColumns}
              pagination={false}
              scroll={{ x: 450, y: 315 }}
              onRow={(record) => ({
                onClick: () => onSelectLatestSignal(record),
                style: { cursor: 'pointer' },
              })}
            />
          ) : (
            <div
              style={{
                flex: 1,
                minHeight: 350,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: '1px solid var(--border-soft)',
                borderRadius: 'var(--radius-sm)',
              }}
            >
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>
                    截至 {dataEndDate || '最新交易日'}，所选策略（{formatH2VariantKey(variantKey)}）近 3 日无新增研究买点
                  </span>
                }
              />
            </div>
          )
        ) : (
          <Table
            size="small"
            rowKey="code"
            dataSource={stockRankings}
            columns={rankColumns}
            pagination={{ pageSize: 7, size: 'small', showSizeChanger: false }}
            scroll={{ x: 400, y: 315 }}
          />
        )}
      </div>
    </Card>
  );
};
