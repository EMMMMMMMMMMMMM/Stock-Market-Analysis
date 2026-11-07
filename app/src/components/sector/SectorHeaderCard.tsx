/**
 * 板块头部行情卡片组件 (components/sector/SectorHeaderCard.tsx)
 * 职责：
 * 1. 展示板块名称、代码、数据时间（明确标注获取时间）(AC002, AC005)
 * 2. 展示指数涨跌幅、上涨/下跌/平盘家数 (AC002)
 * 3. 严格三态渲染：骨架屏 / 真实数据 / 失败重试，严禁 mock 回退
 */
import React from 'react';
import { Card, Button, Skeleton, Space } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import type { SectorDetailQuote } from '../../api/sectorDetail';

export interface SectorHeaderCardProps {
  status: 'idle' | 'loading' | 'success' | 'error';
  data: SectorDetailQuote | null;
  error: string | null;
  onRetry?: () => void;
}

export const SectorHeaderCard: React.FC<SectorHeaderCardProps> = ({
  status,
  data,
  error,
  onRetry,
}) => {
  if (status === 'loading' || status === 'idle') {
    return (
      <Card className="sector-header-card" style={{ marginBottom: 16, background: 'var(--panel)', borderColor: 'var(--border)' }}>
        <Skeleton active paragraph={{ rows: 2 }} />
      </Card>
    );
  }

  if (status === 'error' || !data) {
    return (
      <Card className="sector-header-card" style={{ marginBottom: 16, background: 'var(--panel)', borderColor: 'var(--border)' }}>
        <div style={{ textAlign: 'center', padding: '16px 0' }}>
          <div style={{ color: 'var(--text-dim)', marginBottom: 12 }}>
            板块行情拉取失败：{error || '未获取到该板块行情数据'}
          </div>
          {onRetry && (
            <Button
              type="primary"
              icon={<ReloadOutlined />}
              onClick={onRetry}
              style={{ background: 'var(--accent)', borderColor: 'var(--accent)' }}
            >
              重试行情
            </Button>
          )}
        </div>
      </Card>
    );
  }

  const isUp = data.changePct !== null && data.changePct > 0;
  const isDown = data.changePct !== null && data.changePct < 0;
  const pctClass = isUp ? 'up' : isDown ? 'down' : '';
  const sign = isUp ? '+' : '';

  return (
    <Card
      className="sector-header-card"
      style={{
        marginBottom: 16,
        background: 'var(--panel)',
        borderColor: 'var(--border)',
        borderRadius: 'var(--radius)',
      }}
      styles={{ body: { padding: '20px 24px' } }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 16 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
            <span style={{ fontSize: 24, fontWeight: 700, color: 'var(--text)' }}>
              {data.name}
            </span>
            <span
              style={{
                fontSize: 14,
                color: 'var(--text-dim)',
                fontFamily: 'var(--font-num)',
                background: 'var(--panel-2)',
                padding: '2px 8px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--border)',
              }}
            >
              {data.code}
            </span>
          </div>

          <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-dim)' }}>
            <span>{data.timeDisplay}</span>
            <span style={{ marginLeft: 8, color: 'var(--text-faint)' }}>（东方财富真实行情）</span>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
          {/* 指数涨跌幅 */}
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 2 }}>板块指数涨跌</div>
            <div
              className={`num ${pctClass}`}
              style={{
                fontSize: 26,
                fontWeight: 700,
                color: isUp ? 'var(--up)' : isDown ? 'var(--down)' : 'var(--text)',
              }}
            >
              {data.changePct !== null ? `${sign}${data.changePct.toFixed(2)}%` : '—'}
            </div>
          </div>

          {/* 涨跌家数 */}
          <div
            style={{
              borderLeft: '1px solid var(--border)',
              paddingLeft: 20,
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>成分分布</div>
            <Space size={12} style={{ fontSize: 13, fontFamily: 'var(--font-num)' }}>
              <span style={{ color: 'var(--up)' }}>
                涨 {data.upCount !== null ? data.upCount : '—'}
              </span>
              <span style={{ color: 'var(--down)' }}>
                跌 {data.downCount !== null ? data.downCount : '—'}
              </span>
              {data.flatCount !== null && (
                <span style={{ color: 'var(--text-dim)' }}>
                  平 {data.flatCount}
                </span>
              )}
            </Space>
          </div>
        </div>
      </div>
    </Card>
  );
};

export default SectorHeaderCard;
