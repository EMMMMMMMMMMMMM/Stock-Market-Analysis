/**
 * 历史盘中同时间点成交量能基准接口（设计方案 v1.1 §20.5）
 * 提供 getHistoricalBaseline() 与 matchHistoricalBaselineTurnover() 供量比计算消费
 */

/** 缓存基准数据（模块级，5 分钟 TTL） */
let cachedBaseline: { points: Record<string, number>; expiredAt: number } | null = null;

/**
 * 拉取历史同时间点量能基准表（带 5 分钟缓存）
 */
export async function getHistoricalBaseline(): Promise<Record<string, number> | null> {
  const now = Date.now();
  if (cachedBaseline && cachedBaseline.expiredAt > now) {
    return cachedBaseline.points;
  }
  try {
    const resp = await fetch('/api/market/turnover-baseline').catch(() =>
      fetch('http://localhost:3210/api/market/turnover-baseline').catch(() => null)
    );
    if (!resp || !resp.ok) return null;
    const json = await resp.json();
    if (json?.points) {
      cachedBaseline = { points: json.points, expiredAt: now + 5 * 60_000 };
      return json.points;
    }
  } catch {
    // 本地服务不可达时返回 null
  }
  return null;
}

/**
 * 根据当前时间在基准表中线性插值匹配历史均量
 */
export function matchHistoricalBaselineTurnover(
  points: Record<string, number> | null,
  timeStr: string
): number | null {
  if (!points || Object.keys(points).length === 0) return null;
  if (timeStr >= '15:00') return points['15:00'] ?? null;
  if (timeStr <= '09:30') return null;

  const toMins = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    if (h < 11 || (h === 11 && m <= 30)) {
      return (h - 9) * 60 + m - 30;
    }
    if (h >= 13) {
      return 120 + (h - 13) * 60 + m;
    }
    return 120;
  };

  const currentM = toMins(timeStr);
  const sorted = Object.entries(points)
    .map(([t, v]) => ({ time: t, mins: toMins(t), val: v }))
    .sort((a, b) => a.mins - b.mins);

  if (sorted.length === 0) return null;
  if (currentM <= sorted[0].mins) {
    return +(sorted[0].val * (currentM / Math.max(1, sorted[0].mins))).toFixed(1);
  }
  if (currentM >= sorted[sorted.length - 1].mins) {
    return sorted[sorted.length - 1].val;
  }

  for (let i = 0; i < sorted.length - 1; i++) {
    const p1 = sorted[i];
    const p2 = sorted[i + 1];
    if (currentM >= p1.mins && currentM <= p2.mins) {
      const span = p2.mins - p1.mins;
      const ratio = span > 0 ? (currentM - p1.mins) / span : 0;
      return +(p1.val + ratio * (p2.val - p1.val)).toFixed(1);
    }
  }
  return points['15:00'] ?? null;
}
