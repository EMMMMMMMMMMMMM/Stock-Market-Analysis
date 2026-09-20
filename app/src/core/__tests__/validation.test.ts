import { describe, it, expect } from 'vitest';
import { evaluateDailyValidation } from '../validation';

describe('evaluateDailyValidation 次日量化验证引擎', () => {
  it('主线延续 continuation：前日主线，次日涨幅排名前15%且核心红盘', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        prevRank: 1,
        prevScore: 92,
        prevLifecycle: 'accelerating',
        isMainlineCandidate: true,
      },
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 2.8,
        rankPct: 0.12,
        upCount: 42,
        downCount: 10,
        coreStocks: [
          { code: '300308', name: '中际旭创', changePct: 4.5 },
          { code: '300502', name: '新易盛', changePct: 3.2 },
        ],
      }
    );
    expect(res.outcome).toBe('continuation');
    expect(res.reasons.length).toBeGreaterThan(0);
    expect(res.t1ChangePct).toBe(2.8);
    expect(res.targetCode).toBe('BK0448');
    expect(res.targetName).toBe('通信设备');
    expect(res.prevLifecycle).toBe('accelerating');
    expect(res.prevScore).toBe(92);
  });

  it('主线延续 continuation：核心股列表为空时安全兼容', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        prevRank: 2,
        prevLifecycle: 'surging',
        isMainlineCandidate: true,
      },
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 1.5,
        rankPct: 0.25,
        upCount: 35,
        downCount: 15,
        coreStocks: [],
      }
    );
    expect(res.outcome).toBe('continuation');
  });

  it('主线延续 continuation 阻断：板块排名前排但核心股跌停则不得判定为延续', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        prevRank: 1,
        prevLifecycle: 'accelerating',
        isMainlineCandidate: true,
      },
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 1.0,
        rankPct: 0.15,
        upCount: 40,
        downCount: 10,
        coreStocks: [
          { code: '300308', changePct: 2.0 },
          { code: '300502', changePct: -10.0, isLimitDown: true },
        ],
      }
    );
    // 核心跌停阻断主线延续判定，落入兜底良性震荡或分歧
    expect(res.outcome).not.toBe('continuation');
  });

  it('板块分化 divergence：前日高潮，次日上涨家数仅 30%（<40%）', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        prevRank: 2,
        prevScore: 95,
        prevLifecycle: 'surging',
        isMainlineCandidate: true,
      },
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 0.5,
        rankPct: 0.35,
        upCount: 15,
        downCount: 35,
        coreStocks: [{ code: '300308', changePct: 1.0 }],
      }
    );
    expect(res.outcome).toBe('divergence');
    expect(res.reasons.some((r) => r.includes('上涨家数占比'))).toBe(true);
  });

  it('板块分化 divergence：炸板率达到 35% (≥30%) 触发分化', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        prevRank: 1,
        prevLifecycle: 'accelerating',
        isMainlineCandidate: true,
      },
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 1.2,
        rankPct: 0.32,
        upCount: 35,
        downCount: 15,
        brokenBoardRate: 0.35,
        coreStocks: [{ code: '300308', changePct: 2.0 }],
      }
    );
    expect(res.outcome).toBe('divergence');
    expect(res.reasons.some((r) => r.includes('炸板率'))).toBe(true);
  });

  it('板块分化 divergence：领涨股冲高回落，收盘涨幅不及高点一半', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        prevRank: 3,
        prevScore: 88,
        prevLifecycle: 'accelerating',
        isMainlineCandidate: true,
      },
      {
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 0.8,
        rankPct: 0.32,
        upCount: 30,
        downCount: 20,
        coreStocks: [{ code: '300308', changePct: 1.5, highPct: 6.8 }], // 高点 6.8%，收盘 1.5% (< 3.4%)
      }
    );
    expect(res.outcome).toBe('divergence');
    expect(res.reasons.some((r) => r.includes('冲高回落'))).toBe(true);
  });

  it('板块退潮 retreat：次日跌幅位列后 20% 且跌停（前日为活跃扩散状态）', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0910',
        boardName: '概念A',
        prevRank: 4,
        prevScore: 80,
        prevLifecycle: 'spreading',
      },
      {
        boardCode: 'BK0910',
        boardName: '概念A',
        changePct: -3.5,
        rankPct: 0.85,
        upCount: 5,
        downCount: 45,
        limitDownCount: 2,
      }
    );
    expect(res.outcome).toBe('retreat');
    expect(res.reasons.some((r) => r.includes('跌停'))).toBe(true);
  });

  it('板块退潮 retreat：核心股跌幅超 -5.0%', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0910',
        boardName: '概念A',
        prevRank: 5,
        prevScore: 82,
        prevLifecycle: 'accelerating',
      },
      {
        boardCode: 'BK0910',
        boardName: '概念A',
        changePct: -1.8,
        rankPct: 0.65,
        upCount: 15,
        downCount: 35,
        coreStocks: [{ code: '000001', changePct: -6.2 }],
      }
    );
    expect(res.outcome).toBe('retreat');
    expect(res.reasons.some((r) => r.includes('-5.0%'))).toBe(true);
  });

  it('弱转强修复 repair：前日分化，次日板块涨幅排名前 12% 且大涨', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0800',
        boardName: '医药商业',
        prevRank: 30,
        prevScore: 50,
        prevLifecycle: 'diverging',
      },
      {
        boardCode: 'BK0800',
        boardName: '医药商业',
        changePct: 3.5,
        rankPct: 0.12,
        upCount: 40,
        downCount: 5,
        coreStocks: [{ code: '600000', changePct: 5.5 }],
      }
    );
    expect(res.outcome).toBe('repair');
    expect(res.reasons.some((r) => r.includes('前20%'))).toBe(true);
  });

  it('弱转强修复 repair：前日退潮，板块涨幅虽未进前20%但核心强力反包 (≥7.0%)', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0800',
        boardName: '医药商业',
        prevRank: 45,
        prevScore: 48,
        prevLifecycle: 'retreating',
      },
      {
        boardCode: 'BK0800',
        boardName: '医药商业',
        changePct: 1.2,
        rankPct: 0.35, // 超过 20%
        upCount: 28,
        downCount: 12,
        coreStocks: [{ code: '600000', changePct: 8.5 }], // 核心强力反包
      }
    );
    expect(res.outcome).toBe('repair');
    expect(res.reasons.some((r) => r.includes('核心股强力反包'))).toBe(true);
  });

  it('弱转强修复 repair：核心股触及涨停触发修复', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0800',
        boardName: '医药商业',
        prevRank: 40,
        prevLifecycle: 'diverging',
      },
      {
        boardCode: 'BK0800',
        boardName: '医药商业',
        changePct: 1.0,
        rankPct: 0.40,
        upCount: 25,
        downCount: 15,
        coreStocks: [{ code: '600000', changePct: 9.9, isLimitUp: true }],
      }
    );
    expect(res.outcome).toBe('repair');
  });

  it('兜底分支 fallback：未达强延续但次日收红判定为良性震荡延续', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0999',
        boardName: '普通板块',
        prevRank: 25,
        prevLifecycle: 'spreading',
      },
      {
        boardCode: 'BK0999',
        boardName: '普通板块',
        changePct: 0.4,
        rankPct: 0.45,
        upCount: 22,
        downCount: 18,
        coreStocks: [{ code: '000002', changePct: 0.5 }],
      }
    );
    expect(res.outcome).toBe('continuation');
    expect(res.reasons.some((r) => r.includes('良性震荡'))).toBe(true);
  });

  it('兜底分支 fallback：次日走弱收绿且未达退潮标准判定为小幅承压分化', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0999',
        boardName: '普通板块',
        prevRank: 25,
        prevLifecycle: 'spreading',
      },
      {
        boardCode: 'BK0999',
        boardName: '普通板块',
        changePct: -0.8,
        rankPct: 0.55,
        upCount: 18,
        downCount: 22,
        limitDownCount: 0,
        coreStocks: [{ code: '000002', changePct: -1.0 }],
      }
    );
    expect(res.outcome).toBe('divergence');
    expect(res.reasons.some((r) => r.includes('承压分化'))).toBe(true);
  });

  describe('边界值临界判定', () => {
    it('退潮 rankPct 边界：0.70 临界触发 vs 0.69 未达标', () => {
      const basePrev = {
        boardCode: 'BK0910',
        boardName: '板块A',
        prevRank: 3,
        prevLifecycle: 'accelerating',
      };
      // rankPct = 0.70，有跌停 -> retreat
      const r70 = evaluateDailyValidation(basePrev, {
        boardCode: 'BK0910',
        boardName: '板块A',
        changePct: -2.5,
        rankPct: 0.70,
        upCount: 5,
        downCount: 45,
        limitDownCount: 1,
      });
      expect(r70.outcome).toBe('retreat');

      // rankPct = 0.69，有跌停 -> 未达后30%门槛，走分化/兜底
      const r69 = evaluateDailyValidation(basePrev, {
        boardCode: 'BK0910',
        boardName: '板块A',
        changePct: -2.5,
        rankPct: 0.69,
        upCount: 22,
        downCount: 28,
        limitDownCount: 1,
      });
      expect(r69.outcome).not.toBe('retreat');
    });

    it('核心大跌边界：-5.0% 临界触发退潮 vs -4.9% 未达标', () => {
      const basePrev = {
        boardCode: 'BK0910',
        boardName: '板块A',
        prevRank: 2,
        prevLifecycle: 'accelerating',
      };
      // 核心股 -5.0% -> retreat
      const r50 = evaluateDailyValidation(basePrev, {
        boardCode: 'BK0910',
        boardName: '板块A',
        changePct: -1.5,
        rankPct: 0.50,
        upCount: 20,
        downCount: 30,
        coreStocks: [{ code: '000001', changePct: -5.0 }],
      });
      expect(r50.outcome).toBe('retreat');

      // 核心股 -4.9% -> 不触发 retreat
      const r49 = evaluateDailyValidation(basePrev, {
        boardCode: 'BK0910',
        boardName: '板块A',
        changePct: -1.5,
        rankPct: 0.50,
        upCount: 22,
        downCount: 28,
        coreStocks: [{ code: '000001', changePct: -4.9 }],
      });
      expect(r49.outcome).not.toBe('retreat');
    });

    it('弱转强 rankPct 边界：0.20 临界修复 vs 0.21 未达标', () => {
      const basePrev = {
        boardCode: 'BK0800',
        boardName: '板块B',
        prevRank: 40,
        prevLifecycle: 'retreating',
      };
      // rankPct = 0.20 -> repair
      const r20 = evaluateDailyValidation(basePrev, {
        boardCode: 'BK0800',
        boardName: '板块B',
        changePct: 2.0,
        rankPct: 0.20,
        upCount: 35,
        downCount: 10,
        coreStocks: [{ code: '600000', changePct: 3.0 }],
      });
      expect(r20.outcome).toBe('repair');

      // rankPct = 0.21，无反包 -> 不触发 repair
      const r21 = evaluateDailyValidation(basePrev, {
        boardCode: 'BK0800',
        boardName: '板块B',
        changePct: 2.0,
        rankPct: 0.21,
        upCount: 35,
        downCount: 10,
        coreStocks: [{ code: '600000', changePct: 3.0 }],
      });
      expect(r21.outcome).not.toBe('repair');
    });

    it('分化炸板率边界：0.30 临界触发 vs 0.29 未达标', () => {
      const basePrev = {
        boardCode: 'BK0448',
        boardName: '通信设备',
        prevRank: 1,
        prevLifecycle: 'accelerating',
        isMainlineCandidate: true,
      };
      // brokenRate = 0.30 -> divergence
      const r30 = evaluateDailyValidation(basePrev, {
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 1.0,
        rankPct: 0.35,
        upCount: 30,
        downCount: 20,
        brokenBoardRate: 0.30,
        coreStocks: [{ code: '300308', changePct: 1.5 }],
      });
      expect(r30.outcome).toBe('divergence');

      // brokenRate = 0.29，且其他指标正常 -> 不触发 divergence
      const r29 = evaluateDailyValidation(basePrev, {
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 1.5,
        rankPct: 0.25,
        upCount: 32,
        downCount: 18,
        brokenBoardRate: 0.29,
        coreStocks: [{ code: '300308', changePct: 2.0 }],
      });
      expect(r29.outcome).toBe('continuation');
    });
  });
});
