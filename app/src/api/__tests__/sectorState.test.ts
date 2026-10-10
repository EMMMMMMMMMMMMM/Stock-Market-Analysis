import { describe, expect, it, vi } from 'vitest';
import {
  createInitialSectorResourcesState,
  setResourceLoading,
  setResourceSuccess,
  setResourceError,
  resetResourceState,
  SectorResourceManager,
  type SectorCatalogResult,
  type SectorDetailQuote,
  type SectorConstituentsResult,
  type SectorChainData,
} from '../sectorState';

describe('api/sectorState: 板块四类资源独立加载、正常与失败重试状态契约 (AC006, ISSUE-002)', () => {
  const mockCatalogData: SectorCatalogResult = {
    boards: [{ code: 'BK0475', name: '银行', kind: 'industry' }],
    industryCount: 1,
    conceptCount: 0,
    updatedAt: 1700000000000,
  };

  const mockQuoteData: SectorDetailQuote = {
    code: 'BK0475',
    name: '银行',
    changePct: 1.25,
    price: null,
    upCount: 35,
    downCount: 5,
    flatCount: null,
    sourceQuoteTime: null,
    fetchedAt: 1700000000000,
    timeLabelType: 'fetch_time',
    timeDisplay: '获取时间 14:30:00',
    isFallbackFetchTime: true,
  };

  const mockConstituentsData: SectorConstituentsResult = {
    boardCode: 'BK0475',
    total: 42,
    up: [{ code: '601398', name: '工商银行', price: 6.2, changePct: 1.5 }],
    down: [],
    flat: [],
    isTruncated: false,
    sampleSummary: '展示全部 42 只成分股',
    fetchedAt: 1700000000000,
  };

  const mockChainData: SectorChainData = {
    boardOrStockCode: '601398',
    chain: [
      {
        rawName: '储蓄存款吸收',
        normalizedTerms: ['储蓄存款吸收'],
        resolution: {
          query: '储蓄存款吸收',
          status: 'exact',
          matchedBoard: { code: 'BK0475', name: '银行', matchType: 'exact', relevance: 100 },
          candidates: [{ code: 'BK0475', name: '银行', matchType: 'exact', relevance: 100 }],
        },
        hasBoard: true,
      },
    ],
    source: 'local',
  };

  it('初始状态契约：四类资源各自具备独立的 idle 状态', () => {
    const state = createInitialSectorResourcesState();
    expect(state.catalog.status).toBe('idle');
    expect(state.catalog.data).toBeNull();
    expect(state.catalog.error).toBeNull();

    expect(state.quote.status).toBe('idle');
    expect(state.constituents.status).toBe('idle');
    expect(state.chain.status).toBe('idle');
  });

  it('纯函数 Reducer：单资源状态更新不污染其他资源', () => {
    let state = createInitialSectorResourcesState();

    // catalog 进入 loading
    state = setResourceLoading(state, 'catalog');
    expect(state.catalog.status).toBe('loading');
    expect(state.quote.status).toBe('idle'); // 其他资源保持 idle

    // catalog 成功
    state = setResourceSuccess(state, 'catalog', mockCatalogData);
    expect(state.catalog.status).toBe('success');
    expect(state.catalog.data?.industryCount).toBe(1);

    // quote 失败，发生网络错误
    state = setResourceError(state, 'quote', '行情拉取超时');
    expect(state.quote.status).toBe('error');
    expect(state.quote.error).toBe('行情拉取超时');
    expect(state.quote.retryCount).toBe(1);

    // 核心断言：已成功的 catalog 数据完好无损，未被 quote 失败覆盖或清空 (ISSUE-002)
    expect(state.catalog.status).toBe('success');
    expect(state.catalog.data?.boards[0].code).toBe('BK0475');

    // 重置 quote 恢复 idle
    state = resetResourceState(state, 'quote');
    expect(state.quote.status).toBe('idle');
    expect(state.catalog.status).toBe('success');
  });

  it('SectorResourceManager: 单项加载、状态订阅与单项失败强隔离 (AC006)', async () => {
    const fetchCatalog = vi.fn().mockResolvedValue(mockCatalogData);
    const fetchQuote = vi.fn().mockResolvedValue(mockQuoteData);
    const fetchConstituents = vi.fn().mockRejectedValue(new Error('成分股数据源连接被重置'));
    const fetchChain = vi.fn().mockResolvedValue(mockChainData);

    const manager = new SectorResourceManager({
      catalog: fetchCatalog,
      quote: fetchQuote,
      constituents: fetchConstituents,
      chain: fetchChain,
    });

    const emittedStatuses: string[] = [];
    manager.subscribe((s) => {
      emittedStatuses.push(`${s.constituents.status}`);
    });

    // 1. 先加载 catalog 和 quote
    await manager.load('catalog');
    await manager.load('quote');

    const s1 = manager.getState();
    expect(s1.catalog.status).toBe('success');
    expect(s1.quote.status).toBe('success');
    expect(s1.constituents.status).toBe('idle');

    // 2. 加载 constituents（故意失败）
    await manager.load('constituents');

    const s2 = manager.getState();
    expect(s2.constituents.status).toBe('error');
    expect(s2.constituents.error).toContain('成分股数据源连接被重置');
    expect(s2.constituents.retryCount).toBe(1);

    // 核心隔离断言：catalog 与 quote 状态依然为 success，数据毫无破损
    expect(s2.catalog.status).toBe('success');
    expect(s2.catalog.data?.industryCount).toBe(1);
    expect(s2.quote.status).toBe('success');
    expect(s2.quote.data?.code).toBe('BK0475');
  });

  it('SectorResourceManager: 支持单项独立重试 (retry)，失败恢复后不影响其他资源 (AC006)', async () => {
    let constituentsAttempts = 0;
    const fetchConstituents = vi.fn().mockImplementation(async () => {
      constituentsAttempts++;
      if (constituentsAttempts === 1) {
        throw new Error('首次拉取网络抖动');
      }
      return mockConstituentsData;
    });

    const manager = new SectorResourceManager({
      catalog: vi.fn().mockResolvedValue(mockCatalogData),
      constituents: fetchConstituents,
    });

    // 预先拉取 catalog 成功
    await manager.load('catalog');
    expect(manager.getState().catalog.status).toBe('success');

    // 首次拉取 constituents 失败
    await manager.load('constituents');
    expect(manager.getState().constituents.status).toBe('error');
    expect(manager.getState().constituents.error).toBe('首次拉取网络抖动');

    // 触发单项重试 (retry)
    await manager.retry('constituents');

    const finalState = manager.getState();
    expect(finalState.constituents.status).toBe('success');
    expect(finalState.constituents.data?.total).toBe(42);
    expect(finalState.constituents.error).toBeNull();
    expect(finalState.constituents.retryCount).toBe(1);

    // 再次确认 catalog 没有被重复拉取或重置
    expect(finalState.catalog.status).toBe('success');
  });

  it('SectorResourceManager: loadAll 并行拉取全量资源，独立容错 (AC006)', async () => {
    const manager = new SectorResourceManager({
      catalog: vi.fn().mockResolvedValue(mockCatalogData),
      quote: vi.fn().mockResolvedValue(mockQuoteData),
      constituents: vi.fn().mockRejectedValue(new Error('接口限流')),
      chain: vi.fn().mockResolvedValue(mockChainData),
    });

    // 并行拉取全部资源
    await manager.loadAll();

    const state = manager.getState();
    expect(state.catalog.status).toBe('success');
    expect(state.quote.status).toBe('success');
    expect(state.chain.status).toBe('success');

    // 仅 constituents 处于 error
    expect(state.constituents.status).toBe('error');
    expect(state.constituents.error).toBe('接口限流');
  });

  it('ISSUE-002: 第一次 quote load 挂起，第二次 quote load 成功后，再 resolve 第一次，断言最终状态仍为第二次数据', async () => {
    let resolveFirstQuote!: (val: SectorDetailQuote) => void;
    const slowFirstPromise = new Promise<SectorDetailQuote>((resolve) => {
      resolveFirstQuote = resolve;
    });

    const quoteSecond: SectorDetailQuote = {
      ...mockQuoteData,
      code: 'BK0980',
      name: '5G概念',
      changePct: 3.88,
    };

    let callCount = 0;
    const fetchQuote = vi.fn().mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return slowFirstPromise; // 第一次慢请求挂起
      }
      return Promise.resolve(quoteSecond); // 第二次快请求立即返回
    });

    const manager = new SectorResourceManager({ quote: fetchQuote });

    // 1. 发起第一次请求（挂起）
    const p1 = manager.load('quote');
    expect(manager.getState().quote.status).toBe('loading');

    // 2. 发起第二次请求（快速成功）
    const p2 = manager.load('quote');
    await p2;

    expect(manager.getState().quote.status).toBe('success');
    expect(manager.getState().quote.data?.code).toBe('BK0980');
    expect(manager.getState().quote.data?.name).toBe('5G概念');

    // 3. 此时第一次慢请求迟到 resolve
    resolveFirstQuote({
      ...mockQuoteData,
      code: 'BK0475',
      name: '迟到的银行数据',
      changePct: 0.1,
    });
    const res1 = await p1;

    // 核心断言：第一次慢请求的结果被静默丢弃 (返回 null)，最终状态坚决保持第二次的新数据！(ISSUE-002)
    expect(res1).toBeNull();
    const finalState = manager.getState();
    expect(finalState.quote.status).toBe('success');
    expect(finalState.quote.data?.code).toBe('BK0980');
    expect(finalState.quote.data?.name).toBe('5G概念');
    expect(finalState.quote.data?.changePct).toBe(3.88);
  });

  it('ISSUE-002: 切换板块作用域 (scopeId) 立即废弃旧在途请求，防止跨板块污染', async () => {
    let resolveOldBoard!: (val: SectorDetailQuote) => void;
    const oldPromise = new Promise<SectorDetailQuote>((resolve) => {
      resolveOldBoard = resolve;
    });

    const fetchQuote = vi.fn().mockImplementation((signal?: AbortSignal) => {
      if (signal?.aborted) return Promise.reject(new Error('Aborted'));
      return oldPromise;
    });

    const manager = new SectorResourceManager({ quote: fetchQuote }, undefined, 'BK0475');

    // 在 BK0475 上发起请求
    const pOld = manager.load('quote', { scopeId: 'BK0475' });
    expect(manager.getState().quote.status).toBe('loading');

    // 用户快速切换到新板块 BK0980
    manager.setScopeId('BK0980');
    expect(manager.getState().quote.status).toBe('idle');
    expect(manager.getScopeId()).toBe('BK0980');

    // 旧请求迟到 resolve
    resolveOldBoard(mockQuoteData);
    await pOld;

    // 核心断言：旧板块数据坚决不写入新板块作用域
    expect(manager.getState().quote.data).toBeNull();
    expect(manager.getState().quote.status).toBe('idle');
  });
});
