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

  it('板块退潮 retreat：次日跌幅位列后 20% 且跌停', () => {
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

  it('弱转强修复 repair：前日退潮，次日涨幅进入前 15% 且大涨', () => {
    const res = evaluateDailyValidation(
      {
        boardCode: 'BK0800',
        boardName: '医药商业',
        prevRank: 60,
        prevScore: 50,
        prevLifecycle: 'retreating',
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
});
