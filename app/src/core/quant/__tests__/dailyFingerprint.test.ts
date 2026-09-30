import { describe, expect, it } from 'vitest';
import { dailyBarFingerprint } from '../dailyFingerprint';

describe('完整日 K 指纹', () => {
  it('开高低收量或日期任一变化均生成新版本', () => {
    const base = { date: '2026-09-30', open: 10, high: 11, low: 9, close: 10.5, volume: 1000 };
    const original = dailyBarFingerprint(base);
    expect(dailyBarFingerprint({ ...base })).toBe(original);
    expect(dailyBarFingerprint({ ...base, open: 10.1 })).not.toBe(original);
    expect(dailyBarFingerprint({ ...base, high: 11.1 })).not.toBe(original);
    expect(dailyBarFingerprint({ ...base, low: 8.9 })).not.toBe(original);
    expect(dailyBarFingerprint({ ...base, close: 10.6 })).not.toBe(original);
    expect(dailyBarFingerprint({ ...base, volume: 1001 })).not.toBe(original);
    expect(dailyBarFingerprint({ ...base, date: '2026-10-08' })).not.toBe(original);
  });
});
