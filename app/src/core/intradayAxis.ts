/**
 * 分时图时间轴规格（纯函数，从 IntradayChart 抽出供 SVG 版与 G2 版共用）
 * A 股固定 241 分钟槽位（09:30~15:00 午休压缩）；全球品种按各市场交易时段规则铺轴
 */
import { isGlobalCode } from '../api/market';
import type { IntradayItem } from './types';

/** A 股交易分钟索引：09:30→0、11:30/13:00→120、15:00→240（午休压缩，越界钳制） */
export const tIdxCN = (time: string): number => {
  const h = +time.slice(0, 2);
  const m = +time.slice(3, 5);
  const v = h * 60 + m;
  if (v < 750) return Math.max(0, v - 570);        // 上午段（9:30 前 clamp 到 0）
  return Math.min(240, 120 + (v - 780));           // 下午段（13:00 起，15:00 后 clamp 到 240）
};

/** 底部刻度：位置（绘图区百分比）+ 文本 + 平移变换 */
export interface TickLabel { text: string; left: number; tf: string }

/** 时间轴规格：数据点/信号点 → x 槽位映射、band 域、底部刻度 */
export interface AxisSpec {
  t: (time: string, i: number) => number;
  sigT: (time: string) => number;
  domain: number[];
  ticks: TickLabel[];
}

/** A 股固定全交易日时间轴：x 铺满 241 个分钟槽位（09:30~15:00，午休压缩），
 *  盘中曲线只画已成交部分，右侧留白随时间推进被填满 */
export const AXIS_CN: AxisSpec = {
  t: (time) => tIdxCN(time),
  sigT: tIdxCN,
  domain: Array.from({ length: 241 }, (_, i) => i),
  ticks: [
    { text: '09:30', left: 0, tf: 'none' },
    { text: '10:30', left: 25, tf: 'translateX(-50%)' },
    { text: '11:30/13:00', left: 50, tf: 'translateX(-50%)' },
    { text: '14:00', left: 75, tf: 'translateX(-50%)' },
    { text: '15:00', left: 100, tf: 'translateX(-100%)' },
  ],
};

/** HH:mm → 北京时间分钟数 */
const minOf = (time: string) => +time.slice(0, 2) * 60 + +time.slice(3, 5);

/** 某年某月（0 基）第 n 个周日的日期号（UTC 星期计算，误差仅时区边缘 1 天，时段规则无感） */
const nthSunday = (y: number, month0: number, n: number) => {
  const first = new Date(Date.UTC(y, month0, 1)).getUTCDay();
  return 1 + ((7 - first) % 7) + (n - 1) * 7;
};

/** 美国夏令时（3 月第二个周日 ~ 11 月第一个周日） */
const inUsDst = (d: Date) => {
  const t = (d.getMonth() + 1) * 100 + d.getDate();
  return t >= 3 * 100 + nthSunday(d.getFullYear(), 2, 2) && t < 11 * 100 + nthSunday(d.getFullYear(), 10, 1);
};

/** 欧洲夏令时（3 月最后一个周日 ~ 10 月最后一个周日） */
const inEuDst = (d: Date) => {
  const t = (d.getMonth() + 1) * 100 + d.getDate();
  return t >= 3 * 100 + (nthSunday(d.getFullYear(), 3, 1) - 7) && t < 10 * 100 + (nthSunday(d.getFullYear(), 10, 1) - 7);
};

/** 交易时段规则（北京时间 [开盘, 收盘]，end <= start 表示跨午夜收次日） */
const H = (hh: number, mm = 0) => hh * 60 + mm;

/**
 * 全球品种交易时段（2026-08-27 按东财 trends2 实测各市场首末点+点数逐一验证）：
 * - 美股三大指数：常规时段 09:30~16:00 ET，夏令时 21:30~04:00 / 冬令时 22:30~05:00（跨午夜）
 * - 港股（恒指/恒生科技）：09:30~12:00 + 13:00~16:00（午休压缩，331 分钟）
 * - 日经225（东证，2024-11 起收盘延至 15:30 JST）：08:00~10:30 + 11:30~14:30（331 分钟）
 * - 德国DAX（Xetra 09:00~17:30 当地）：夏令时 15:00~23:30 / 冬令时 16:00~00:30
 * - 离岸人民币/美元指数（外汇口径）：近乎 24h，05:00~次日05:00（冬令时 06:00~次日06:00）
 * - COMEX 黄金/白银、NYMEX WTI（Globex 电子盘 18:00~17:00 NY）：06:00~次日05:00（23h，冬令时顺延 1h）
 */
function globalSessions(code: string): [number, number][] {
  const us = inUsDst(new Date()), eu = inEuDst(new Date());
  if (/^100\.(DJIA|NDX|SPX)$/.test(code)) return us ? [[H(21, 30), H(4)]] : [[H(22, 30), H(5)]];
  if (code === '100.HSI' || code === '124.HSTECH') return [[H(9, 30), H(12)], [H(13), H(16)]];
  if (code === '100.N225') return [[H(8), H(10, 30)], [H(11, 30), H(14, 30)]];
  if (code === '100.GDAXI') return eu ? [[H(15), H(23, 30)]] : [[H(16), H(0, 30)]];
  if (code === '133.USDCNH' || code === '100.UDI') return us ? [[H(5), H(5)]] : [[H(6), H(6)]];
  // 101/102 头（COMEX/NYMEX Globex）
  return us ? [[H(6), H(5)]] : [[H(7), H(6)]];
}

/** 绝对分钟（可能 >1440）→ 槽位（与 tOf 同口径，供刻度取整对齐用） */
const tOfOfAbs = (abs: number, segs: [number, number][], total: number): number => {
  let acc = 0;
  for (const [s, e] of segs) {
    if (abs < s) return acc;
    if (abs <= e) return acc + (abs - s);
    acc += e - s;
  }
  return total;
};

/**
 * 按时段规则构建全球品种时间轴规格：槽位 = 段内偏移累计（间隙压缩、跨午夜展开），
 * 数据点越界钳制（盘前/收盘后/间隙内贴边），刻度取 0/25/50/75/100% 槽位反查的实际时刻
 * （首末精确、中间三档取整到半小时并对齐回槽位，保证位置与文字一致）
 */
export function axisGL(code: string): AxisSpec {
  const segs = globalSessions(code).map(([s, e]) => [s, e <= s ? e + 1440 : e] as [number, number]);
  const total = segs.reduce((a, [s, e]) => a + (e - s), 0);
  const base = segs[0][0];
  const tOf = (time: string): number => {
    let v = minOf(time);
    if (v < base) v += 1440; // 跨午夜品种：收盘侧时刻挪到次日时间线
    let acc = 0;
    for (const [s, e] of segs) {
      if (v < s) return acc;      // 段前（含间隙）：贴段首
      if (v <= e) return acc + (v - s);
      acc += e - s;
    }
    return total;                 // 收盘后：贴末槽
  };
  const timeOf = (slot: number): string => {
    let v = Math.max(0, Math.min(total, slot));
    for (const [s, e] of segs) {
      if (v <= e - s) {
        const abs = s + v;
        return `${String(Math.floor(abs / 60) % 24).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
      }
      v -= e - s;
    }
    const abs = segs[segs.length - 1][1];
    return `${String(Math.floor(abs / 60) % 24).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  };
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    let slot = Math.round(total * f);
    if (f !== 0 && f !== 1) {
      // 中间三档：槽位反查时间 → 取整到半小时 → 绝对分钟反查回槽位（位置与文字一致）
      const raw = minOf(timeOf(slot));
      const abs = raw < base ? raw + 1440 : raw;
      slot = Math.max(0, Math.min(total, tOfOfAbs(Math.round(abs / 30) * 30, segs, total)));
    }
    return {
      text: timeOf(slot),
      left: total > 0 ? (slot / total) * 100 : 0,
      tf: f === 0 ? 'none' : f === 1 ? 'translateX(-100%)' : 'translateX(-50%)',
    };
  });
  return {
    t: (time) => tOf(time),
    sigT: tOf,
    domain: Array.from({ length: total + 1 }, (_, i) => i),
    ticks,
  };
}

/** 按代码选时间轴：A 股（含市场前缀指数）与中金所期指（8.040120，交易时段同 A 股）用固定轴，
 *  其余东财 secid 品种按各市场交易时段规则铺轴 */
export function buildAxis(code: string | undefined, data: IntradayItem[]): AxisSpec {
  if (!code || !isGlobalCode(code) || code === '8.040120' || data.length === 0) return AXIS_CN;
  return axisGL(code);
}
