/**
 * 筹码松动未来收益与回撤统计模块（5C-3 起）。
 *
 * 职责：对 5B-1 候选事件行逐事件计算 fwdRet/fwdDd 六列并输出描述统计骨架
 * events_fwd_stats.json（口径冻结，上篇 §8.2）：
 * - fwdRet[h] = close[t+h]/close[t]-1；fwdDd[h] = min(low[t+1..t+h])/close[t]-1；
 * - t = detectedAt 序列 index；窗口不完整（t+h > n-1）整窗置 null，与 5C-2
 *   排除口径逐位一致（不足窗口只从该窗口排除，不做部分窗口计算）；
 * - 统计分组：全池/各池 × 互斥 maxState × 三窗口；描述统计（均值/中位/下跌占比/
 *   回撤均值中位最差）为画像数据，非交易胜率、非规则有效性结论；
 * - 配对对照字段位置登记：对照日与配对差异不入 41 列事件台账，由 7A-3
 *   独立文件落盘；事件级 fwd 明细由 computeFwd 幂等复算，不单独落盘
 *   （全量约 5MB 超 2MB 约束，明细分册属 7A-2 诊断文件）；
 * - 不变式：各组各窗口 n === hitNByHorizon[h]（与 5C-2 落盘计数逐位互检）、
 *   byMaxState 互斥和 === rawN，不满足抛错禁止落盘。
 */
import path from 'node:path';
import { loadBarsFor, writePrettyJson } from './chipScreen.mjs';

export const FWD_FILE = 'events_fwd_stats.json';
const HORIZONS = [5, 10, 20];

// 中位数：升序后奇数取正中、偶数取中间两值均值（统计骨架标准口径）。
function median(sorted) {
  const m = sorted.length >> 1;
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

// 单事件三窗口 fwd 值：窗口不完整整窗 null（与 5C-2 排除口径一致）。
function fwdForEvent(bars, t) {
  const ret = {};
  const dd = {};
  const base = bars[t].close;
  for (const h of HORIZONS) {
    if (t + h <= bars.length - 1) {
      ret[h] = bars[t + h].close / base - 1;
      let minLow = Infinity;
      for (let k = t + 1; k <= t + h; k++) if (bars[k].low < minLow) minLow = bars[k].low;
      dd[h] = minLow / base - 1;
    } else {
      ret[h] = null;
      dd[h] = null;
    }
  }
  return { ret, dd };
}

// 单事件 fwd 记录（统计原子；7A-2/7A-3 可复用 computeFwd 重放明细）。
export function computeFwd(eventRows) {
  const byStock = new Map();
  for (const r of eventRows) {
    const key = `${r[1]}:${r[0]}`;
    const s = byStock.get(key) ?? byStock.set(key, { dataset: r[1], code: r[0], events: [] }).get(key);
    s.events.push(r);
  }
  const rows = [];
  for (const { dataset, code, events } of byStock.values()) {
    const loaded = loadBarsFor(dataset, code);
    if (!loaded) throw new Error(`事件股票 ${dataset}/${code} 源文件缺失（须查明）`);
    const idxOf = new Map(loaded.bars.map((b, i) => [b.date, i]));
    for (const ev of events) {
      const t = idxOf.get(ev[2]);
      if (t == null) throw new Error(`事件 detectedAt=${ev[2]} 不在 ${dataset}/${code} 日 K 序列中（须查明）`);
      const { ret, dd } = fwdForEvent(loaded.bars, t);
      rows.push({ dataset, code, detectedAt: ev[2], maxRawState: ev[4], ret, dd });
    }
  }
  return rows;
}

// 一组事件的三窗口描述统计（ret/dd 样本对齐：同窗口非 null 才入样）。
function statsFor(rows) {
  const byHorizon = {};
  for (const h of HORIZONS) {
    const rets = rows.map((r) => r.ret[h]).filter((v) => v != null);
    const dds = rows.map((r) => r.dd[h]).filter((v) => v != null);
    if (rets.length !== dds.length) throw new Error(`窗口 ${h} ret/dd 样本数不一致，禁止落盘`);
    const retsSorted = [...rets].sort((a, b) => a - b);
    const ddsSorted = [...dds].sort((a, b) => a - b);
    const n = rets.length;
    byHorizon[h] = n === 0
      ? { n: 0, meanRet: null, medianRet: null, downRate: null, meanDd: null, medianDd: null, worstDd: null }
      : {
          n,
          meanRet: rets.reduce((a, v) => a + v, 0) / n,
          medianRet: median(retsSorted),
          downRate: rets.filter((v) => v < 0).length / n,
          meanDd: dds.reduce((a, v) => a + v, 0) / n,
          medianDd: median(ddsSorted),
          worstDd: ddsSorted[0],
        };
  }
  return byHorizon;
}

// 组装一组（全池或一池）：rawN + 整组三窗口统计 + 互斥 maxState 分组。
function groupStats(rows) {
  const byMaxState = {};
  for (const st of ['watch', 'warning', 'confirmed']) {
    const sub = rows.filter((r) => r.maxRawState === st);
    byMaxState[st] = { rawN: sub.length, byHorizon: statsFor(sub) };
  }
  return { rawN: rows.length, byMaxState, byHorizon: statsFor(rows) };
}

/**
 * 统计落盘（5C-3）：events_fwd_stats.json；hitTotals 为 5C-2 computeHits 结果，
 * 落盘前与统计窗口样本数逐位互检（n === hitNByHorizon[h]，全池与各池），
 * 不一致抛错禁止落盘。可重复运行，内容除 generatedAt 外逐位确定。
 */
export function writeFwdStats(outDir, eventRows, hitTotals, metaParams) {
  const fwd = computeFwd(eventRows);
  const total = groupStats(fwd);
  const datasets = {};
  for (const dataset of Object.keys(hitTotals.datasets)) {
    datasets[dataset] = groupStats(fwd.filter((r) => r.dataset === dataset));
  }
  // 不变式一：各组各窗口样本数 === 5C-2 窗口命中计数（逐位互检防口径漂移）。
  const check = (g, hit, label) => {
    if (g.rawN !== hit.rawN) throw new Error(`${label} rawN=${g.rawN} 与 5C-2 ${hit.rawN} 不一致，禁止落盘`);
    for (const h of HORIZONS) {
      if (g.byHorizon[h].n !== hit.hitNByHorizon[h]) {
        throw new Error(`${label} 窗口 ${h} 样本数 ${g.byHorizon[h].n} 与 5C-2 命中 ${hit.hitNByHorizon[h]} 不一致，禁止落盘`);
      }
    }
  };
  check(total, hitTotals.total, '全池');
  for (const [dataset, g] of Object.entries(datasets)) check(g, hitTotals.datasets[dataset], `分池 ${dataset}`);
  // 不变式二：byMaxState 互斥和 === rawN（全池与各池）。
  const mutex = (g, label) => {
    const s = g.byMaxState.watch.rawN + g.byMaxState.warning.rawN + g.byMaxState.confirmed.rawN;
    if (s !== g.rawN) throw new Error(`${label} byMaxState 互斥和 ${s} != rawN ${g.rawN}，禁止落盘`);
  };
  mutex(total, '全池');
  for (const [dataset, g] of Object.entries(datasets)) mutex(g, `分池 ${dataset}`);

  const payload = {
    description: '筹码松动未来收益与回撤统计骨架（5C-3）：逐事件 fwdRet/fwdDd 六列计算的描述统计（均值/中位/下跌占比/回撤均值中位最差），纯描述性画像，非交易胜率、非规则有效性结论',
    scriptVersion: metaParams.scriptVersion,
    algorithmVersion: metaParams.algorithmVersion,
    generatedAt: new Date().toISOString(),
    dataSource: '5B-1 候选事件行 + 各股日 K 序列（chipScreen.loadBarsFor 逐股加载，computeFwd 导出供 7A-2/7A-3 复用）',
    priceMode: 'TR',
    thresholdsChanged: false,
    statPolicy: {
      fwdRet: 'fwdRet[h] = close[t+h]/close[t]-1，t=detectedAt 序列 index；窗口不完整（t+h > n-1）整窗 null 不做部分窗口计算，与 5C-2 排除口径逐位一致',
      fwdDd: 'fwdDd[h] = min(low[t+1..t+h])/close[t]-1（窗口内最低 low 相对 detectedAt 收盘的回撤，恒 <= 0 期望口径，实际可能为 0 即窗口内无低于收盘的 low）',
      n: '该组有完整 h 窗口的事件数，=== 5C-2 hitNByHorizon[h]（落盘前逐位互检）',
      meanRet: '组内 fwdRet[h] 算术平均',
      medianRet: '组内 fwdRet[h] 中位数（奇数取正中、偶数取中间两值均值）',
      downRate: 'fwdRet[h] < 0 事件占比（0 不计下跌）——描述性统计口径，非交易胜率',
      meanDd: '组内 fwdDd[h] 算术平均',
      medianDd: '组内 fwdDd[h] 中位数（同 medianRet 口径）',
      worstDd: '组内最小 fwdDd[h]（最差单事件回撤）',
      groupLevels: '全池 total 与各池 datasets，均含 byHorizon（整组三窗口）与 byMaxState（watch/warning/confirmed 互斥分组各带 byHorizon）',
    },
    pairedControlPolicy: {
      definition: '预注册对照日（上篇 §8.2 冻结定义）：同一股票、同一自然年、同一沪深300 MA40 状态、同一 position120 十分位中的 rawState=none 日期；排除任一事件前后 20 个交易日；取日历距离最近者，并列取更早日期；找不到对照的事件只进入无条件画像，不进入配对差异',
      fieldLocation: '配对对照与配对差异不入 41 列事件台账（台账无对照列，fwdRet/fwdDd 六列已由本任务就绪计算能力，台账生成时由 computeFwd 填充）；对照日匹配率与配对差异由 7A-3 独立文件落盘（匹配键 code+detectedAt）',
      eventDetailPolicy: '事件级 fwd 明细不单独落盘（67,900 事件 × 6 列约 5MB 超 2MB 约束）：computeFwd 为导出纯函数幂等复算，7A-2 诊断文件按需分册落明细，本文件统计含可复查的量级画像',
      matcherTask: '7A-2（全池未来表现诊断运行）/ 7A-3（全池对照日诊断运行）',
    },
    deferredCounts: {
      effectiveN: '调用点已由 5D-4 effective_n_plan.json 登记；须等 7A-2/7A-3 配对明细后由 7C-3 运行，当前不得用 rawN 或 0 冒充',
      eventN: '仅 ENSO 切片必填——位置已由 5D-2 by_sector.json 登记（enso 块），实数属 9C-4 切片取样',
      pairedDiff: '相对预注册对照日的配对差异与匹配成功率——属 7A-3，本阶段占位',
      splitDirection: '三段方向分组统计（各段收益/回撤画像与方向一致性判定）——属 7C-1，切分口径已由 5D-1 落盘 events_split_counts.json',
    },
    noVerdict: true,
    total,
    datasets,
  };
  const file = path.join(outDir, FWD_FILE);
  const bytes = writePrettyJson(file, payload);
  return { file, bytes, stats: { total, datasets } };
}
