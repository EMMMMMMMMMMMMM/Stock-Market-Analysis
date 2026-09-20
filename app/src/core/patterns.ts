/**
 * 顶部形态识别（V4.2 P1，纯函数）：M顶 / 头肩顶 / 钻石顶
 * 输入日K（复权），输出 TopPattern 列表（含骨架折线点供图表叠加）
 * 识别基于摆动点骨架（zigzag 高低交替），确认条件为跌破颈线/收敛下沿
 * 定位：持仓风险预警，非做空信号（需求文档 1.3 节设计原则）
 */
import type { KLineItem } from './types';

/** 摆动点：高低交替骨架上的极值 */
export interface SwingPoint {
  idx: number;
  date: string;
  price: number;   // H 取 high，L 取 low
  kind: 'H' | 'L';
}

/** 顶部形态 */
export interface TopPattern {
  key: string;
  type: 'M' | 'HS' | 'DIAMOND';
  name: string;                       // M顶 / 头肩顶 / 钻石顶
  /** forming=形成中（未破颈线）；confirmed=已确认（收盘跌破颈线/收敛下沿） */
  status: 'forming' | 'confirmed';
  /** 形态最近关键点日期（第二顶/右肩/收敛端） */
  date: string;
  /** 图形关键点日期（= date 的语义别名，供研究样本统一落盘口径） */
  pivotDate: string;
  /** 结构首个可被算法检出的日期（M/HS=关键点右侧第 3 根；DIAMOND=逐前缀重放首次可达前缀的末根，无更早可达时兜底为本次末根，见设计文档 §3.19.6） */
  detectedAt: string;
  /** 确认日（首次收盘跌破颈线/下沿；未确认为 null；允许早于 detectedAt，见设计文档 §3.19.4） */
  confirmedAt: string | null;
  /** 颈线价位（M 顶取中间低谷；头肩顶取右肩后外推值） */
  neckline?: number;
  /** 确认后自颈线的最大跌幅（%），未确认为 0 */
  declinePct: number;
  /** 强度 0~100：结构清晰度 + 量能配合 + 确认状态 */
  strength: number;
  /** 骨架折线点（画图用，按顺序连线） */
  points: { date: string; value: number }[];
  /** 颈线线段（画图用，从颈线起点画到当前） */
  necklinePts?: { date: string; value: number }[];
}

/** 摆动点检测：左右各 n 根确认（末尾 n 根不参与，右侧未确认） */
function rawSwings(items: KLineItem[], n: number): SwingPoint[] {
  const out: SwingPoint[] = [];
  for (let i = n; i < items.length - n; i++) {
    let isH = true, isL = true;
    for (let j = i - n; j <= i + n; j++) {
      if (j === i) continue;
      if (items[j].high >= items[i].high) isH = false;
      if (items[j].low <= items[i].low) isL = false;
    }
    if (isH) out.push({ idx: i, date: items[i].date, price: items[i].high, kind: 'H' });
    else if (isL) out.push({ idx: i, date: items[i].date, price: items[i].low, kind: 'L' });
  }
  return out;
}

/**
 * 高低交替摆动骨架（zigzag）：连续同类摆动点只保留更极端者；
 * 反向点须自上一极值回撤 ≥ minPct 才成立（滤除平台噪声摆动，
 * 否则横盘段的 ±0.5% 噪声点会插入两个真高点之间破坏"相邻高点对"结构）
 */
export function swingPivots(items: KLineItem[], n = 3, minPct = 0.03): SwingPoint[] {
  const raw = rawSwings(items, n);
  const out: SwingPoint[] = [];
  for (const p of raw) {
    const last = out[out.length - 1];
    if (!last) {
      out.push(p);
    } else if (last.kind !== p.kind) {
      // 反向点：回撤不足阈值视为噪声丢弃
      if (Math.abs(p.price - last.price) / last.price >= minPct) out.push(p);
    } else {
      const better = p.kind === 'H' ? p.price >= last.price : p.price <= last.price;
      if (better) out[out.length - 1] = p;
    }
  }
  return out;
}

/**
 * M 顶（双顶）：最近两个相近摆动高点（价差 ≤3%）+ 中间低谷颈线；
 * 确认=收盘跌破颈线。扫描骨架上最近 3 对摆动高点（覆盖三重顶前两顶复用场景）
 */
function detectM(items: KLineItem[], pivots: SwingPoint[]): TopPattern[] {
  const out: TopPattern[] = [];
  const highs = pivots.filter((p) => p.kind === 'H');
  for (let k = highs.length - 1; k >= Math.max(1, highs.length - 3); k--) {
    const h2 = highs[k];
    const h1 = highs[k - 1];
    // 两顶之间必须有低谷（交替骨架保证存在）
    const between = pivots.filter((p) => p.kind === 'L' && p.idx > h1.idx && p.idx < h2.idx);
    if (between.length === 0) continue;
    const trough = between.reduce((a, b) => (b.price < a.price ? b : a));
    const priceDiff = Math.abs(h2.price - h1.price) / h1.price;
    const span = h2.idx - h1.idx;
    if (priceDiff > 0.03 || span < 8 || span > 60) continue;         // 相近 + 间距合理
    if (h2.idx < items.length - 55) continue;                        // 右顶须在近 55 根内
    // 确认：右顶之后任一收盘跌破颈线
    let confirmed = false;
    let confirmIdx = -1;
    let minLow = Infinity;
    for (let i = h2.idx + 1; i < items.length; i++) {
      if (!confirmed && items[i].close < trough.price) { confirmed = true; confirmIdx = i; }
      if (items[i].low < minLow) minLow = items[i].low;
    }
    // 量能配合：第二顶量低于第一顶（±3 根窗口均量）
    const volAt = (idx: number) => {
      let s = 0, c = 0;
      for (let i = Math.max(0, idx - 2); i <= Math.min(items.length - 1, idx + 2); i++) { s += items[i].volume; c++; }
      return s / Math.max(1, c);
    };
    const volShrink = volAt(h2.idx) < volAt(h1.idx) * 0.9;
    const declinePct = confirmed ? Math.max(0, ((trough.price - minLow) / trough.price) * 100) : 0;
    const strength = Math.round(
      Math.min(100, (confirmed ? 45 : 20) + (1 - priceDiff / 0.03) * 20 + (volShrink ? 15 : 0) + Math.min(20, declinePct)),
    );
    out.push({
      key: `M-${h1.date}-${h2.date}`,
      type: 'M',
      name: 'M顶（双顶）',
      status: confirmed ? 'confirmed' : 'forming',
      date: h2.date,
      pivotDate: h2.date,
      detectedAt: items[h2.idx + 3].date,
      confirmedAt: confirmed ? items[confirmIdx].date : null,
      neckline: +trough.price.toFixed(2),
      declinePct: +declinePct.toFixed(2),
      strength,
      points: [
        { date: h1.date, value: h1.price },
        { date: trough.date, value: trough.price },
        { date: h2.date, value: h2.price },
      ],
      necklinePts: [
        { date: trough.date, value: trough.price },
        { date: items[items.length - 1].date, value: trough.price },
      ],
    });
  }
  return out;
}

/**
 * 头肩顶：骨架上 H L H L H 五点结构（左肩-头-右肩），
 * 颈线=两低谷连线外推，确认=收盘跌破外推颈线。
 * 右肩后若已跌破颈线（确认段），骨架会多出右肩后的下跌 L 枢轴，
 * 五点结构落在倒数第 2~6 个枢轴上，故扫描两个候选窗口（末 5 与倒数 2~6）
 */
function detectHS(items: KLineItem[], pivots: SwingPoint[]): TopPattern[] {
  const out: TopPattern[] = [];
  const windows: SwingPoint[][] = [];
  if (pivots.length >= 6) windows.push(pivots.slice(-6, -1));
  if (pivots.length >= 5) windows.push(pivots.slice(-5));
  for (const tail of windows) {
    if (!(tail.length === 5 && tail[0].kind === 'H' && tail[1].kind === 'L' && tail[2].kind === 'H'
      && tail[3].kind === 'L' && tail[4].kind === 'H')) continue;
    const [ls, t1, head, t2, rs] = tail;
    // 头部显著高于双肩，右肩不低于左肩 8% 以上
    const headOver = head.price > ls.price * 1.02 && head.price > rs.price * 1.02;
    const rsOk = rs.price >= ls.price * 0.92 && Math.abs(rs.price - ls.price) / ls.price <= 0.08;
    const span = rs.idx - ls.idx;
    if (headOver && rsOk && span >= 20 && span <= 120 && rs.idx >= items.length - 50) {
      // 颈线：低谷1→低谷2 线性，斜率按点/根计，外推到任意 bar
      const slope = (t2.price - t1.price) / Math.max(1, t2.idx - t1.idx);
      const nlAt = (i: number) => t1.price + slope * (i - t1.idx);
      let confirmed = false;
      let minLow = Infinity;
      let confirmIdx = -1;
      for (let i = rs.idx + 1; i < items.length; i++) {
        if (!confirmed && items[i].close < nlAt(i)) { confirmed = true; confirmIdx = i; }
        if (confirmed && items[i].low < minLow) minLow = items[i].low;
      }
      const nlNow = nlAt(items.length - 1);
      const declinePct = confirmed ? Math.max(0, ((nlAt(confirmIdx) - minLow) / nlAt(confirmIdx)) * 100) : 0;
      const strength = Math.round(
        Math.min(100, (confirmed ? 45 : 25) + ((head.price - Math.max(ls.price, rs.price)) / head.price) * 400 + Math.min(15, declinePct)),
      );
      out.push({
        key: `HS-${ls.date}-${rs.date}`,
        type: 'HS',
        name: '头肩顶',
        status: confirmed ? 'confirmed' : 'forming',
        date: rs.date,
        pivotDate: rs.date,
        detectedAt: items[rs.idx + 3].date,
        confirmedAt: confirmed ? items[confirmIdx].date : null,
        neckline: +nlNow.toFixed(2),
        declinePct: +declinePct.toFixed(2),
        strength,
        points: [
          { date: ls.date, value: ls.price },
          { date: t1.date, value: t1.price },
          { date: head.date, value: head.price },
          { date: t2.date, value: t2.price },
          { date: rs.date, value: rs.price },
        ],
        necklinePts: [
          { date: t1.date, value: t1.price },
          { date: t2.date, value: t2.price },
          { date: items[items.length - 1].date, value: +nlNow.toFixed(2) },
        ],
      });
    }
  }
  return out;
}

/**
 * 钻石顶单次扫描：对 items 前 P 根（前缀末根 = items[P-1]）按 28/36/44 三档窗口
 * 取强度最优候选；返回候选（detectedAt 留空由外层回填）与底部 bar 绝对索引（结构锚点）
 */
function scanDiamond(items: KLineItem[], P: number): { pattern: TopPattern; iBotAbs: number } | null {
  const win = Math.min(44, P - 5);
  if (win < 28) return null;
  let best: { pattern: TopPattern; iBotAbs: number } | null = null;
  for (const W of [28, 36, 44].filter((w) => w <= P)) {
    const seg = items.slice(P - W, P);
    const third = Math.floor(W / 3);
    const s1 = seg.slice(0, third), s2 = seg.slice(third, third * 2), s3 = seg.slice(third * 2);
    const rangeOf = (arr: KLineItem[]) => Math.max(...arr.map((a) => a.high)) - Math.min(...arr.map((a) => a.low));
    const r1 = rangeOf(s1), r2 = rangeOf(s2), r3 = rangeOf(s3);
    if (!(r2 > r1 * 1.2) || !(r2 > r3 * 1.2) || !(r3 < r2 * 0.75)) continue;   // 中段最宽+末段收敛
    // 极值居中：窗口内最高价与最低价的索引都落在中段
    let iTop = 0, iBot = 0;
    seg.forEach((b, i) => {
      if (b.high > seg[iTop].high) iTop = i;
      if (b.low < seg[iBot].low) iBot = i;
    });
    if (iTop < third || iTop >= third * 2 || iBot < third || iBot >= third * 2) continue;
    // 确认：收盘跌破收敛下沿 = 钻石底之后、候选 bar 之前的最低 low 水平包络；
    // 候选区限末段，候选 bar 自身不参与下沿计算（确认 bar 不得参与生成自己要跌破的下沿，
    // 冻结定义见 docs/待实现的计划/设计方案_BS算法与样本研究路线图.md §3.19.4）
    let env = Infinity;
    let confirmed = false;
    let confirmIdx = -1;
    let confirmBound = 0;
    let minLow = Infinity;
    for (let i = iBot + 2; i < W; i++) {          // seg 内索引；自钻石底后第 2 根起才有前置包络数据
      env = Math.min(env, seg[i - 1].low);
      if (i >= third * 2 && !confirmed && seg[i].close < env) { confirmed = true; confirmIdx = i; confirmBound = env; }
      if (confirmed) minLow = Math.min(minLow, seg[i].low);
    }
    const declinePct = confirmed ? Math.max(0, ((confirmBound - minLow) / confirmBound) * 100) : 0;
    // 量能配合：末段量萎缩（相对中段均量）
    const avgVol = (arr: KLineItem[]) => arr.reduce((a, b) => a + b.volume, 0) / Math.max(1, arr.length);
    const volShrink = avgVol(s3) < avgVol(s2) * 0.85;
    const strength = Math.round(
      Math.min(100, (confirmed ? 40 : 22) + Math.min(30, (r2 / Math.max(r1, r3) - 1.2) * 100) + (volShrink ? 12 : 0) + Math.min(18, declinePct)),
    );
    // 轮廓六点：段1高点 → 顶 → 段3高点 → 段3低点 → 底 → 段1低点（闭合菱形）
    const hiOf = (arr: KLineItem[]) => arr.reduce((a, b) => (b.high > a.high ? b : a));
    const loOf = (arr: KLineItem[]) => arr.reduce((a, b) => (b.low < a.low ? b : a));
    const points = [
      { date: hiOf(s1).date, value: hiOf(s1).high },
      { date: seg[iTop].date, value: seg[iTop].high },
      { date: hiOf(s3).date, value: hiOf(s3).high },
      { date: loOf(s3).date, value: loOf(s3).low },
      { date: seg[iBot].date, value: seg[iBot].low },
      { date: loOf(s1).date, value: loOf(s1).low },
    ];
    const candidate: TopPattern = {
      key: `DIAMOND-${seg[0].date}-${seg[seg.length - 1].date}`,
      type: 'DIAMOND',
      name: '钻石顶',
      status: confirmed ? 'confirmed' : 'forming',
      date: s3[s3.length - 1].date,
      pivotDate: s3[s3.length - 1].date,
      detectedAt: '',
      confirmedAt: confirmed ? seg[confirmIdx].date : null,
      declinePct: +declinePct.toFixed(2),
      strength,
      points,
    };
    if (!best || candidate.strength > best.pattern.strength) best = { pattern: candidate, iBotAbs: P - W + iBot };
  }
  return best;
}

/**
 * 钻石顶入口：窗口三等分，中段最宽（扩张）、末段显著收窄、极值点居中；
 * 确认=收盘跌破收敛端下沿（独立水平包络口径，§3.19.4）。
 * detectedAt 按逐前缀可达性验证回填（§3.19.6）：以底部 bar 为结构同一性锚点，
 * 自 P = max(60, b+11) 起逐前缀重放扫描（60=入口下限；b+11=底部落入最小窗
 * 28 根中段的必要下界），首个输出同底钻石的前缀末根即首次可检出日；
 * 无更早可达前缀时兜底为本次调用末根，禁止回填至尚不可检出的历史日期
 */
function detectDiamond(items: KLineItem[]): TopPattern[] {
  const L = items.length;
  const cur = scanDiamond(items, L);
  if (!cur) return [];
  const b = cur.iBotAbs;
  for (let P = Math.max(60, b + 11); P < L; P++) {
    const c = scanDiamond(items, P);
    if (c && c.iBotAbs === b) {
      cur.pattern.detectedAt = items[P - 1].date;
      return [cur.pattern];
    }
  }
  cur.pattern.detectedAt = items[L - 1].date;
  return [cur.pattern];
}

/**
 * 顶部形态总入口：日K 输入，M顶（近3对）+ 头肩顶（骨架末端）+ 钻石顶（取最优窗口），
 * 按最近关键点日期降序，最多 4 条；样本不足 60 根返回空
 */
export function detectTopPatterns(items: KLineItem[]): TopPattern[] {
  if (items.length < 60) return [];
  const pivots = swingPivots(items);
  const all = [...detectM(items, pivots), ...detectHS(items, pivots), ...detectDiamond(items)];
  return all.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 4);
}
