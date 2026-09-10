/**
 * StockCenter fmtNum 行情数字安全格式化单元测试：
 * 覆盖正常数字（含后缀）、缺失字段 undefined、NaN/Infinity 非有限值兜底；
 * 白屏 bug（存量自选记录无数字字段 + 行情接口不可达时裸调 toFixed 崩溃）的页面数据流由浏览器自动化验证覆盖。
 */
import { describe, expect, test } from 'vitest';
import { fmtNum } from '../StockCenter';

describe('fmtNum · 行情数字安全格式化', () => {
  test('正常数字：两位小数，可带后缀', () => {
    expect(fmtNum(1.05)).toBe('1.05');
    expect(fmtNum(5.73, '%')).toBe('5.73%');
    expect(fmtNum(-0.5)).toBe('-0.50');
    expect(fmtNum(0)).toBe('0.00');
  });

  test('字段缺失（存量记录无数字字段）：显示 — 占位', () => {
    expect(fmtNum(undefined)).toBe('—');
    expect(fmtNum(undefined, '%')).toBe('—');
  });

  test('非有限值（东财停牌字符串占位经换算产生 NaN）：显示 — 占位', () => {
    expect(fmtNum(Number.NaN)).toBe('—');
    expect(fmtNum(Number.POSITIVE_INFINITY)).toBe('—');
    expect(fmtNum(Number.NEGATIVE_INFINITY, '%')).toBe('—');
  });
});
