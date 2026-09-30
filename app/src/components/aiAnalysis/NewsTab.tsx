import React, { useEffect, useState } from 'react';
import { Card, Empty, Typography, Tag, Skeleton, List, Alert, Button } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import type { AnalysisSnapshot } from '../../core/quant';
import { fetchStockNews } from '../../api/market';
import type { StockNews } from '../../core/sector';

const { Text } = Typography;

interface NewsTabProps {
  snapshot: AnalysisSnapshot;
}

export const NewsTab: React.FC<NewsTabProps> = ({ snapshot }) => {
  const code = (snapshot.stockCode || snapshot.sectorCode || '').replace(/^(sh|sz|bj)/i, '');
  const [news, setNews] = useState<StockNews[]>([]);
  const [state, setState] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let alive = true;
    if (!code) {
      setState('ok');
      setNews([]);
      return;
    }
    setState('loading');
    fetchStockNews(code)
      .then((items) => {
        if (alive) {
          setNews(items);
          setState('ok');
        }
      })
      .catch(() => {
        if (alive) {
          setState('fail');
        }
      });
    return () => {
      alive = false;
    };
  }, [code, retryCount]);

  if (state === 'loading') {
    return <Skeleton active paragraph={{ rows: 5 }} />;
  }

  if (state === 'fail') {
    return (
      <Card style={{ background: '#1a1f2c', borderColor: '#2d3748', textAlign: 'center', padding: '32px 16px' }}>
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            <div style={{ color: '#a0aec0' }}>
              <p style={{ margin: 0, fontSize: 13, color: '#f56565' }}>财经快讯拉取失败</p>
              <Text style={{ color: '#718096', fontSize: 11 }}>
                数据服务响应异常或网络连接中断，请检查服务状态后重试
              </Text>
            </div>
          }
        />
        <div style={{ marginTop: 16 }}>
          <Button
            type="primary"
            ghost
            icon={<ReloadOutlined />}
            onClick={() => setRetryCount((c) => c + 1)}
            style={{ fontSize: 12 }}
          >
            重新加载资讯
          </Button>
        </div>
      </Card>
    );
  }

  if (news.length === 0) {
    return (
      <Card style={{ background: '#1a1f2c', borderColor: '#2d3748', textAlign: 'center', padding: '32px 0' }}>
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            <div style={{ color: '#a0aec0' }}>
              <p style={{ margin: 0, fontSize: 13 }}>暂无关联财经快讯</p>
              <Text style={{ color: '#718096', fontSize: 11 }}>
                当前标的近期无高权重公开快讯，量化指标分析不受影响
              </Text>
            </div>
          }
        />
      </Card>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Alert
        type="info"
        showIcon
        message={`已关联 ${news.length} 条最新个股财经动态与舆情监测`}
        style={{ background: '#141824', borderColor: '#2d3748', color: '#a0aec0', fontSize: 12 }}
      />
      <List
        dataSource={news}
        renderItem={(item) => (
          <Card
            key={item.id || item.title}
            size="small"
            style={{ background: '#1a1f2c', borderColor: '#2d3748', marginBottom: 8 }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
              <div style={{ flex: 1 }}>
                <a
                  href={item.url || undefined}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: '#e2e8f0', fontSize: 13, fontWeight: 500, lineHeight: 1.5 }}
                >
                  {item.title}
                </a>
                <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 10, fontSize: 11, color: '#718096' }}>
                  <span>{item.source}</span>
                  <span>{item.time}</span>
                </div>
              </div>
              <Tag
                color={item.sentiment === 'bull' ? 'red' : item.sentiment === 'bear' ? 'green' : 'default'}
                style={{ fontSize: 11, flexShrink: 0 }}
              >
                {item.sentiment === 'bull' ? '偏多' : item.sentiment === 'bear' ? '偏空' : '中性'}
              </Tag>
            </div>
          </Card>
        )}
      />
    </div>
  );
};
