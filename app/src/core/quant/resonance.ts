/**
 * 轻量量化 + AI 分析闭环 v2.2 - 个股与板块共振模型
 * 依据 11_上层_Quant指标公式与判定规则.md §8
 * 判定五大共振关系：个股领涨 / 板块带动 / 健康同步 / 独立走强 / 明显背离
 */

import type { QuantResonanceResult, QuantResonanceState } from './types';

export interface ResonanceInput {
  stockReturn5d: number | null;
  sectorReturn5d: number | null;
  stockRs5d: number | null;
  sectorRs5d: number | null;
  stockVolumeRatio?: number | null;
  sectorVolumeRatio?: number | null;
}

export const RESONANCE_LABELS: Record<QuantResonanceState, string> = {
  stock_leads_sector: '个股领跑板块',
  sector_drives_stock: '板块带动个股',
  synchronous: '健康同步共振',
  independent: '个股独立走强',
  divergent: '走势明显背离',
  not_computable: '数据不足（不可判断）',
};

/**
 * 判定个股与板块的 Quant 共振状态
 */
export function determineQuantResonance(input: ResonanceInput): QuantResonanceResult {
  const {
    stockReturn5d,
    sectorReturn5d,
    stockRs5d,
    sectorRs5d,
    stockVolumeRatio,
    sectorVolumeRatio,
  } = input;

  const reasons: string[] = [];

  const isValidNumber = (val: unknown): val is number =>
    typeof val === 'number' && Number.isFinite(val);

  if (
    !isValidNumber(stockReturn5d) ||
    !isValidNumber(sectorReturn5d) ||
    !isValidNumber(stockRs5d) ||
    !isValidNumber(sectorRs5d)
  ) {
    return {
      state: 'not_computable',
      stateLabel: RESONANCE_LABELS.not_computable,
      diffRs5d: null,
      reasons: ['缺少板块5日收益或超额对比数据，无法完成共振判别'],
    };
  }

  // 严格量比门控：任一量比缺失、非有限数或非法负数时均无法判断真实量能配合度，严格返回不可计算，杜绝假同步共振
  if (
    !isValidNumber(stockVolumeRatio) ||
    stockVolumeRatio < 0 ||
    !isValidNumber(sectorVolumeRatio) ||
    sectorVolumeRatio < 0
  ) {
    return {
      state: 'not_computable',
      stateLabel: RESONANCE_LABELS.not_computable,
      diffRs5d: null,
      reasons: ['缺少个股或板块真实量比数据，无法完成量能共振判别'],
    };
  }

  const diffRs5d = +(stockRs5d - sectorRs5d).toFixed(2);
  const sameDirection = (stockReturn5d >= 0 && sectorReturn5d >= 0) || (stockReturn5d < 0 && sectorReturn5d < 0);
  const diffReturn = +(stockReturn5d - sectorReturn5d).toFixed(2);

  // 1. 独立走强：stock涨、sector弱/跌，且 stockRs 明显更强
  if (stockReturn5d > 0 && sectorReturn5d <= 0 && diffRs5d >= 3.0) {
    reasons.push(`个股5日逆势上涨 +${stockReturn5d}%，板块同期调整 ${sectorReturn5d}%`);
    reasons.push(`超额强弱差达 +${diffRs5d}pp，个股具备独立行情属性`);
    return {
      state: 'independent',
      stateLabel: RESONANCE_LABELS.independent,
      diffRs5d,
      reasons,
    };
  }

  // 2. 明显背离：方向相反（且不满足独立走强）或严重脱节
  if (!sameDirection) {
    reasons.push(`个股走势 (${stockReturn5d > 0 ? '+' : ''}${stockReturn5d}%) 与板块 (${sectorReturn5d > 0 ? '+' : ''}${sectorReturn5d}%) 方向背离`);
    return {
      state: 'divergent',
      stateLabel: RESONANCE_LABELS.divergent,
      diffRs5d,
      reasons,
    };
  }

  // 3. 个股领跑板块：stockRs5d - sectorRs5d >= 3pp 且 stockReturn5d > sectorReturn5d
  if (diffRs5d >= 3.0 && stockReturn5d > sectorReturn5d) {
    reasons.push(`个股超额跑赢所属板块 +${diffRs5d}pp`);
    reasons.push(`5日收益领先板块 ${diffReturn}pp，主动进攻特征显著`);
    return {
      state: 'stock_leads_sector',
      stateLabel: RESONANCE_LABELS.stock_leads_sector,
      diffRs5d,
      reasons,
    };
  }

  // 4. 健康同步：同向 + 双方放量 + 收益差绝对值 <= 3pp
  const bothExpanding = stockVolumeRatio >= 1.05 && sectorVolumeRatio >= 1.05;
  if (sameDirection && Math.abs(diffReturn) <= 3.0 && bothExpanding) {
    reasons.push('个股与板块同向上攻，收益节奏契合（利差 ≤ 3pp）');
    reasons.push(`双方量能同步增强 (个股VR=${stockVolumeRatio}, 板块VR=${sectorVolumeRatio})`);
    return {
      state: 'synchronous',
      stateLabel: RESONANCE_LABELS.synchronous,
      diffRs5d,
      reasons,
    };
  }

  // 5. 板块带动个股：sectorReturn5d > stockReturn5d 且方向相同
  if (sameDirection && sectorReturn5d > stockReturn5d) {
    reasons.push(`板块涨幅领先个股 ${(-diffReturn).toFixed(2)}pp`);
    reasons.push('主要受板块大盘整体贝塔行情带动');
    return {
      state: 'sector_drives_stock',
      stateLabel: RESONANCE_LABELS.sector_drives_stock,
      diffRs5d,
      reasons,
    };
  }

  // 兜底同步
  reasons.push('走势方向一致，属于常规跟随联动');
  return {
    state: 'synchronous',
    stateLabel: RESONANCE_LABELS.synchronous,
    diffRs5d,
    reasons,
  };
}
