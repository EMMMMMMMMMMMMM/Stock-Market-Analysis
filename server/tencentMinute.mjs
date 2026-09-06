/**
 * 腾讯 mkline 5 分钟K 拉取与转换（分钟回补的东财限流回退源）
 * - 单次请求最多 320 根 ≈ 6.7 个交易日，覆盖「server 停机数日」的补缺场景（更长缺口仍需东财 klt=5 的 31 日窗口）
 * - 量纲与腾讯 minute/日K 同源：主板/ETF 为手、科创板为股，与当日 1 分钟落盘单位一致，原样透传（东财 klt=5 的科创板×100 转换不适用）
 * - 接口无成交额字段，avg 用 close×vol 累计 VWAP 近似——对拍真实均价线（515050/688981，2026-09-06 实测）：
 *   价格 48/48 点全等、量合计全等、avg 平均误差 0.04~0.06%、最大 0.30%
 * - 时间标签为区间末（首根 09:35、末根 15:00），与东财 klt=5 及 klt5ToDayItems 语义一致
 */

/** 带超时的 fetch JSON（与 engine.mjs fetchText 同模式，避免跨模块循环依赖而独立实现） */
async function fetchJson(url, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 拉取腾讯 mkline 5 分钟K（导出供验证脚本对拍）。
 * @param sym 腾讯完整代码（如 sh601398、sz000001、sh515050），由调用方拼 mktOf(code)+code
 * @returns bars 数组，每根 [YYYYMMDDHHmm, open, close, high, low, volume, {}, 杂项]
 */
export async function fetchTencentMinuteK(sym) {
  const j = await fetchJson(`https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${sym},m5,,320`);
  const bars = j?.data?.[sym]?.m5;
  if (!Array.isArray(bars) || bars.length === 0) throw new Error('mkline 数据为空');
  return bars;
}

/**
 * mkline 5 分钟K → 按天分组 items（输出与 klt5ToDayItems 同构，供 backfillMinutes 混用）：
 * - price = close；volume 原样透传（量纲同上）；avg = 当日 Σ(close×vol)/Σvol 近似 VWAP
 */
export function mkline5ToDayItems(bars) {
  const days = new Map();
  for (const b of bars) {
    const ts = String(b[0]);
    const day = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}`;
    const hm = `${ts.slice(8, 10)}:${ts.slice(10, 12)}`;
    const price = +b[2];
    const vol = +b[5];
    if (!day || !hm || !isFinite(price) || !isFinite(vol)) continue;
    let d = days.get(day);
    if (!d) { d = { items: [], cumPV: 0, cumV: 0 }; days.set(day, d); }
    d.cumPV += price * vol;
    d.cumV += vol;
    d.items.push({ time: hm, price, avg: +(d.cumPV / d.cumV).toFixed(3), volume: Math.round(vol) });
  }
  return days;
}
