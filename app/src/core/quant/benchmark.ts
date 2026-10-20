/**
 * 轻量量化 + AI 分析闭环 v2.2 - 基准选择与多周期超额 (RS) 对齐计算引擎
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 纯量化逻辑计算，无 DOM / UI 副作用，严格按相同交易日期计算超额
 */

import { computeReturn, computeRS } from './metrics';

export interface BenchmarkResolution {
  benchmarkCode: string;
  benchmarkName: string;
}

/**
 * 依据标的代码与板块确定适用的真实基准指数
 * 1. 创业板 (30xxxx) -> 创业板指 sz399006
 * 2. 科创板 (688xxx) -> 科创50 sh000688
 * 3. 北交所 (8xxxxx / 4xxxxx / 92xxxx) -> 北证50 bj899050
 * 4. 沪深主板 / 默认 -> 沪深300 sh000300 (与 PRODUCTION_MARKET_INDEX_CODE 一致)
 * 5. 场内 ETF (5xxxxx / 15xxxx / 16xxxx / 18xxxx) -> 沪深300 sh000300 作为全市场贝塔基准
 */
export function resolveBenchmarkForTarget(
  targetId: string,
  targetType: string = 'stock',
  _sectorCode?: string
): BenchmarkResolution {
  const clean = targetId.replace(/^(sh|sz|bj)/i, '');

  if (targetType === 'sector') {
    return { benchmarkCode: 'sh000300', benchmarkName: '沪深300' };
  }

  // 创业板
  if (/^30\d{4}$/.test(clean)) {
    return { benchmarkCode: 'sz399006', benchmarkName: '创业板指' };
  }

  // 科创板
  if (/^688\d{3}$/.test(clean)) {
    return { benchmarkCode: 'sh000688', benchmarkName: '科创50' };
  }

  // 北交所
  if (/^(8\d{5}|4\d{5}|92\d{4})$/.test(clean)) {
    return { benchmarkCode: 'bj899050', benchmarkName: '北证50' };
  }

  // 默认使用全市场核心基准：沪深300
  return { benchmarkCode: 'sh000300', benchmarkName: '沪深300' };
}

export interface BarWithDate {
  date?: string;
  tradeDate?: string;
  close: number;
}

export interface AlignedReturnsAndRSResult {
  stockReturns: Record<number, number | null>;
  benchmarkReturns: Record<number, number | null>;
  rs: Record<number, number | null>;
  isBenchmarkAligned: boolean;
  benchmarkCode: string;
  benchmarkName: string;
}

/**
 * 按相同交易日期精确对齐计算个股收益、基准收益与相对超额 RS
 * @param stockBars 个股日K序列（按时间升序排列）
 * @param benchmarkBars 基准日K序列（按时间升序排列）
 * @param benchmarkInfo 基准元数据
 * @param periods 统计周期数组，默认 [1, 3, 5, 10, 20]
 */
export function computeAlignedReturnsAndRS(
  stockBars: BarWithDate[],
  benchmarkBars: BarWithDate[] | null | undefined,
  benchmarkInfo: BenchmarkResolution,
  periods: number[] = [1, 3, 5, 10, 20]
): AlignedReturnsAndRSResult {
  const stockReturns: Record<number, number | null> = {};
  const benchmarkReturns: Record<number, number | null> = {};
  const rs: Record<number, number | null> = {};

  const nStock = stockBars.length;
  if (nStock === 0) {
    for (const p of periods) {
      stockReturns[p] = null;
      benchmarkReturns[p] = null;
      rs[p] = null;
    }
    return {
      stockReturns,
      benchmarkReturns,
      rs,
      isBenchmarkAligned: false,
      benchmarkCode: benchmarkInfo.benchmarkCode,
      benchmarkName: benchmarkInfo.benchmarkName,
    };
  }

  const latestStockBar = stockBars[nStock - 1];
  const t0Date = latestStockBar.tradeDate || latestStockBar.date;

  // 1. 建立基准日期索引
  const benchmarkDateMap = new Map<string, number>();
  if (benchmarkBars && benchmarkBars.length > 0) {
    for (const b of benchmarkBars) {
      const d = b.tradeDate || b.date;
      if (d && typeof b.close === 'number' && b.close > 0) {
        benchmarkDateMap.set(d, b.close);
      }
    }
  }

  const t0BenchClose = t0Date ? benchmarkDateMap.get(t0Date) : undefined;
  let hasValidBenchmark = typeof t0BenchClose === 'number' && t0BenchClose > 0;

  // 2. 对每个周期计算同日期对齐收益与超额
  for (const k of periods) {
    // 个股收益
    let sRet: number | null = null;
    if (nStock >= k + 1) {
      const prevStockBar = stockBars[nStock - 1 - k];
      sRet = computeReturn(latestStockBar.close, prevStockBar.close);
    }
    stockReturns[k] = sRet;

    // 基准收益与超额：必须同日期对齐
    let bRet: number | null = null;
    let alignedRS: number | null = null;

    if (hasValidBenchmark && nStock >= k + 1) {
      const prevStockBar = stockBars[nStock - 1 - k];
      const tkDate = prevStockBar.tradeDate || prevStockBar.date;
      const tkBenchClose = tkDate ? benchmarkDateMap.get(tkDate) : undefined;

      if (typeof tkBenchClose === 'number' && tkBenchClose > 0 && typeof t0BenchClose === 'number') {
        bRet = computeReturn(t0BenchClose, tkBenchClose);
        if (sRet !== null && bRet !== null) {
          alignedRS = computeRS(sRet, bRet);
        }
      }
    }

    benchmarkReturns[k] = bRet;
    rs[k] = alignedRS;
  }

  return {
    stockReturns,
    benchmarkReturns,
    rs,
    isBenchmarkAligned: hasValidBenchmark,
    benchmarkCode: benchmarkInfo.benchmarkCode,
    benchmarkName: benchmarkInfo.benchmarkName,
  };
}

export interface SectorRSAlignmentDates {
  stockT0Date?: string; // 个股最新交易日 (YYYY-MM-DD)
  stockTkDate?: string; // 个股 N 日前对应交易日 (YYYY-MM-DD)
}

/**
 * 按相同交易日期对齐计算板块与基准的收益与超额
 * 若指定了 alignmentDates（个股权威起止交易日）：
 * 严格核验板块日K与大盘日K是否均在该具体日期存在有效收盘价；若任一日缺失，则收益与超额严格为 null。
 */
export function computeAlignedSectorRS(
  sectorBars: BarWithDate[],
  benchmarkBars: BarWithDate[] | null | undefined,
  period = 5,
  alignmentDates?: SectorRSAlignmentDates
): { sectorReturn: number | null; sectorRs: number | null; isAligned: boolean } {
  const n = sectorBars.length;
  if (n < period + 1) {
    return { sectorReturn: null, sectorRs: null, isAligned: false };
  }

  const isValidPrice = (p: unknown): p is number =>
    typeof p === 'number' && Number.isFinite(p) && p > 0;

  // 1. 若显式传入了 alignmentDates 参数（alignmentDates !== undefined）：
  // 说明调用方请求了指定日期权威窗口同窗对齐。
  if (alignmentDates !== undefined) {
    const rawT0 = alignmentDates?.stockT0Date?.trim();
    const rawTk = alignmentDates?.stockTkDate?.trim();

    // 显式传入了窗口对象但缺少任一有效日期（如空对象、缺少字段、空字符串），严格返回三项不可判断，绝不回退自选窗口！
    if (!rawT0 || !rawTk) {
      return { sectorReturn: null, sectorRs: null, isAligned: false };
    }

    const targetT0 = rawT0.slice(0, 10);
    const targetTk = rawTk.slice(0, 10);

    const sectorDateMap = new Map<string, number>();
    for (const b of sectorBars) {
      const d = (b.tradeDate || b.date || '').slice(0, 10);
      if (d && isValidPrice(b.close)) {
        sectorDateMap.set(d, b.close);
      }
    }

    const secCloseT0 = sectorDateMap.get(targetT0);
    const secCloseTk = sectorDateMap.get(targetTk);

    // 板块端点校验：必须在指定日期存在且为有限正数
    if (!isValidPrice(secCloseT0) || !isValidPrice(secCloseTk)) {
      return { sectorReturn: null, sectorRs: null, isAligned: false };
    }

    const sectorReturn = computeReturn(secCloseT0, secCloseTk);
    if (sectorReturn === null || !Number.isFinite(sectorReturn)) {
      return { sectorReturn: null, sectorRs: null, isAligned: false };
    }

    if (!benchmarkBars || benchmarkBars.length === 0) {
      return { sectorReturn: null, sectorRs: null, isAligned: false };
    }

    const benchDateMap = new Map<string, number>();
    for (const b of benchmarkBars) {
      const d = (b.tradeDate || b.date || '').slice(0, 10);
      if (d && isValidPrice(b.close)) {
        benchDateMap.set(d, b.close);
      }
    }

    const benchCloseT0 = benchDateMap.get(targetT0);
    const benchCloseTk = benchDateMap.get(targetTk);

    // 基准端点校验：必须在指定日期存在且为有限正数
    if (!isValidPrice(benchCloseT0) || !isValidPrice(benchCloseTk)) {
      return { sectorReturn: null, sectorRs: null, isAligned: false };
    }

    const benchReturn = computeReturn(benchCloseT0, benchCloseTk);
    if (benchReturn === null || !Number.isFinite(benchReturn)) {
      return { sectorReturn: null, sectorRs: null, isAligned: false };
    }

    const sectorRs = computeRS(sectorReturn, benchReturn);
    if (sectorRs === null || !Number.isFinite(sectorRs)) {
      return { sectorReturn: null, sectorRs: null, isAligned: false };
    }

    return { sectorReturn, sectorRs, isAligned: true };
  }

  // 2. 未指定具体对齐日期时（真正省略参数 alignmentDates === undefined，向后兼容）：按末根和末 N 根推算
  const latestBar = sectorBars[n - 1];
  const prevBar = sectorBars[n - 1 - period];
  if (!isValidPrice(latestBar.close) || !isValidPrice(prevBar.close)) {
    return { sectorReturn: null, sectorRs: null, isAligned: false };
  }

  const sectorReturn = computeReturn(latestBar.close, prevBar.close);
  if (sectorReturn === null || !Number.isFinite(sectorReturn)) {
    return { sectorReturn: null, sectorRs: null, isAligned: false };
  }

  if (!benchmarkBars || benchmarkBars.length === 0) {
    return { sectorReturn, sectorRs: null, isAligned: false };
  }

  const benchmarkDateMap = new Map<string, number>();
  for (const b of benchmarkBars) {
    const d = (b.tradeDate || b.date || '').slice(0, 10);
    if (d && isValidPrice(b.close)) {
      benchmarkDateMap.set(d, b.close);
    }
  }

  const t0Date = (latestBar.tradeDate || latestBar.date || '').slice(0, 10);
  const tkDate = (prevBar.tradeDate || prevBar.date || '').slice(0, 10);
  const t0Close = t0Date ? benchmarkDateMap.get(t0Date) : undefined;
  const tkClose = tkDate ? benchmarkDateMap.get(tkDate) : undefined;

  if (isValidPrice(t0Close) && isValidPrice(tkClose)) {
    const benchReturn = computeReturn(t0Close, tkClose);
    if (benchReturn !== null && Number.isFinite(benchReturn)) {
      const sectorRs = computeRS(sectorReturn, benchReturn);
      if (sectorRs !== null && Number.isFinite(sectorRs)) {
        return { sectorReturn, sectorRs, isAligned: true };
      }
    }
  }

  return { sectorReturn, sectorRs: null, isAligned: false };
}
