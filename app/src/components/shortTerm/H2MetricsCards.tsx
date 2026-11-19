/**
 * H2 组合核心指标卡与机器判定横幅组件（单文件 <= 180 行，纯中文注释）
 * 展示 3 万元本金净盈亏、胜率与笔数、盈亏比(PF)、最大回撤、样本外Holdout、Top1剔除重放等指标。
 * 1. 6 个指标卡统一固定高度 88px，内部布局严格对齐；
 * 2. 彻底去除内联单独 fontFamily 设置，全量继承全局系统字体与 className="num"；
 * 3. 机器判定横幅轻量紧凑，对齐全站看板设计。
 */

import React from 'react';
import { Card, Col, Row, Statistic } from 'antd';
import { ArrowUpOutlined, ArrowDownOutlined } from '@ant-design/icons';
import type { H2SummaryData, H2VerdictData } from '../../api/shortTermH2';
import { formatH2VariantKey } from '../../core/shortTerm/strategyFormatter';

interface H2MetricsCardsProps {
  sector: 'tech' | 'bank' | 'retail';
  sectorName?: string;
  summary?: H2SummaryData;
  verdict?: H2VerdictData;
}

const metricCardStyle: React.CSSProperties = {
  background: 'var(--panel)',
  borderColor: 'var(--border-soft)',
  borderRadius: 'var(--radius)',
  height: 88,
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'center',
};

const metricCardBodyStyle: React.CSSProperties = {
  padding: '8px 12px',
  height: '100%',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'space-between',
};

export const H2MetricsCards: React.FC<H2MetricsCardsProps> = ({
  sector,
  sectorName,
  summary,
  verdict,
}) => {
  return (
    <>
      {/* 机器裁定与风险警示横幅（紧凑深色金融样式，对齐全站看板设计） */}
      {verdict && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            padding: '7px 12px',
            marginBottom: 12,
            background: verdict.worthyForFrontend
              ? 'rgba(76, 141, 255, 0.08)'
              : sector === 'retail'
              ? 'rgba(246, 70, 93, 0.08)'
              : 'rgba(255, 176, 32, 0.08)',
            border: `1px solid ${
              verdict.worthyForFrontend
                ? 'rgba(76, 141, 255, 0.22)'
                : sector === 'retail'
                ? 'rgba(246, 70, 93, 0.22)'
                : 'rgba(255, 176, 32, 0.22)'
            }`,
            borderRadius: 'var(--radius)',
            fontSize: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span
              className={`tag ${
                verdict.worthyForFrontend
                  ? 'tag-pass'
                  : sector === 'retail'
                  ? 'tag-fail'
                  : 'tag-warn'
              }`}
              style={{ fontWeight: 600, fontSize: 11 }}
            >
              {sectorName || ''} · 机器判定
            </span>
            <span style={{ color: 'var(--text)', fontWeight: 500 }}>
              {verdict.recommendation}
            </span>
          </div>

          {summary && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, color: 'var(--text-dim)', fontSize: 12 }}>
              <span>
                当前策略: <strong style={{ color: 'var(--accent)', fontWeight: 600 }}>{formatH2VariantKey(summary.variantKey)}</strong>
              </span>
              <span>
                胜率: <strong className="num" style={{ color: 'var(--text)' }}>{summary.winRatePct}%</strong>
              </span>
              <span>
                PF: <strong className="num" style={{ color: summary.profitFactor >= 1.2 ? 'var(--warn)' : 'var(--text)' }}>{summary.profitFactor}</strong>
              </span>
            </div>
          )}
        </div>
      )}

      {/* 组合核心指标卡（统一 88px 高度，消除参差不齐） */}
      {summary && (
        <Row gutter={[12, 12]}>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={metricCardStyle} styles={{ body: metricCardBodyStyle }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>3万本金净盈亏</span>}
                value={summary.netPnlYuan}
                precision={2}
                valueStyle={{
                  color: summary.netPnlYuan >= 0 ? 'var(--up)' : 'var(--down)',
                  fontSize: 18,
                  lineHeight: 1.2,
                }}
                prefix={summary.netPnlYuan >= 0 ? <ArrowUpOutlined /> : <ArrowDownOutlined />}
                suffix={<span className="num" style={{ fontSize: 11, marginLeft: 2 }}>元</span>}
                className="num"
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={metricCardStyle} styles={{ body: metricCardBodyStyle }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>胜率 (平仓笔数)</span>}
                value={summary.winRatePct}
                suffix={<span className="num" style={{ fontSize: 11, marginLeft: 2 }}>% ({summary.trades}笔)</span>}
                valueStyle={{ fontSize: 18, color: 'var(--text)', lineHeight: 1.2 }}
                className="num"
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={metricCardStyle} styles={{ body: metricCardBodyStyle }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>盈亏比 (PF)</span>}
                value={summary.profitFactor}
                valueStyle={{
                  color: summary.profitFactor >= 1.2 ? 'var(--warn)' : 'var(--text)',
                  fontSize: 18,
                  lineHeight: 1.2,
                }}
                className="num"
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={metricCardStyle} styles={{ body: metricCardBodyStyle }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>最大回撤</span>}
                value={summary.maxDrawdownPct}
                suffix={<span className="num" style={{ fontSize: 11, marginLeft: 2 }}>%</span>}
                valueStyle={{ color: 'var(--down)', fontSize: 18, lineHeight: 1.2 }}
                className="num"
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={metricCardStyle} styles={{ body: metricCardBodyStyle }}>
              <Statistic
                title={<span style={{ fontSize: 12, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>样本外盈亏</span>}
                value={summary.holdoutPnlYuan}
                precision={2}
                valueStyle={{
                  color: summary.holdoutPnlYuan >= 0 ? 'var(--up)' : 'var(--warn)',
                  fontSize: 18,
                  lineHeight: 1.2,
                }}
                suffix={<span className="num" style={{ fontSize: 11, marginLeft: 2 }}>元</span>}
                className="num"
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={metricCardStyle} styles={{ body: metricCardBodyStyle }}>
              <div style={{ fontSize: 12, color: 'var(--text-dim)', whiteSpace: 'nowrap' }}>Top1剔除重放</div>
              <div>
                <span className={`tag ${summary.robustnessPassed ? 'tag-pass' : 'tag-fail'}`} style={{ fontSize: 11 }}>
                  {summary.robustnessPassed ? 'PASS (稳健)' : 'FAIL (脆弱)'}
                </span>
              </div>
              <div className="num" style={{ fontSize: 11, color: 'var(--text-faint)' }}>
                重放净利:{summary.top1ExcludedPnl}元
              </div>
            </Card>
          </Col>
        </Row>
      )}
    </>
  );
};
