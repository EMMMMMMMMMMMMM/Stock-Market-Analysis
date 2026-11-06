/**
 * 量化共振与时段量比边界定向测试 (resonanceEdge.test.ts)
 * 依据 docs/已实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md §十九 与 §6.2
 * 严格覆盖：
 * 1. determineQuantResonance 对 NaN/Infinity/负数/缺失输入的非法数据门控；
 * 2. computeSectorCloseVolumeRatio 的时段隔离、日期单调性、有效历史量与防补0校验；
 * 3. resolveSessionVolumeRatio 交易时段严格隔离与非有限值过滤。
 */

import { describe, it, expect } from 'vitest';
import {
  determineQuantResonance,
  computeSectorCloseVolumeRatio,
  resolveSessionVolumeRatio,
} from '../index';

describe('determineQuantResonance 极端与非法输入安全门控 (实现一)', () => {
  const baseValid = {
    stockReturn5d: 3.5,
    sectorReturn5d: 2.8,
    stockRs5d: 1.5,
    sectorRs5d: 0.8,
    stockVolumeRatio: 1.2,
    sectorVolumeRatio: 1.1,
  };

  it('正常有效输入能够正确识别为健康同步共振', () => {
    const res = determineQuantResonance(baseValid);
    expect(res.state).toBe('synchronous');
    expect(res.stateLabel).toBe('健康同步共振');
    expect(res.diffRs5d).toBe(0.7);
  });

  it('任一收益或 RS 输入为 NaN / Infinity 时，严格返回 not_computable', () => {
    // stockReturn5d 为 NaN
    expect(determineQuantResonance({ ...baseValid, stockReturn5d: NaN }).state).toBe('not_computable');
    // sectorReturn5d 为 Infinity
    expect(determineQuantResonance({ ...baseValid, sectorReturn5d: Infinity }).state).toBe('not_computable');
    // stockRs5d 为 -Infinity
    expect(determineQuantResonance({ ...baseValid, stockRs5d: -Infinity }).state).toBe('not_computable');
    // sectorRs5d 为 NaN
    expect(determineQuantResonance({ ...baseValid, sectorRs5d: NaN }).state).toBe('not_computable');
  });

  it('任一量比输入为 NaN / Infinity / -Infinity 时，严格返回 not_computable', () => {
    // stockVolumeRatio 为 NaN
    const nanStock = determineQuantResonance({ ...baseValid, stockVolumeRatio: NaN });
    expect(nanStock.state).toBe('not_computable');
    expect(nanStock.reasons[0]).toContain('缺少个股或板块真实量比数据');

    // sectorVolumeRatio 为 Infinity
    const infSector = determineQuantResonance({ ...baseValid, sectorVolumeRatio: Infinity });
    expect(infSector.state).toBe('not_computable');
    expect(infSector.reasons[0]).toContain('缺少个股或板块真实量比数据');

    // stockVolumeRatio 为 -Infinity
    expect(determineQuantResonance({ ...baseValid, stockVolumeRatio: -Infinity }).state).toBe('not_computable');
  });

  it('量比为负数或非法类型时，严格返回 not_computable', () => {
    expect(determineQuantResonance({ ...baseValid, stockVolumeRatio: -0.1 }).state).toBe('not_computable');
    expect(determineQuantResonance({ ...baseValid, sectorVolumeRatio: -1.0 }).state).toBe('not_computable');
    expect(determineQuantResonance({ ...baseValid, stockVolumeRatio: null }).state).toBe('not_computable');
    expect(determineQuantResonance({ ...baseValid, sectorVolumeRatio: undefined }).state).toBe('not_computable');
  });

  it('双方量比等于或高于放量阈值 1.05 时触发健康同步，低于 1.05 触发常规跟随', () => {
    // 双方均放量 1.05
    const resBoth105 = determineQuantResonance({
      ...baseValid,
      stockVolumeRatio: 1.05,
      sectorVolumeRatio: 1.05,
    });
    expect(resBoth105.state).toBe('synchronous');
    expect(resBoth105.reasons.some((r) => r.includes('双方量能同步增强'))).toBe(true);

    // 一方未达 1.05，属于常规跟随联动（走兜底同步）
    const resOneLow = determineQuantResonance({
      ...baseValid,
      stockVolumeRatio: 1.04,
      sectorVolumeRatio: 1.1,
    });
    expect(resOneLow.state).toBe('synchronous');
    expect(resOneLow.reasons.some((r) => r.includes('常规跟随联动'))).toBe(true);
  });
});

describe('computeSectorCloseVolumeRatio 严谨纯函数核验 (实现三)', () => {
  const targetDate = '2026-10-15';
  const valid6Bars = [
    { tradeDate: '2026-10-08', volume: 1000 },
    { tradeDate: '2026-10-09', volume: 1000 },
    { tradeDate: '2026-10-12', volume: 1000 },
    { tradeDate: '2026-10-13', volume: 1000 },
    { tradeDate: '2026-10-14', volume: 1000 },
    { tradeDate: '2026-10-15', volume: 1500 },
  ];

  it('收盘且明确完结时，按前5日均量正常计算板块量比', () => {
    const vr = computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: valid6Bars,
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    });
    // 1500 / 1000 = 1.5
    expect(vr).toBe(1.5);
  });

  it('非收盘时段或未明确完结 (isFullDayArrived !== true) 严格返回 null', () => {
    expect(computeSectorCloseVolumeRatio({
      session: 'intraday',
      sectorBars: valid6Bars,
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    })).toBeNull();

    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: valid6Bars,
      targetTradeDate: targetDate,
      isFullDayArrived: false,
    })).toBeNull();

    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: valid6Bars,
      targetTradeDate: targetDate,
      isFullDayArrived: undefined,
    })).toBeNull();
  });

  it('末根日期与目标交易日不符（旧日或未来日）严格返回 null', () => {
    const oldBars = [
      ...valid6Bars.slice(0, 5),
      { tradeDate: '2026-10-14', volume: 1500 },
    ];
    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: oldBars,
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    })).toBeNull();

    const futureBars = [
      ...valid6Bars.slice(0, 5),
      { tradeDate: '2026-10-16', volume: 1500 },
    ];
    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: futureBars,
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    })).toBeNull();
  });

  it('样本不足 6 根日K线时严格返回 null', () => {
    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: valid6Bars.slice(0, 5),
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    })).toBeNull();
  });

  it('前5根历史日K中日期逆序、重复或存在未来日严格返回 null', () => {
    // 重复日期
    const dupDateBars = [
      { tradeDate: '2026-10-08', volume: 1000 },
      { tradeDate: '2026-10-09', volume: 1000 },
      { tradeDate: '2026-10-09', volume: 1000 }, // 重复
      { tradeDate: '2026-10-13', volume: 1000 },
      { tradeDate: '2026-10-14', volume: 1000 },
      { tradeDate: '2026-10-15', volume: 1500 },
    ];
    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: dupDateBars,
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    })).toBeNull();

    // 乱序逆序
    const disorderBars = [
      { tradeDate: '2026-10-08', volume: 1000 },
      { tradeDate: '2026-10-12', volume: 1000 },
      { tradeDate: '2026-10-09', volume: 1000 }, // 倒退
      { tradeDate: '2026-10-13', volume: 1000 },
      { tradeDate: '2026-10-14', volume: 1000 },
      { tradeDate: '2026-10-15', volume: 1500 },
    ];
    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: disorderBars,
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    })).toBeNull();
  });

  it('任一历史量缺失、为0或非有限数严格返回 null（严禁以0补齐算伪量比）', () => {
    // 某一天 volume 为 0
    const zeroVolBars = [
      { tradeDate: '2026-10-08', volume: 1000 },
      { tradeDate: '2026-10-09', volume: 0 },
      { tradeDate: '2026-10-12', volume: 1000 },
      { tradeDate: '2026-10-13', volume: 1000 },
      { tradeDate: '2026-10-14', volume: 1000 },
      { tradeDate: '2026-10-15', volume: 1500 },
    ];
    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: zeroVolBars,
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    })).toBeNull();

    // 某一天 volume 为 undefined / NaN
    const nanVolBars = [
      { tradeDate: '2026-10-08', volume: 1000 },
      { tradeDate: '2026-10-09', volume: NaN as any },
      { tradeDate: '2026-10-12', volume: 1000 },
      { tradeDate: '2026-10-13', volume: 1000 },
      { tradeDate: '2026-10-14', volume: 1000 },
      { tradeDate: '2026-10-15', volume: 1500 },
    ];
    expect(computeSectorCloseVolumeRatio({
      session: 'close',
      sectorBars: nanVolBars,
      targetTradeDate: targetDate,
      isFullDayArrived: true,
    })).toBeNull();
  });
});

describe('resolveSessionVolumeRatio 时段严格隔离与数值合法性 (实现二)', () => {
  it('盘中 (intraday) 仅取 volumeRatioIntraday，即使收盘量比有效也不借用', () => {
    const vrIntra = resolveSessionVolumeRatio(
      { volumeRatioIntraday: 1.35, volumeRatio5dClose: 2.1 },
      'intraday'
    );
    expect(vrIntra).toBe(1.35);

    // 盘中时若 volumeRatioIntraday 为 null，收盘有值也严格返回 null
    const vrIntraNull = resolveSessionVolumeRatio(
      { volumeRatioIntraday: null, volumeRatio5dClose: 2.1 },
      'intraday'
    );
    expect(vrIntraNull).toBeNull();
  });

  it('收盘 (close) 仅取 volumeRatio5dClose，即使盘中量比有效也不借用', () => {
    const vrClose = resolveSessionVolumeRatio(
      { volumeRatioIntraday: 1.35, volumeRatio5dClose: 1.88 },
      'close'
    );
    expect(vrClose).toBe(1.88);

    // 收盘时若 volumeRatio5dClose 为 null，盘中有值也严格返回 null
    const vrCloseNull = resolveSessionVolumeRatio(
      { volumeRatioIntraday: 1.35, volumeRatio5dClose: null },
      'close'
    );
    expect(vrCloseNull).toBeNull();
  });

  it('非有限数 (NaN/Infinity) 或负数一律被过滤为 null', () => {
    expect(resolveSessionVolumeRatio({ volumeRatioIntraday: NaN }, 'intraday')).toBeNull();
    expect(resolveSessionVolumeRatio({ volumeRatio5dClose: Infinity }, 'close')).toBeNull();
    expect(resolveSessionVolumeRatio({ volumeRatio5dClose: -0.5 }, 'close')).toBeNull();
    expect(resolveSessionVolumeRatio(null, 'close')).toBeNull();
    expect(resolveSessionVolumeRatio(undefined, 'close')).toBeNull();
  });
});
