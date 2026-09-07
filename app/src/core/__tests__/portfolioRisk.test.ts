/**
 * 组合层监控纯函数单测（core/portfolioRisk）
 * 数值基准对齐 2026-09-07 组合层诊断实测（backtest/diag_portfolio_layer.mjs）
 */
import { describe, expect, it } from 'vitest';
import {
  DIAG_BASELINE,
  effectivePositions,
  matchIndustryBoard,
  rankBadgeOf,
  statusLevelOf,
} from '../portfolioRisk';

describe('effectivePositions 有效独立仓换算', () => {
  it('边界：n≤0 返回 0，n=1 返回 1', () => {
    expect(effectivePositions(0, 0.34)).toBe(0);
    expect(effectivePositions(-3, 0.34)).toBe(0);
    expect(effectivePositions(1, 0.34)).toBe(1);
  });

  it('ρ≤0 视为完全独立返回 n', () => {
    expect(effectivePositions(5, 0)).toBe(5);
    expect(effectivePositions(8, -0.2)).toBe(8);
  });

  it('ρ=0.34 对齐诊断表（3→1.8 / 5→2.1 / 8→2.4 / 12→2.5）', () => {
    const { rho } = DIAG_BASELINE;
    expect(effectivePositions(3, rho)).toBeCloseTo(1.79, 1);
    expect(effectivePositions(5, rho)).toBeCloseTo(2.12, 1);
    expect(effectivePositions(8, rho)).toBeCloseTo(2.37, 1);
    expect(effectivePositions(12, rho)).toBeCloseTo(2.53, 1);
  });

  it('ρ=1 完全趋同返回 1（崩盘日极限）', () => {
    expect(effectivePositions(35, 1)).toBe(1);
  });
});

describe('rankBadgeOf 行业地位徽标', () => {
  it('排名 1 → 龙头；2~5 → 头部', () => {
    expect(rankBadgeOf(1)).toBe('龙头');
    expect(rankBadgeOf(2)).toBe('头部');
    expect(rankBadgeOf(3)).toBe('头部');
    expect(rankBadgeOf(5)).toBe('头部');
  });

  it('排名 6+ 或非法值 → null', () => {
    expect(rankBadgeOf(6)).toBeNull();
    expect(rankBadgeOf(100)).toBeNull();
    expect(rankBadgeOf(0)).toBeNull();
    expect(rankBadgeOf(-1)).toBeNull();
  });
});

describe('statusLevelOf 状态分级（产品参数）', () => {
  it('绿：无扎堆且有效独立仓 ≥ 2', () => {
    expect(statusLevelOf({ concurrent: 5, effective: 2.1, maxIndustryCount: 1 })).toBe('ok');
    expect(statusLevelOf({ concurrent: 9, effective: 2, maxIndustryCount: 1 })).toBe('ok');
  });

  it('黄：同行业 ≥2 扎堆 或 有效独立仓 < 2', () => {
    expect(statusLevelOf({ concurrent: 5, effective: 2.4, maxIndustryCount: 2 })).toBe('watch');
    expect(statusLevelOf({ concurrent: 3, effective: 1.8, maxIndustryCount: 1 })).toBe('watch');
  });

  it('红：并发 ≥10 或 同行业 ≥3（就高）', () => {
    expect(statusLevelOf({ concurrent: 10, effective: 2.4, maxIndustryCount: 1 })).toBe('warn');
    expect(statusLevelOf({ concurrent: 5, effective: 2.4, maxIndustryCount: 3 })).toBe('warn');
    expect(statusLevelOf({ concurrent: 12, effective: 1.5, maxIndustryCount: 4 })).toBe('warn');
  });

  it('并发 9 且扎堆仍为黄（10 是红档边界，未到不升档）', () => {
    expect(statusLevelOf({ concurrent: 9, effective: 2.4, maxIndustryCount: 2 })).toBe('watch');
  });
});

describe('matchIndustryBoard 行业名 → 板块代码匹配', () => {
  const boardMap = {
    电池: 'BK1033', 白酒Ⅱ: 'BK1277', 白酒Ⅲ: 'BK1575', 煤炭: 'BK0437',
    银行: 'BK1283', 银行Ⅱ: 'BK0475', 保险Ⅱ: 'BK0474',
  };

  it('同名直接命中（电池），且同名优先于 Ⅱ 级（银行）', () => {
    expect(matchIndustryBoard('电池', boardMap)).toBe('BK1033');
    expect(matchIndustryBoard('银行', boardMap)).toBe('BK1283');
  });

  it('一级名（f127 带罗马数字后缀）去后缀匹配 Ⅱ 级（白酒Ⅰ → 白酒Ⅱ）', () => {
    expect(matchIndustryBoard('白酒Ⅰ', boardMap)).toBe('BK1277');
    expect(matchIndustryBoard('保险', boardMap)).toBe('BK0474');
  });

  it('带「行业」后缀的名称兜底去后缀（煤炭行业 → 煤炭）', () => {
    expect(matchIndustryBoard('煤炭行业', boardMap)).toBe('BK0437');
  });

  it('未命中或空名返回 null（降级不编造）', () => {
    expect(matchIndustryBoard('不存在的行业', boardMap)).toBeNull();
    expect(matchIndustryBoard('', boardMap)).toBeNull();
    expect(matchIndustryBoard('   ', boardMap)).toBeNull();
  });
});
