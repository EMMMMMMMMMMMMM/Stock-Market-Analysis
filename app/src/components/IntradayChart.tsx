import { useEffect, useRef } from 'react';
import { Chart, type G2Spec } from '@antv/g2';
import type { IntradayItem } from '../core/types';
import type { IntradaySignalPoint } from '../core/indicators';
import { limitPctOf, isGlobalCode } from '../api/market';
import { UP_COLOR, DOWN_COLOR } from './KLineChart';
import { alignTicksToPlot, markRenderError } from './plotAlign';

const AVG_COLOR = '#f5c518'; // 均价线（黄）

/** A 股交易分钟索引：09:30→0、11:30/13:00→120、15:00→240（午休压缩，越界钳制） */
const tIdxCN = (time: string): number => {
  const h = +time.slice(0, 2);
  const m = +time.slice(3, 5);
  const v = h * 60 + m;
  if (v < 750) return Math.max(0, v - 570);        // 上午段（9:30 前 clamp 到 0）
  return Math.min(240, 120 + (v - 780));           // 下午段（13:00 起，15:00 后 clamp 到 240）
};

/** 底部 HTML 刻度：位置（绘图区百分比）+ 文本 + 平移变换 */
interface TickLabel { text: string; left: number; tf: string }

/** 时间轴规格：数据点/信号点 → x 槽位映射、band 域、底部刻度 */
interface AxisSpec {
  t: (time: string, i: number) => number;
  sigT: (time: string) => number;
  domain: number[];
  ticks: TickLabel[];
}

/** A 股固定全交易日时间轴：x 用 band 比例尺铺满 241 个分钟槽位（09:30~15:00，午休压缩）
 *  band 比例尺下 G2 的 seriesTooltip 会吸附最近数据点（closest 语义）：
 *  盘中右侧留白区悬停时，十字星钉在最后一根已成交分钟而非消失；量柱也天然获得柱间隙 */
const AXIS_CN: AxisSpec = {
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

/**
 * 全球品种时间轴：按各市场固定交易时段规则铺满整个交易日（同花顺分时行为），
 * 盘中曲线只画已成交部分、右侧留白随时间推进被填满；午休/收盘间隙压缩、跨午夜段自动展开。
 * 时段规则（北京时间分钟，2026-08-27 按东财 trends2 实测各市场首末点+点数逐一验证）：
 * - 美股三大指数：常规时段 09:30~16:00 ET，夏令时 21:30~04:00 / 冬令时 22:30~05:00（跨午夜）
 * - 港股（恒指/恒生科技）：09:30~12:00 + 13:00~16:00（午休压缩，331 分钟）
 * - 日经225（东证，2024-11 起收盘延至 15:30 JST）：08:00~10:30 + 11:30~14:30（331 分钟）
 * - 德国DAX（Xetra 09:00~17:30 当地）：夏令时 15:00~23:30 / 冬令时 16:00~00:30
 * - 离岸人民币/美元指数（外汇口径）：近乎 24h，05:00~次日05:00（冬令时 06:00~次日06:00）
 * - COMEX 黄金/白银、NYMEX WTI（Globex 电子盘 18:00~17:00 NY）：06:00~次日05:00（23h，冬令时顺延 1h）
 */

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

/**
 * 按时段规则构建全球品种时间轴规格：槽位 = 段内偏移累计（间隙压缩、跨午夜展开），
 * 数据点越界钳制（盘前/收盘后/间隙内贴边），刻度取 0/25/50/75/100% 槽位反查的实际时刻
 * （首末精确、中间三档取整到半小时并对齐回槽位，保证位置与文字一致）
 */
function axisGL(code: string): AxisSpec {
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

/** 按代码选时间轴：A 股（含市场前缀指数）与中金所期指（8.040120，交易时段同 A 股）用固定轴，
 *  其余东财 secid 品种按各市场交易时段规则铺轴 */
function buildAxis(code: string | undefined, data: IntradayItem[]): AxisSpec {
  if (!code || !isGlobalCode(code) || code === '8.040120' || data.length === 0) return AXIS_CN;
  return axisGL(code);
}

/**
 * 主/副图绘图区统一左内边距（px）：手动数字 paddingLeft 会替代 G2 的 axis 自动占位，
 * 主图（涨跌幅轴）与副图（量柱，无 y 轴）设相同值后绘图区左缘对齐；
 * 48px 容纳纯百分比标签（如 +7.5%，12px 字体约 40px）
 * 副图不加补偿：band 量柱左缘（band 中心 - 半柱宽）与主图网格线左缘天然相差约 1px，
 * 已在视觉对齐容差内；按折线像素调补偿反而会引入数像素偏移
 */
const PLOT_PAD_LEFT = 48;

interface Props {
  data: IntradayItem[];
  height?: number;
  /** 股票代码：按板块取涨跌幅限制定 y 轴上下沿（缺省按 10%） */
  code?: string;
  /** 分时 B/S 信号点（缺省不渲染；与日 K 信号同一套指标逻辑按分钟计算） */
  signals?: IntradaySignalPoint[];
}

/** 哨兵 item 名：隐形吸附柱注册交互用，由交互级 filter 从 tooltip 中滤除 */
const SNAP_ITEM = '__snap__';
/** 交互级 filter：滤掉哨兵 item + series tooltip 从 color 通道渗入的空分组头
 *  （如信号点 mark 的 color domain 'buy'/'sell'、量柱 mark 的 'up'/'down' 被注入 tooltip
 *  但无对应数值）；这些行 value 为空串或 'undefined' 字符串 */
const snapFilter = (d: { name?: string; value?: unknown }) =>
  d.name !== SNAP_ITEM &&
  d.value !== null && d.value !== undefined && d.value !== '' &&
  d.value !== 'undefined';

/**
 * 分时图（AntV G2）：分时价格线 + 均价线 + 昨收基准虚线，副图分钟成交量
 * x 轴固定为整个交易日（09:30~15:00，午休压缩为同一位置）：盘中曲线只画已成交部分，
 * 右侧留白随时间推进被填满；时间轴只在最底部显示一次，固定五个刻度
 * 十字星吸附：G2 的 closest 语义要求 band 比例尺 + 存在 itemElement（独立图元），
 * 故主图藏一根零高度柱、副图量柱挂哨兵 item——鼠标移出数据范围时十字星钉在最近分钟而非消失
 *
 * 增量更新：Chart 实例跨数据刷新复用，刷新时走 options()+render()——G2 按元素 key
 * diff join，已画线段/量柱原位过渡（morphing），仅新分钟入场（scaleInY/fadeIn），
 * 不再整图销毁重建重播入场动画；仅换股（code/昨收变化）或改高度时整图重建
 */
export default function IntradayChart({ data, height = 360, code, signals = [] }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const ticksRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<Chart | null>(null);
  /** 结构指纹：高度/代码/昨收任一变化即视为换了序列，须整图重建 */
  const structRef = useRef<{ height: number; code: string | undefined; prevClose: number } | null>(null);

  useEffect(() => {
    if (!ref.current || data.length === 0) return;
    const axis = buildAxis(code, data);
    const X_SCALE = { type: 'band' as const, domain: axis.domain };
    const last = data[data.length - 1];
    const prevClose = data[0].prevClose;
    // 分时线整体颜色：现价相对昨收 红/绿
    const lineColor = last.price >= prevClose ? UP_COLOR : DOWN_COLOR;
    // 信号时间 -> 信号点映射（tooltip 随行展示触发原因用）
    const sigOf = (time: string) => signals.find((s) => s.time === time);

    // y 轴动态定域（同花顺行为）：取当日价格/均价偏离昨收的最大幅度 ×1.1 倍余量，
    // 以 0.5% 粒度向上取整（0.5/1/1.5/2...），最小 ±0.5%——低波动日窗口紧凑（如 ±0.5%），
    // 曲线起伏依然可读；上限钳制在板块涨跌幅限制内（主板/ETF 10%、科创/创业板 20%、北交所 30%）
    const cap = limitPctOf(code ?? '');
    const maxAbsPct = Math.max(...data.map((d) => Math.max(Math.abs(d.price - prevClose), Math.abs(d.avg - prevClose)))) / prevClose * 100;
    const rangePct = Math.min(cap, Math.max(0.5, Math.ceil(maxAbsPct * 1.1 * 2) / 2));
    const yLo = prevClose * (1 - rangePct / 100);
    const yHi = prevClose * (1 + rangePct / 100);
    // 五档刻度：-R / -R/2 / 0% / +R/2 / +R（R 为动态窗口百分比）
    const ticks = [yLo, prevClose * (1 - rangePct / 200), prevClose, prevClose * (1 + rangePct / 200), yHi];
    const Y_DOMAIN = { domain: [yLo, yHi] };
    const Y_AXIS = {
      title: false,
      labelFill: '#8b93a7',
      grid: true,
      gridStroke: '#1c2436',
      // 刻度标签：仅显示相对昨收的涨跌幅（1% / 0.5% / 0% / -0.5% / -1%），不显示价格；
      // 正数不带 +，负数保留 -；末尾多余的 0 去掉（0.50→0.5、0.25 保留两位）
      labelFormatter: (v: number) => {
        const pct = ((v - prevClose) / prevClose) * 100;
        if (Math.abs(pct) < 0.05) return '0%';
        const txt = Math.abs(pct).toFixed(2).replace(/\.?0+$/, '');
        return `${pct < 0 ? '-' : ''}${txt}%`;
      },
      // 固定五档刻度值（tickMethod 覆盖 G2 默认的 d3 取整逻辑，落点正是 0/±半幅/±限制）
      tickMethod: () => ticks,
    };

    // 数据挂上交易分钟槽位 t（A 股按 09:30~15:00 映射，全球品种按数据序号）
    const pts = data.map((d, i) => ({ ...d, t: axis.t(d.time, i) }));

    // B/S 信号点：B 置现价下方 / S 置上方（偏移 5% 窗口高），近上下沿时钳制在域内避免裁切
    const off = (yHi - yLo) * 0.05;
    const clampY = (v: number) => Math.min(yHi - (yHi - yLo) * 0.03, Math.max(yLo + (yHi - yLo) * 0.03, v));
    const sigPts = signals.map((s) => ({
      ...s,
      t: axis.sigT(s.time),
      y: clampY(s.type === 'B' ? s.price - off : s.price + off),
      dir: s.type === 'B' ? 'buy' : 'sell',
    }));

    // 成交量涨跌色：与分时线同基准（相对昨收）；用 dir 字段 + 显式色板映射（color encode 返回色串会被 G2 套默认调色板）
    const volData = pts.map((d) => ({
      time: d.time,
      t: d.t,
      volume: d.volume,
      price: d.price,
      dir: d.price >= prevClose ? 'up' : 'down',
    }));

    // 十字星样式：浅灰虚线，深色背景下清晰可见（默认主题白色 25% 透明度太淡）
    const CROSSHAIR_STYLE = {
      crosshairsStroke: 'rgba(170,180,200,0.85)',
      crosshairsLineWidth: 1,
      crosshairsLineDash: [4, 4],
    };

    const spec: G2Spec = {
      type: 'spaceFlex',
      direction: 'col',
      ratio: [0.68, 0.32],
      children: [
        {
          // 主图：分时线 + 均价线 + 昨收虚线（不显示时间标签，时间轴统一在底部）
          type: 'view',
          data: pts,
          theme: 'dark',
          // 与副图共用 PLOT_PAD_LEFT，保证上下绘图区左缘对齐
          paddingLeft: PLOT_PAD_LEFT,
          // 十字星辅助：横竖辅助线跟随鼠标，贴近最近一分钟；filter 滤除隐形吸附柱的哨兵 item
          interaction: {
            tooltip: { series: true, crosshairs: true, filter: snapFilter, ...CROSSHAIR_STYLE },
          },
          children: [
            {
              type: 'line',
              encode: { x: 't', y: 'price' },
              scale: { x: X_SCALE, y: Y_DOMAIN },
              style: { stroke: lineColor, lineWidth: 1.4 },
              axis: {
                // tick:false 去掉 band 轴默认的刻度小竖线，时间文字由底部 HTML 层渲染
                x: { title: false, label: false, tick: false, line: true, lineStroke: '#232b3d' },
                // y 轴按昨收±涨跌幅限制定域，五档刻度带百分比
                y: Y_AXIS,
              },
              // 中文行情 tooltip：时间 + 价格/均价/涨跌幅 + B/S 信号触发原因（随行展示）
              tooltip: {
                title: (d: IntradayItem) => d.time,
                items: [
                  (d: IntradayItem) => ({ name: '价格', value: d.price.toFixed(2), color: lineColor }),
                  (d: IntradayItem) => ({ name: '均价', value: d.avg.toFixed(2), color: AVG_COLOR }),
                  (d: IntradayItem) => {
                    const pct = ((d.price - d.prevClose) / d.prevClose) * 100;
                    return { name: '涨跌幅', value: `${pct.toFixed(2)}%` };
                  },
                  // 无信号分钟返回空行，由下方 filter 过滤（G2 会把空值包装成空行再交给 filter）
                  (d: IntradayItem) => {
                    const sg = sigOf(d.time);
                    return sg ? { name: sg.type === 'B' ? '买入信号' : '卖出信号', value: sg.reason } : { name: '', value: '' };
                  },
                ],
                filter: (d: { name?: string; value?: unknown }) => d.value !== null && d.value !== undefined && d.value !== '' && d.value !== 'undefined',
              },
            },
            {
              type: 'line',
              encode: { x: 't', y: 'avg' },
              scale: { x: X_SCALE, y: Y_DOMAIN },
              style: { stroke: AVG_COLOR, lineWidth: 1.2 },
              // 均价信息已并入分时线 tooltip，避免重复条目
              tooltip: false,
            },
            {
              // 昨收基准虚线
              type: 'lineY',
              data: [prevClose],
              encode: { y: (d: number) => d },
              style: { stroke: '#8b93a7', lineWidth: 1, lineDash: [4, 4], label: false },
              tooltip: false,
            },
            {
              // 隐形吸附柱（零高度，y=y1）：G2 十字星吸附(closest)要求 itemElement 存在，
              // 该柱不绘制任何可见像素，仅注册交互图元；title 与分时线一致（G2 按 title 去重拼接，
              // 避免自动推断的 t 索引混入 tooltip 标题），哨兵 item 由 view 级 filter 滤除；
              // key 固定为分钟槽位 t：增量刷新时当前分钟柱原位更新而非退出重进
              type: 'interval',
              encode: { x: 't', y: 'price', y1: 'price', key: 't' },
              scale: { x: X_SCALE, y: Y_DOMAIN },
              style: { fill: 'transparent', stroke: 'transparent' },
              tooltip: { title: (d: IntradayItem) => d.time, items: [() => ({ name: SNAP_ITEM, value: '' })] },
              legend: false,
            },
            ...(sigPts.length > 0 ? [{
              // B/S 信号点：B 上三角（下方）/ S 下三角（上方），中文买/卖标签，同日 K 风格
              type: 'point' as const,
              data: sigPts,
              encode: {
                x: 't',
                y: 'y',
                color: 'dir',
                shape: (d: (typeof sigPts)[number]) => (d.type === 'B' ? 'triangle' : 'triangle-down'),
                size: 8,
              },
              scale: {
                x: X_SCALE,
                y: Y_DOMAIN,
                color: { domain: ['buy', 'sell'], range: [DOWN_COLOR, UP_COLOR] },
              },
              // 注意不能写 axis:{x:false,y:false}：G2 同视图标记共享比例尺，
              // axis:false 会把整个 y 比例尺的 guide 置 null，连主图的百分比轴一起干掉；
              // 不设 axis 时 guide 为 undefined，deepMix 跳过，轴配置由分时线独享
              // shape/color 通道会生成英文图例，显式关闭
              legend: false,
              labels: [
                {
                  // 信号点文字标签用中文（买/卖）
                  text: (d: (typeof sigPts)[number]) => (d.type === 'B' ? '买' : '卖'),
                  fill: '#e6eaf2',
                  fontSize: 10,
                  dy: (d: (typeof sigPts)[number]) => (d.type === 'B' ? 14 : -14),
                },
              ],
              // 信号说明已并入主 tooltip（随行展示），关闭避免标题拼接出双时间
              tooltip: false,
            }] : []),
          ],
        },
        {
          // 副图：分钟成交量（红涨绿跌，相对昨收）；时间刻度由组件底部 HTML 层渲染
          type: 'view',
          data: volData,
          theme: 'dark',
          // 与主图共用 PLOT_PAD_LEFT：两图 plot 左缘一致，量柱与主图网格线视觉对齐
          paddingLeft: PLOT_PAD_LEFT,
          // 副图同样开启十字星辅助，与主图行为一致；filter 滤除量柱哨兵 item
          interaction: {
            tooltip: { series: true, crosshairs: true, marker: false, filter: snapFilter, ...CROSSHAIR_STYLE },
          },
          children: [
            {
              type: 'interval',
              encode: {
                x: 't',
                y: 'volume',
                color: 'dir',
                // key 固定为分钟槽位 t：当前分钟量随轮询累积变化时柱体平滑变高（morphing），
                // 不因默认 key 含 volume 值而整根退出重进
                key: 't',
              },
              scale: { x: X_SCALE, color: { domain: ['up', 'down'], range: [UP_COLOR, DOWN_COLOR] } },
              // band 比例尺下柱宽默认为半个带宽，间隙天然存在，无需 inset
              style: { fillOpacity: 0.95 },
              // 红绿柱自解释，关闭 dir 字段生成的英文图例
              legend: false,
              axis: {
                // tick:false 去掉刻度小竖线；y:false 量柱区整个 y 轴不渲染（无数值、无网格，同花顺纯量柱区）
                x: { title: false, label: false, tick: false, line: true, lineStroke: '#232b3d' },
                y: false,
              },
              // 挂哨兵 item 注册 itemElement（十字星吸附出界钳制用）；title 与透明线一致避免
              // 自动推断的 t 索引混入 tooltip 标题；真实量能信息仍由下方透明线承载
              tooltip: {
                title: (d: (typeof volData)[number]) => d.time,
                items: [() => ({ name: SNAP_ITEM, value: '' })],
              },
            },
            {
              // 透明成交量线：仅作副图十字星与中文 tooltip 的载体；
              // 不设 axis（同上，axis:false 会连带杀掉量柱区 x 轴底线），
              // y 轴由量柱 mark 的 y:false 关闭
              type: 'line',
              encode: { x: 't', y: 'volume' },
              scale: { x: X_SCALE },
              style: { stroke: 'transparent', lineWidth: 0.1 },
              tooltip: {
                title: (d: (typeof volData)[number]) => d.time,
                items: [
                  (d: (typeof volData)[number]) => ({ name: '成交量', value: `${d.volume}手` }),
                  (d: (typeof volData)[number]) => ({ name: '现价', value: d.price.toFixed(2) }),
                ],
              },
            },
          ],
        },
      ],
    };

    // render/forceFit 为异步，布局完成后把底部 HTML 刻度层对齐到绘图区左右缘
    const align = () => {
      const c = chartRef.current;
      if (c) alignTicksToPlot(c, ref.current, ticksRef.current, PLOT_PAD_LEFT);
    };
    const fail = (e: unknown) => markRenderError(ticksRef.current, e);

    const prev = structRef.current;
    if (chartRef.current && prev && prev.height === height && prev.code === code && prev.prevClose === prevClose) {
      // 同序列轮询刷新：复用 Chart 实例走 options()+render() 增量渲染——
      // G2 按 key diff 元素：已画线/柱原位过渡，仅新分钟入场，避免整图重播入场动画
      const chart = chartRef.current;
      chart.options(spec);
      chart.render().then(align).catch(fail);
      return;
    }
    // 首次渲染或换股/换高度（结构指纹变化）：整图重建
    chartRef.current?.destroy();
    const chart = new Chart({ container: ref.current, autoFit: true, height });
    chartRef.current = chart;
    structRef.current = { height, code, prevClose };
    chart.options(spec);
    chart.render().then(align).catch(fail);
  }, [data, height, code, signals]);

  // resize 与卸载生命周期：与数据刷新解耦，轮询刷新不再反复解绑监听/销毁重建图表
  useEffect(() => {
    const onResize = () => {
      const chart = chartRef.current;
      if (!chart) return;
      chart.forceFit()
        .then(() => alignTicksToPlot(chart, ref.current, ticksRef.current, PLOT_PAD_LEFT))
        .catch(() => {});
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chartRef.current?.destroy();
      chartRef.current = null;
      structRef.current = null;
    };
  }, []);

  return (
    <div>
      <div ref={ref} style={{ width: '100%', height }} />
      {/* 时间轴刻度层（HTML 渲染，margin 由 G2 布局结果对齐到绘图区）：A 股固定五刻度，全球品种按数据实际时刻 */}
      <div className="chart-ticks" ref={ticksRef}>
        {buildAxis(code, data).ticks.map((t) => (
          <span key={t.text} style={{ left: `${t.left}%`, transform: t.tf }}>{t.text}</span>
        ))}
      </div>
    </div>
  );
}
