// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import SectorDetail from '../SectorDetail';
import * as sectorDetailApi from '../../api/sectorDetail';

describe('pages/SectorDetail: 板块详情页组合与功能验收 (AC001~AC006)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('AC001 & AC002: 正常渲染板块标题、代码、数据时间、指数涨跌幅、家数、成分股列表与返回入口', async () => {
    vi.spyOn(sectorDetailApi, 'fetchBoardDetailQuote').mockResolvedValueOnce({
      code: 'BK0475',
      name: '银行',
      changePct: 1.35,
      price: 1024.5,
      upCount: 38,
      downCount: 3,
      flatCount: 1,
      sourceQuoteTime: null,
      fetchedAt: 1728541825000,
      timeLabelType: 'fetch_time',
      timeDisplay: '获取时间 14:30:25',
      isFallbackFetchTime: true,
    });

    vi.spyOn(sectorDetailApi, 'fetchBoardConstituents').mockResolvedValueOnce({
      boardCode: 'BK0475',
      total: 100,
      up: [
        { code: '601398', name: '工商银行', price: 6.2, changePct: 1.5 },
      ],
      down: [
        { code: '600036', name: '招商银行', price: 38.5, changePct: -0.8 },
      ],
      flat: [],
      isTruncated: true,
      sampleSummary: '展示前 2 只 / 共 100 只成分股',
      fetchedAt: 1728541825000,
    });

    render(
      <MemoryRouter initialEntries={['/sector/BK0475']}>
        <Routes>
          <Route path="/sector/:boardCode" element={<SectorDetail />} />
        </Routes>
      </MemoryRouter>
    );

    // 验证返回入口 (AC002)
    expect(screen.getByRole('button', { name: /返回/i })).toBeDefined();

    // 等待行情数据渲染
    await waitFor(() => {
      expect(screen.getByText('银行')).toBeDefined();
    });

    // 验证代码与时间语义 (AC002, AC005)
    expect(screen.getByText('BK0475')).toBeDefined();
    expect(screen.getByText(/获取时间 14:30:25/)).toBeDefined();

    // 验证指数涨跌幅与家数 (AC002)
    expect(screen.getByText('+1.35%')).toBeDefined();
    expect(screen.getByText(/涨 38/)).toBeDefined();
    expect(screen.getByText(/跌 3/)).toBeDefined();

    // 验证成分股列表与截取范围显式说明 (AC004)
    expect(screen.getByText('工商银行')).toBeDefined();
    expect(screen.getByText('招商银行')).toBeDefined();
    expect(screen.getByText('展示前 2 只 / 共 100 只成分股')).toBeDefined();

    // 验证成分股可点击进入个股详情链接 (AC003)
    const icbcLink = screen.getByText('工商银行').closest('a');
    expect(icbcLink).not.toBeNull();
    expect(icbcLink?.getAttribute('href')).toBe('/stock/601398');
  });

  it('AC004: 当成分股全量展示时，显式标明展示全部成分股', async () => {
    vi.spyOn(sectorDetailApi, 'fetchBoardDetailQuote').mockResolvedValueOnce({
      code: 'BK0980',
      name: '5G通信',
      changePct: -0.52,
      price: null,
      upCount: 12,
      downCount: 20,
      flatCount: null,
      sourceQuoteTime: null,
      fetchedAt: 1728541825000,
      timeLabelType: 'fetch_time',
      timeDisplay: '获取时间 14:35:00',
      isFallbackFetchTime: true,
    });

    vi.spyOn(sectorDetailApi, 'fetchBoardConstituents').mockResolvedValueOnce({
      boardCode: 'BK0980',
      total: 2,
      up: [{ code: '000063', name: '中兴通讯', price: 28.5, changePct: 2.1 }],
      down: [{ code: '600050', name: '中国联通', price: 4.8, changePct: -1.0 }],
      flat: [],
      isTruncated: false,
      sampleSummary: '展示全部 2 只成分股',
      fetchedAt: 1728541825000,
    });

    render(
      <MemoryRouter initialEntries={['/sector/BK0980']}>
        <Routes>
          <Route path="/sector/:boardCode" element={<SectorDetail />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('5G通信')).toBeDefined();
    });

    expect(screen.getByText('展示全部 2 只成分股')).toBeDefined();
    expect(screen.getByText('-0.52%')).toBeDefined();
  });

  it('行情失败而成分股成功时，显示行情失败重试且成分股列表正常呈现 (AC006)', async () => {
    vi.spyOn(sectorDetailApi, 'fetchBoardDetailQuote').mockRejectedValueOnce(
      new Error('板块行情接口超时')
    );

    vi.spyOn(sectorDetailApi, 'fetchBoardConstituents').mockResolvedValueOnce({
      boardCode: 'BK0475',
      total: 1,
      up: [{ code: '601398', name: '工商银行', price: 6.2, changePct: 1.5 }],
      down: [],
      flat: [],
      isTruncated: false,
      sampleSummary: '展示全部 1 只成分股',
      fetchedAt: 1728541825000,
    });

    render(
      <MemoryRouter initialEntries={['/sector/BK0475']}>
        <Routes>
          <Route path="/sector/:boardCode" element={<SectorDetail />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText(/板块行情拉取失败：板块行情接口超时/)).toBeDefined();
    });

    // 成分股不受行情失败击穿
    expect(screen.getByText('工商银行')).toBeDefined();
    expect(screen.getByRole('button', { name: /重试行情/i })).toBeDefined();
  });

  it('成分股失败而行情成功时，显示成分股失败重试且行情卡片正常呈现 (AC006)', async () => {
    vi.spyOn(sectorDetailApi, 'fetchBoardDetailQuote').mockResolvedValueOnce({
      code: 'BK0475',
      name: '银行',
      changePct: 1.1,
      price: null,
      upCount: 20,
      downCount: 10,
      flatCount: null,
      sourceQuoteTime: null,
      fetchedAt: 1728541825000,
      timeLabelType: 'fetch_time',
      timeDisplay: '获取时间 14:30:25',
      isFallbackFetchTime: true,
    });

    vi.spyOn(sectorDetailApi, 'fetchBoardConstituents').mockRejectedValueOnce(
      new Error('成分股数据解析失败')
    );

    render(
      <MemoryRouter initialEntries={['/sector/BK0475']}>
        <Routes>
          <Route path="/sector/:boardCode" element={<SectorDetail />} />
        </Routes>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText('银行')).toBeDefined();
    });

    expect(screen.getByText(/成分股数据获取失败：成分股数据解析失败/)).toBeDefined();
    expect(screen.getByRole('button', { name: /重试成分股/i })).toBeDefined();
  });
});
