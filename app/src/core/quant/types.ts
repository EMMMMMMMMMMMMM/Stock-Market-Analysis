/**
 * 轻量量化 + AI 分析闭环 v2.2 - 核心类型与契约定义
 * 依据 01_共享_ID字段状态码与版本规范.md、10_上层_页面触发协议.md、14_上层_Snapshot.md
 */

// 版本常量
export const QUANT_SCHEMA_VERSION = 'v2.2';
export const QUANT_RULE_VERSION = 'v2.2';
export const QUANT_BUCKET_VERSION = 'v2.2';
export const QUANT_STRATEGY_VERSION = 'v2.2';
export const QUANT_COST_MODEL_VERSION = 'v2.2';

// 规范 Canonical ID
export type ContextId = string;
export type SnapshotId = string;
export type OutcomeId = string;
export type SignalProfileId = string;
export type StrategyId = string;
export type BacktestId = string;

// 交易时段枚举
export type MarketSession = 'preopen' | 'intraday' | 'close' | 'postclose';

// 数据质量结构 (01_共享 §4)
export interface DataQuality {
  score: number; // 0 ~ 100
  status: 'complete' | 'partial' | 'low_confidence' | 'error';
  missingFields: string[];
  warnings: string[];
  sources: string[];
  dataAsOf: string;
}

// 页面触发协议入参 (10_上层 §1)
export interface AIAnalysisRequest {
  trigger:
    | 'sector'
    | 'stock'
    | 'metric'
    | 'kline_point'
    | 'industry_chain_node'
    | 'news'
    | 'candidate_stock';

  sourcePage:
    | 'sector_rank'
    | 'sector_detail'
    | 'stock_detail'
    | 'stock_center'
    | 'workbench';

  targetType:
    | 'sector'
    | 'stock'
    | 'metric'
    | 'chain_node'
    | 'news';

  targetId: string; // 股票代码或板块代码等 Canonical ID

  parentContext?: {
    sectorCode?: string;
    sectorName?: string;
    stockCode?: string;
    chainId?: string;
    chainNodeId?: string;
  };

  focus?: {
    metricKey?: string;
    tradeDate?: string;
    newsId?: string;
  };

  analysisMode: 'realtime' | 'historical_explain' | 'historical_review';
}

// 量化硬指标集 (11_上层)
export interface QuantMetrics {
  // 收益率（百分比口径，如 3.25 表示 +3.25%）
  return1d: number | null;
  return3d: number | null;
  return5d: number | null;
  return10d: number | null;
  return20d: number | null;

  // 相对强弱 RS（超额基准百分点，如 2.5 表示跑赢基准 2.5%）
  rs1d: number | null;
  rs3d: number | null;
  rs5d: number | null;
  rs10d: number | null;
  rs20d: number | null;
  rsPercentile5d?: number | null; // 横截面百分位 0~100

  // 排名（从 1 开始）
  rank?: number | null;
  rankPrev?: number | null;
  rankChange?: number | null; // rankPrev - rank，>0 为提升
  rankPercentile?: number | null; // 0~100，越小越靠前

  // 成交量/成交额强弱（严格区分收盘口径与盘中口径）
  volumeRatio5dClose: number | null; // 全天成交额 / 前5日全天均量
  volumeRatioIntraday: number | null; // 盘中已成交 / (前5日全天均量 * 分钟进度基线)
  volumeRatioSource: 'baseline' | 'linear_fallback' | 'close';

  // 板块内部宽度指标（仅板块适用）
  upRatio?: number | null; // 上涨家数占比 %
  newHigh20dRatio?: number | null; // 创20日新高占比 %
  aboveMa20Ratio?: number | null; // 站上MA20占比 %
  validMemberCount?: number; // 纳入统计的有效成分数

  // 角色身位打分（0~100）
  leaderScore?: number | null;
  centerScore?: number | null;
  roleType?: 'leader' | 'center' | 'follower' | 'independent' | 'unknown';
  roleScoreMissingFields?: string[]; // 身位评分缺失字段说明
  turnoverContributionPct?: number | null; // 板块内成交额占比 %
  sectorResolveStatus?: 'success' | 'source_failed' | 'no_sector' | 'loading';
  sectorConstituentsStatus?: 'success' | 'source_failed' | 'incomplete' | 'empty' | 'loading' | null;
  marketCapPercentile?: number | null;     // 板块内市值分位数 0~100

  // 基准对照元数据
  benchmarkCode?: string | null;
  benchmarkName?: string | null;
  isBenchmarkAligned?: boolean;

  // 个股与板块共振状态
  resonanceState?: QuantResonanceState;
  sectorReturn5d?: number | null;
  sectorRs5d?: number | null;
  sectorSync?: number | null;
  sectorSyncAlignedDays?: number | null;
  dataCutoffDate?: string | null;
  dailyKCompletionStatus?: string | null;
}

// 7大 Stage 生命周期阶段 (11_上层 §6)
export type QuantStage =
  | 'starting'      // 启动期
  | 'strengthening' // 强化期
  | 'accelerating'  // 加速期
  | 'climax'        // 高潮期
  | 'weakening'     // 分化弱化期
  | 'retreating'    // 退潮期
  | 'range'         // 震荡整理
  | 'unknown';      // 未知/不满足判据

export interface QuantStageResult {
  stage: QuantStage;
  stageLabel: string;
  reasons: string[];
  session: MarketSession;
  volumeRatioSource: 'baseline' | 'linear_fallback' | 'close';
}

// 量化共振判定 (11_上层 §8)
export type QuantResonanceState =
  | 'stock_leads_sector'  // 个股领跑板块
  | 'sector_drives_stock' // 板块带动个股
  | 'synchronous'         // 健康同步
  | 'independent'         // 独立走强
  | 'divergent'           // 明显背离
  | 'not_computable';     // 数据不足（不可判断）

export interface QuantResonanceResult {
  state: QuantResonanceState;
  stateLabel: string;
  diffRs5d: number | null;
  reasons: string[];
}

// 关键词条目 (14_上层 §2)
export interface QuantKeyword {
  keyword: string;
  sourceKey: string;
  weight?: number;
}

// 引导式问题项 (14_上层 §3)
export interface QuantQuestion {
  questionId: string;
  question: string;
  category: 'strength' | 'risk' | 'sector' | 'history' | 'news';
  requires: string[];
}

// 快照强类型指标集 (14_上层 §4 & 06_AGENT_OUTPUT_SCHEMAS)
export interface SnapshotMetrics {
  return1d?: number | null;
  return3d?: number | null;
  return5d?: number | null;
  return10d?: number | null;
  return20d?: number | null;

  rs1d?: number | null;
  rs3d?: number | null;
  rs5d?: number | null;
  rs10d?: number | null;
  rs20d?: number | null;
  rsPercentile5d?: number | null;

  benchmarkCode?: string | null;
  benchmarkName?: string | null;
  isBenchmarkAligned?: boolean | null;

  volumeRatio5dClose?: number | null;
  volumeRatioIntraday?: number | null;
  volumeRatioSource?: 'baseline' | 'linear_fallback' | 'close' | null;

  rank?: number | null;
  rankPercentile?: number | null;
  upRatio?: number | null;

  leaderScore?: number | null;
  centerScore?: number | null;
  roleType?: string | null;
  roleScoreMissingFields?: string[];
  turnoverContributionPct?: number | null;
  marketCapPercentile?: number | null;
  sectorResolveStatus?: 'success' | 'source_failed' | 'no_sector' | 'loading' | null;

  resonanceState?: string | null;
  sectorReturn5d?: number | null;
  sectorRs5d?: number | null;
  sectorSync?: number | null;
  sectorSyncAlignedDays?: number | null;
  dataCutoffDate?: string | null;
  dailyKCompletionStatus?: string | null;

  [key: string]: number | string | boolean | string[] | null | undefined;
}

// 不可变快照规范 (14_上层 §4 & 06_AGENT_OUTPUT_SCHEMAS)
export interface AnalysisSnapshot {
  snapshotId: SnapshotId;
  contextId: ContextId;

  schemaVersion: string;
  ruleVersion: string;

  trigger: string;
  targetType: 'stock' | 'sector' | 'metric' | 'chain_node' | 'news';
  targetId?: string;
  stockCode?: string;
  sectorCode?: string;
  chainNodeId?: string;

  tradeDate: string;
  session: MarketSession;
  generatedAt: string;
  dataAsOf: string;
  timezone: string;

  triggerPrice?: number;
  triggerPriceType?: 'last' | 'close' | 'realtime' | 'custom';

  stage?: QuantStage;
  signals: string[];
  metrics: SnapshotMetrics;
  keywords: string[];

  // 防篡改签名（由核心输入字段哈希产生）
  conditionHash: string;

  dataQuality: DataQuality;
}

// 上下文数据包 (Envelope)
export interface QuantContextEnvelope {
  status: 'ok' | 'partial' | 'error';
  contextId: ContextId;
  snapshotId: SnapshotId;
  target: {
    targetId: string;
    targetType: string;
    targetName?: string;
  };
  tradeDate: string;
  dataAsOf: string;
  session: MarketSession;
  data: {
    metrics: QuantMetrics;
    stageResult: QuantStageResult;
    resonanceResult?: QuantResonanceResult;
    keywords: QuantKeyword[];
    questions: QuantQuestion[];
    industryChain?: {
      status: 'available' | 'partial' | 'unsupported' | 'error';
      chainId?: string;
      chainName?: string;
      nodeName?: string;
    };
    news?: {
      status: 'available' | 'empty' | 'unavailable' | 'error';
      items: unknown[];
    };
  };
  warnings: string[];
  errors: string[];
  dataQuality: DataQuality;
  schemaVersion: string;
  ruleVersion: string;
}
