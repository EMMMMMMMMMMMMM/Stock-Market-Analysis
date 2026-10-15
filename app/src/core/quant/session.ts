import { computeVolumeRatioClose, computeVolumeRatioIntraday } from './metrics';

export type QuantMarketSession = 'preopen' | 'intraday' | 'close';

/** 默认已知上海市场法定休市日列表（2026 年） */
export const KNOWN_SHANGHAI_HOLIDAYS = [
  '2026-09-25',
  '2026-10-01',
  '2026-10-02',
  '2026-10-05',
  '2026-10-06',
  '2026-10-07',
];

export interface MarketSessionInfo {
  session: QuantMarketSession;
  isTradingDay: boolean;
  timeStr: string;
  triggerPriceType: 'last' | 'close';
  tradeDate: string;                   // 独立日历计算的目标交易日 YYYY-MM-DD
  latestCompletedTradeDate: string;    // 最近一个已确认收盘的交易日 YYYY-MM-DD
  minuteOfDay: number;                 // 上海时间当日已过分钟数
}

/**
 * 将指定 Date 对象转换为上海本地时间（UTC+8）
 */
export function toShanghaiDate(d = new Date()): Date {
  const utc = d.getTime() + d.getTimezoneOffset() * 60000;
  return new Date(utc + 3600000 * 8);
}

/**
 * 格式化为 YYYY-MM-DD 字符串
 */
export function formatYMD(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 判定指定日期是否为上海市场 A 股交易日（周一至周五，且非法定节假日）
 */
export function isShanghaiTradingDay(d: Date, holidays = KNOWN_SHANGHAI_HOLIDAYS): boolean {
  const dayOfWeek = d.getDay();
  if (dayOfWeek === 0 || dayOfWeek === 6) return false;
  const ymd = formatYMD(d);
  return !holidays.includes(ymd);
}

/**
 * 回溯获取指定时间之前最近一个已完结的交易日
 */
export function getLatestCompletedTradingDate(d = new Date(), holidays = KNOWN_SHANGHAI_HOLIDAYS): string {
  const cur = toShanghaiDate(d);
  // 从昨天开始向前搜索（若当前尚未到收盘，则需取前一交易日）
  cur.setDate(cur.getDate() - 1);
  for (let i = 0; i < 30; i++) {
    if (isShanghaiTradingDay(cur, holidays)) {
      return formatYMD(cur);
    }
    cur.setDate(cur.getDate() - 1);
  }
  return formatYMD(cur);
}

/**
 * 依据上海市场交易日历与时间独立确定当前交易时段与目标交易日
 */
export function getShanghaiMarketSession(now = new Date(), holidays = KNOWN_SHANGHAI_HOLIDAYS): MarketSessionInfo {
  const shTime = toShanghaiDate(now);
  const todayStr = formatYMD(shTime);
  const isTodayTradingDay = isShanghaiTradingDay(shTime, holidays);

  const h = shTime.getHours();
  const m = shTime.getMinutes();
  const timeStr = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const minuteOfDay = h * 60 + m;

  // 1. 周末或法定节假日休市
  if (!isTodayTradingDay) {
    const latestCompleted = getLatestCompletedTradingDate(now, holidays);
    return {
      session: 'close',
      isTradingDay: false,
      timeStr,
      triggerPriceType: 'close',
      tradeDate: latestCompleted,
      latestCompletedTradeDate: latestCompleted,
      minuteOfDay,
    };
  }

  // 2. 工作日 09:15 之前：开盘前
  if (minuteOfDay < 9 * 60 + 15) {
    const latestCompleted = getLatestCompletedTradingDate(now, holidays);
    return {
      session: 'preopen',
      isTradingDay: true,
      timeStr,
      triggerPriceType: 'last',
      tradeDate: todayStr,
      latestCompletedTradeDate: latestCompleted,
      minuteOfDay,
    };
  }

  // 3. 工作日 09:15 ~ 15:00：盘中时段（午休仍属盘中）
  if (minuteOfDay <= 15 * 60) {
    const latestCompleted = getLatestCompletedTradingDate(now, holidays);
    return {
      session: 'intraday',
      isTradingDay: true,
      timeStr,
      triggerPriceType: 'last',
      tradeDate: todayStr,
      latestCompletedTradeDate: latestCompleted,
      minuteOfDay,
    };
  }

  // 4. 工作日 15:00 之后：收盘态
  return {
    session: 'close',
    isTradingDay: true,
    timeStr,
    triggerPriceType: 'close',
    tradeDate: todayStr,
    latestCompletedTradeDate: todayStr,
    minuteOfDay,
  };
}

export interface DailyKCompletionCheckInput {
  session: QuantMarketSession;
  isTradingDay: boolean;
  targetTradeDate: string;
  latestBarDate: string | null;
  latestBarVolume?: number;
  serverCloseScanDate?: string | null; // 服务端 15:05 收盘扫描落盘日期 (YYYY-MM-DD)
  minuteOfDay?: number;                // 当日已过分钟数 (如 15:01 = 901)
}

export interface DailyKCompletionResult {
  isDailyKComplete: boolean;
  reason:
    | 'complete_history'
    | 'complete_close_scan'
    | 'complete_post_market'
    | 'pending_intraday'
    | 'pending_close_data'
    | 'source_delayed'
    | 'no_data';
  cutoffDate: string | null;
}

/**
 * 严格判定日K数据是否确已完成收盘落盘：
 * - 排除自循环依赖：仅凭 latestBarDate === tradeDate 且 volume > 0 绝不能视为完成；
 * - 非交易日或历史日：若 latestBarDate 匹配目标已完结日，属于已完成历史日K；
 * - 交易日收盘态：必须经服务端收盘扫描确认或到达 15:30 盘后清算时间；15:01 尚未确认时必须判定为 pending_close_data；
 * - 行情源滞后一天时判定为 source_delayed 并明确截止日期。
 */
export function checkDailyKCompletion(input: DailyKCompletionCheckInput): DailyKCompletionResult {
  const { session, isTradingDay, targetTradeDate, latestBarDate, latestBarVolume, serverCloseScanDate } = input;

  if (!latestBarDate) {
    return { isDailyKComplete: false, reason: 'no_data', cutoffDate: null };
  }

  const cleanLastDate = latestBarDate.slice(0, 10);
  const cleanTargetDate = targetTradeDate.slice(0, 10);

  if (typeof latestBarVolume === 'number' && latestBarVolume <= 0) {
    return { isDailyKComplete: false, reason: 'pending_close_data', cutoffDate: cleanLastDate };
  }

  // 盘中或盘前：日K尚未形成完整收盘柱
  if (session === 'intraday' || session === 'preopen') {
    return { isDailyKComplete: false, reason: 'pending_intraday', cutoffDate: cleanLastDate };
  }

  // 收盘态：非交易日（周末/假期），目标日为已完结的前一交易日
  if (!isTradingDay) {
    if (cleanLastDate >= cleanTargetDate) {
      return { isDailyKComplete: true, reason: 'complete_history', cutoffDate: cleanLastDate };
    }
    return { isDailyKComplete: false, reason: 'source_delayed', cutoffDate: cleanLastDate };
  }

  // 收盘态：交易日（今日收盘）
  if (cleanLastDate < cleanTargetDate) {
    // 今日日K尚未返回，行情源延迟
    return { isDailyKComplete: false, reason: 'source_delayed', cutoffDate: cleanLastDate };
  }

  // cleanLastDate === cleanTargetDate：今日日K已返回，核验是否经服务端权威落盘确认
  if (serverCloseScanDate && serverCloseScanDate.slice(0, 10) === cleanTargetDate) {
    // 经服务端 15:05 收盘扫描落盘确认
    return { isDailyKComplete: true, reason: 'complete_close_scan', cutoffDate: cleanLastDate };
  }

  // 未经服务端收盘扫描确认前（含 15:01 刚收盘或 15:30 数据源延迟未完结）：严格判定为未完成收盘
  return { isDailyKComplete: false, reason: 'pending_close_data', cutoffDate: cleanLastDate };
}

export interface VolumeRatioEvaluationInput {
  session: QuantMarketSession;
  timeStr: string;
  dailyBars: { volume?: number; tradeDate?: string; date?: string; close?: number }[];
  currentIntradayVolume?: number | null; // 盘中最新累计成交量（手）
  currentTradeDate?: string;             // 当前交易日 YYYY-MM-DD
  isFullDayArrived?: boolean;            // 收盘后当日完整日K是否已到达落盘
}

export interface VolumeRatioEvaluationResult {
  volumeRatio5dClose: number | null;
  volumeRatioIntraday: number | null;
  volumeRatioSource: 'baseline' | 'linear_fallback' | 'close';
}

/**
 * 严格按交易时段隔离量比计算：
 * - 盘中 (intraday)：volumeRatio5dClose 恒为 null，排除当日未完结日K后，基于真实分钟累计量计算 volumeRatioIntraday；
 * - 收盘 (close)：volumeRatioIntraday 恒为 null，仅当明确确认完整日线到达且样本充足时计算 volumeRatio5dClose。
 */
export function evaluateVolumeRatios(input: VolumeRatioEvaluationInput): VolumeRatioEvaluationResult {
  const { session, timeStr, dailyBars, currentIntradayVolume, currentTradeDate, isFullDayArrived } = input;
  const n = dailyBars.length;

  if (session === 'intraday') {
    // 盘中时段：收盘量比必须为 null
    let vrIntraday: number | null = null;
    let vrSource: 'baseline' | 'linear_fallback' = 'baseline';

    if (n >= 5 && typeof currentIntradayVolume === 'number' && currentIntradayVolume > 0) {
      // 严格排除当日未走完的日K：
      // 若最后一根日K日期等于当前交易日，则视为今日未完结日K，排除它后取前5根历史完整日K
      let completedBars = dailyBars;
      if (currentTradeDate && n > 0) {
        const lastBar = dailyBars[n - 1];
        const lastBarDate = (lastBar.tradeDate || lastBar.date || '').slice(0, 10);
        if (lastBarDate === currentTradeDate.slice(0, 10)) {
          completedBars = dailyBars.slice(0, n - 1);
        }
      }

      if (completedBars.length >= 5) {
        const prev5Bars = completedBars.slice(-5);
        const prev5AvgVol = prev5Bars.reduce((sum, b) => sum + (b.volume || 0), 0) / 5;
        if (prev5AvgVol > 0) {
          const res = computeVolumeRatioIntraday(currentIntradayVolume, prev5AvgVol, timeStr);
          vrIntraday = res.volumeRatio;
          vrSource = res.source;
        }
      }
    }

    return {
      volumeRatio5dClose: null,
      volumeRatioIntraday: vrIntraday,
      volumeRatioSource: vrSource,
    };
  }

  if (session === 'close') {
    // 收盘时段：盘中量比必须为 null
    let vrClose: number | null = null;
    // 严格校验 isFullDayArrived === true（坚决移除 isFullDayArrived !== false 假默认到达）
    if (isFullDayArrived === true && n >= 6) {
      const latestBar = dailyBars[n - 1];
      const lastBarDate = (latestBar.tradeDate || latestBar.date || '').slice(0, 10);
      const isDateMatch = !currentTradeDate || lastBarDate === currentTradeDate.slice(0, 10);

      if (isDateMatch) {
        const prev5Bars = dailyBars.slice(-6, -1);
        const prev5AvgVol = prev5Bars.reduce((sum, b) => sum + (b.volume || 0), 0) / 5;
        if (typeof latestBar.volume === 'number' && latestBar.volume > 0 && prev5AvgVol > 0) {
          vrClose = computeVolumeRatioClose(latestBar.volume, prev5AvgVol);
        }
      }
    }

    return {
      volumeRatio5dClose: vrClose,
      volumeRatioIntraday: null,
      volumeRatioSource: 'close',
    };
  }

  // 开盘前 (preopen)
  return {
    volumeRatio5dClose: null,
    volumeRatioIntraday: null,
    volumeRatioSource: 'baseline',
  };
}

/**
 * 严格按交易时段选择当前有效量比并校验有限非负数
 * 盘中 (intraday) 仅取 volumeRatioIntraday，收盘 (close) 仅取 volumeRatio5dClose，不跨时段借用
 * 非有限数 (NaN/Infinity) 或负数均视作缺项返回 null
 */
export function resolveSessionVolumeRatio(
  metrics: { volumeRatioIntraday?: number | null; volumeRatio5dClose?: number | null } | null | undefined,
  session?: QuantMarketSession | string | null
): number | null {
  if (!metrics) return null;
  const raw =
    session === 'intraday'
      ? metrics.volumeRatioIntraday
      : session === 'close'
      ? metrics.volumeRatio5dClose
      : (metrics.volumeRatio5dClose ?? metrics.volumeRatioIntraday);

  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

export interface SectorCloseVolumeRatioInput {
  session?: QuantMarketSession | string | null;
  sectorBars: { tradeDate?: string; date?: string; volume?: number }[];
  targetTradeDate: string;
  isFullDayArrived?: boolean;
}

/**
 * 计算板块收盘量比（纯函数）：
 * - 仅在 session === 'close' 且 isFullDayArrived === true 时计算，未完结或非收盘返回 null；
 * - 校验末根板块日K日期必须与 targetTradeDate 严格一致，旧日/未来日均返回 null；
 * - 校验前5根历史完整日K日期单调递增，每一根成交量必须为正有限数，不得补0；
 * - 若不足样本或任一量无效，返回 null。
 */
export function computeSectorCloseVolumeRatio(input: SectorCloseVolumeRatioInput): number | null {
  const { session, sectorBars, targetTradeDate, isFullDayArrived } = input;
  if (session !== 'close' || isFullDayArrived !== true) {
    return null;
  }
  const n = sectorBars?.length || 0;
  if (n < 6 || !targetTradeDate) {
    return null;
  }

  const cleanTargetDate = targetTradeDate.slice(0, 10);
  const latestBar = sectorBars[n - 1];
  const lastBarDate = (latestBar.tradeDate || latestBar.date || '').slice(0, 10);
  if (lastBarDate !== cleanTargetDate) {
    return null;
  }

  const latestVol = latestBar.volume;
  if (typeof latestVol !== 'number' || !Number.isFinite(latestVol) || latestVol <= 0) {
    return null;
  }

  const prev5Bars = sectorBars.slice(n - 6, n - 1);
  let prevDate = '';
  let sumVol = 0;

  for (const bar of prev5Bars) {
    const curDate = (bar.tradeDate || bar.date || '').slice(0, 10);
    // 日期必须单调递增且不得重复，且必须早于目标交易日
    if (!curDate || (prevDate && curDate <= prevDate) || curDate >= cleanTargetDate) {
      return null;
    }
    prevDate = curDate;

    const vol = bar.volume;
    if (typeof vol !== 'number' || !Number.isFinite(vol) || vol <= 0) {
      return null;
    }
    sumVol += vol;
  }

  const avgVol = sumVol / 5;
  if (avgVol <= 0) return null;

  return computeVolumeRatioClose(latestVol, avgVol);
}
