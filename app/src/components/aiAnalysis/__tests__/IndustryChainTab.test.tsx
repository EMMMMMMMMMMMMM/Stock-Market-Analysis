// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import * as marketApi from '../../../api/market';
import { IndustryChainTab } from '../IndustryChainTab';
import type { AnalysisSnapshot } from '../../../core/quant';

const snapshot = { stockCode: '600519' } as AnalysisSnapshot;

describe('产业链的已知行业回退', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('远程行业查询失败时仍利用已知白酒行业展示三段拓扑', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { status: 'unavailable' } }),
    }));
    vi.spyOn(marketApi, 'fetchSector').mockRejectedValue(new Error('数据源超时'));

    const { getByText, queryByText } = render(
      <IndustryChainTab snapshot={snapshot} stockName="贵州茅台" industryName="白酒Ⅱ" />,
    );
    await waitFor(() => expect(getByText('白酒 产业链')).toBeTruthy());
    expect(getByText('上游原料')).toBeTruthy();
    expect(getByText('中游制造')).toBeTruthy();
    expect(getByText('下游终端')).toBeTruthy();
    expect(queryByText('当前个股暂无产业链拓扑')).toBeNull();
  });

  it('行业信息全无且接口失败时展示失败重试态', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { status: 'unavailable' } }),
    }));
    vi.spyOn(marketApi, 'fetchSector').mockRejectedValue(new Error('数据源超时'));

    const { getByText, getByRole, queryByText } = render(
      <IndustryChainTab snapshot={snapshot} stockName="贵州茅台" />,
    );
    await waitFor(() => expect(getByText('产业链拓扑加载失败')).toBeTruthy());
    expect(getByRole('button', { name: /重\s*试/ })).toBeTruthy();
    expect(queryByText('当前个股暂无产业链拓扑')).toBeNull();
  });
});
