import { describe, it, expect } from 'vitest';
import {
  formatShortTermVariant,
  formatPaperRunLabel,
  formatH2VariantKey,
} from '../shortTerm/strategyFormatter';

describe('短线策略中英对照格式化器', () => {
  it('正确格式化通用短线变体名称为中英对照', () => {
    expect(formatShortTermVariant('STRAT_C_REBOUND')).toBe('急跌探底反弹 (STRAT_C)');
    expect(formatShortTermVariant('H1_MOMENTUM')).toBe('均线放量突破 (H1)');
    expect(formatShortTermVariant('B1_SECTOR')).toBe('板块等权基准 (B1)');
    expect(formatShortTermVariant('B0_LIQUIDITY')).toBe('市场流动性对照 (B0)');
  });

  it('正确格式化模拟运行选项且绝对不包含净利与收益字眼', () => {
    const label = formatPaperRunLabel({
      variantId: 'STRAT_C_REBOUND',
      horizon: 3,
      enableMa20Filter: true,
      stopLossPct: 3.5,
    });
    expect(label).toBe('急跌探底反弹 (STRAT_C) · T+3 · 带MA20过滤 · 止损-3.5%');
    expect(label).not.toContain('净利');
    expect(label).not.toContain('元');
    expect(label).not.toContain('封存');
  });

  it('正确格式化 H2 策略变体且彻底剥离净利与 PF', () => {
    expect(formatH2VariantKey('tech_strat_c_ma20')).toBe('急跌低吸 (STRAT_C) · 带MA20过滤');
    expect(formatH2VariantKey('bank_strat_c_ma20')).toBe('低吸埋伏 (STRAT_C) · 带MA20过滤');
    expect(formatH2VariantKey('retail_strat_a_breakout')).toBe('均线突破 (STRAT_A) · 顺势动量');
    expect(formatH2VariantKey('tech_benchmark')).toBe('科技板块等权基准 (B1)');

    const result = formatH2VariantKey('tech_strat_c_ma20');
    expect(result).not.toContain('净利');
    expect(result).not.toContain('PF');
    expect(result).not.toContain('元');
  });

  it('对未知变体提供优雅的启发式降级', () => {
    const custom = formatH2VariantKey('custom_strat_c_ma20_v2');
    expect(custom).toContain('急跌低吸');
    expect(custom).toContain('STRAT_C');
    expect(custom).toContain('带MA20过滤');
  });
});
