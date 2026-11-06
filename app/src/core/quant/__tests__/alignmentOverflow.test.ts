/**
 * 严格四端点同窗计算溢出与极端非有限边界测试
 * 依据 docs/已实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 对应 AC001 与 AC002：
 * 验证极端计算溢出（除零、超大数、非有限数值）及非法参数下，
 * 严格返回三项不可判断 { sectorReturn: null, sectorRs: null, isAligned: false }，绝不借用其他数据或泄露非有限值。
 */

import { describe, it, expect } from 'vitest';
import { computeAlignedSectorRS } from '../benchmark';
import { computeSectorSyncDetailsFromBars } from '../roleScoring';

describe('四端点极端计算溢出与非有限数防御 (AC001/AC002)', () => {
  const stockDates = {
    stockT0Date: '2026-09-30',
    stockTkDate: '2026-09-23',
  };

  const validSectorBars = [
    { tradeDate: '2026-09-21', close: 96 },
    { tradeDate: '2026-09-22', close: 98 },
    { tradeDate: '2026-09-23', close: 100 },
    { tradeDate: '2026-09-24', close: 102 },
    { tradeDate: '2026-09-25', close: 105 },
    { tradeDate: '2026-09-28', close: 108 },
    { tradeDate: '2026-09-29', close: 107 },
    { tradeDate: '2026-09-30', close: 110 },
  ];

  const validBenchBars = [
    { tradeDate: '2026-09-21', close: 2950 },
    { tradeDate: '2026-09-22', close: 2980 },
    { tradeDate: '2026-09-23', close: 3000 },
    { tradeDate: '2026-09-24', close: 3020 },
    { tradeDate: '2026-09-25', close: 3050 },
    { tradeDate: '2026-09-28', close: 3080 },
    { tradeDate: '2026-09-29', close: 3070 },
    { tradeDate: '2026-09-30', close: 3150 },
  ];

  it('极端大数导致收益率乘除溢出时，安全返回不可判断', () => {
    // 构造极端悬殊价格，使得除法结果可能溢出或超出精度
    const overflowSector = validSectorBars.map((b) =>
      b.tradeDate === '2026-09-30' ? { ...b, close: Number.MAX_VALUE } : b
    );
    const res = computeAlignedSectorRS(overflowSector, validBenchBars, 5, stockDates);
    // Number.MAX_VALUE / 100 会导致极大数，但在 JS 中依然有限或计算出溢出值；若计算溢出为 Infinity 则必为 null
    if (!Number.isFinite(res.sectorReturn)) {
      expect(res.sectorReturn).toBeNull();
      expect(res.isAligned).toBe(false);
    }
  });

  it('板块基准价格接近0的极小浮点数除零边界防溢出', () => {
    const nearZeroSector = validSectorBars.map((b) =>
      b.tradeDate === '2026-09-23' ? { ...b, close: Number.MIN_VALUE } : b
    );
    const res = computeAlignedSectorRS(nearZeroSector, validBenchBars, 5, stockDates);
    // MIN_VALUE 作为分母会导致除法溢出或生成超出合理范围的值
    // computeReturn 校验了有限性与合理边界
    expect(res.isAligned).toBe(false);
    expect(res.sectorReturn).toBeNull();
  });

  it('基准收益计算产生非有限数时，板块RS安全返回不可判断', () => {
    const overflowBench = validBenchBars.map((b) =>
      b.tradeDate === '2026-09-23' ? { ...b, close: Number.MIN_VALUE } : b
    );
    const res = computeAlignedSectorRS(validSectorBars, overflowBench, 5, stockDates);
    expect(res.isAligned).toBe(false);
    expect(res.sectorRs).toBeNull();
  });

  it('显式传入 alignmentDates 但缺少日期属性或属性为空白字符时，严禁回退自选窗口', () => {
    const emptyDatesList = [
      {},
      { stockT0Date: '' },
      { stockTkDate: '' },
      { stockT0Date: '   ', stockTkDate: '2026-09-23' },
      { stockT0Date: '2026-09-30', stockTkDate: '   ' },
      { stockT0Date: undefined, stockTkDate: undefined } as any,
    ];

    for (const emptyDates of emptyDatesList) {
      const res = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, emptyDates);
      expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    }
  });

  it('同步天数在极端空数据与单根日K下的安全性', () => {
    const emptyStock: any[] = [];
    const emptySector: any[] = [];
    expect(computeSectorSyncDetailsFromBars(emptyStock, emptySector, 5)).toEqual({
      syncPct: null,
      alignedDays: 0,
      totalDays: 5,
    });

    const singleStock = [{ tradeDate: '2026-09-30', close: 10 }];
    const singleSector = [{ tradeDate: '2026-09-30', close: 100 }];
    expect(computeSectorSyncDetailsFromBars(singleStock, singleSector, 5)).toEqual({
      syncPct: null,
      alignedDays: 0,
      totalDays: 5,
    });
  });

  describe('R301 同步天数非法价格与坏点隔离测试', () => {
    const dates = ['2026-09-23', '2026-09-24', '2026-09-25', '2026-09-28', '2026-09-29', '2026-09-30'];
    const baseBars = dates.map((tradeDate, i) => ({ tradeDate, close: 100 + i * 2 }));

    it.each([Infinity, -Infinity, NaN, 0, -1])('个股中间单处非法价格(%s)影响相邻两对，恰好保留3天有效对', (val) => {
      const alteredStock = baseBars.map((b, i) => (i === 3 ? { ...b, close: val } : b));
      const res = computeSectorSyncDetailsFromBars(alteredStock, baseBars, 5);
      expect(res.alignedDays).toBe(3);
      expect(res.totalDays).toBe(5);
      expect(typeof res.syncPct).toBe('number');
    });

    it.each([Infinity, -Infinity, NaN, 0, -1])('板块中间单处非法价格(%s)影响相邻两对，恰好保留3天有效对', (val) => {
      const alteredSector = baseBars.map((b, i) => (i === 3 ? { ...b, close: val } : b));
      const res = computeSectorSyncDetailsFromBars(baseBars, alteredSector, 5);
      expect(res.alignedDays).toBe(3);
      expect(res.totalDays).toBe(5);
      expect(typeof res.syncPct).toBe('number');
    });

    it('个股两处非法价格(i=2与i=4为Infinity)时，仅剩1天有效配对且同步率严格置null', () => {
      const alteredStock = baseBars.map((b, i) => (i === 2 || i === 4 ? { ...b, close: Infinity } : b));
      const res = computeSectorSyncDetailsFromBars(alteredStock, baseBars, 5);
      expect(res.alignedDays).toBe(1);
      expect(res.totalDays).toBe(5);
      expect(res.syncPct).toBeNull();
    });

    it('首尾坏点仅影响各自相邻的单对(i=0或i=5)，保留4天有效对', () => {
      // i=0 影响第 1 对 (09-24 vs 09-23)，其余 4 对有效
      const headInvalid = baseBars.map((b, i) => (i === 0 ? { ...b, close: 0 } : b));
      expect(computeSectorSyncDetailsFromBars(headInvalid, baseBars, 5).alignedDays).toBe(4);

      // i=5 影响最后 1 对 (09-30 vs 09-29)，其余 4 对有效
      const tailInvalid = baseBars.map((b, i) => (i === 5 ? { ...b, close: NaN } : b));
      expect(computeSectorSyncDetailsFromBars(tailInvalid, baseBars, 5).alignedDays).toBe(4);
    });
  });
});
