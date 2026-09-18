import { describe, it, expect } from 'vitest';
import { detectLifecycle } from '../lifecycle';

describe('lifecycle 题材生命周期状态机单测', () => {
  it('启动期：领涨突破，首板出现', () => {
    const res = detectLifecycle({
      changePct: 1.5,
      upRatio: 0.55,
      limitUpCount: 1,
      leaderPct: 9.9,
      amountGrowthPct: 30,
    });
    expect(res.currentStage).toBe('starting');
    expect(res.transitionText).toBe('启动期');
    expect(res.evidence.length).toBeGreaterThanOrEqual(1);
  });

  it('扩散期：后排家数大幅增加，温和放量', () => {
    const res = detectLifecycle({
      changePct: 2.5,
      upRatio: 0.72,
      limitUpCount: 1,
      leaderPct: 6.5,
      amountGrowthPct: 25,
      previousStage: 'starting',
    });
    expect(res.currentStage).toBe('diffusing');
    expect(res.transitionText).toBe('启动期 → 扩散期');
  });

  it('加速期：梯队完整，涨停增加', () => {
    const res = detectLifecycle({
      changePct: 3.8,
      upRatio: 0.8,
      limitUpCount: 3,
      maxLadder: 3,
      leaderPct: 10.0,
      previousStage: 'diffusing',
    });
    expect(res.currentStage).toBe('accelerating');
    expect(res.transitionText).toBe('扩散期 → 加速期');
  });

  it('高潮期：一致性极高，涨停大面积扩散', () => {
    const res = detectLifecycle({
      changePct: 4.8,
      upRatio: 0.9,
      limitUpCount: 5,
      amountGrowthPct: 60,
      leaderPct: 10.0,
      previousStage: 'accelerating',
    });
    expect(res.currentStage).toBe('climax');
    expect(res.transitionText).toBe('加速期 → 高潮期');
  });

  it('分化期：从高潮或加速后排掉队，炸板出现', () => {
    const res = detectLifecycle({
      changePct: 1.0,
      upRatio: 0.45,
      limitUpCount: 1,
      brokenBoardCount: 3,
      leaderPct: 5.0,
      previousStage: 'climax',
    });
    expect(res.currentStage).toBe('diverging');
    expect(res.transitionText).toBe('高潮期 → 分化期');
  });

  it('退潮期：核心补跌，宽度大幅萎缩', () => {
    const res = detectLifecycle({
      changePct: -2.8,
      upRatio: 0.15,
      limitUpCount: 0,
      leaderPct: -3.5,
      previousStage: 'diverging',
    });
    expect(res.currentStage).toBe('retreating');
    expect(res.transitionText).toBe('分化期 → 退潮期');
  });

  it('潜伏期：横盘震荡', () => {
    const res = detectLifecycle({
      changePct: 0.2,
      upRatio: 0.48,
      limitUpCount: 0,
      leaderPct: 1.5,
      amountGrowthPct: 5,
    });
    expect(res.currentStage).toBe('lurking');
  });
});
