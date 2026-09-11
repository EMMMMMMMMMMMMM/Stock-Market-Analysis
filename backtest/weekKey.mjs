/**
 * ISO 自然周键共享模块 — 全项目唯一周边界实现
 *
 * 以周一日期为周标识（ISO 8601），取代旧的 dow < prevDow 星期数回绕判断。
 * 旧实现的 bug：长假或跨周停牌后恢复交易日的星期数没有变小，
 * 会把不同自然周错误合并（例：2010-09-30 周四 → 2010-10-08 周五 合并为一根周 K）。
 *
 * 本模块导出三个函数：
 * - isoWeekKey(dateStr)  — 返回周一日期字符串（YYYY-MM-DD）
 * - toWeekly(bars)        — 按 ISO 自然周聚合日 K 为周 K
 * - buildWeekMaps(daily)  — 返回 { weekOf, weekEnd }，供引擎逐日映射周 bar 索引
 */

/** 将日期字符串转为该日所属 ISO 自然周的周一日期字符串（纯 UTC 计算，与本机时区无关） */
export function isoWeekKey(dateStr) {
  const dt = new Date(`${dateStr.slice(0, 10)}T00:00:00Z`);
  const day = (dt.getUTCDay() + 6) % 7; // 周一=0, 周日=6
  dt.setUTCDate(dt.getUTCDate() - day);
  return dt.toISOString().slice(0, 10);
}

/** 按 ISO 自然周聚合日 K 为周 K（保留全部字段，OHLCV 标准合并） */
export function toWeekly(bars) {
  const out = [];
  let cur = null, curKey = null;
  for (const b of bars) {
    const key = isoWeekKey(b.date);
    if (key !== curKey) {
      if (cur) out.push(cur);
      cur = { ...b };
      curKey = key;
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 构建日 K → 周 K 索引映射
 * @param {Array<{date: string}>} daily 日 K 数组
 * @returns {{weekOf: number[], weekEnd: number[]}}
 *   weekOf[i] = 第 i 根日 K 所属的周 K 索引（从 0 开始）
 *   weekEnd[w] = 第 w 周最后一根日 K 的索引
 */
export function buildWeekMaps(daily) {
  const weekOf = new Array(daily.length);
  const weekEnd = [];
  let w = -1, curKey = null;
  for (let i = 0; i < daily.length; i++) {
    const key = isoWeekKey(daily[i].date);
    if (key !== curKey) { w++; curKey = key; }
    weekOf[i] = w;
    weekEnd[w] = i;
  }
  return { weekOf, weekEnd };
}
