/**
 * 筹码松动三段时间切分口径模块（5D-1 起）。
 *
 * 职责：对 5B-1 候选事件行（每事件一行、以 detectedAt 只计一次）按冻结三段边界
 * 输出分段计数骨架，落盘 events_split_counts.json：
 * - 边界冻结复用中证500已冻结日期以便横向比较（上篇 §8.1），三段首尾相邻
 *   连续不重叠、闭区间归属，不得因本次结果重新划界；
 * - 归属键为事件 detectedAt（首检日，asOf 同源），confirmedAt/endedAt 不参与
 *   分段——跨段事件整体归入首检日所在段；
 * - 第三段定名 recentEvaluation：2023-07-01~2026-09-10 汇总结果已在其他研究
 *   公开，本研究不得再称 sealed holdout 或宣称未窥视验证（P0-F）；
 * - 越界事件（detectedAt 在 2007-01-04 之前或 2026-09-10 之后）计入 outOfRange
 *   组：只从三段统计排除、不从事件总体 rawN 排除（与 5C-2 不足窗口排除同思路）；
 * - 不变式：段内 watch+warning+confirmed=段 rawN、三段和+outOfRange=池计数
 *   （与 5C-1 events_counts.json 逐位互检）、三段连续性，任一不满足抛错禁止落盘；
 * - splitOf 导出纯函数，41 列事件台账 split 列（plannedBy=5D-1）由此填充；
 * - 纯描述性计数，不写胜率/期望/收益等结论性判断。
 */
import path from 'node:path';
import { writePrettyJson } from './chipScreen.mjs';

export const SPLITS_FILE = 'events_split_counts.json';

// 冻结三段边界（上篇 §8.1）：复用中证500已冻结日期以便横向比较，不得重新划界；
// 第三段原名 sealedHoldout，其汇总结果已公开，本课题必须改称 recentEvaluation。
export const SPLIT = Object.freeze({
  development: Object.freeze(['2007-01-04', '2018-12-31']),
  validation: Object.freeze(['2019-01-01', '2023-06-30']),
  recentEvaluation: Object.freeze(['2023-07-01', '2026-09-10']),
});
export const SPLIT_NAMES = Object.freeze(['development', 'validation', 'recentEvaluation']);
const MUTEX_STATES = ['watch', 'warning', 'confirmed'];
const SEGMENT_KEYS = Object.freeze([...SPLIT_NAMES, 'outOfRange']);

const dayMs = (date) => Date.parse(`${date}T00:00:00Z`);

/**
 * 归属函数（与 csi500Research.splitOf 同语义，仅第三段更名）：
 * 闭区间 [from, to]，落在段内返回段名，三段之外返回 null。
 */
export function splitOf(date) {
  for (const name of SPLIT_NAMES) {
    const [from, to] = SPLIT[name];
    if (date >= from && date <= to) return name;
  }
  return null;
}

// 三段连续性不变式：相邻段首尾相差恰好 1 个自然日，保证
// [2007-01-04, 2026-09-10] 内任一日期唯一归属一段（无空洞无重叠）。
function assertSplitContiguity() {
  for (const [prev, next] of [['development', 'validation'], ['validation', 'recentEvaluation']]) {
    const gapDays = (dayMs(SPLIT[next][0]) - dayMs(SPLIT[prev][1])) / 86_400_000;
    if (gapDays !== 1) {
      throw new Error(`三段边界不连续：${prev} 末日 ${SPLIT[prev][1]} 与 ${next} 首日 ${SPLIT[next][0]} 相差 ${gapDays} 天，禁止落盘`);
    }
  }
}

// 单组分段计数：事件行 -> {rawN, stockN, byMaxState, splits, outOfRange}。
// 事件行 7 列：code/dataset/detectedAt/confirmedAt/maxRawState/endedAt/open。
// stockKey 决定 stockN 去重键：池内按 code、全池按 dataset+code（跨池双计口径，
// 与 5C-1 逐位同源可互检；段内 stockN 用同一键）。
function countGroup(rows, stockKey) {
  const splits = {};
  for (const name of SPLIT_NAMES) splits[name] = { rawN: 0, stockN: 0, byMaxState: { watch: 0, warning: 0, confirmed: 0 } };
  const outOfRange = { rawN: 0, stockN: 0, byMaxState: { watch: 0, warning: 0, confirmed: 0 } };
  const codes = Object.fromEntries(SEGMENT_KEYS.map((k) => [k, new Set()]));
  for (const r of rows) {
    if (!MUTEX_STATES.includes(r[4])) throw new Error(`事件行 maxRawState 非互斥档（${r[4]}）：${r[0]}@${r[2]}`);
    const seg = splitOf(r[2]) ?? 'outOfRange';
    const g = seg === 'outOfRange' ? outOfRange : splits[seg];
    g.rawN += 1;
    g.byMaxState[r[4]] += 1;
    codes[seg].add(stockKey(r));
  }
  for (const key of SEGMENT_KEYS) {
    const g = key === 'outOfRange' ? outOfRange : splits[key];
    g.stockN = codes[key].size;
    const mutexSum = g.byMaxState.watch + g.byMaxState.warning + g.byMaxState.confirmed;
    if (mutexSum !== g.rawN) {
      throw new Error(`${key} 段互斥计数不变式破坏：watch+warning+confirmed=${mutexSum} != rawN=${g.rawN}，禁止落盘`);
    }
  }
  // 组级合计 = 三段 + 越界之和（段级已互斥自洽，此处求和必然覆盖全部事件行）。
  const total = {
    rawN: 0,
    stockN: new Set(rows.map(stockKey)).size,
    byMaxState: { watch: 0, warning: 0, confirmed: 0 },
  };
  for (const key of SEGMENT_KEYS) {
    const g = key === 'outOfRange' ? outOfRange : splits[key];
    total.rawN += g.rawN;
    for (const s of MUTEX_STATES) total.byMaxState[s] += g.byMaxState[s];
  }
  if (total.rawN !== rows.length) throw new Error(`分段求和 ${total.rawN} != 事件行数 ${rows.length}，禁止落盘`);
  return { ...total, splits, outOfRange };
}

/**
 * 全池分段计数：按池分组 + 全池合计；与 5C-1 计数（eventCounts）逐位互检，
 * 分池求和与全池合计逐位互检，不满足抛错。
 */
export function countBySplit(eventRows, eventCounts) {
  const byDataset = {};
  const group = (dataset) => byDataset[dataset] ?? (byDataset[dataset] = []);
  for (const r of eventRows) group(r[1]).push(r);
  const datasets = {};
  for (const [dataset, rows] of Object.entries(byDataset)) datasets[dataset] = countGroup(rows, (r) => r[0]);
  const total = countGroup(eventRows, (r) => `${r[1]}:${r[0]}`);
  const ref = (g, r, label) => {
    if (!r) throw new Error(`${label} 在 5C-1 计数中缺失，禁止落盘`);
    if (g.rawN !== r.rawN || g.stockN !== r.stockN) {
      throw new Error(`${label} rawN/stockN（${g.rawN}/${g.stockN}）与 5C-1（${r.rawN}/${r.stockN}）不一致，禁止落盘`);
    }
    for (const s of MUTEX_STATES) {
      if (g.byMaxState[s] !== r.byMaxState[s]) {
        throw new Error(`${label} byMaxState.${s}（${g.byMaxState[s]}）与 5C-1（${r.byMaxState[s]}）不一致，禁止落盘`);
      }
    }
  };
  ref(total, eventCounts.total, '全池');
  for (const [dataset, g] of Object.entries(datasets)) ref(g, eventCounts.datasets[dataset], `分池 ${dataset}`);
  const sum = { rawN: 0 };
  for (const key of SEGMENT_KEYS) sum[key] = 0;
  for (const c of Object.values(datasets)) {
    sum.rawN += c.rawN;
    for (const key of SEGMENT_KEYS) sum[key] += (key === 'outOfRange' ? c.outOfRange : c.splits[key]).rawN;
  }
  if (sum.rawN !== total.rawN) throw new Error('分池分段求和与全池合计不一致，禁止落盘');
  for (const key of SEGMENT_KEYS) {
    const totalSegRawN = (key === 'outOfRange' ? total.outOfRange : total.splits[key]).rawN;
    if (sum[key] !== totalSegRawN) {
      throw new Error(`分池 ${key} 段求和 ${sum[key]} 与全池合计 ${totalSegRawN} 不一致，禁止落盘`);
    }
  }
  return { total, datasets };
}

/**
 * 分段计数落盘（5D-1）：events_split_counts.json，summary 类小文件可读写出；
 * 可重复运行，内容除 generatedAt 外逐位确定。
 */
export function writeSplitCounts(outDir, eventRows, eventCounts, metaParams) {
  assertSplitContiguity();
  const counts = countBySplit(eventRows, eventCounts);
  const payload = {
    description: '筹码松动三段时间切分计数（5D-1，正式口径骨架）：development/validation/recentEvaluation 分段计数与越界登记，纯描述性计数，不含胜率/期望/收益等结论性判断，不含三段方向一致性结论（属 7C-1）',
    scriptVersion: metaParams.scriptVersion,
    algorithmVersion: metaParams.algorithmVersion,
    generatedAt: new Date().toISOString(),
    dataSource: '5B-1 候选事件行（candidate_events_{dataset}*.json 同源内存数据，每事件一行、以 detectedAt 只计一次；判定直接 import 前端 buildChipLooseningEvents，未复制算法口径）',
    priceMode: 'TR',
    thresholdsChanged: false,
    splitPolicy: {
      frozenBoundaries: 'development=2007-01-04..2018-12-31 / validation=2019-01-01..2023-06-30 / recentEvaluation=2023-07-01..2026-09-10（复用中证500已冻结日期以便横向比较，上篇 §8.1；三段都不得因本次结果重新划界）',
      assignKey: '按事件 detectedAt（首检日，asOf 同源）闭区间归属；confirmedAt/endedAt 不参与分段——跨段事件（首检与确认/结束分属两段）整体归入首检日所在段（事件以首检日只计一次的同一口径）',
      boundarySemantics: '闭区间 [from, to]：2018-12-31 归 development、2019-01-01 归 validation、2023-07-01 归 recentEvaluation、2026-09-10 归 recentEvaluation；三段首尾相邻连续不重叠（运行时断言），[2007-01-04, 2026-09-10] 内任一日期唯一归属一段',
      naming: '第三段定名 recentEvaluation——2023-07-01..2026-09-10 的汇总结果已在其他研究中公开，本课题不得再称 sealed holdout，也不得宣称未窥视验证（P0-F/上篇 §8.1）；中证500既有脚本内的旧段名变量不受本课题改名约束，不得反向改写',
      outOfRange: 'detectedAt 落在三段之外（早于 2007-01-04 或晚于 2026-09-10）的事件计入 outOfRange 组：只从三段统计排除、不从事件总体 rawN 排除，保留于无条件画像（与 5C-2 不足窗口排除同思路）；本批数据无越界事件，口径先行登记防数据追加后末端新事件越界',
      stockN: '段内与组级同键去重：池内按 code、全池按 dataset+code（跨池双计，与 5C-1 stockN 口径逐位同源）；同一股票可在多段各有事件，各段 stockN 之和可大于组 stockN，不做求和互检（描述性参考）',
      ensoPolicy: 'ENSO 为事件日历非行情池，不入池级分段计数（eventN 位置已由 5D-2 by_sector.json 登记，实数属 9C-4）',
      crossCheck: '组级 rawN/stockN/byMaxState 与 5C-1 events_counts.json 同池逐位互检；段内互斥和=段 rawN；三段和+outOfRange=组 rawN；分池分段求和与全池合计逐位互检——全部运行时断言，不满足抛错禁止落盘',
    },
    deferredCounts: {
      effectiveN: '调用点已由 5D-4 effective_n_plan.json 登记；须等 7A-2/7A-3 配对明细后由 7C-3 运行，当前不得用 rawN 或 0 冒充',
      eventN: '仅 ENSO 切片必填——位置已由 5D-2 by_sector.json 登记（enso 块），实数属 9C-4 切片取样',
      splitDirection: '三段方向统计（各段收益/回撤画像与方向一致性判定）——属 7C-1，本文件只登记分段计数骨架',
    },
    noVerdict: true,
    total: counts.total,
    datasets: counts.datasets,
  };
  const file = path.join(outDir, SPLITS_FILE);
  const bytes = writePrettyJson(file, payload);
  return { file, bytes, counts };
}
