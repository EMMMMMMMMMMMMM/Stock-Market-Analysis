/**
 * 量化复盘快照回顾面板 (Workbench Tab)
 * 依据 14_上层 与 17_上层：从服务端持久化库读取已固化的 AnalysisSnapshot，
 * 支持按股票代码/交易日筛选，点击直接打开 AIAnalysisDrawer 复盘，无重复计算
 */

import React, { useEffect, useState, useCallback } from 'react';
import { Table, Button, Input, Space, Alert, Empty, Spin } from 'antd';
import { ReloadOutlined, SearchOutlined, EyeOutlined } from '@ant-design/icons';
import { fetchSnapshotsApi } from '../api/quant';
import type { AnalysisSnapshot } from '../core/quant';
import { AIAnalysisDrawer } from './aiAnalysis/AIAnalysisDrawer';

/** 阶段状态徽章配色字典 */
const STAGE_TAGS: Record<string, { tagClass: string; label: string }> = {
  starting: { tagClass: 'tag-accent', label: '启动' },
  strengthening: { tagClass: 'tag-pass', label: '走强' },
  accelerating: { tagClass: 'tag-warn', label: '加速' },
  climax: { tagClass: 'tag-fail', label: '高潮' },
  weakening: { tagClass: 'tag-warn', label: '衰竭' },
  retreating: { tagClass: 'tag-neutral', label: '退潮' },
  range: { tagClass: 'tag-neutral', label: '震荡' },
  unknown: { tagClass: 'tag-neutral', label: '未知' },
};

export const QuantSnapshotReview: React.FC = () => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<AnalysisSnapshot[]>([]);
  const [stockCodeFilter, setStockCodeFilter] = useState('');
  const [tradeDateFilter, setTradeDateFilter] = useState('');

  // 抽屉状态
  const [selectedSnapshot, setSelectedSnapshot] = useState<AnalysisSnapshot | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await fetchSnapshotsApi({
        stockCode: stockCodeFilter.trim() || undefined,
        tradeDate: tradeDateFilter.trim() || undefined,
        limit: 50,
      });
      setSnapshots(list as AnalysisSnapshot[]);
    } catch (err: any) {
      setError(err.message || '网络或数据服务异常');
    } finally {
      setLoading(false);
    }
  }, [stockCodeFilter, tradeDateFilter]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleOpenDrawer = (snap: AnalysisSnapshot) => {
    setSelectedSnapshot(snap);
    setDrawerOpen(true);
  };

  const columns = [
    {
      title: '交易日',
      dataIndex: 'tradeDate',
      key: 'tradeDate',
      width: 110,
      render: (val: string) => <span className="num">{val || '--'}</span>,
    },
    {
      title: '标的代码',
      dataIndex: 'stockCode',
      key: 'stockCode',
      width: 100,
      render: (val: string) => <strong className="num">{val || '--'}</strong>,
    },
    {
      title: '生命周期阶段',
      dataIndex: 'stage',
      key: 'stage',
      width: 100,
      render: (stage: string) => {
        const meta = STAGE_TAGS[stage] || { tagClass: 'tag-neutral', label: stage || '未知' };
        return <span className={`tag tag-sm ${meta.tagClass}`}>{meta.label}</span>;
      },
    },
    {
      title: '触发价格',
      dataIndex: 'triggerPrice',
      key: 'triggerPrice',
      width: 100,
      render: (val: number) => (val !== undefined ? <span className="num">¥{val.toFixed(2)}</span> : '--'),
    },
    {
      title: '触发来源',
      dataIndex: 'trigger',
      key: 'trigger',
      width: 120,
    },
    {
      title: '确定性签名 (Hash)',
      dataIndex: 'conditionHash',
      key: 'conditionHash',
      render: (hash: string) => (
        <span style={{ fontFamily: 'monospace', fontSize: 12, color: 'var(--text-faint)' }}>
          {hash ? `${hash.slice(0, 16)}...` : '--'}
        </span>
      ),
    },
    {
      title: '快照时间',
      dataIndex: 'dataAsOf',
      key: 'dataAsOf',
      width: 160,
      render: (val: string) => (val ? new Date(val).toLocaleTimeString('zh-CN') : '--'),
    },
    {
      title: '操作',
      key: 'action',
      width: 120,
      render: (_: any, record: AnalysisSnapshot) => (
        <Button
          type="link"
          size="small"
          icon={<EyeOutlined />}
          onClick={() => handleOpenDrawer(record)}
        >
          查看复盘
        </Button>
      ),
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 12 }}>
      {/* 顶部搜索与控制栏 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Space wrap>
          <Input
            placeholder="股票代码 (如 002472)"
            value={stockCodeFilter}
            onChange={(e) => setStockCodeFilter(e.target.value)}
            onPressEnter={loadData}
            style={{ width: 160 }}
            allowClear
          />
          <Input
            placeholder="交易日 (YYYY-MM-DD)"
            value={tradeDateFilter}
            onChange={(e) => setTradeDateFilter(e.target.value)}
            onPressEnter={loadData}
            style={{ width: 170 }}
            allowClear
          />
          <Button type="primary" icon={<SearchOutlined />} onClick={loadData}>
            查询
          </Button>
          <Button icon={<ReloadOutlined />} onClick={loadData}>
            刷新
          </Button>
        </Space>
        <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>
          共缓存 {snapshots.length} 条不可变复盘快照
        </span>
      </div>

      {/* 错误态 */}
      {error && (
        <Alert
          type="error"
          message="加载失败"
          description={error}
          showIcon
          action={<Button size="small" onClick={loadData}>重试</Button>}
        />
      )}

      {/* 骨架与数据态 */}
      {loading && !snapshots.length ? (
        <div style={{ textAlign: 'center', padding: '40px 0' }}>
          <Spin>
            <div style={{ marginTop: 8, color: 'var(--text-faint)' }}>正在加载量化复盘快照...</div>
          </Spin>
        </div>
      ) : snapshots.length === 0 && !error ? (
        <Empty description="暂无量化快照记录。在个股详情页点击「AI量化分析」即可固化快照。" />
      ) : (
        <Table
          dataSource={snapshots}
          columns={columns}
          rowKey="snapshotId"
          size="small"
          pagination={{ pageSize: 15 }}
          loading={loading}
        />
      )}

      {/* 复用核心抽屉 (免重新计算) */}
      <AIAnalysisDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        request={
          selectedSnapshot
            ? {
                trigger: 'stock',
                sourcePage: 'workbench',
                targetType: 'stock',
                targetId: selectedSnapshot.stockCode || 'unknown',
                analysisMode: 'historical_review',
                focus: { tradeDate: selectedSnapshot.tradeDate },
              }
            : null
        }
        preloadedSnapshot={selectedSnapshot}
      />
    </div>
  );
};
