/**
 * 板块与产业链四类异步资源状态管理契约 (api/sectorState.ts)
 * 职责：
 * 维护板块目录 (catalog)、行情 (quote)、成分股 (constituents)、产业链 (chain)
 * 四类资源的独立加载/成功/失败重试状态，严格失败隔离与数据保护 (AC006)
 */
import type { SectorCatalogResult } from './sectorNavigation';
import type { SectorDetailQuote, SectorConstituentsResult } from './sectorDetail';
import type { ChainNodeMapping } from '../core/sectorNavigation';

export type { SectorCatalogResult, SectorDetailQuote, SectorConstituentsResult };

/** 异步资源状态类型 */
export type AsyncResourceStatus = 'idle' | 'loading' | 'success' | 'error';

/** 单一异步资源状态容器 */
export interface AsyncResourceState<T> {
  status: AsyncResourceStatus;
  data: T | null;
  error: string | null;
  updatedAt: number | null;
  retryCount: number;
}

/** 四类受管资源类型键 (AC006) */
export type SectorResourceKey = 'catalog' | 'quote' | 'constituents' | 'chain';

/** 产业链资源数据模型 */
export interface SectorChainData {
  boardOrStockCode: string;
  chain: ChainNodeMapping[];
  source?: 'local' | 'ai' | 'heuristic';
}

/** 资源键到数据类型的映射 */
export interface SectorResourceDataMap {
  catalog: SectorCatalogResult;
  quote: SectorDetailQuote;
  constituents: SectorConstituentsResult;
  chain: SectorChainData;
}

/** 四类板块资源组合状态 */
export interface SectorResourcesState {
  catalog: AsyncResourceState<SectorCatalogResult>;
  quote: AsyncResourceState<SectorDetailQuote>;
  constituents: AsyncResourceState<SectorConstituentsResult>;
  chain: AsyncResourceState<SectorChainData>;
}

/** 初始化单资源状态 */
export function createInitialResourceState<T>(initialData: T | null = null): AsyncResourceState<T> {
  return {
    status: 'idle',
    data: initialData,
    error: null,
    updatedAt: null,
    retryCount: 0,
  };
}

/** 初始化四类资源组合状态 */
export function createInitialSectorResourcesState(): SectorResourcesState {
  return {
    catalog: createInitialResourceState<SectorCatalogResult>(),
    quote: createInitialResourceState<SectorDetailQuote>(),
    constituents: createInitialResourceState<SectorConstituentsResult>(),
    chain: createInitialResourceState<SectorChainData>(),
  };
}

/** 纯函数状态流转：设置加载中 */
export function setResourceLoading<K extends SectorResourceKey>(
  state: SectorResourcesState,
  key: K,
): SectorResourcesState {
  const current = state[key];
  return {
    ...state,
    [key]: {
      ...current,
      status: 'loading',
      error: null,
    },
  };
}

/** 纯函数状态流转：设置成功 */
export function setResourceSuccess<K extends SectorResourceKey>(
  state: SectorResourcesState,
  key: K,
  data: SectorResourceDataMap[K],
): SectorResourcesState {
  const current = state[key];
  return {
    ...state,
    [key]: {
      ...current,
      status: 'success',
      data,
      error: null,
      updatedAt: Date.now(),
    },
  };
}

/** 纯函数状态流转：设置失败（严格隔离其他资源，已有成功数据不被意外清空） */
export function setResourceError<K extends SectorResourceKey>(
  state: SectorResourcesState,
  key: K,
  error: string,
): SectorResourcesState {
  const current = state[key];
  return {
    ...state,
    [key]: {
      ...current,
      status: 'error',
      error,
      retryCount: current.retryCount + 1,
    },
  };
}

/** 纯函数状态流转：重置指定资源 */
export function resetResourceState<K extends SectorResourceKey>(
  state: SectorResourcesState,
  key: K,
): SectorResourcesState {
  return {
    ...state,
    [key]: createInitialResourceState(),
  };
}

/** 资源数据加载器字典 */
export type SectorResourceFetchers = {
  [K in SectorResourceKey]?: (signal?: AbortSignal) => Promise<SectorResourceDataMap[K]>;
};

/**
 * 板块多资源状态契约管理器 (AC006, ISSUE-002)
 * 职责：
 * 1. 维护 catalog、quote、constituents、chain 独立加载与成功/失败重试
 * 2. 保证单项失败互不污染，重试独立触发
 * 3. 严格丢弃慢旧请求，防止较慢的旧请求覆盖较新的状态
 * 4. 支持换目标 (scopeId) 隔离与主动中止在途请求
 */
export class SectorResourceManager {
  private state: SectorResourcesState;
  private fetchers: SectorResourceFetchers;
  private listeners = new Set<(state: SectorResourcesState) => void>();
  private seqMap = new Map<SectorResourceKey, number>();
  private inFlight = new Map<SectorResourceKey, object>();
  private abortControllers = new Map<SectorResourceKey, AbortController>();
  private currentScopeId: string | null = null;

  constructor(
    fetchers: SectorResourceFetchers = {},
    initialState?: SectorResourcesState,
    scopeId?: string,
  ) {
    this.fetchers = { ...fetchers };
    this.state = initialState ?? createInitialSectorResourcesState();
    this.currentScopeId = scopeId ?? null;
  }

  getState(): SectorResourcesState {
    return this.state;
  }

  getScopeId(): string | null {
    return this.currentScopeId;
  }

  /**
   * 切换目标作用域（如换板块代码或换股），立即作废旧请求并重置状态 (AC006, ISSUE-002)
   */
  setScopeId(scopeId: string, resetState = true): void {
    if (this.currentScopeId === scopeId) return;
    this.currentScopeId = scopeId;
    this.abortAll();
    // 递增所有序号，使任何未完成的旧异步任务彻底失效
    for (const key of ['catalog', 'quote', 'constituents', 'chain'] as SectorResourceKey[]) {
      this.seqMap.set(key, (this.seqMap.get(key) ?? 0) + 1);
    }
    if (resetState) {
      this.state = createInitialSectorResourcesState();
      this.emit();
    }
  }

  /**
   * 中止所有或指定在途请求
   */
  abortAll(): void {
    for (const ctrl of this.abortControllers.values()) {
      ctrl.abort();
    }
    this.abortControllers.clear();
    this.inFlight.clear();
  }

  subscribe(listener: (state: SectorResourcesState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  setFetcher<K extends SectorResourceKey>(
    key: K,
    fetcher: (signal?: AbortSignal) => Promise<SectorResourceDataMap[K]>,
  ): void {
    (this.fetchers as Record<string, unknown>)[key] = fetcher;
  }

  /**
   * 加载或重试指定资源 (单项重试入口，AC006)
   * 具备请求序号校验与当前任务核验，较慢的旧请求迟到返回时坚决丢弃，绝不覆盖新数据 (ISSUE-002)
   */
  async load<K extends SectorResourceKey>(
    key: K,
    options?: { signal?: AbortSignal; scopeId?: string },
  ): Promise<SectorResourceDataMap[K] | null> {
    const fetcher = this.fetchers[key];
    if (!fetcher) {
      throw new Error(`未注册资源加载器: ${key}`);
    }

    if (options?.scopeId && options.scopeId !== this.currentScopeId) {
      this.currentScopeId = options.scopeId;
    }
    const boundScopeId = this.currentScopeId;

    // 递增请求序号
    const seq = (this.seqMap.get(key) ?? 0) + 1;
    this.seqMap.set(key, seq);

    // 中止当前 key 已有的在途控制器
    const prevCtrl = this.abortControllers.get(key);
    if (prevCtrl) {
      prevCtrl.abort();
    }
    const ctrl = new AbortController();
    this.abortControllers.set(key, ctrl);

    // 联动外部 signal
    let removeExternalAbortListener: (() => void) | undefined;
    if (options?.signal) {
      if (options.signal.aborted) {
        ctrl.abort();
      } else {
        const onAbort = () => ctrl.abort();
        options.signal.addEventListener('abort', onAbort, { once: true });
        removeExternalAbortListener = () => options.signal!.removeEventListener('abort', onAbort);
      }
    }

    this.state = setResourceLoading(this.state, key);
    this.emit();

    const taskToken = {};
    this.inFlight.set(key, taskToken);

    const task: Promise<SectorResourceDataMap[K] | null> = (async () => {
      try {
        const data = await fetcher(ctrl.signal);

        // 核心校验：若已有更新请求发出、任务非当前任务、作用域变更或已被中断，则坚决丢弃迟到响应 (ISSUE-002)
        if (
          this.seqMap.get(key) !== seq ||
          this.inFlight.get(key) !== taskToken ||
          this.currentScopeId !== boundScopeId ||
          ctrl.signal.aborted
        ) {
          return null;
        }

        this.state = setResourceSuccess(this.state, key, data);
        this.emit();
        return data;
      } catch (err: unknown) {
        // 核心校验：旧请求失败同样丢弃，绝不污染新状态
        if (
          this.seqMap.get(key) !== seq ||
          this.inFlight.get(key) !== taskToken ||
          this.currentScopeId !== boundScopeId ||
          ctrl.signal.aborted
        ) {
          return null;
        }

        const msg = err instanceof Error ? err.message : String(err);
        this.state = setResourceError(this.state, key, msg);
        this.emit();
        return null;
      } finally {
        removeExternalAbortListener?.();
        if (this.inFlight.get(key) === taskToken) {
          this.inFlight.delete(key);
        }
        if (this.abortControllers.get(key) === ctrl) {
          this.abortControllers.delete(key);
        }
      }
    })();

    return task;
  }

  /** 单项失败重试入口 (AC006) */
  async retry<K extends SectorResourceKey>(
    key: K,
    options?: { signal?: AbortSignal; scopeId?: string },
  ): Promise<SectorResourceDataMap[K] | null> {
    return this.load(key, options);
  }

  /** 并行全量加载（失败互不污染） */
  async loadAll(
    keys: SectorResourceKey[] = ['catalog', 'quote', 'constituents', 'chain'],
    options?: { signal?: AbortSignal; scopeId?: string },
  ): Promise<void> {
    await Promise.allSettled(keys.map((k) => this.load(k, options)));
  }
}
