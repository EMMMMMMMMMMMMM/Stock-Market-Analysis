/**
 * 全局共享类型定义与 K 线周期聚合（2026-08-28 由 mock/data.ts 迁移精简，模拟数据生成器已移除）
 */

/** 单只股票基础信息 */
export interface StockInfo {
  code: string;
  name: string;
  price?: number;      // 已废弃入库：自选列表行情由 3s 轮询实时拉取，文件不再存静态快照
  changePct?: number;  // 涨跌幅 %（同上，实时拉取）
  volumeRatio?: number;// 量比（同上，实时拉取）
  turnover?: number;   // 换手率 %（同上，实时拉取）
  group: string;       // 分组（'' 表示未分组）
  signal: 'B' | 'S' | null; // B/S 信号
}

/** K 线单根数据 */
export interface KLineItem {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** K 线周期 */
export type Period = 'day' | 'week' | 'month' | 'year';

/** 按周期聚合日 K（周/月/年） */
export function aggregateKLine(items: KLineItem[], period: Period): KLineItem[] {
  if (period === 'day') return items;
  const keyOf = (d: string) => {
    if (period === 'week') {
      // ISO 周起始（周一），纯 UTC 计算，与本机时区无关（与后端 isoWeekKey 同规则）
      const dt = new Date(`${d.slice(0, 10)}T00:00:00Z`);
      const day = (dt.getUTCDay() + 6) % 7;
      dt.setUTCDate(dt.getUTCDate() - day);
      return dt.toISOString().slice(0, 10);
    }
    if (period === 'month') return d.slice(0, 7);
    return d.slice(0, 4);
  };
  const map = new Map<string, KLineItem>();
  for (const it of items) {
    const k = keyOf(it.date);
    const prev = map.get(k);
    if (!prev) {
      map.set(k, { ...it });
    } else {
      prev.high = Math.max(prev.high, it.high);
      prev.low = Math.min(prev.low, it.low);
      prev.close = it.close;
      prev.volume += it.volume;
    }
  }
  return [...map.values()];
}

/** B/S 信号触发源（3O 画像：RSI 类正贡献、KDJ 类为最大噪声源，供分级展示） */
export type SignalSource = 'MACD' | 'KDJ' | 'RSI';

/** B/S 信号点（由 indicators.realSignals 基于真实指标计算得出） */
export interface SignalPoint {
  date: string;
  type: 'B' | 'S';
  price: number;
  reason: string;
  /** 触发数值明细（如 "K 75.8→67.2 跌破 D 70.8"），供 tooltip 审计信号依据 */
  detail?: string;
  /** 结构化触发源（多源合并信号含多值），供 KDJ-only 弱化展示判定 */
  sources?: SignalSource[];
}

/** 我的交易标记（账户交易记录映射到图表：K 线各周期与分时；圈形 B/S 徽章与信号三角区分） */
export interface TradeMark {
  date: string;              // YYYY-MM-DD
  time?: string;             // HH:mm（可选，分时图精确定位用；无则按首分钟）
  direction: 'buy' | 'sell';
  price: number;
  qty: number;
}

/** 盘中量价异动标记（surgeAlerts 事件映射到图表：黄系闪电徽章，与交易圈徽章/信号三角三方区分） */
export interface SurgeMarker {
  date: string;          // YYYY-MM-DD（事件日，K 线归属用）
  time: string;          // HH:mm（事件时刻，分时槽位定位用）
  dir: 'up' | 'down';    // 事件方向（急涨/急跌）
  summary: string;       // 悬浮摘要（如「10:23 急涨 量比6.2 +4.5%」）
}

/** 分时单点数据（9:30~15:00 每分钟一根，共 240 根） */
export interface IntradayItem {
  time: string;   // HH:mm
  price: number;  // 最新价
  avg: number;    // 均价线（累计成交额/累计量）
  volume: number; // 该分钟成交量（手）
  prevClose: number; // 昨收（冗余存储便于渲染）
  date?: string;  // 交易日（YYYY-MM-DD），用于校验盘中与跨日分时归属
}

/** 资金流向（净流入金额单位万元、占比单位百分点；字段序与东财 fflow 接口一致：主力/小单/中单/大单/超大单） */
export interface FundFlowDay {
  date: string;       // YYYY-MM-DD
  main: number;      // 主力净流入（超大单+大单）
  superLarge: number; // 超大单净流入
  large: number;      // 大单净流入
  mid: number;        // 中单净流入
  small: number;      // 小单净流入
  mainPct?: number;   // 主力净流入占比 %（卖出协议熔断判定用）
  smallPct?: number;  // 小单净流入占比 %（吸筹形态判定用）
}
