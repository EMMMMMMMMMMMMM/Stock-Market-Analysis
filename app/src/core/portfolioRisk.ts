/**
 * 组合层监控纯函数（L0 观察层，设计方案「组合层监控与行业地位面板」）
 * 定位红线：观察信息，不产生任何交易规则；L1 并发上限 / L2 行业敞口约束等规则化升级
 * 须另行立项、先过 IS/OOS 双段检验，本模块不做任何调制。
 */

/** 组合层诊断基线（2026-09-07 实测：49 股 15 年 696 持仓期，简化口径；固定引用不随实时变化） */
export const DIAG_BASELINE = {
  rho: 0.34,   // 持仓间日收益两两相关系数中位（1002 对有效股票对）
  median: 6,   // 并发持仓中位数
  mean: 8.1,   // 并发持仓均值
  p90: 18,     // 并发持仓 P90
} as const;

/** 有效独立仓换算：N 只等权持仓 × 平均两两相关 ρ → N ÷ (1 + (N-1)·ρ)；ρ ≤ 0 视为完全独立 */
export function effectivePositions(n: number, rho: number): number {
  if (n <= 0) return 0;
  if (n === 1) return 1;
  if (rho <= 0) return n;
  return n / (1 + (n - 1) * rho);
}

/** 行业地位徽标：行业内总市值排名 1=龙头、2~5=头部，其余不标（观察信息，无规则含义） */
export function rankBadgeOf(rank: number): '龙头' | '头部' | null {
  if (rank === 1) return '龙头';
  if (rank >= 2 && rank <= 5) return '头部';
  return null;
}

export type PortfolioStatus = 'ok' | 'watch' | 'warn';

/** 状态分级（产品参数、非回测结论，阈值集中于此便于调整）：红=并发≥10 或同行业≥3；黄=扎堆(≥2) 或有效独立仓<2；绿=其余 */
export function statusLevelOf(input: { concurrent: number; effective: number; maxIndustryCount: number }): PortfolioStatus {
  const { concurrent, effective, maxIndustryCount } = input;
  if (concurrent >= 10 || maxIndustryCount >= 3) return 'warn';
  if (maxIndustryCount >= 2 || effective < 2) return 'watch';
  return 'ok';
}

/** 行业名 → 板块代码匹配：f127 形如「白酒Ⅰ」「煤炭行业」，板块表含同名 / Ⅱ / Ⅲ 级多套代码，优先同名 → Ⅱ → Ⅲ */
export function matchIndustryBoard(industry: string, boardMap: Record<string, string>): string | null {
  const clean = industry.replace(/[ⅠⅡⅢⅣⅤⅥ]$/, '').replace(/行业$/, '').trim();
  if (!clean) return null;
  if (boardMap[clean]) return boardMap[clean];
  if (boardMap[`${clean}Ⅱ`]) return boardMap[`${clean}Ⅱ`];
  if (boardMap[`${clean}Ⅲ`]) return boardMap[`${clean}Ⅲ`];
  return null;
}
