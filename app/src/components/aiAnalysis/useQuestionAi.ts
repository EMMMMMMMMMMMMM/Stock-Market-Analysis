import { useEffect, useRef, useState } from 'react';
import { llmChat } from '../../api/llm';
import { resolveSessionVolumeRatio, STAGE_LABELS, type AnalysisSnapshot, type QuantQuestion } from '../../core/quant';

/** 每次回答绑定快照与请求身份，切换、卸载立即取消。 */
export function useQuestionAi(snapshot: AnalysisSnapshot) {
  const scope = `${snapshot.snapshotId}_${snapshot.contextId}`;
  const current = useRef(scope);
  current.current = scope;
  const requests = useRef(new Map<string, AbortController>());
  const [aiAnswers, setAiAnswers] = useState<Record<string, string>>({});
  const [aiLoading, setAiLoading] = useState<Record<string, boolean>>({});
  const [aiErrors, setAiErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    const pending = requests.current;
    return () => {
      pending.forEach((ctrl, key) => {
        ctrl.abort();
        setAiLoading(prev => (prev[key] ? { ...prev, [key]: false } : prev));
      });
      pending.clear();
    };
  }, [scope]);
  const handleRequestAi = async (q: QuantQuestion) => {
    const aiKey = `${scope}_${q.questionId}`;
    const previous = requests.current.get(aiKey);
    if (previous) {
      previous.abort();
    }
    const ctrl = new AbortController();
    requests.current.set(aiKey, ctrl);
    const valid = () => current.current === scope && requests.current.get(aiKey) === ctrl && !ctrl.signal.aborted;
    setAiAnswers(prev => ({ ...prev, [aiKey]: '' }));
    setAiErrors(prev => ({ ...prev, [aiKey]: '' }));
    setAiLoading(prev => ({ ...prev, [aiKey]: true }));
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

      const answer = await llmChat([
        { role: 'system', content: '你是客观严谨的 A 股量化分析师，语言干练精准。' },
        { role: 'user', content: prompt },
      ], { timeoutMs: 120000, signal: ctrl.signal, onDelta: content => {
        if (valid()) setAiAnswers(prev => ({ ...prev, [aiKey]: content }));
      } });
      if (valid()) setAiAnswers(prev => ({ ...prev, [aiKey]: answer }));
    } catch (error) {
      if (valid()) setAiErrors(prev => ({ ...prev, [aiKey]: `回答未完成：${error instanceof Error ? error.message : 'AI暂不可用'}；可重试` }));
    } finally {
      if (requests.current.get(aiKey) === ctrl) {
        requests.current.delete(aiKey);
        setAiLoading(prev => ({ ...prev, [aiKey]: false }));
      }
    }
  };
  return { aiAnswers, aiLoading, aiErrors, handleRequestAi };
}
