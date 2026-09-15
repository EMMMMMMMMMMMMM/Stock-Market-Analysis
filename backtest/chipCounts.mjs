/**
 * 筹码松动事件计数口径模块（5C-1 起）。
 *
 * 职责：对 5B-1 候选事件行（每事件一行、以 detectedAt 只计一次）输出正式计数口径
 * rawN / stockN / watch-warning-confirmed 互斥计数，落盘 events_counts.json：
 * - rawN：原始独立预警事件数（同一连续事件只计一次，事件行数即事件数）；
 * - byMaxState：watch/warning/confirmed 按每个事件达到的最高原始等级互斥计数，
 *   三者之和必须等于 rawN（不变式，不满足即抛错，禁止静默落盘）；
 * - stockN：不同股票数（池内按 code 去重；全池合计=各池之和，跨池重复股票
 *   沿用 5B-1 各池独立登记口径，统一去重由 9D 处理）；
 * - hitN/effectiveN/eventN 不在本阶段：hitNByHorizon 属 5C-2、effectiveN 属 5D-4、
 *   eventN 属 ENSO 切片（5D-2/9C-4），meta 占位登记防口径混读；
 * - 纯描述性计数，不写胜率/期望/收益等结论性判断。
 */
import path from 'node:path';
import { writePrettyJson } from './chipScreen.mjs';

export const COUNTS_FILE = 'events_counts.json';
const MUTEX_STATES = ['watch', 'warning', 'confirmed'];

// 单组计数：事件行 -> rawN/byMaxState（互斥）/stockN/openN/confirmedAtN。
// 事件行 7 列：code/dataset/detectedAt/confirmedAt/maxRawState/endedAt/open。
// stockKey 决定 stockN 去重键：池内按 code、全池按 dataset+code（跨池双计口径，
// 与 rawN 各池求和同源可互检；真实跨池去重股票数另行输出）。
function countGroup(rows, stockKey) {
  const byMaxState = { watch: 0, warning: 0, confirmed: 0 };
  const codes = new Set();
  let openN = 0;
  let confirmedAtN = 0;
  for (const r of rows) {
    if (!MUTEX_STATES.includes(r[4])) throw new Error(`事件行 maxRawState 非互斥档（${r[4]}）：${r[0]}@${r[2]}`);
    byMaxState[r[4]] += 1;
    codes.add(stockKey(r));
    if (r[6] === true) openN += 1;
    if (r[3] != null) confirmedAtN += 1;
  }
  const rawN = rows.length;
  const mutexSum = byMaxState.watch + byMaxState.warning + byMaxState.confirmed;
  if (mutexSum !== rawN) {
    throw new Error(`互斥计数不变式破坏：watch+warning+confirmed=${mutexSum} != rawN=${rawN}，禁止落盘`);
  }
  return { rawN, stockN: codes.size, byMaxState, openN, confirmedAtN };
}

/**
 * 全池事件计数：按池分组 + 全池合计（合计口径与各池求和逐位一致：stockN 跨池双计，
 * 与 5B-1 事件行各池独立登记口径同源，统一去重由 9D 处理；真实去重股票数
 * dedupStockN 另行输出供参考）。
 */
export function countEvents(eventRows) {
  const byDataset = {};
  const group = (dataset) => byDataset[dataset] ?? (byDataset[dataset] = []);
  for (const r of eventRows) group(r[1]).push(r);
  const datasets = {};
  for (const [dataset, rows] of Object.entries(byDataset)) datasets[dataset] = countGroup(rows, (r) => r[0]);
  const total = countGroup(eventRows, (r) => `${r[1]}:${r[0]}`);
  total.dedupStockN = new Set(eventRows.map((r) => r[0])).size;
  const sumPools = Object.values(datasets).reduce(
    (acc, c) => ({
      rawN: acc.rawN + c.rawN, stockN: acc.stockN + c.stockN,
      watch: acc.watch + c.byMaxState.watch, warning: acc.warning + c.byMaxState.warning, confirmed: acc.confirmed + c.byMaxState.confirmed,
    }),
    { rawN: 0, stockN: 0, watch: 0, warning: 0, confirmed: 0 },
  );
  // 分池计数与合计逐位互检（分组遗漏/重复、去重键口径漂移会在此暴露）。
  if (sumPools.rawN !== total.rawN || sumPools.stockN !== total.stockN
    || sumPools.watch !== total.byMaxState.watch || sumPools.warning !== total.byMaxState.warning
    || sumPools.confirmed !== total.byMaxState.confirmed) {
    throw new Error('分池计数求和与全池合计不一致，禁止落盘');
  }
  return { total, datasets };
}

/**
 * 计数落盘（5C-1）：events_counts.json，summary 类小文件可读写出；可重复运行，
 * 内容除 generatedAt 外逐位确定。
 */
export function writeEventCounts(outDir, eventRows, metaParams) {
  const counts = countEvents(eventRows);
  const payload = {
    description: '筹码松动事件计数（5C-1，正式计数口径骨架）：rawN/stockN/watch-warning-confirmed 互斥计数，纯描述性计数，不含胜率/期望/收益等结论性判断',
    scriptVersion: metaParams.scriptVersion,
    algorithmVersion: metaParams.algorithmVersion,
    generatedAt: new Date().toISOString(),
    dataSource: '5B-1 候选事件行（candidate_events_{dataset}*.json 同源内存数据，每事件一行、以 detectedAt 只计一次；判定直接 import 前端 buildChipLooseningEvents，未复制算法口径）',
    priceMode: 'TR',
    thresholdsChanged: false,
    countPolicy: {
      rawN: '原始独立预警事件数，同一连续事件只计一次（事件行数即事件数，统计单位是事件而非持续日）',
      byMaxState: 'watch/warning/confirmed 按每个事件达到的最高原始等级做互斥计数（事件行 maxRawState 列），watch+warning+confirmed === rawN 为硬不变式，不满足即抛错不落盘',
      stockN: '不同股票数：池内按 code 去重；全池 stockN=各池 stockN 之和（跨池重复股票双计，与 5B-1 事件行各池独立登记口径同源，分池求和与合计可逐位互检；统一去重由 9D 处理）；total.dedupStockN 为跨池真实去重股票数（描述性参考）',
      dedupStockN: '仅 total 有：全池按 code 去重后的真实不同股票数（跨池重复股票只计一次，描述性参考；正式跨池去重台账属 9D）',
      openN: '截至序列末端仍未结束的事件数（描述性补充，不参与互斥计数）',
      confirmedAtN: '事件内升级到 confirmed 的事件数（描述性补充；升级是事件属性不另生成样本）',
      mutexInvariant: 'hold',
    },
    deferredCounts: {
      hitN: '已由 5C-2 落盘 events_hit_counts.json（hitNByHorizon.{5,10,20} 三窗口分计，hitN=hit20），本文件不再重复登记',
      effectiveN: '调用点已由 5D-4 effective_n_plan.json 登记；须等 7A-2/7A-3 配对明细后由 7C-3 运行，当前不得用 rawN 或 0 冒充',
      eventN: '仅 ENSO 切片必填——位置已由 5D-2 by_sector.json 登记（enso 块），实数属 9C-4 切片取样',
    },
    noVerdict: true,
    total: counts.total,
    datasets: counts.datasets,
  };
  const file = path.join(outDir, COUNTS_FILE);
  const bytes = writePrettyJson(file, payload);
  return { file, bytes, counts };
}
