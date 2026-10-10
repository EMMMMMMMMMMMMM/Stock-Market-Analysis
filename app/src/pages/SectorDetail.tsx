/**
 * 板块详情页面壳 (pages/SectorDetail.tsx)
 * 职责：
 * 1. 响应 /sector/:boardCode 路由，组合板块头部行情与成分股列表 (AC001, AC002)
 * 2. 具备返回入口，支持返回上一页或股票中心 (AC002)
 * 3. 维护行情与成分股独立加载、成功、失败重试生命周期 (AC006)
 * 4. 换板块代码强隔离与旧请求丢弃，防止竞态污染 (ISSUE-002)
 */
import React, { useEffect, useMemo, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Button, Alert } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { fetchBoardDetailQuote, fetchBoardConstituents } from '../api/sectorDetail';
import { SectorResourceManager, type SectorResourcesState } from '../api/sectorState';
import SectorHeaderCard from '../components/sector/SectorHeaderCard';
import SectorConstituentsTable from '../components/sector/SectorConstituentsTable';

export const SectorDetail: React.FC = () => {
  const { boardCode } = useParams<{ boardCode: string }>();
  const navigate = useNavigate();

  const cleanBoardCode = useMemo(() => (boardCode || '').trim().toUpperCase(), [boardCode]);

  // 创建板块异步资源状态管理器（管理 quote 与 constituents 独立加载与重试）
  const resourceManager = useMemo(() => {
    const manager = new SectorResourceManager({
      quote: (signal) => fetchBoardDetailQuote(cleanBoardCode, { signal }),
      constituents: (signal) => fetchBoardConstituents(cleanBoardCode, { limit: 100, signal }),
    });
    return manager;
  }, [cleanBoardCode]);

  const [state, setState] = useState<SectorResourcesState>(() => resourceManager.getState());

  useEffect(() => {
    const unsubscribe = resourceManager.subscribe((nextState) => {
      setState(nextState);
    });

    if (cleanBoardCode) {
      resourceManager.setScopeId(cleanBoardCode);
      // 并发拉取行情与成分股，单项失败互不污染 (AC006)
      resourceManager.loadAll(['quote', 'constituents']);
    }

    return () => {
      resourceManager.abortAll();
      unsubscribe();
    };
  }, [resourceManager, cleanBoardCode]);

  // 返回入口操作 (AC002)
  const handleBack = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate('/stock');
    }
  };

  if (!cleanBoardCode) {
    return (
      <div className="page-wrap" style={{ padding: 24 }}>
        <Alert
          type="error"
          message="无效的板块代码"
          description="未指定正确的板块代码，请返回列表重新选择。"
          showIcon
          action={
            <Button icon={<ArrowLeftOutlined />} onClick={handleBack}>
              返回
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="page-wrap" style={{ padding: '16px 24px', maxWidth: 1200, margin: '0 auto' }}>
      {/* 顶部返回入口与导航栏 (AC002) */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          marginBottom: 16,
        }}
      >
        <Button
          type="text"
          icon={<ArrowLeftOutlined />}
          onClick={handleBack}
          style={{ color: 'var(--text)' }}
        >
          返回
        </Button>
        <span style={{ fontSize: 13, color: 'var(--text-dim)' }}>
          板块详情 / {cleanBoardCode}
        </span>
      </div>

      {/* 板块头部行情卡片 (AC002, AC005) */}
      <SectorHeaderCard
        status={state.quote.status}
        data={state.quote.data}
        error={state.quote.error}
        onRetry={() => resourceManager.retry('quote')}
      />

      {/* 板块成分股列表 (AC002, AC003, AC004) */}
      <SectorConstituentsTable
        status={state.constituents.status}
        data={state.constituents.data}
        error={state.constituents.error}
        onRetry={() => resourceManager.retry('constituents')}
      />
    </div>
  );
};

export default SectorDetail;
