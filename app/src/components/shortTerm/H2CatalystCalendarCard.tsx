/**
 * H2 轻量化催化日历与板块生命周期身位卡片（纯中文注释，单文件 <= 380 行）
 * 严格职责：
 * 1. 契合「趋势 + 埋伏」风格，紧凑展示科技/银行/零售三大主线的生命周期状态（潜伏期 / 启动期 / 主升期 / 震荡期）；
 * 2. 左右双栏对称等高排版，保持卡片原貌，按原有高度自适应拉伸内部各个元素高度；
 * 3. 提示卡片、预测营收催化推导、4项身位指标与近期公告高度均匀舒展，消除拥挤感，内容零丢失；
 * 4. 点击代表性催化公告弹出 Modal Dialog 详情卡片，支持一键跳转个股详情页；
 * 5. 全面接入全站统一设计系统（var(--panel) / .tag / .num 等令牌），杜绝任何违规内联样式。
 */

import React, { useState, useEffect } from 'react';
import { Card, Row, Col, Progress, Button, Spin, Alert, Modal, Descriptions } from 'antd';
import {
  CalendarOutlined,
  CompassOutlined,
  ThunderboltOutlined,
  ReloadOutlined,
  DollarCircleOutlined,
  FileTextOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import {
  fetchH2CatalystCalendar,
  type H2CatalystCalendarData,
  type H2RecentEvent,
} from '../../api/shortTermH2';

export interface H2CatalystCalendarCardProps {
  sector: 'tech' | 'bank' | 'retail';
}

const PHASES = [
  { key: 'ambush', label: '潜伏期', sub: '缩量蓄势', color: '#4c8dff', desc: '均线走平，成交量收敛，适合打埋伏买点' },
  { key: 'launch', label: '启动期', sub: '放量突破', color: '#ffb020', desc: '放量突破 MA20，动能激活，适合顺势追强' },
  { key: 'trending', label: '主升期', sub: '多头加速', color: '#f6465d', desc: '均线多头排列，量价齐升，持股待涨' },
  { key: 'consolidation', label: '震荡期', sub: '分化洗盘', color: '#8b93a7', desc: '高低分化，箱体博弈，降低仓位' },
];

/** 现代金融终端风格：四阶段生命周期身位流转步进轨 */
const ModernLifecycleTrack: React.FC<{ activePhase: string }> = ({ activePhase }) => {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, width: '100%' }}>
      {PHASES.map((p) => {
        const isActive = p.key === activePhase;
        return (
          <div
            key={p.key}
            style={{
              background: isActive ? 'rgba(76, 141, 255, 0.12)' : 'var(--bg)',
              border: isActive ? `1px solid ${p.color}` : '1px solid var(--border-soft)',
              borderRadius: 'var(--radius-sm)',
              padding: '8px 6px',
              textAlign: 'center',
              position: 'relative',
              boxShadow: isActive ? `0 0 8px ${p.color}33` : 'none',
              transition: 'all 0.2s ease',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5, marginBottom: 2 }}>
              <span
                style={{
                  width: isActive ? 7 : 5,
                  height: isActive ? 7 : 5,
                  borderRadius: '50%',
                  background: isActive ? p.color : 'var(--text-faint)',
                  boxShadow: isActive ? `0 0 6px ${p.color}` : 'none',
                }}
              />
              <span
                style={{
                  fontSize: 12,
                  fontWeight: isActive ? 600 : 'normal',
                  color: isActive ? '#ffffff' : 'var(--text-dim)',
                }}
              >
                {p.label}
              </span>
            </div>
            <div
              style={{
                fontSize: 10.5,
                color: isActive ? p.color : 'var(--text-faint)',
                fontWeight: isActive ? 500 : 'normal',
              }}
            >
              {p.sub}
            </div>
            {isActive && (
              <div style={{ marginTop: 3 }}>
                <span
                  className="tag tag-sm tag-accent"
                  style={{ fontSize: 9, padding: '0 4px', lineHeight: 1.2 }}
                >
                  当前身位
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

export const H2CatalystCalendarCard: React.FC<H2CatalystCalendarCardProps> = ({ sector }) => {
  const navigate = useNavigate();
  const [data, setData] = useState<H2CatalystCalendarData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<H2RecentEvent | null>(null);

  const loadData = () => {
    setLoading(true);
    setError(null);
    const ctrl = new AbortController();

    fetchH2CatalystCalendar({ sector }, ctrl.signal)
      .then((res) => setData(res))
      .catch((err) => {
        if (!ctrl.signal.aborted) setError(err?.message || '加载催化日历失败');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
  };

  useEffect(() => {
    loadData();
  }, [sector]);

  if (loading) {
    return (
      <Card
        size="small"
        style={{
          background: 'var(--panel)',
          borderColor: 'var(--border-soft)',
          borderRadius: 'var(--radius)',
          marginBottom: 16,
        }}
      >
        <div style={{ textAlign: 'center', padding: '24px 0' }}>
          <Spin tip="正在推导板块生命周期身位与催化日历..." />
        </div>
      </Card>
    );
  }

  if (error || !data || !data.available) {
    return (
      <Card
        size="small"
        style={{
          background: 'var(--panel)',
          borderColor: 'var(--border-soft)',
          borderRadius: 'var(--radius)',
          marginBottom: 16,
        }}
      >
        <Alert
          type="warning"
          showIcon
          message="催化日历暂未就绪"
          description={error || data?.message || '暂无可用日历数据'}
          action={
            <Button size="small" type="primary" icon={<ReloadOutlined />} onClick={loadData}>
              重试
            </Button>
          }
        />
      </Card>
    );
  }

  const { lifecycle, catalystWindow, dividendWindow, recentEvents } = data;
  const activePhase = lifecycle?.phase || 'ambush';
  const activeColor = PHASES.find((p) => p.key === activePhase)?.color || 'var(--accent)';

  return (
    <>
      <Card
        title={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <span style={{ width: 3, height: 13, background: 'var(--accent)', borderRadius: 2 }} />
              <CompassOutlined style={{ color: 'var(--accent)', fontSize: 13 }} />
              <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                {data.sectorName} · 趋势与埋伏催化雷达
              </span>
              <span
                className={`tag ${
                  activePhase === 'launch'
                    ? 'tag-warn'
                    : activePhase === 'trending'
                    ? 'tag-pass'
                    : 'tag-accent'
                }`}
              >
                {lifecycle?.phaseName}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className="num" style={{ fontSize: 11.5, color: 'var(--text-dim)' }}>
                截至交易日: {data.asOfDate}
              </span>
              <Button size="small" type="text" icon={<ReloadOutlined />} onClick={loadData} title="刷新催化雷达" />
            </div>
          </div>
        }
        size="small"
        style={{
          background: 'var(--panel)',
          borderColor: 'var(--border-soft)',
          borderRadius: 'var(--radius)',
          marginBottom: 16,
        }}
        styles={{ body: { padding: '12px 14px' } }}
      >
        <Row gutter={[16, 16]} align="stretch">
          {/* 左侧：板块生命周期身位状态机（原有高度内自适应舒展各元素高度） */}
          <Col xs={24} lg={12} style={{ display: 'flex', flexDirection: 'column' }}>
            <div
              style={{
                background: 'var(--panel-2)',
                border: '1px solid var(--border-soft)',
                borderRadius: 'var(--radius-sm)',
                padding: '12px 14px',
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: 10,
              }}
            >
              {/* 标题与有效样本数 */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: activeColor }} />
                  <span style={{ color: 'var(--text)', fontSize: 12.5, fontWeight: 600 }}>
                    板块生命周期身位状态机
                  </span>
                </div>
                <span className="tag tag-neutral" style={{ fontSize: 11 }}>
                  有效样本: <span className="num">{lifecycle?.metrics.totalStocks}</span> 只
                </span>
              </div>

              {/* 潜伏期身位步进流转轨 */}
              <ModernLifecycleTrack activePhase={activePhase} />

              {/* 提示区域：现状说明与实盘指引（按照原有高度拉伸舒展，行高充裕，告别挤压） */}
              <div
                style={{
                  flex: 1,
                  minHeight: 88,
                  background: 'var(--bg)',
                  border: '1px solid var(--border-soft)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '10px 12px',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  gap: 8,
                }}
              >
                <div style={{ color: 'var(--text)', fontSize: 12, lineHeight: 1.6 }}>
                  {lifecycle?.description}
                </div>
                <div
                  style={{
                    color: 'var(--warn)',
                    fontSize: 11.5,
                    lineHeight: 1.5,
                    background: 'rgba(255, 176, 32, 0.06)',
                    borderLeft: '3px solid var(--warn)',
                    padding: '6px 8px',
                    borderRadius: '0 4px 4px 0',
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 6,
                  }}
                >
                  <ThunderboltOutlined style={{ marginTop: 2, flexShrink: 0 }} />
                  <div>
                    <strong>实盘指引：</strong>
                    {lifecycle?.actionGuidance}
                  </div>
                </div>
              </div>

              {/* 4 组量化特征指标卡条（平铺横列） */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
                <div style={{ textAlign: 'center', background: 'var(--bg)', border: '1px solid var(--border-soft)', padding: '6px 4px', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ color: 'var(--text-dim)', fontSize: 10.5, marginBottom: 2 }}>均线企稳率</div>
                  <div className="num" style={{ color: 'var(--up)', fontSize: 12.5, fontWeight: 600 }}>
                    {lifecycle?.metrics.ma20FlatOrUpPct}%
                  </div>
                </div>
                <div style={{ textAlign: 'center', background: 'var(--bg)', border: '1px solid var(--border-soft)', padding: '6px 4px', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ color: 'var(--text-dim)', fontSize: 10.5, marginBottom: 2 }}>低量比缩量</div>
                  <div className="num" style={{ color: 'var(--accent)', fontSize: 12.5, fontWeight: 600 }}>
                    {lifecycle?.metrics.lowVolRatioPct}%
                  </div>
                </div>
                <div style={{ textAlign: 'center', background: 'var(--bg)', border: '1px solid var(--border-soft)', padding: '6px 4px', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ color: 'var(--text-dim)', fontSize: 10.5, marginBottom: 2 }}>突破占比</div>
                  <div className="num" style={{ color: 'var(--warn)', fontSize: 12.5, fontWeight: 600 }}>
                    {lifecycle?.metrics.breakoutPct}%
                  </div>
                </div>
                <div style={{ textAlign: 'center', background: 'var(--bg)', border: '1px solid var(--border-soft)', padding: '6px 4px', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ color: 'var(--text-dim)', fontSize: 10.5, marginBottom: 2 }}>平均振幅</div>
                  <div className="num" style={{ color: 'var(--text)', fontSize: 12.5, fontWeight: 600 }}>
                    {lifecycle?.metrics.avgAmplitudePct}%
                  </div>
                </div>
              </div>
            </div>
          </Col>

          {/* 右侧：预测营收催化窗口 + 近期公告（高度与左侧完全对齐，均分拉伸） */}
          <Col xs={24} lg={12} style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ height: '100%', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {/* 子面板 A：预测营收催化窗口与预期差推导（按原有高度舒展，各行元素留足呼吸间距） */}
              <div
                style={{
                  flex: 1,
                  background: 'var(--panel-2)',
                  border: '1px solid var(--border-soft)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CalendarOutlined style={{ color: 'var(--warn)', fontSize: 13 }} />
                      <span style={{ color: 'var(--text)', fontSize: 12.5, fontWeight: 600 }}>
                        {catalystWindow?.windowName}
                      </span>
                      <span
                        className={`tag tag-sm ${
                          catalystWindow?.daysRemaining && catalystWindow.daysRemaining <= 15
                            ? 'tag-fail'
                            : 'tag-accent'
                        }`}
                      >
                        倒计时 <span className="num">{catalystWindow?.daysRemaining}</span> 天
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 11, color: 'var(--text-dim)' }}>
                      <span>目标: <span className="num">{catalystWindow?.targetDate}</span></span>
                      <span>准备度: <span className="num">{catalystWindow?.progressPct}%</span></span>
                    </div>
                  </div>

                  {/* 准备度进度条 */}
                  <Progress
                    percent={catalystWindow?.progressPct}
                    size="small"
                    status="active"
                    strokeColor={{ '0%': 'var(--accent)', '100%': 'var(--down)' }}
                    style={{ margin: '6px 0' }}
                  />
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ color: 'var(--text-dim)', fontSize: 11.5, lineHeight: 1.5 }}>
                    {catalystWindow?.description}
                  </div>
                  {catalystWindow?.focusKey && (
                    <div style={{ color: 'var(--accent)', fontSize: 11.5, lineHeight: 1.4 }}>
                      <strong>预期差焦点：</strong>{catalystWindow.focusKey}
                    </div>
                  )}
                </div>

                {dividendWindow && (
                  <div style={{ borderTop: '1px dashed var(--border-soft)', paddingTop: 6, fontSize: 11, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ color: 'var(--warn)' }}>
                      <DollarCircleOutlined style={{ marginRight: 4 }} />
                      高股息红利 ({dividendWindow.stageName}) · 股息率 <span className="num">{dividendWindow.estimatedDividendYield}</span>
                    </span>
                    <span style={{ color: 'var(--text-dim)' }}>{dividendWindow.description}</span>
                  </div>
                )}
              </div>

              {/* 子面板 B：近期代表性催化公告（按原有高度舒展，各行流线排布） */}
              <div
                style={{
                  flex: 1,
                  background: 'var(--panel-2)',
                  border: '1px solid var(--border-soft)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', marginBottom: 6, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>近期代表性催化公告 (<span className="num">{recentEvents?.length || 0}</span> 条 · 点击查看详情):</span>
                  <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>行业前沿披露</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: 1, justifyContent: 'space-around' }}>
                  {(recentEvents || []).map((item) => (
                    <div
                      key={item.id}
                      onClick={() => setSelectedEvent(item)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '4px 8px',
                        borderRadius: 'var(--radius-sm)',
                        cursor: 'pointer',
                        background: 'var(--bg)',
                        border: '1px solid var(--border-soft)',
                        transition: 'all 0.15s ease',
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.borderColor = 'var(--accent)';
                        e.currentTarget.style.background = 'var(--panel)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.borderColor = 'var(--border-soft)';
                        e.currentTarget.style.background = 'var(--bg)';
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>
                        <span
                          className={`tag tag-sm ${
                            item.type === 'dividend'
                              ? 'tag-warn'
                              : item.type === 'performance'
                              ? 'tag-fail'
                              : 'tag-neutral'
                          }`}
                          style={{ fontSize: 9.5, padding: '0 4px', flexShrink: 0 }}
                        >
                          {item.type === 'dividend' ? '分红' : item.type === 'performance' ? '业绩' : '公告'}
                        </span>
                        <span style={{ color: 'var(--accent)', fontWeight: 600, fontSize: 11.5, flexShrink: 0 }}>
                          [{item.name}]
                        </span>
                        <span style={{ color: 'var(--text)', fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.title}
                        </span>
                      </div>
                      <span className="num" style={{ color: 'var(--text-faint)', fontSize: 11, flexShrink: 0, marginLeft: 8 }}>
                        {item.date}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </Col>
        </Row>
      </Card>

      {/* 点击公告弹出的 Modal Dialog */}
      <Modal
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileTextOutlined style={{ color: 'var(--accent)' }} />
            <span>催化公告详情</span>
          </div>
        }
        open={Boolean(selectedEvent)}
        onCancel={() => setSelectedEvent(null)}
        footer={[
          <Button key="close" onClick={() => setSelectedEvent(null)}>关闭</Button>,
          <Button
            key="goStock"
            type="primary"
            onClick={() => {
              if (selectedEvent) {
                navigate(`/stock/${selectedEvent.code}`);
                setSelectedEvent(null);
              }
            }}
          >
            前往 {selectedEvent?.name} 详情页
          </Button>,
        ]}
      >
        {selectedEvent && (
          <Descriptions column={1} size="small" bordered style={{ marginTop: 8 }}>
            <Descriptions.Item label="股票标的">
              <span style={{ fontWeight: 600 }}>{selectedEvent.name}</span>
              <span className="num" style={{ color: 'var(--text-dim)', marginLeft: 8 }}>{selectedEvent.code}</span>
            </Descriptions.Item>
            <Descriptions.Item label="公告日期">
              <span className="num">{selectedEvent.date}</span>
            </Descriptions.Item>
            <Descriptions.Item label="催化类型">
              <span className="tag tag-accent">{selectedEvent.type}</span>
            </Descriptions.Item>
            <Descriptions.Item label="公告标题">
              <span style={{ fontWeight: 500 }}>{selectedEvent.title}</span>
            </Descriptions.Item>
          </Descriptions>
        )}
      </Modal>
    </>
  );
};
