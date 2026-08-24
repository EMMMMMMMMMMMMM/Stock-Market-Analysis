/**
 * 模拟数据源（P0 阶段专用，P1 由 Node 服务 + 爬虫替换）
 */

/** 单只股票基础信息 */
export interface StockInfo {
  code: string;
  name: string;
  price: number;
  changePct: number;   // 涨跌幅 %
  volumeRatio: number; // 量比
  turnover: number;    // 换手率 %
  group: string;       // 分组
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

/** 自选股列表（模拟） */
export const WATCHLIST: StockInfo[] = [
  { code: '600519', name: '贵州茅台', price: 1486.20, changePct: 1.24, volumeRatio: 0.86, turnover: 0.42, group: '核心持仓', signal: null },
  { code: '002415', name: '海康威视', price: 29.86, changePct: -0.53, volumeRatio: 1.12, turnover: 0.88, group: '核心持仓', signal: 'S' },
  { code: '688981', name: '中芯国际', price: 52.34, changePct: 3.67, volumeRatio: 2.35, turnover: 3.21, group: '观察仓', signal: 'B' },
  { code: '300750', name: '宁德时代', price: 188.60, changePct: 2.15, volumeRatio: 1.67, turnover: 1.54, group: '观察仓', signal: 'B' },
  { code: '601899', name: '紫金矿业', price: 17.42, changePct: -1.32, volumeRatio: 0.94, turnover: 0.76, group: '打板池', signal: null },
];

/**
 * 生成一段确定性伪随机 K 线（seed 固定，刷新页面数据不变）
 */
export function genKLine(code: string, days = 120, base = 50): KLineItem[] {
  let seed = [...code].reduce((s, c) => s + c.charCodeAt(0), 0);
  const rand = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  const items: KLineItem[] = [];
  let close = base;
  const start = new Date();
  start.setDate(start.getDate() - days);
  for (let i = 0; i < days; i++) {
    start.setDate(start.getDate() + 1);
    const day = start.getDay();
    if (day === 0 || day === 6) continue; // 跳过周末
    const drift = (rand() - 0.48) * base * 0.028;
    const open = close + (rand() - 0.5) * base * 0.008;
    close = Math.max(base * 0.6, open + drift);
    const high = Math.max(open, close) * (1 + rand() * 0.012);
    const low = Math.min(open, close) * (1 - rand() * 0.012);
    items.push({
      date: start.toISOString().slice(0, 10),
      open: +open.toFixed(2),
      high: +high.toFixed(2),
      low: +low.toFixed(2),
      close: +close.toFixed(2),
      volume: Math.round((0.6 + rand() * 1.8) * 10000),
    });
  }
  return items;
}

/** K 线周期 */
export type Period = 'day' | 'week' | 'month' | 'year';

/** 按周期聚合日 K（周/月/年） */
export function aggregateKLine(items: KLineItem[], period: Period): KLineItem[] {
  if (period === 'day') return items;
  const keyOf = (d: string) => {
    const dt = new Date(d);
    if (period === 'week') {
      // ISO 周起始（周一）
      const day = (dt.getDay() + 6) % 7;
      dt.setDate(dt.getDate() - day);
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

/** B/S 信号点（模拟：随机标注几根 K 线） */
export interface SignalPoint {
  date: string;
  type: 'B' | 'S';
  price: number;
  reason: string;
}

export function genSignals(k: KLineItem[]): SignalPoint[] {
  const pts: SignalPoint[] = [];
  for (let i = 10; i < k.length - 5; i += 18) {
    const isB = (i / 18) % 2 === 0;
    pts.push({
      date: k[i].date,
      type: isB ? 'B' : 'S',
      price: isB ? k[i].low * 0.995 : k[i].high * 1.005,
      reason: isB ? 'MACD 金叉 + 放量突破 MA20' : 'RSI 超买 + 冲高回落',
    });
  }
  return pts;
}

/** 分时单点数据（9:30~15:00 每分钟一根，共 240 根） */
export interface IntradayItem {
  time: string;   // HH:mm
  price: number;  // 最新价
  avg: number;    // 均价线（累计成交额/累计量）
  volume: number; // 该分钟成交量（手）
  prevClose: number; // 昨收（冗余存储便于渲染）
}

/**
 * 生成一段确定性分时数据（seed 与代码绑定，刷新不变）
 */
export function genIntraday(code: string, base = 50): IntradayItem[] {
  let seed = [...code].reduce((s, c) => s + c.charCodeAt(0), 0) + 7;
  const rand = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  const items: IntradayItem[] = [];
  let price = base;
  let amtSum = 0;   // 累计成交额
  let volSum = 0;   // 累计成交量
  for (let i = 0; i < 240; i++) {
    // 交易时段：9:30-11:30 / 13:00-15:00（上午从 9:00 起偏移 30 分，下午从 13:00 起算）
    const h = i < 120 ? 9 + Math.floor((i + 30) / 60) : 13 + Math.floor((i - 120) / 60);
    const m = i < 120 ? (i + 30) % 60 : (i - 120) % 60;
    // 对称随机游走（无漂移）：价格围绕昨收上下波动，量柱红绿自然混合
    const drift = (rand() - 0.5) * base * 0.003;
    price = Math.max(base * 0.95, Math.min(base * 1.05, price + drift));
    const vol = Math.round((0.3 + rand() * 2.2) * 1000);
    amtSum += price * vol * 100;
    volSum += vol * 100;
    items.push({
      time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
      price: +price.toFixed(2),
      avg: +(amtSum / volSum).toFixed(3),
      volume: vol,
      prevClose: base,
    });
  }
  return items;
}

/** 资金流向（近 5 日主力净流入，单位万元） */
export interface FundFlowDay {
  date: string;
  main: number;      // 主力净流入（超大单+大单）
  superLarge: number; // 超大单
  large: number;      // 大单
  mid: number;        // 中单
  small: number;      // 小单
}

/** 生成确定性资金流向模拟数据（今日 + 近 4 日） */
export function genFundFlow(code: string): FundFlowDay[] {
  let seed = [...code].reduce((s, c) => s + c.charCodeAt(0), 0) + 31;
  const rand = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  const out: FundFlowDay[] = [];
  // 从今日往回取 5 个交易日（正确跳过周末，避免产生重复日期）
  const cursor = new Date();
  while (out.length < 5) {
    if (cursor.getDay() !== 0 && cursor.getDay() !== 6) {
      const superLarge = +((rand() - 0.45) * 8000).toFixed(0);
      const large = +((rand() - 0.45) * 5000).toFixed(0);
      const mid = +((rand() - 0.5) * 3000).toFixed(0);
      const small = +((rand() - 0.5) * 2500).toFixed(0);
      out.push({
        date: cursor.toISOString().slice(5, 10),
        superLarge, large, mid, small,
        main: +(superLarge + large).toFixed(0),
      });
    }
    cursor.setDate(cursor.getDate() - 1);
  }
  // 转为旧→新顺序，与原实现保持一致
  return out.reverse();
}
