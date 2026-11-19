/**
 * H2 轻量化催化日历与板块生命周期身位卡片（纯中文注释，单文件 <= 380 行）
 * 严格职责：
 * 1. 契合「趋势 + 埋伏」风格，展示科技/银行/零售三大主线的生命周期状态（潜伏期 / 启动期 / 主升期 / 震荡期）；
 * 2. 纯 SVG 手绘生命周期身位指示轴，舒展呼吸无遮挡；
 * 3. 结构化分层展示催化准备度与近期关键催化公告，消除拥挤感；
 * 4. 点击代表性催化公告弹出 Modal Dialog 详情卡片，支持一键跳转股票详情页；
 * 5. 全面接入全站统一设计系统（var(--panel) / .tag-pass / .tag-fail / .num 等令牌），不单独写死 fontFamily。
 */

import React, { useState, useEffect } from 'react';
import { Card, Row, Col, Progress, Button, Spin, Alert, List, Space, Modal, Descriptions } from 'antd';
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
  { key: 'ambush', label: '潜伏期', sub: '缩量磨底', color: '#4c8dff', desc: '均线走平，成交量收敛，适合打埋伏买点' },
  { key: 'launch', label: '启动期', sub: '放量突破', color: '#ffb020', desc: '放量突破 MA20，动能激活，适合顺势追强' },
  { key: 'trending', label: '主升期', sub: '多头加速', color: '#0ecb81', desc: '均线多头排列，量价齐升，持股待涨' },
  { key: 'consolidation', label: '震荡期', sub: '分化洗盘', color: '#8b93a7', desc: '高低分化，箱体博弈，降低仓位' },
];

/** 纯 SVG 手绘紧凑型生命周期身位流转轴 */
const LifecycleSvgAxis: React.FC<{ activePhase: string }> = ({ activePhase }) => {
  const width = 580;
  const height = 80;
  const paddingX = 52;
  const step = (width - paddingX * 2) / (PHASES.length - 1);

  return (
    <div style={{ width: '100%', overflowX: 'auto' }}>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
        <defs>
          <linearGradient id="axisLineGrad" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#4c8dff" stopOpacity="0.4" />
            <stop offset="33%" stopColor="#ffb020" stopOpacity="0.4" />
            <stop offset="66%" stopColor="#0ecb81" stopOpacity="0.4" />
            <stop offset="100%" stopColor="#8b93a7" stopOpacity="0.4" />
          </linearGradient>
          <filter id="glowEffect" x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="3" result="blur" />
            <feComposite in="SourceGraphic" in2="blur" operator="over" />
          </filter>
        </defs>

        <line x1={paddingX} y1={26} x2={width - paddingX} y2={26} stroke="url(#axisLineGrad)" strokeWidth="3" strokeDasharray="4 2" />

        {PHASES.map((p, idx) => {
          const cx = paddingX + idx * step;
          const isActive = p.key === activePhase;
          return (
            <g key={p.key}>
              {isActive && (
                <circle cx={cx} cy={26} r="14" fill={p.color} fillOpacity="0.25" filter="url(#glowEffect)">
                  <animate attributeName="r" values="12;16;12" dur="2s" repeatCount="indefinite" />
                  <animate attributeName="fill-opacity" values="0.35;0.12;0.35" dur="2s" repeatCount="indefinite" />
                </circle>
              )}
              <circle
                cx={cx}
                cy={26}
                r={isActive ? 8 : 5}
                fill={isActive ? p.color : 'var(--panel)'}
                stroke={p.color}
                strokeWidth={isActive ? 2.5 : 1.5}
              />
              <text x={cx} y={50} textAnchor="middle" fontSize={isActive ? 12 : 11} fontWeight={isActive ? '600' : 'normal'} fill={isActive ? '#ffffff' : 'var(--text-dim)'}>
                {p.label}
              </text>
              <text x={cx} y={67} textAnchor="middle" fontSize={9.5} fill={isActive ? p.color : 'var(--text-faint)'}>
                {p.sub}
              </text>
            </g>
          );
        })}
      </svg>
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
      <Card size="small" style={{ background: 'var(--panel)', borderColor: 'var(--border-soft)', borderRadius: 'var(--radius)', marginBottom: 16 }}>
        <div style={{ textAlign: 'center', padding: '24px 0' }}><Spin tip="正在推导板块生命周期身位与催化日历..." /></div>
      </Card>
    );
  }

  if (error || !data || !data.available) {
    return (
      <Card size="small" style={{ background: 'var(--panel)', borderColor: 'var(--border-soft)', borderRadius: 'var(--radius)', marginBottom: 16 }}>
        <Alert
          type="warning"
          showIcon
          message="催化日历暂未就绪"
          description={error || data?.message || '暂无可用日历数据'}
          action={<Button size="small" type="primary" icon={<ReloadOutlined />} onClick={loadData}>重试</Button>}
        />
      </Card>
    );
  }

  const { lifecycle, catalystWindow, dividendWindow, recentEvents } = data;
  const activePhase = lifecycle?.phase || 'ambush';

  return (
    <>
      <Card
        title={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 3, height: 13, background: 'var(--accent)', borderRadius: 2 }} />
              <CompassOutlined style={{ color: 'var(--accent)', fontSize: 13 }} />
              <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                {data.sectorName} · 趋势与埋伏催化雷达
              </span>
              <span className={`tag ${activePhase === 'launch' ? 'tag-warn' : activePhase === 'trending' ? 'tag-pass' : 'tag-accent'}`}>
                {lifecycle?.phaseName}
              </span>
            </div>
            <Space size="middle">
              <span className="num" style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                截至交易日: {data.asOfDate}
              </span>
              <Button size="small" type="text" icon={<ReloadOutlined />} onClick={loadData} />
            </Space>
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
        <Row gutter={[16, 16]}>
          {/* 左侧：板块生命周期身位状态机（清晰呼吸排版） */}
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
                gap: 12,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ color: 'var(--text)', fontSize: 13, fontWeight: 600 }}>
                  板块生命周期身位状态机
                </span>
                <span className="tag tag-neutral">
                  有效样本: <span className="num">{lifecycle?.metrics.totalStocks}</span> 只
                </span>
              </div>

              {/* 纯 SVG 身位轴 */}
              <LifecycleSvgAxis activePhase={activePhase} />

              <div style={{ background: 'var(--bg)', borderRadius: 'var(--radius-sm)', padding: '10px 12px' }}>
                <span style={{ color: 'var(--text)', fontSize: 12, display: 'block', marginBottom: 4, lineHeight: 1.5 }}>
                  {lifecycle?.description}
                </span>
                <span style={{ color: 'var(--warn)', fontSize: 11.5, display: 'block' }}>
                  <ThunderboltOutlined style={{ marginRight: 4 }} />
                  <strong>操作指引：</strong>{lifecycle?.actionGuidance}
                </span>
              </div>

              {/* 量化特征指标条 */}
              <Row gutter={8}>
                <Col span={6}>
                  <div style={{ textAlign: 'center', background: 'var(--bg)', border: '1px solid var(--border-soft)', padding: '6px 4px', borderRadius: 'var(--radius-sm)' }}>
                    <div style={{ color: 'var(--text-dim)', fontSize: 11, marginBottom: 2 }}>均线企稳率</div>
                    <div className="num" style={{ color: 'var(--down)', fontSize: 13, fontWeight: 600 }}>
                      {lifecycle?.metrics.ma20FlatOrUpPct}%
                    </div>
                  </div>
                </Col>
                <Col span={6}>
                  <div style={{ textAlign: 'center', background: 'var(--bg)', border: '1px solid var(--border-soft)', padding: '6px 4px', borderRadius: 'var(--radius-sm)' }}>
                    <div style={{ color: 'var(--text-dim)', fontSize: 11, marginBottom: 2 }}>低量比缩量</div>
                    <div className="num" style={{ color: 'var(--accent)', fontSize: 13, fontWeight: 600 }}>
                      {lifecycle?.metrics.lowVolRatioPct}%
                    </div>
                  </div>
                </Col>
                <Col span={6}>
                  <div style={{ textAlign: 'center', background: 'var(--bg)', border: '1px solid var(--border-soft)', padding: '6px 4px', borderRadius: 'var(--radius-sm)' }}>
                    <div style={{ color: 'var(--text-dim)', fontSize: 11, marginBottom: 2 }}>突破占比</div>
                    <div className="num" style={{ color: 'var(--warn)', fontSize: 13, fontWeight: 600 }}>
                      {lifecycle?.metrics.breakoutPct}%
                    </div>
                  </div>
                </Col>
                <Col span={6}>
                  <div style={{ textAlign: 'center', background: 'var(--bg)', border: '1px solid var(--border-soft)', padding: '6px 4px', borderRadius: 'var(--radius-sm)' }}>
                    <div style={{ color: 'var(--text-dim)', fontSize: 11, marginBottom: 2 }}>平均振幅</div>
                    <div className="num" style={{ color: 'var(--text)', fontSize: 13, fontWeight: 600 }}>
                      {lifecycle?.metrics.avgAmplitudePct}%
                    </div>
                  </div>
                </Col>
              </Row>
            </div>
          </Col>

          {/* 右侧：催化日历窗口与关键公告（结构化分层） */}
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
                gap: 12,
              }}
            >
              {/* 子面板 A：关键催化窗口与准备度 */}
              <div style={{ background: 'var(--bg)', borderRadius: 'var(--radius-sm)', padding: '10px 12px', border: '1px solid var(--border-soft)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <Space>
                    <CalendarOutlined style={{ color: 'var(--warn)' }} />
                    <span style={{ color: 'var(--text)', fontSize: 13, fontWeight: 600 }}>
                      {catalystWindow?.windowName}
                    </span>
                  </Space>
                  <span className={`tag ${catalystWindow?.daysRemaining && catalystWindow.daysRemaining <= 15 ? 'tag-fail' : 'tag-accent'}`}>
                    {catalystWindow?.stageName} · 倒计时 <span className="num">{catalystWindow?.daysRemaining}</span> 天
                  </span>
                </div>

                <div style={{ marginBottom: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--text-dim)', marginBottom: 3 }}>
                    <span>目标窗口: <span className="num">{catalystWindow?.targetDate}</span></span>
                    <span>准备度: <span className="num">{catalystWindow?.progressPct}%</span></span>
                  </div>
                  <Progress percent={catalystWindow?.progressPct} size="small" status="active" strokeColor={{ '0%': 'var(--accent)', '100%': 'var(--down)' }} />
                </div>

                <div style={{ fontSize: 11.5, color: 'var(--text-dim)', marginTop: 6 }}>
                  <span>{catalystWindow?.description}</span>
                  {catalystWindow?.focusKey && (
                    <div style={{ color: 'var(--accent)', marginTop: 3 }}>
                      <strong>预期差焦点：</strong>{catalystWindow.focusKey}
                    </div>
                  )}
                </div>

                {dividendWindow && (
                  <div style={{ borderTop: '1px dashed var(--border)', paddingTop: 6, marginTop: 6, fontSize: 11.5 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--warn)' }}>
                      <span><DollarCircleOutlined style={{ marginRight: 4 }} />高股息红利催化</span>
                      <span>预估股息率: <span className="num">{dividendWindow.estimatedDividendYield}</span></span>
                    </div>
                    <span style={{ color: 'var(--text-dim)', fontSize: 11, display: 'block', marginTop: 2 }}>
                      {dividendWindow.description}
                    </span>
                  </div>
                )}
              </div>

              {/* 子面板 B：近期代表性催化公告 */}
              <div style={{ background: 'var(--bg)', borderRadius: 'var(--radius-sm)', padding: '10px 12px', border: '1px solid var(--border-soft)' }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', marginBottom: 6 }}>
                  近期代表性催化公告 ({recentEvents?.length || 0} 条 · 点击查看详情):
                </div>
                <List
                  size="small"
                  dataSource={recentEvents || []}
                  renderItem={(item) => (
                    <List.Item
                      onClick={() => setSelectedEvent(item)}
                      style={{
                        padding: '5px 6px',
                        border: 'none',
                        borderRadius: 'var(--radius-sm)',
                        cursor: 'pointer',
                        fontSize: 11.5,
                        background: 'transparent',
                        transition: 'background 0.2s',
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--panel)'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', gap: 8, alignItems: 'center' }}>
                        <span style={{ color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <FileTextOutlined style={{ marginRight: 5, color: 'var(--accent)' }} />
                          <span style={{ color: 'var(--accent)', marginRight: 4 }}>[{item.name}]</span>
                          {item.title}
                        </span>
                        <span className="num" style={{ color: 'var(--text-faint)', flexShrink: 0, fontSize: 11 }}>
                          {item.date}
                        </span>
                      </div>
                    </List.Item>
                  )}
                />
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
