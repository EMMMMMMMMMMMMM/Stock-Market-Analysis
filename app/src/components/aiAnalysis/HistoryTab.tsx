/**
 * 轻量量化 + AI 分析闭环 v2.2 - 历史验证与相似样本 Tab (HistoryTab)
 * 依据 20_中层、22_中层、23_中层：展示当前后验结果与历史相似形态分桶统计
 */

import React, { useEffect, useState } from 'react';
import { Card, Typography, Alert, Row, Col, Statistic, Spin } from 'antd';
import { HistoryOutlined, LineChartOutlined } from '@ant-design/icons';
import {
  fetchOutcomeApi,
  fetchSimilarStatsApi,
} from '../../api/quant';
import {
  extractSignalLabel,
  type AnalysisSnapshot,
  type ForwardOutcome,
  type SimilarStatsResult,
} from '../../core/quant';

const { Text } = Typography;

interface HistoryTabProps {
  snapshot: AnalysisSnapshot;
}

export const HistoryTab: React.FC<HistoryTabProps> = ({ snapshot }) => {
  const [loading, setLoading] = useState<boolean>(true);
  const [outcome, setOutcome] = useState<ForwardOutcome | null>(null);
  const [similarStats, setSimilarStats] = useState<SimilarStatsResult | null>(null);

  useEffect(() => {
    let isMounted = true;
    setLoading(true);

    const loadData = async () => {
      // 1. 获取当前快照的后验 Outcome
      const oc = await fetchOutcomeApi(snapshot.snapshotId);
      if (isMounted) setOutcome(oc);

      // 2. 提取分桶条件并查询历史相似样本
      const label = extractSignalLabel(snapshot);
      const query = {
        trigger: snapshot.trigger,
        stage: snapshot.stage,
        rs5dBucket: label.metricBuckets.rs5dBucket,
        volumeBucket: label.metricBuckets.volumeBucket,
        upRatioBucket: label.metricBuckets.upRatioBucket,
        rankBucket: label.metricBuckets.rankBucket,
        asOfDate: snapshot.tradeDate,
        mode: 'live',
      };
      const stats = await fetchSimilarStatsApi(query);
      if (isMounted) setSimilarStats(stats);
      if (isMounted) setLoading(false);
    };

    loadData();
    return () => {
      isMounted = false;
    };
  }, [snapshot.snapshotId]);

  if (loading) {
    return (
      <div style={{ padding: '40px 0', textAlign: 'center' }}>
        <Spin />
        <div style={{ marginTop: 8 }}>正在回溯历史相似特征样本...</div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 1. 当前快照后验结果卡片 */}
      <Card
        title={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>
              <HistoryOutlined style={{ marginRight: 6, color: '#63b3ed' }} />
              当前快照后验表现 (Outcome)
            </span>
            <span className={`tag tag-sm ${outcome && outcome.status === 'complete' ? 'tag-pass' : 'tag-accent'}`}>
              {outcome ? outcome.status.toUpperCase() : 'PENDING'}
            </span>
          </div>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        {outcome && outcome.status !== 'pending' ? (
          <div>
            <Row gutter={16}>
              <Col span={6}>
                <Statistic
                  title={<span style={{ color: '#a0aec0', fontSize: 11 }}>T+1 收益</span>}
                  value={outcome.return1d ?? '--'}
                  suffix="%"
                  valueStyle={{ color: (outcome.return1d ?? 0) >= 0 ? '#f56565' : '#48bb78', fontSize: 16 }}
                />
              </Col>
              <Col span={6}>
                <Statistic
                  title={<span style={{ color: '#a0aec0', fontSize: 11 }}>T+3 收益</span>}
                  value={outcome.return3d ?? '--'}
                  suffix="%"
                  valueStyle={{ color: (outcome.return3d ?? 0) >= 0 ? '#f56565' : '#48bb78', fontSize: 16 }}
                />
              </Col>
              <Col span={6}>
                <Statistic
                  title={<span style={{ color: '#a0aec0', fontSize: 11 }}>T+5 收益</span>}
                  value={outcome.return5d ?? '--'}
                  suffix="%"
                  valueStyle={{ color: (outcome.return5d ?? 0) >= 0 ? '#f56565' : '#48bb78', fontSize: 16 }}
                />
              </Col>
              <Col span={6}>
                <Statistic
                  title={<span style={{ color: '#a0aec0', fontSize: 11 }}>5日最大浮盈 (MFE)</span>}
                  value={outcome.mfe5d ?? '--'}
                  suffix="%"
                  valueStyle={{ color: '#63b3ed', fontSize: 16 }}
                />
              </Col>
            </Row>
            <div style={{ marginTop: 12 }}>
              <Text style={{ color: '#718096', fontSize: 11 }}>
                已完成有效交易日：{outcome.completedHorizon} / {outcome.targetHorizon} 天
              </Text>
            </div>
          </div>
        ) : (
          <Alert
            title="快照后验数据排队收盘计算中"
            description="交易日 15:05 收盘后，引擎将自动根据后续日K线结算 T+1/3/5/10/20 收益与最大浮盈浮亏。"
            type="info"
            showIcon
            style={{ background: '#141824', borderColor: '#2d3748', color: '#cbd5e0' }}
          />
        )}
      </Card>

      {/* 2. 历史相似形态分桶与胜率统计 */}
      <Card
        title={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>
              <LineChartOutlined style={{ marginRight: 6, color: '#9f7aea' }} />
              历史相似样本后验胜率
            </span>
            {similarStats && (
              <span className="tag tag-sm tag-accent">匹配层级：{similarStats.matchLevel}</span>
            )}
          </div>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        {similarStats && similarStats.sampleStatus !== 'insufficient' ? (
          <div>
            <div style={{ marginBottom: 12 }}>
              <Text style={{ color: '#a0aec0', fontSize: 12 }}>
                {similarStats.matchLevelDesc}（有效样本：{similarStats.sampleSize} 个）
              </Text>
            </div>

            <Row gutter={16}>
              <Col span={8}>
                <Statistic
                  title={<span style={{ color: '#a0aec0', fontSize: 11 }}>历史样本正收益占比(T+5)</span>}
                  value={similarStats.positiveRatio5d ?? '--'}
                  suffix="%"
                  valueStyle={{ color: '#ecc94b', fontSize: 20, fontWeight: 700 }}
                />
              </Col>
              <Col span={8}>
                <Statistic
                  title={<span style={{ color: '#a0aec0', fontSize: 11 }}>T+5 均值收益</span>}
                  value={similarStats.avgReturn5d ?? '--'}
                  suffix="%"
                  valueStyle={{ color: (similarStats.avgReturn5d ?? 0) >= 0 ? '#f56565' : '#48bb78', fontSize: 16 }}
                />
              </Col>
              <Col span={8}>
                <Statistic
                  title={<span style={{ color: '#a0aec0', fontSize: 11 }}>T+5 中位数收益</span>}
                  value={similarStats.medianReturn5d ?? '--'}
                  suffix="%"
                  valueStyle={{ color: (similarStats.medianReturn5d ?? 0) >= 0 ? '#f56565' : '#48bb78', fontSize: 16 }}
                />
              </Col>
            </Row>

            <div style={{ marginTop: 16, padding: 10, background: '#141824', borderRadius: 6 }}>
              <Text style={{ color: '#718096', fontSize: 11 }}>
                * 说明：用词严格遵循「历史样本正收益占比」，仅供回溯参考，不构成未来上涨概率预测。
              </Text>
            </div>
          </div>
        ) : (
          <Alert
            title="相似历史样本较少（< 10 笔）"
            description="依据量化防过拟合规范，样本规模不足 10 笔时启动保护机制，禁止展示虚假胜率统计。"
            type="warning"
            showIcon
            style={{ background: '#141824', borderColor: '#2d3748', color: '#cbd5e0' }}
          />
        )}
      </Card>
    </div>
  );
};
