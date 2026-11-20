/**
 * H2 组合核心指标卡与机器判定横幅组件（单文件 <= 180 行，纯中文注释）
 * 展示 3 万元本金净盈亏、胜率与笔数、盈亏比(PF)、最大回撤、样本外Holdout、Top1剔除重放等指标。
 * 1. 彻底移除 AntD Statistic 与 Card 外壳，对齐全站标准 .stat-card / .stat-label / .stat-value 体系；
 * 2. 6 个指标卡统一固定高度 88px，内部布局与基线严格对齐；
 * 3. 所有数字与金额全量强制应用 .num 等宽排版（var(--font-num)）；
 * 4. 机器判定横幅轻量紧凑，对齐全站看板设计。
 */

import React from 'react';
import { Col, Row } from 'antd';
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
  border: '1px solid var(--border-soft)',
  borderRadius: 'var(--radius)',
  height: 88,
  padding: '12px 14px',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'space-between',
  boxSizing: 'border-box',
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
            padding: '8px 14px',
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
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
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
            <span style={{ color: 'var(--text)', fontWeight: 500, lineHeight: 1.5 }}>
              {verdict.recommendation}
            </span>
          </div>

          {summary && (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 14, color: 'var(--text-dim)', fontSize: 12 }}>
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
          {/* 1. 3万本金净盈亏 */}
          <Col xs={12} sm={8} md={4}>
            <div className="panel stat-card h2-metric-card" style={metricCardStyle}>
              <div className="stat-label">3万本金净盈亏</div>
              <div className={`num stat-value ${summary.netPnlYuan >= 0 ? 'up' : 'down'}`} style={{ fontSize: 18, marginTop: 4 }}>
                {summary.netPnlYuan >= 0 ? <ArrowUpOutlined style={{ fontSize: 13, marginRight: 2 }} /> : <ArrowDownOutlined style={{ fontSize: 13, marginRight: 2 }} />}
                {summary.netPnlYuan >= 0 ? `+${summary.netPnlYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : summary.netPnlYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                <span className="stat-unit">元</span>
              </div>
            </div>
          </Col>

          {/* 2. 胜率 (平仓笔数) */}
          <Col xs={12} sm={8} md={4}>
            <div className="panel stat-card h2-metric-card" style={metricCardStyle}>
              <div className="stat-label">胜率 (平仓笔数)</div>
              <div className="num stat-value" style={{ fontSize: 18, marginTop: 4, color: 'var(--text)' }}>
                {summary.winRatePct.toFixed(1)}%
                <span className="stat-unit">({summary.trades}笔)</span>
              </div>
            </div>
          </Col>

          {/* 3. 盈亏比 (PF) */}
          <Col xs={12} sm={8} md={4}>
            <div className="panel stat-card h2-metric-card" style={metricCardStyle}>
              <div className="stat-label">盈亏比 (PF)</div>
              <div className="num stat-value" style={{ fontSize: 18, marginTop: 4, color: summary.profitFactor >= 1.2 ? 'var(--warn)' : 'var(--text)' }}>
                {summary.profitFactor.toFixed(2)}
              </div>
            </div>
          </Col>

          {/* 4. 最大回撤 */}
          <Col xs={12} sm={8} md={4}>
            <div className="panel stat-card h2-metric-card" style={metricCardStyle}>
              <div className="stat-label">最大回撤</div>
              <div className="num stat-value down" style={{ fontSize: 18, marginTop: 4 }}>
                {summary.maxDrawdownPct.toFixed(1)}%
              </div>
            </div>
          </Col>

          {/* 5. 样本外盈亏 */}
          <Col xs={12} sm={8} md={4}>
            <div className="panel stat-card h2-metric-card" style={metricCardStyle}>
              <div className="stat-label">样本外 Holdout 盈亏</div>
              <div className={`num stat-value ${summary.holdoutPnlYuan >= 0 ? 'up' : 'down'}`} style={{ fontSize: 18, marginTop: 4 }}>
                {summary.holdoutPnlYuan >= 0 ? `+${summary.holdoutPnlYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : summary.holdoutPnlYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                <span className="stat-unit">元</span>
              </div>
            </div>
          </Col>

          {/* 6. Top1剔除稳健性 */}
          <Col xs={12} sm={8} md={4}>
            <div className="panel stat-card h2-metric-card" style={metricCardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="stat-label">Top1剔除重放</span>
                <span className={`tag tag-sm ${summary.robustnessPassed ? 'tag-pass' : 'tag-fail'}`}>
                  {summary.robustnessPassed ? 'PASS' : 'FAIL'}
                </span>
              </div>
              <div className={`num stat-value ${summary.top1ExcludedPnl >= 0 ? 'up' : 'down'}`} style={{ fontSize: 16, marginTop: 4 }}>
                {summary.top1ExcludedPnl >= 0 ? `+${summary.top1ExcludedPnl.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : summary.top1ExcludedPnl.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                <span className="stat-unit">元</span>
              </div>
            </div>
          </Col>
        </Row>
      )}
    </>
  );
};
