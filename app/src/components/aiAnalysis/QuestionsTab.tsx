/**
 * 轻量量化 + AI 分析闭环 v2.2 - 引导式问题 Tab (QuestionsTab)
 * 依据 14_上层 §3 与 17_上层：展示多维诊断问题卡片
 */

import React from 'react';
import { Card, Tag, Typography } from 'antd';
import { QuestionCircleOutlined } from '@ant-design/icons';
import {
  generateQuantQuestions,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
  type QuantResonanceResult,
} from '../../core/quant';

const { Text } = Typography;

interface QuestionsTabProps {
  snapshot: AnalysisSnapshot;
}

export const QuestionsTab: React.FC<QuestionsTabProps> = ({ snapshot }) => {
  const m = (snapshot.metrics || {}) as unknown as QuantMetrics;
  const stageRes: QuantStageResult = {
    stage: snapshot.stage || 'unknown',
    stageLabel: snapshot.stage || '当前阶段',
    reasons: [],
    session: snapshot.session,
    volumeRatioSource: (snapshot.metrics?.volumeRatioSource as any) || 'close',
  };
  const resonanceRes: QuantResonanceResult | undefined = snapshot.metrics?.resonanceState
    ? {
        state: snapshot.metrics.resonanceState as any,
        stateLabel: String(snapshot.metrics.resonanceState),
        diffRs5d: null,
        reasons: [],
      }
    : undefined;

  const questions = generateQuantQuestions(stageRes, m, resonanceRes);

  const categoryColor: Record<string, string> = {
    strength: 'blue',
    risk: 'orange',
    sector: 'cyan',
    history: 'purple',
    news: 'green',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ padding: '4px 8px' }}>
        <Text style={{ color: '#a0aec0', fontSize: 12 }}>
          💡 依据当前快照量化特征自动生成的诊断性问题集：
        </Text>
      </div>

      {questions.map((q) => (
        <Card
          key={q.questionId}
          hoverable
          style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <QuestionCircleOutlined style={{ color: '#63b3ed', marginTop: 4, fontSize: 16 }} />
            <div style={{ flex: 1 }}>
              <Text style={{ color: '#f7fafc', fontSize: 14, lineHeight: 1.6 }}>{q.question}</Text>
              <div style={{ marginTop: 8 }}>
                <Tag color={categoryColor[q.category] || 'default'} style={{ fontSize: 11 }}>
                  {q.category.toUpperCase()}
                </Tag>
                <Text style={{ color: '#718096', fontSize: 11, marginLeft: 8 }}>
                  依赖字段：{q.requires.join(', ')}
                </Text>
              </div>
            </div>
          </div>
        </Card>
      ))}
    </div>
  );
};
