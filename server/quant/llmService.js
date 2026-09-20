/**
 * 轻量量化 + AI 分析闭环 v2.2 - LLM 后端代理服务与降级规则
 * 依据 16_上层_LLM接入_Prompt与降级规则.md
 * 严禁前端直连 API Key；大模型只解释 Context 事实；超时/失败时平滑降级
 */

const { getSnapshotById } = require('./db');

const PROMPT_VERSION = 'v2.2';

/**
 * 构造结构化 System Prompt
 */
function buildSystemPrompt() {
  return `你是一个严谨的A股量化分析助手。
规则：
1. 提供的 Context 快照中的量化数值是唯一真实事实来源。
2. 严禁捏造或重新计算未给出的价格或指标数值。
3. 严格区分「量化客观事实」、「逻辑推断」与「不确定性风险」。
4. 即使缺少新闻或产业链，也只基于已有指标给出客观严谨的解释。
5. 必须输出中文，保持客观克制，禁止投资建议声明。`;
}

/**
 * 构造用户 Prompt 内容
 */
function buildUserPrompt(snapshot, questionText) {
  const m = snapshot.metrics || {};
  return `请根据以下已冻结的量化快照进行深度归纳解释：
标的: ${snapshot.stockCode || snapshot.targetId} (时点: ${snapshot.tradeDate}, 时段: ${snapshot.session})
生命周期阶段: ${snapshot.stage || '未定型'}
判定理由依据: ${(snapshot.signals || []).join('； ')}
核心指标:
- 5日累计收益: ${m.return5d != null ? m.return5d + '%' : '未知'}
- 5日超额收益(RS): ${m.rs5d != null ? m.rs5d + 'pp' : '未知'}
- 收盘全天量比: ${m.volumeRatio5dClose != null ? m.volumeRatio5dClose + '倍' : '未知'}
- 盘中实时量比: ${m.volumeRatioIntraday != null ? m.volumeRatioIntraday + '倍 (' + m.volumeRatioSource + ')' : '未知'}
- 板块宽度(上涨家数比): ${m.upRatio != null ? m.upRatio + '%' : '未知'}
- 领涨身位评分: ${m.leaderScore != null ? m.leaderScore + '分' : '未知'}
- 中军身位评分: ${m.centerScore != null ? m.centerScore + '分' : '未知'}
- 共振状态: ${m.resonanceState || '未知'}

${questionText ? `针对问题：${questionText}` : '请给出一段精炼的量化总结与核心量价风险提示。'}`;
}

const STAGE_LABELS = {
  starting: '启动期',
  strengthening: '强化期',
  accelerating: '加速期',
  climax: '高潮期',
  weakening: '分化弱化期',
  retreating: '退潮期',
  range: '震荡整理',
  unknown: '观察态',
};

/**
 * 纯量化确定性规则降级摘要生成器 (用于大模型不可用或超时时的兜底)
 */
function generateRuleBasedFallback(snapshot, questionText) {
  const m = snapshot.metrics || {};
  const stage = snapshot.stage || 'unknown';
  const stageLabel = STAGE_LABELS[stage] || stage;
  const rs5d = m.rs5d != null ? `${m.rs5d > 0 ? '+' : ''}${m.rs5d}pp` : '未知';
  const vr = m.volumeRatioIntraday ?? m.volumeRatio5dClose ?? '常规';

  const summary = `当前标的处于「${stageLabel}」，近5日相对基准超额收益为 ${rs5d}，量能强度维持在 ${vr} 倍。整体量价指标呈现${m.rs5d != null && m.rs5d > 0 ? '相对抗跌走强' : '分化调整'}特征。`;

  return {
    status: 'fallback',
    promptVersion: PROMPT_VERSION,
    summary,
    evidence: snapshot.signals || [],
    risks: [
      m.volumeRatioIntraday != null && m.volumeRatioIntraday > 1.5 ? '量能急剧放大，需防范高位筹码松动风险' : '注意大盘整体贝塔波动影响',
    ],
    answer: questionText ? `基于当前「${stage}」特征：${summary}` : summary,
    warning: 'LLM_FALLBACK_APPLIED: 当前解释由量化确定性规则模板生成',
  };
}

/**
 * 解释接口核心逻辑
 */
async function explainSnapshot({ snapshotId, questionText, stream = false, res = null }) {
  const snapshot = getSnapshotById(snapshotId);
  if (!snapshot) {
    throw new Error('SNAPSHOT_NOT_FOUND');
  }

  const apiKey = process.env.DEEPSEEK_API_KEY;

  // 1. 若无外部 LLM API Key，直接执行规则降级兜底
  if (!apiKey) {
    const fallback = generateRuleBasedFallback(snapshot, questionText);
    if (stream && res) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.write(`data: ${JSON.stringify(fallback)}\n\n`);
      res.end();
      return;
    }
    return fallback;
  }

  // 2. 具备 API Key 时调用 DeepSeek
  const systemPrompt = buildSystemPrompt();
  const userPrompt = buildUserPrompt(snapshot, questionText);

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000); // 20秒超时

    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        stream,
        max_tokens: 1200,
        temperature: 0.3,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(`LLM_PROVIDER_ERROR: ${response.statusText}`);
    }

    if (stream && res) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(decoder.decode(value, { stream: true }));
      }
      res.end();
      return;
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '';
    return {
      status: 'ok',
      promptVersion: PROMPT_VERSION,
      summary: content,
      evidence: snapshot.signals || [],
      risks: [],
      answer: content,
    };
  } catch (err) {
    // 发生超时或错误时优雅降级
    const fallback = generateRuleBasedFallback(snapshot, questionText);
    fallback.warning = `LLM_FALLBACK_APPLIED: ${err.message}`;
    return fallback;
  }
}

module.exports = {
  explainSnapshot,
  generateRuleBasedFallback,
};
