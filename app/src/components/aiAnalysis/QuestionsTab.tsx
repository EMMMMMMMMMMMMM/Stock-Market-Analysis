/**
 * 轻量量化 + AI 分析闭环 v2.2 - 引导式问题与诊断提问 Tab (QuestionsTab)
 * 依据 14_上层 §3 与 17_上层：支持即时量化诊断、规则引擎确定性解答、AI深度研判与自定义提问
 */

import React, { useState } from 'react';
import { Card, Tag, Typography, Button, Input, Space, Alert, Spin } from 'antd';
import {
  QuestionCircleOutlined,
  CheckCircleOutlined,
  SendOutlined,
  ThunderboltOutlined,
  RobotOutlined,
  DownOutlined,
  UpOutlined,
} from '@ant-design/icons';
import {
  generateQuantQuestions,
  resolveSessionVolumeRatio,
  STAGE_LABELS,
  RESONANCE_LABELS,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
  type QuantResonanceResult,
  type QuantQuestion,
} from '../../core/quant';
import { llmChat } from '../../api/llm';

const { Text, Paragraph } = Typography;

interface QuestionsTabProps {
  snapshot: AnalysisSnapshot;
}

interface QAItem extends QuantQuestion {
  custom?: boolean;
}

/**
 * 基于量化规则引擎生成确定性诊断结论（无 LLM 时保障 100% 可用）
 */
function buildRuleDiagnosis(q: QAItem, snapshot: AnalysisSnapshot): string {
  const m = snapshot.metrics || {};
  const stage = snapshot.stage || 'unknown';
  const stageName = (STAGE_LABELS as Record<string, string>)[stage] || '未定型';
  const rs5d = typeof m.rs5d === 'number' && Number.isFinite(m.rs5d) ? m.rs5d : null;
  const vr = resolveSessionVolumeRatio(m, snapshot.session);
  const leaderScore = typeof m.leaderScore === 'number' && !Number.isNaN(m.leaderScore) ? m.leaderScore : null;
  const centerScore = typeof m.centerScore === 'number' && !Number.isNaN(m.centerScore) ? m.centerScore : null;
  const roleType = (m.roleType as string) || 'unknown';
  const resonance = (m.resonanceState as string) || 'not_computable';

  if (q.questionId === 'q_strength_reason' || q.category === 'strength') {
    const rsText =
      rs5d !== null
        ? rs5d > 0
          ? `近5日跑赢基准 +${rs5d.toFixed(1)}pp，展现较强超额进攻力`
          : rs5d < 0
          ? `近5日跑输基准 ${Math.abs(rs5d).toFixed(1)}pp，动能偏向防御或弱势蓄势`
          : `近5日表现与基准持平`
        : '基准数据暂不可用（暂无相对超额对比）';

    let stageDesc = '';
    if (stage === 'accelerating') {
      stageDesc = '处于加速主升阶段，趋势连贯性强';
    } else if (stage === 'strengthening') {
      stageDesc = '处于形态强化期，多头均线发散，资金承接良性';
    } else if (stage === 'starting') {
      stageDesc = '处于底部启动期，新多资金初度建仓';
    } else if (stage === 'climax') {
      stageDesc = '处于量能高潮期，需谨防短期博弈过热与脉冲回落';
    } else if (stage === 'weakening') {
      stageDesc = '处于分化弱化期，多头动能减退，需注意分歧风险';
    } else if (stage === 'retreating') {
      stageDesc = '处于退潮期，趋势防守为主，严防破位下行';
    } else if (stage === 'range') {
      stageDesc = '处于震荡整理阶段，等待方向明确选择';
    } else {
      stageDesc = '处于形态未定型阶段，方向尚不明朗，建议保持观察';
    }

    let vrDesc = '';
    if (vr === null) {
      vrDesc = '量比数据暂不可用（数据不足，无法判断量价健康度，盘中待分钟数据就绪或收盘待完整日线到达）。';
    } else if (vr >= 1.5) {
      vrDesc = '成交量呈现放大承接特征，驱动逻辑偏向资金主动进攻。';
    } else if (vr <= 0.6) {
      vrDesc = '成交量处于收缩状态，驱动偏向缩量整理或观望。';
    } else {
      if (stage === 'unknown') {
        vrDesc = '量能处于常态波动，但因形态未定型，建议保持观察防范盲目研判。';
      } else {
        vrDesc = '量能平稳处于常态波动区间，驱动偏向温和趋势跟随。';
      }
    }

    return `【量化诊断结论】：当前标的${stageDesc}。${rsText}。量价配合上，${vrDesc}`;
  }

  if (q.questionId === 'q_resonance_relation' || q.category === 'sector') {
    let roleText = '缺少全量横截面历史稳定性数据，身位评分显示不可计算';
    if (typeof leaderScore === 'number' && typeof centerScore === 'number') {
      roleText =
        leaderScore >= 70
          ? `领涨龙头评分达 ${leaderScore}分，处于板块领跑先锋梯队`
          : centerScore >= 70
          ? `中军评分达 ${centerScore}分，属于大容量中军核心`
          : `领涨评分 ${leaderScore}分 / 中军评分 ${centerScore}分，处于板块常规梯队（${roleType}）`;
    } else if (typeof centerScore === 'number') {
      roleText = `中军评分达 ${centerScore}分（领涨龙头评分待跨日时序补齐）`;
    } else if (Array.isArray(m.roleScoreMissingFields) && m.roleScoreMissingFields.length > 0) {
      roleText = `身位评分暂不可用（缺少数据项：${(m.roleScoreMissingFields as string[]).join('、')}）`;
    }

    if (resonance === 'not_computable' || !snapshot.sectorCode) {
      return `【联动与身位诊断】：当前标的缺少确定所属板块的成分或基准联动数据，共振状态处于【数据不足不可判断】。身位结构方面：${roleText}。量化交易建议：直接依托标的自身日K形态、成交量比及 ATR 止损纪律执行独立研判与风控。`;
    }

    if (stage === 'unknown') {
      return `【联动与身位诊断】：当前标的处于形态未定型阶段，方向尚不明朗，与板块联动性仍需保持观察，不可盲目推定走势持续性。身位结构方面：${roleText}。量化交易建议：直接依托标的自身日K形态、成交量比及 ATR 止损纪律执行独立研判与风控。`;
    }

    if (vr === null) {
      const resText = resonance === 'synchronous' ? '同步波动（量能待确认）' : ((RESONANCE_LABELS as Record<string, string>)[resonance] || RESONANCE_LABELS.not_computable);
      return `【联动与身位诊断】：当前量比数据不足（无法判断量能配合度），与板块共振处于【${resText}】观察阶段。身位结构方面：${roleText}。量化交易建议：量能未获确认前不宜盲目推定走势持续性，建议依托标的自身日K及 ATR 止损纪律执行独立风控。`;
    }

    const resText = (RESONANCE_LABELS as Record<string, string>)[resonance] || RESONANCE_LABELS.not_computable;
    return `【联动与身位诊断】：当前共振状态为【${resText}】。身位结构方面：${roleText}。若板块整体成交能持续放量，该股联动持续性更具保障。`;
  }

  if (q.questionId === 'q_volume_health' || q.category === 'risk') {
    if (vr === null) {
      return '【量价健康度诊断】：数据不足，无法判断量价健康度（量比数据暂不可用，盘中待分钟数据完整或收盘待完整日线到达）。从持仓风控角度，建议结合标的自身 ATR 追踪止损位执行独立风控，防范盘中急跌分歧。';
    }
    const vrVal = `${vr.toFixed(2)}倍`;
    let riskDesc = '';
    if (vr >= 2.5) {
      riskDesc = '全天量比超过2.5倍出现脉冲放量，若后续价格滞涨需警惕高位分歧与获利盘兑现。';
    } else if (vr < 0.7) {
      riskDesc = '成交量处于缩量状态，短期进攻爆发力有限，偏向缩量整理或观望。';
    } else {
      if (stage === 'unknown') {
        riskDesc = '量能处于常态区间，但因标的形态未定型，建议保持观察防范误判，不可盲目推定量价健康。';
      } else {
        riskDesc = '量能处于常态波动区间，未见极端脉冲异动。';
      }
    }
    return `【量价健康度诊断】：当前综合量比为 ${vrVal}。${riskDesc}从持仓风控角度，建议结合 ATR 追踪止损位保护利润，防范盘中急跌分歧。`;
  }

  if (q.questionId === 'q_history_expectation' || q.category === 'history') {
    return `【历史后验预期】：在「${stageName} + 量能区间」形态下，T+3 至 T+5 周期的前向表现严格以右侧【历史后验】Tab 的真实分桶落盘统计为准（遵循证伪规范，严禁无样本预设主观胜率）。实盘纪律建议：重点观察 T+3 至 T+5 窗口内价格能否稳在启动均线支撑上方；若跌破关键支撑或 ATR 跟踪止损线，必须无条件执行保本或止损协议，防范盲目依赖主观胜率带来的下行风险。`;
  }

  // 自定义提问兜底诊断
  const leaderDesc = typeof leaderScore === 'number' ? `${leaderScore}分` : '暂无数据';
  const centerDesc = typeof centerScore === 'number' ? `${centerScore}分` : '暂无数据';
  const rsDesc = rs5d !== null ? `${rs5d > 0 ? '+' : ''}${rs5d.toFixed(1)}pp` : '暂无数据';
  const vrDesc = vr !== null ? `${vr.toFixed(2)}x` : '暂无数据';

  let healthDesc = '';
  if (vr === null) {
    healthDesc = '数据不足，无法判断量价健康度（量比数据暂不可用）';
  } else if (stage === 'unknown') {
    healthDesc = `量比为 ${vr.toFixed(2)}x，但标的处于未定型阶段，方向尚不明朗，建议保持观察，不可盲目推定量价健康`;
  } else if (vr >= 1.5) {
    healthDesc = '量能有所放大承接，建议密切跟踪趋势延续性';
  } else if (vr <= 0.6) {
    healthDesc = '量能处于收缩状态，偏向缩量整理或观望';
  } else {
    healthDesc = '量能处于常态波动区间，驱动偏向温和跟随';
  }

  return `【综合量化诊断分析】：针对「${q.question}」，当前标的处于【${stageName}】生命周期，5日相对基准超额为 ${rsDesc}，量比 ${vrDesc}。领涨身位评分：${leaderDesc} / 中军评分：${centerDesc}。${healthDesc}，建议严格执行止损纪律，防范追高下行风险。`;
}

export const QuestionsTab: React.FC<QuestionsTabProps> = ({ snapshot }) => {
  const m = (snapshot.metrics || {}) as unknown as QuantMetrics;

  // 自动问题直接与 snapshot 同步构建，保证标题与展开内容数值 100% 同一快照
  const autoQuestions = React.useMemo(() => {
    const stageKey = snapshot.stage || 'unknown';
    const isUnknownStage = stageKey === 'unknown';
    const vr = resolveSessionVolumeRatio(m, snapshot.session);
    const isVrMissing = vr === null;
    const stageRes: QuantStageResult = {
      stage: stageKey,
      stageLabel: (STAGE_LABELS as Record<string, string>)[stageKey] || '未定型',
      reasons: [],
      session: snapshot.session,
      volumeRatioSource: (snapshot.metrics?.volumeRatioSource as any) || 'close',
    };
    const resState = (snapshot.metrics?.resonanceState as any) || 'not_computable';
    const rawResLabel = (RESONANCE_LABELS as Record<string, string>)[resState] || RESONANCE_LABELS.not_computable;
    // 当标的处于未定型阶段 (unknown) 或量比缺失时，严禁出现“健康同步共振”等健康型结论，压制为未定型观察或量能待确认描述
    const safeResLabel = (isUnknownStage || isVrMissing) && resState === 'synchronous'
      ? (isUnknownStage ? '同步波动（未定型观察）' : '同步波动（量能待确认）')
      : rawResLabel;

    const resonanceRes: QuantResonanceResult = {
      state: resState,
      stateLabel: safeResLabel,
      diffRs5d: null,
      reasons: [],
    };

    return generateQuantQuestions(stageRes, m, resonanceRes);
  }, [snapshot]);

  // 用户自定义提问独立保存
  const [customQuestions, setCustomQuestions] = useState<QAItem[]>([]);
  const questions = React.useMemo(() => [...customQuestions, ...autoQuestions], [customQuestions, autoQuestions]);

  // 默认展开首个问题
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({
    [autoQuestions[0]?.questionId || '']: true,
  });
  const [aiAnswers, setAiAnswers] = useState<Record<string, string>>({});
  const [aiLoading, setAiLoading] = useState<Record<string, boolean>>({});
  const [aiErrors, setAiErrors] = useState<Record<string, string>>({});
  const [customText, setCustomText] = useState<string>('');

  const getAiKey = (qId: string) => `${snapshot.snapshotId}_${snapshot.contextId}_${qId}`;

  const categoryColor: Record<string, string> = {
    strength: 'blue',
    risk: 'orange',
    sector: 'cyan',
    history: 'purple',
    news: 'green',
    custom: 'gold',
  };

  const categoryLabels: Record<string, string> = {
    strength: '走势强度',
    risk: '风险排查',
    sector: '板块共振',
    history: '历史后验',
    news: '资讯分析',
    custom: '自定义',
    volume: '量能结构',
    role: '身位特征',
    stage: '阶段判定',
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  // 调用 AI 深度研判（若大模型不可用则降级提示）
  const handleRequestAi = async (q: QAItem) => {
    const aiKey = getAiKey(q.questionId);
    setAiLoading((prev) => ({ ...prev, [aiKey]: true }));
    setAiErrors((prev) => ({ ...prev, [aiKey]: '' }));

    try {
      const stageName = (STAGE_LABELS as Record<string, string>)[snapshot.stage || 'unknown'] || '未定型';
      const volumeRatio = resolveSessionVolumeRatio(snapshot.metrics, snapshot.session);
      const sessionName = snapshot.session === 'intraday' ? '盘中' : snapshot.session === 'close' ? '收盘' : '盘前';
      const prompt = `你是严谨的 A 股量化与技术面分析专家。
个股代码：${snapshot.stockCode || snapshot.sectorCode || '未知'}，基准日期：${snapshot.tradeDate}。
诊断时段：${sessionName}（${snapshot.session}）。
量化生命周期：${stageName}，5日超额RS：${snapshot.metrics?.rs5d !== null && snapshot.metrics?.rs5d !== undefined ? `${snapshot.metrics.rs5d}pp` : '暂无数据'}，量比：${volumeRatio ?? '数据不足，无法判断量价健康度'}。
领涨身位评分：${snapshot.metrics?.leaderScore ?? '暂无数据'}，中军核心评分：${snapshot.metrics?.centerScore ?? '暂无数据'}。
用户诊断问题：${q.question}
请基于上述量化特征，给出 120~200 字专业、客观、逻辑严密的诊断解答，包括动能解读、潜在风险与操作建议，不加免责套话。若量比或阶段数据缺失，请客观说明数据不足，严禁臆测健康度或虚构中性结论。`;

      const res = await llmChat([
        { role: 'system', content: '你是客观严谨的 A 股量化分析师，语言干练精准。' },
        { role: 'user', content: prompt },
      ], { temperature: 0.3, timeoutMs: 15_000 });

      setAiAnswers((prev) => ({ ...prev, [aiKey]: res }));
    } catch (err: any) {
      const msg = err.message || '大模型服务暂不可用';
      setAiErrors((prev) => ({
        ...prev,
        [aiKey]: msg.includes('未配置')
          ? '未配置大模型 API Key（已为您呈现基于确定性量化规则引擎的诊断结论，无需大模型亦可正常使用）'
          : `AI 研判响应异常：${msg}`,
      }));
    } finally {
      setAiLoading((prev) => ({ ...prev, [aiKey]: false }));
    }
  };

  // 提交自定义提问
  const handleAddCustomQuestion = () => {
    const text = customText.trim();
    if (!text) return;

    const newId = `q_custom_${Date.now()}`;
    const newQ: QAItem = {
      questionId: newId,
      question: text,
      category: 'custom' as any,
      requires: ['custom'],
      custom: true,
    };

    setCustomQuestions((prev) => [newQ, ...prev]);
    setExpandedIds((prev) => ({ ...prev, [newId]: true }));
    setCustomText('');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* 顶部自定义提问交互栏 */}
      <Card
        size="small"
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#e2e8f0', fontSize: 13 }}>
            <ThunderboltOutlined style={{ color: '#ecc94b' }} />
            <span>输入量化诊断提问或选择引导式问题</span>
          </div>
        }
      >
        <Space.Compact style={{ width: '100%' }}>
          <Input
            value={customText}
            onChange={(e) => setCustomText(e.target.value)}
            onPressEnter={handleAddCustomQuestion}
            placeholder="针对该股量化特征提问（如：主力资金是在吸筹还是出货？突破空间如何？）"
            style={{ background: '#141824', borderColor: '#4a5568', color: '#f7fafc' }}
          />
          <Button type="primary" icon={<SendOutlined />} onClick={handleAddCustomQuestion} style={{ background: '#2b6cb0', borderColor: '#2b6cb0' }}>
            提问诊断
          </Button>
        </Space.Compact>
      </Card>

      <div style={{ padding: '0 4px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Text style={{ color: '#a0aec0', fontSize: 12 }}>
          💡 点击问题卡片展开/收起深度量化诊断：
        </Text>
        <Tag color="cyan">已就绪 {questions.length} 项多维诊断</Tag>
      </div>

      {questions.map((q) => {
        const isExpanded = !!expandedIds[q.questionId];
        const ruleAnswer = buildRuleDiagnosis(q, snapshot);
        const aiKey = getAiKey(q.questionId);
        const aiAnswer = aiAnswers[aiKey];
        const loading = aiLoading[aiKey];
        const aiErr = aiErrors[aiKey];

        return (
          <Card
            key={q.questionId}
            style={{ background: '#1a1f2c', borderColor: isExpanded ? '#3182ce' : '#2d3748', transition: 'all 0.2s' }}
            styles={{ body: { padding: '14px 16px' } }}
          >
            {/* 问题卡片标题栏：原生按钮元素，原生标准支持 Tab 聚焦与 Enter/Space 键盘点击展开收起 */}
            <button
              type="button"
              className="ai-question-card-btn"
              aria-expanded={isExpanded}
              onClick={() => toggleExpand(q.questionId)}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 10,
                cursor: 'pointer',
                background: 'transparent',
                border: 'none',
                padding: 0,
                textAlign: 'left',
                font: 'inherit',
                color: 'inherit',
                borderRadius: 4,
              }}
            >
              <QuestionCircleOutlined style={{ color: '#63b3ed', marginTop: 4, fontSize: 16 }} />
              <div style={{ flex: 1 }}>
                <Text style={{ color: '#f7fafc', fontSize: 14, fontWeight: 500, lineHeight: 1.5 }}>
                  {q.question}
                </Text>
                <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Tag color={categoryColor[q.category] || 'default'} style={{ fontSize: 11 }}>
                    {categoryLabels[q.category] || q.category}
                  </Tag>
                  <Text style={{ color: '#718096', fontSize: 11 }}>
                    依赖特征：{q.requires.join(', ')}
                  </Text>
                </div>
              </div>
              <span style={{ color: '#a0aec0', padding: '2px 4px', fontSize: 12 }}>
                {isExpanded ? <UpOutlined /> : <DownOutlined />}
              </span>
            </button>

            {/* 展开的诊断解答区域 */}
            {isExpanded && (
              <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid #2d3748' }}>
                {/* 规则引擎即时诊断结论 */}
                <div style={{ background: '#141824', padding: 12, borderRadius: 6, borderLeft: '3px solid #48bb78' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                    <CheckCircleOutlined style={{ color: '#48bb78', fontSize: 13 }} />
                    <span style={{ color: '#48bb78', fontWeight: 600, fontSize: 12 }}>量化规则引擎确定性诊断</span>
                  </div>
                  <Paragraph style={{ color: '#e2e8f0', fontSize: 13, lineHeight: 1.6, margin: 0 }}>
                    {ruleAnswer}
                  </Paragraph>
                </div>

                {/* AI 深度研判结果（若已调用） */}
                {aiAnswer && (
                  <div style={{ marginTop: 10, background: '#172033', padding: 12, borderRadius: 6, borderLeft: '3px solid #9f7aea' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                      <RobotOutlined style={{ color: '#9f7aea', fontSize: 13 }} />
                      <span style={{ color: '#9f7aea', fontWeight: 600, fontSize: 12 }}>大模型 AI 深度语义研判</span>
                    </div>
                    <Paragraph style={{ color: '#e2e8f0', fontSize: 13, lineHeight: 1.6, margin: 0 }}>
                      {aiAnswer}
                    </Paragraph>
                  </div>
                )}

                {/* AI 提示或错误 */}
                {aiErr && (
                  <Alert
                    type="info"
                    showIcon
                    title={aiErr}
                    style={{ marginTop: 10, background: '#141824', borderColor: '#4a5568', color: '#a0aec0', fontSize: 12 }}
                  />
                )}

                {/* 底部操作条 */}
                <div style={{ marginTop: 10, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  {!aiAnswer && (
                    <Button
                      size="small"
                      icon={loading ? <Spin size="small" /> : <RobotOutlined />}
                      disabled={loading}
                      onClick={(e) => { e.stopPropagation(); handleRequestAi(q); }}
                      style={{ background: '#2d3748', borderColor: '#4a5568', color: '#e2e8f0', fontSize: 12 }}
                    >
                      {loading ? 'AI 研判中…' : '获取大模型 AI 深度研判'}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </Card>
        );
      })}
    </div>
  );
};
