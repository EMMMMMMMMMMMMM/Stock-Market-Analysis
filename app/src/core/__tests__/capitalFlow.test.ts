import { describe, it, expect } from 'vitest';
import { detectPriceVolumeMatch, detectCapitalMigration } from '../capitalFlow';

describe('capitalFlow 资金动向与证据链单测', () => {
  describe('detectPriceVolumeMatch 量价配合模式', () => {
    it('放量上涨：正向承接', () => {
      const res = detectPriceVolumeMatch({ changePct: 3.5, amountGrowthPct: 45 });
      expect(res.match).toBe('up_volume');
      expect(res.evidence).toContain('正向承接');
    });

    it('缩量上涨：增量不足', () => {
      const res = detectPriceVolumeMatch({ changePct: 2.1, amountGrowthPct: -5 });
      expect(res.match).toBe('up_shrink');
      expect(res.evidence).toContain('增量有限');
    });

    it('放量下跌：抛压分歧', () => {
      const res = detectPriceVolumeMatch({ changePct: -2.8, amountGrowthPct: 35 });
      expect(res.match).toBe('down_volume');
      expect(res.evidence).toContain('抛压');
    });

    it('缩量下跌：交投转弱', () => {
      const res = detectPriceVolumeMatch({ changePct: -1.2, amountGrowthPct: -15 });
      expect(res.match).toBe('down_shrink');
    });
  });

  describe('detectCapitalMigration 资金方向迁移', () => {
    it('延续：昨日与今日强势板块重合度高', () => {
      const res = detectCapitalMigration({
        todayTopBoards: ['BK0448', 'BK0420', 'BK0480'],
        yesterdayTopBoards: ['BK0448', 'BK0420', 'BK0500'],
        todayScore: 82,
        yesterdayScore: 85,
      });
      expect(res.type).toBe('continuation');
      expect(res.reasons[0]).toContain('继续占据领涨');
    });

    it('高低切换：低位承接，与昨日重合度低', () => {
      const res = detectCapitalMigration({
        todayTopBoards: ['BK0999', 'BK0888'],
        yesterdayTopBoards: ['BK0448', 'BK0420', 'BK0500'],
        todayScore: 75,
        isHighPosition: false,
      });
      expect(res.type).toBe('high_low_switch');
      expect(res.reasons[0]).toContain('高低切换');
    });

    it('降温：昨日高分今日断崖下跌', () => {
      const res = detectCapitalMigration({
        todayTopBoards: [],
        yesterdayTopBoards: ['BK0448'],
        todayScore: 38,
        yesterdayScore: 85,
      });
      expect(res.type).toBe('cooling');
    });

    it('扩散：产业链广泛铺开', () => {
      const res = detectCapitalMigration({
        todayTopBoards: ['BK0448', 'BK0420'],
        yesterdayTopBoards: ['BK0448'],
        todayScore: 80,
        diffusionRatio: 0.85,
      });
      expect(res.type).toBe('diffusion');
    });
  });
});
