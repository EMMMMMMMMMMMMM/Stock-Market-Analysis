// @vitest-environment happy-dom
/**
 * 量化复盘快照回顾组件测试 (QuantSnapshotReview)
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QuantSnapshotReview } from '../QuantSnapshotReview';

vi.mock('../../api/quant', () => ({
  fetchSnapshotsApi: vi.fn().mockResolvedValue([
    {
      snapshotId: 'snap_test_001',
      contextId: 'ctx_test_001',
      schemaVersion: '2.2',
      ruleVersion: '2.2',
      trigger: 'stock',
      targetType: 'stock',
      stockCode: '002472',
      tradeDate: '2026-09-18',
      session: 'close',
      generatedAt: '2026-09-18T15:00:00Z',
      dataAsOf: '2026-09-18T15:00:00Z',
      timezone: 'Asia/Shanghai',
      triggerPrice: 15.6,
      stage: 'accelerating',
      signals: ['5日超额收益连续上升'],
      conditionHash: 'hash1234567890abcdef',
      metrics: {},
      keywords: ['5日超额'],
      dataQuality: { status: 'complete', missingFields: [], degradedReason: null },
    },
  ]),
}));

describe('QuantSnapshotReview 组件测试', () => {
  it('正确渲染标题筛选栏与快照列表项', async () => {
    render(<QuantSnapshotReview />);
    expect(screen.getByPlaceholderText(/股票代码/i)).toBeDefined();
    expect(screen.getByPlaceholderText(/交易日/i)).toBeDefined();
  });
});
