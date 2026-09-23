import { describe, it, expect } from 'vitest';
import { computeExecutionAdvice } from '../executionAdvisor';

describe('core/executionAdvisor: 开盘滑点预算与挂单纪律顾问测试', () => {
  it('平开与小幅波动（<= +1.5%）：评为 normal，在预算内', () => {
    const res = computeExecutionAdvice({
      sigClose: 10.0,
      openPrice: 10.1, // +1.0%
      direction: 'buy',
    });

    expect(res.gapPct).toBe(1.0);
    expect(res.budgetLevel).toBe('normal');
    expect(res.exceededBudget).toBe(false);
    expect(res.slipBpEst).toBe(100);
    expect(res.statusLabel).toBe('预算内');
    expect(res.message).toContain('在滑点预算内');
  });

  it('小幅高开（+1.5% ~ +2.5%）：评为 warning，提示成本偏高与建议限价', () => {
    const res = computeExecutionAdvice({
      sigClose: 10.0,
      openPrice: 10.2, // +2.0%
      direction: 'buy',
    });

    expect(res.gapPct).toBe(2.0);
    expect(res.budgetLevel).toBe('warning');
    expect(res.exceededBudget).toBe(false);
    expect(res.slipBpEst).toBe(200);
    expect(res.statusLabel).toBe('成本偏高');
    expect(res.suggestedLimitPrice).toBe(10.1); // sigClose * 1.01
    expect(res.message).toContain('买入摩擦成本偏高');
  });

  it('超预算高开（> +2.5%）：评为 danger，提示滑点超预算人工确认与安全挂单', () => {
    const res = computeExecutionAdvice({
      sigClose: 20.0,
      openPrice: 20.8, // +4.0%
      direction: 'buy',
    });

    expect(res.gapPct).toBe(4.0);
    expect(res.budgetLevel).toBe('danger');
    expect(res.exceededBudget).toBe(true);
    expect(res.slipBpEst).toBe(400);
    expect(res.statusLabel).toBe('滑点超预算');
    expect(res.suggestedLimitPrice).toBe(20.2); // 20 * 1.01
    expect(res.message).toContain('需人工确认');
  });

  it('低开幅度较大（< -2.0%）：评为 normal，提示承接观察', () => {
    const res = computeExecutionAdvice({
      sigClose: 50.0,
      openPrice: 48.5, // -3.0%
      direction: 'buy',
    });

    expect(res.gapPct).toBe(-3.0);
    expect(res.budgetLevel).toBe('normal');
    expect(res.statusLabel).toBe('低开幅度大');
    expect(res.exceededBudget).toBe(false);
  });

  it('卖出方向：低开超过 -2.5% 触发超预算警告', () => {
    const res = computeExecutionAdvice({
      sigClose: 100.0,
      openPrice: 96.0, // -4.0%
      direction: 'sell',
    });

    expect(res.gapPct).toBe(-4.0);
    expect(res.budgetLevel).toBe('danger');
    expect(res.exceededBudget).toBe(true);
    expect(res.statusLabel).toBe('折价超预算');
  });

  it('高开 +2.51% 精确触发超预算告警', () => {
    const res = computeExecutionAdvice({
      sigClose: 100.0,
      openPrice: 102.51,
      direction: 'buy',
    });
    expect(res.gapPct).toBe(2.51);
    expect(res.budgetLevel).toBe('danger');
    expect(res.exceededBudget).toBe(true);
    expect(res.statusLabel).toBe('滑点超预算');
  });

  it('边界安全保护：非法或缺失价格不抛错，返回基准缺失', () => {
    const res1 = computeExecutionAdvice({
      sigClose: 0,
      openPrice: 10.0,
    });
    expect(res1.statusLabel).toBe('基准缺失');
    expect(res1.exceededBudget).toBe(false);

    const res2 = computeExecutionAdvice({
      sigClose: 100.0,
      openPrice: 0,
    });
    expect(res2.statusLabel).toBe('基准缺失');
    expect(res2.exceededBudget).toBe(false);
  });
});
