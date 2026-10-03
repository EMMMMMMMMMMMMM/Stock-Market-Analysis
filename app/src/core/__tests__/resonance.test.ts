import { describe, it, expect } from 'vitest';
import { computeResonance } from '../resonance';

describe('resonance 个股与板块共振模型单测', () => {
  it('主动领涨：个股大幅跑赢板块且带量', () => {
    const res = computeResonance({
      stockCode: '300001',
      stockName: '先锋龙头',
      stockChangePct: 6.5,
      sectorChangePct: 3.2,
      volumeRatio: 1.9,
      intradaySyncScore: 80,
      sectorUpRatio: 0.8,
      stockRole: 'emotion_core',
    });

    expect(res.state).toBe('active_lead');
    expect(res.score).toBeGreaterThanOrEqual(80);
    expect(res.evidence[0]).toContain('超越板块');
  });

  it('健康同步：同向上行，步调协调', () => {
    const res = computeResonance({
      stockCode: '600519',
      stockName: '贵州茅台',
      stockChangePct: 2.8,
      sectorChangePct: 3.0,
      volumeRatio: 1.3,
      intradaySyncScore: 70,
      sectorUpRatio: 0.75,
      stockRole: 'capacity_core',
    });

    expect(res.state).toBe('healthy_sync');
    expect(res.score).toBeGreaterThanOrEqual(70);
  });

  it('明显滞涨：板块大涨而个股不涨', () => {
    const res = computeResonance({
      stockCode: '000001',
      stockName: '平安银行',
      stockChangePct: 0.2,
      sectorChangePct: 3.8,
      volumeRatio: 1.0,
      intradaySyncScore: 70,
      sectorUpRatio: 0.8,
      stockRole: 'follower',
    });

    expect(res.state).toBe('lagging');
    expect(res.riskAlerts[0]).toContain('个股未形成有效共振跟随');
  });

  it('独立走强：逆势拉升但板块未协同', () => {
    const res = computeResonance({
      stockCode: '002000',
      stockName: '独立妖股',
      stockChangePct: 5.5,
      sectorChangePct: -0.5,
      volumeRatio: 1.0,
      intradaySyncScore: 70,
      sectorUpRatio: 0.3,
      stockRole: 'follower',
    });

    expect(res.state).toBe('independent_strength');
    expect(res.evidence[0]).toContain('逆势走强');
  });

  it('高位放量滞涨风险提示', () => {
    const res = computeResonance({
      stockCode: '600000',
      stockName: '高位分歧股',
      stockChangePct: 0.5,
      highPct: 4.5, // 冲高回落 4pp
      sectorChangePct: 1.0,
      volumeRatio: 2.2, // 巨量
      intradaySyncScore: 70,
      sectorUpRatio: 0.6,
      stockRole: 'trend_core',
      isHighPosition: true,
    });

    expect(res.riskAlerts.some((a) => a.includes('冲高回落') || a.includes('高位分歧'))).toBe(true);
  });

  it('板块虚胖风险提示', () => {
    const res = computeResonance({
      stockCode: '600111',
      stockName: '某成分股',
      stockChangePct: 1.0,
      sectorChangePct: 2.5,
      volumeRatio: 1.0,
      intradaySyncScore: 70,
      sectorUpRatio: 0.35,
      stockRole: 'follower',
      isFakeBoom: true,
    });

    expect(res.riskAlerts.some((a) => a.includes('虚胖'))).toBe(true);
  });
});
