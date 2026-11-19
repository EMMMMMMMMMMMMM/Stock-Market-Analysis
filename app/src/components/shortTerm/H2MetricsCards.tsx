/**
 * H2 组合核心指标卡与机器判定横幅组件（单文件 <= 400 行，纯中文注释）
 * 展示 3 万元本金净盈亏、胜率与笔数、盈亏比(PF)、最大回撤、样本外Holdout、Top1剔除重放等指标。
 */

import React from 'react';
import { Alert, Card, Col, Row, Statistic, Tag } from 'antd';
import { ArrowUpOutlined, ArrowDownOutlined } from '@ant-design/icons';
import type { H2SummaryData, H2VerdictData } from '../../api/shortTermH2';

interface H2MetricsCardsProps {
  sector: 'tech' | 'bank' | 'retail';
  sectorName?: string;
  summary?: H2SummaryData;
  verdict?: H2VerdictData;
}

export const H2MetricsCards: React.FC<H2MetricsCardsProps> = ({
  sector,
  sectorName,
  summary,
  verdict,
}) => {
  return (
    <>
      {/* 机器裁定与风险警示横幅 */}
      {verdict && (
        <Alert
          type={verdict.worthyForFrontend ? 'info' : (sector === 'retail' ? 'error' : 'warning')}
          showIcon
          message={`${sectorName || ''} · 预注册机器判定结论`}
          description={verdict.recommendation}
          style={{ borderColor: verdict.worthyForFrontend ? '#1890ff' : undefined }}
        />
      )}

      {/* 组合核心指标卡 */}
      {summary && (
        <Row gutter={12}>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={{ background: '#141414', borderColor: '#303030' }}>
              <Statistic
                title={<span style={{ fontSize: 12 }}>3万本金净盈亏</span>}
                value={summary.netPnlYuan}
                precision={2}
                valueStyle={{ color: summary.netPnlYuan >= 0 ? '#ff4d4f' : '#52c41a', fontSize: 18 }}
                prefix={summary.netPnlYuan >= 0 ? <ArrowUpOutlined /> : <ArrowDownOutlined />}
                suffix="元"
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={{ background: '#141414', borderColor: '#303030' }}>
              <Statistic
                title={<span style={{ fontSize: 12 }}>胜率 (平仓笔数)</span>}
                value={summary.winRatePct}
                suffix={`% (${summary.trades}笔)`}
                valueStyle={{ fontSize: 18, color: '#fff' }}
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={{ background: '#141414', borderColor: '#303030' }}>
              <Statistic
                title={<span style={{ fontSize: 12 }}>盈亏比 (PF)</span>}
                value={summary.profitFactor}
                valueStyle={{ color: summary.profitFactor >= 1.2 ? '#faad14' : '#fff', fontSize: 18 }}
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={{ background: '#141414', borderColor: '#303030' }}>
              <Statistic
                title={<span style={{ fontSize: 12 }}>最大回撤</span>}
                value={summary.maxDrawdownPct}
                suffix="%"
                valueStyle={{ color: '#52c41a', fontSize: 18 }}
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={{ background: '#141414', borderColor: '#303030' }}>
              <Statistic
                title={<span style={{ fontSize: 12 }}>样本外 Holdout 盈亏</span>}
                value={summary.holdoutPnlYuan}
                precision={2}
                valueStyle={{ color: summary.holdoutPnlYuan >= 0 ? '#ff4d4f' : '#faad14', fontSize: 18 }}
                suffix="元"
              />
            </Card>
          </Col>
          <Col xs={12} sm={8} md={4}>
            <Card size="small" style={{ background: '#141414', borderColor: '#303030' }}>
              <div style={{ fontSize: 12, color: '#888', marginBottom: 4 }}>Top1剔除重放</div>
              <div style={{ fontSize: 14, fontWeight: 600 }}>
                <Tag color={summary.robustnessPassed ? 'green' : 'red'}>
                  {summary.robustnessPassed ? 'PASS (稳健)' : 'FAIL (脆弱)'}
                </Tag>
              </div>
              <div style={{ fontSize: 11, color: '#aaa', marginTop: 2 }}>
                重放净利:{summary.top1ExcludedPnl}元
              </div>
            </Card>
          </Col>
        </Row>
      )}
    </>
  );
};
