/**
 * 筹码松动未来窗口命中口径模块（5C-2 起）。
 *
 * 职责：对 5B-1 候选事件行输出未来窗口命中计数 events_hit_counts.json——
 * hitNByHorizon.{5,10,20} 三窗口分计与不足窗口排除口径：
 * - 窗口完整性：t 为事件 detectedAt 在该股日 K 序列的 index，第 h 窗口完整
 *   当且仅当 t+h 存在（t+h <= n-1）；停牌日不在序列中，不计入交易日；
 * - hitN（主口径）= hit20 = 有完整未来 20 个交易日窗口的事件数；
 * - 不足窗口排除：某事件不足 h 窗口只从 hitNByHorizon[h] 排除（excludedByHorizon[h]），
 *   不从事件总体 rawN 排除，事件保留于其他满足的窗口与无条件画像；
 * - 单调不变式：hit5 >= hit10 >= hit20（窗口越大要求越严）；
 * - 窗口判定是数据完整性统计（纯 index 运算），非算法口径，不涉及前端阈值函数；
 * - 纯描述性计数，不写胜率/期望/收益等结论性判断（收益与回撤数值属 5C-3）。
 */
import path from 'node:path';
import { loadBarsFor, writePrettyJson } from './chipScreen.mjs';

export const HITS_FILE = 'events_hit_counts.json';
const HORIZONS = [5, 10, 20];

// 空计数组（三窗口命中数 + rawN + 排除数占位）。
const emptyGroup = () => ({
  rawN: 0,
  hitNByHorizon: { 5: 0, 10: 0, 20: 0 },
  hitN: 0,
  excludedByHorizon: { 5: 0, 10: 0, 20: 0 },
});

/**
 * 全池未来窗口命中计数：按 dataset+code 分组事件，每只股票只加载一次日 K
 * （建 date->index 映射），逐事件判三窗口完整性；分池与全池同时累计，
 * 落盘前做双重不变式校验（单调性 + 分池求和=合计 + rawN=事件行数）。
 */
export function computeHits(eventRows) {
  const byStock = new Map();
  for (const r of eventRows) {
    const key = `${r[1]}:${r[0]}`;
    const s = byStock.get(key) ?? byStock.set(key, { dataset: r[1], code: r[0], events: [] }).get(key);
    s.events.push(r);
  }
  const total = emptyGroup();
  const datasets = {};
  for (const { dataset, code, events } of byStock.values()) {
    const loaded = loadBarsFor(dataset, code);
    if (!loaded) throw new Error(`事件股票 ${dataset}/${code} 源文件缺失（事件来自该序列重放，不应发生，须查明）`);
    const idxOf = new Map(loaded.bars.map((b, i) => [b.date, i]));
    const n = loaded.bars.length;
    const ds = datasets[dataset] ?? (datasets[dataset] = emptyGroup());
    for (const ev of events) {
      const t = idxOf.get(ev[2]);
      if (t == null) throw new Error(`事件 detectedAt=${ev[2]} 不在 ${dataset}/${code} 日 K 序列中（须查明）`);
      total.rawN += 1;
      ds.rawN += 1;
      for (const h of HORIZONS) {
        if (t + h <= n - 1) {
          total.hitNByHorizon[h] += 1;
          ds.hitNByHorizon[h] += 1;
        }
      }
    }
  }
  // 不变式一：单调不增（窗口越大要求越严），全池与各池都检查。
  const assertGroup = (c, label) => {
    if (!(c.hitNByHorizon[5] >= c.hitNByHorizon[10] && c.hitNByHorizon[10] >= c.hitNByHorizon[20])) {
      throw new Error(`${label} hitNByHorizon 单调不变式破坏：${JSON.stringify(c.hitNByHorizon)}，禁止落盘`);
    }
    c.hitN = c.hitNByHorizon[20];
    for (const h of HORIZONS) c.excludedByHorizon[h] = c.rawN - c.hitNByHorizon[h];
  };
  // 不变式二：rawN 与事件行数一致、hitN=hit20、排除数=rawN-命中数。
  if (total.rawN !== eventRows.length) throw new Error(`rawN=${total.rawN} 与事件行数 ${eventRows.length} 不一致，禁止落盘`);
  assertGroup(total, '全池');
  for (const [dataset, c] of Object.entries(datasets)) assertGroup(c, `分池 ${dataset}`);
  // 不变式三：各池求和与全池合计逐位互检。
  const sum = Object.values(datasets).reduce(
    (a, c) => ({ rawN: a.rawN + c.rawN, h5: a.h5 + c.hitNByHorizon[5], h10: a.h10 + c.hitNByHorizon[10], h20: a.h20 + c.hitNByHorizon[20] }),
    { rawN: 0, h5: 0, h10: 0, h20: 0 },
  );
  if (sum.rawN !== total.rawN || sum.h5 !== total.hitNByHorizon[5] || sum.h10 !== total.hitNByHorizon[10] || sum.h20 !== total.hitNByHorizon[20]) {
    throw new Error('分池命中计数求和与全池合计不一致，禁止落盘');
  }
  return { total, datasets };
}

/**
 * 命中计数落盘（5C-2）：events_hit_counts.json，summary 类小文件可读写出；
 * 可重复运行，内容除 generatedAt 外逐位确定。
 */
export function writeHitCounts(outDir, eventRows, metaParams) {
  const counts = computeHits(eventRows);
  const payload = {
    description: '筹码松动未来窗口命中计数（5C-2，正式口径骨架）：hitNByHorizon.{5,10,20} 三窗口分计与不足窗口排除，纯描述性计数，不含胜率/期望/收益等结论性判断',
    scriptVersion: metaParams.scriptVersion,
    algorithmVersion: metaParams.algorithmVersion,
    generatedAt: new Date().toISOString(),
    dataSource: '5B-1 候选事件行 + 各股日 K 序列（chipScreen.loadBarsFor 逐股加载，每只股票只加载一次）',
    priceMode: 'TR',
    thresholdsChanged: false,
    countPolicy: {
      windowDef: 't 为事件 detectedAt 在该股日 K 序列的 index；第 h 窗口完整当且仅当 t+h 存在（t+h <= n-1）；停牌日不在日 K 序列中，不计入未来交易日（序列 index 即交易日口径）',
      hitNByHorizon: '各窗口「有完整未来 h 个交易日」的事件数，{5,10,20} 三窗口分计，不得用一个数混代三个窗口（上篇 §8.2）',
      hitN: '主口径 hitN = hit20 = 有完整未来 20 个交易日窗口的事件数（未来收益 close[t+h]/close[t]-1 与回撤 min(low[t+1..t+h])/close[t]-1 均以窗口完整为前提，数值统计属 5C-3）',
      excludedByHorizon: '不足窗口排除数（rawN - hitNByHorizon[h]）：某事件不足 h 窗口只从该窗口排除，不从事件总体 rawN 排除——事件保留于其他满足的窗口与无条件画像，仅该窗口统计降样本（上篇 §8.3）',
      monotonicInvariant: 'hold',
      openEventPolicy: 'open 事件（截至序列末端未结束）与其他事件同口径——窗口判定只看 detectedAt 之后日 K 数量，与事件是否结束无关；末端事件（数据右截断）不足窗口按同一排除口径处理',
    },
    deferredCounts: {
      effectiveN: '调用点已由 5D-4 effective_n_plan.json 登记；须等 7A-2/7A-3 配对明细后由 7C-3 运行，当前不得用 rawN 或 0 冒充',
      eventN: '仅 ENSO 切片必填——位置已由 5D-2 by_sector.json 登记（enso 块），实数属 9C-4 切片取样',
      fwdRet_fwdDd: '已由 5C-3 落盘 events_fwd_stats.json（描述统计骨架，窗口样本数与本文件逐位互检），事件级明细分册属 7A-2 诊断文件',
    },
    noVerdict: true,
    total: counts.total,
    datasets: counts.datasets,
  };
  const file = path.join(outDir, HITS_FILE);
  const bytes = writePrettyJson(file, payload);
  return { file, bytes, counts };
}
