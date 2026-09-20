/**
 * 筹码松动分组输出骨架模块（5D-2 起）。
 *
 * 职责：登记板块/子行业分组标签来源并输出分组计数骨架 by_sector.json
 * （上篇 §8.2 交付顺序：全池 → 科技/银行/零售板块 → 子行业 → 中证500一级行业
 * 按样本量降序 → ENSO 独立事件切片）：
 * - 分组标签单源登记（SECTOR_SOURCES）：csi500Pit=industry_map.json 一级行业
 *   （东财 f127 当前快照，回填历史仅标注偏差画像）、techSector=pool.json
 *   industry（科技子行业）、bankSector=layer（银行四层）、retailSector=sector
 *   （零售四子行业）；mainAnchor49 恒 null（锚点与对拍样本池，不进板块交付）；
 * - 计数口径与 5C-1 同源：rawN/stockN/byMaxState 互斥计数
 *   （watch+warning+confirmed=rawN），组内按 code 去重、全池按 dataset+code；
 * - 子行业/一级行业按 rawN 降序、并列按标签升序（确定性排序，重跑幂等）；
 * - 标签缺失（行业映射缺口/pool.json 缺分组字段）计入各池 unmapped 组：
 *   计入池级与全池计数、不进入子行业分册；
 * - ENSO 为跨行业独立事件切片（非行业板块）：eventN 字段位置登记于 enso 块，
 *   实数由 9C-4 切片取样落盘；同一 ENSO 事件内多只股票不构成多次独立验证；
 * - 不变式：组内互斥和、子行业+unmapped 求和=池计数（rawN 与 stockN）、
 *   锚点池+四板块池=全池 total、全部与 5C-1 events_counts.json 逐位互检，
 *   任一不满足抛错禁止落盘；
 * - sectorOf 导出纯函数，41 列事件台账 sector 列（plannedBy=5D-2）由此填充；
 * - 纯描述性分组计数，不写胜率/期望/收益等结论性判断
 *   （分组命中数属台账生成、effectiveN 属 5D-4）。
 */
import path from 'node:path';
import { DATASET_SPECS, safeReadJson, writePrettyJson } from './chipScreen.mjs';

export const SECTORS_FILE = 'by_sector.json';
const MUTEX_STATES = ['watch', 'warning', 'confirmed'];
const POOL_ORDER = Object.freeze(['csi500Pit', 'techSector', 'bankSector', 'retailSector']);

// 分组标签来源登记（单一事实源）：台账 sector 列、by_sector.json 与子行业分册
// 命名共用；路径经 DATASET_SPECS 解析不重复硬编码。
export const SECTOR_SOURCES = {
  csi500Pit: {
    file: 'industry_map.json', rows: 'rows', field: 'industry', subKey: 'byIndustry',
    label: '中证500一级行业（东财 f127 当前快照）',
    bias: '行业映射为当前快照非 point-in-time，回填历史仅标注偏差画像，不得当作历史行业事实（上篇 §8.1）',
  },
  techSector: { file: 'pool.json', rows: 'stocks', field: 'industry', subKey: 'byIndustry', label: '科技子行业' },
  bankSector: { file: 'pool.json', rows: 'stocks', field: 'layer', subKey: 'byLayer', label: '银行四层' },
  retailSector: { file: 'pool.json', rows: 'stocks', field: 'sector', subKey: 'bySubSector', label: '零售四子行业' },
  mainAnchor49: { sector: null, note: '锚点与对拍样本池（5B-2 对拍落盘承载），不进入板块交付；事件计入全池 total' },
};

// 池目录内文件解析：三专项池 pool.json stocks / PIT industry_map.json rows → Map(code→标签)。
function readLabelMap(dataset) {
  const src = SECTOR_SOURCES[dataset];
  const spec = DATASET_SPECS.find((s) => s.id === dataset);
  const j = safeReadJson(path.resolve(spec.path, src.file));
  if (j.__error) throw new Error(`${dataset} 分组标签源 ${src.file} 读取失败：${j.__error}（禁止落盘）`);
  const list = j[src.rows];
  if (!Array.isArray(list)) throw new Error(`${dataset} 分组标签源 ${src.file} 缺 ${src.rows} 数组（禁止落盘）`);
  return new Map(list.map((s) => [s.code, s[src.field] ?? null]));
}

// 全部分组标签映射（每次调用重读，文件级幂等）。
export function buildSectorMaps() {
  return Object.fromEntries(POOL_ORDER.map((dataset) => [dataset, readLabelMap(dataset)]));
}

/**
 * 归属函数：返回 dataset+code 的板块/子行业标签；mainAnchor49 恒 null
 * （不进板块交付）、标签缺失为 null（计入该池 unmapped 组）。
 */
export function sectorOf(maps, dataset, code) {
  return maps[dataset]?.get(code) ?? null;
}

// 单组计数：事件行 -> rawN/byMaxState（互斥）/stockN（事件行 7 列，同 5C-1 口径）。
function countGroup(rows, stockKey) {
  const byMaxState = { watch: 0, warning: 0, confirmed: 0 };
  const codes = new Set();
  for (const r of rows) {
    if (!MUTEX_STATES.includes(r[4])) throw new Error(`事件行 maxRawState 非互斥档（${r[4]}）：${r[0]}@${r[2]}`);
    byMaxState[r[4]] += 1;
    codes.add(stockKey(r));
  }
  const rawN = rows.length;
  const mutexSum = byMaxState.watch + byMaxState.warning + byMaxState.confirmed;
  if (mutexSum !== rawN) {
    throw new Error(`互斥计数不变式破坏：watch+warning+confirmed=${mutexSum} != rawN=${rawN}，禁止落盘`);
  }
  return { rawN, stockN: codes.size, byMaxState };
}

// 池内子行业分组：按标签分组计数并按 rawN 降序（并列标签升序）；标签缺失入 unmapped。
function subCounts(dataset, rows, maps) {
  const byLabel = {};
  const unmappedRows = [];
  for (const r of rows) {
    const label = sectorOf(maps, dataset, r[0]);
    if (label == null) unmappedRows.push(r);
    else (byLabel[label] ??= []).push(r);
  }
  const groups = Object.entries(byLabel)
    .map(([sector, rs]) => ({ sector, ...countGroup(rs, (r) => r[0]) }))
    .sort((a, b) => b.rawN - a.rawN || (a.sector < b.sector ? -1 : a.sector > b.sector ? 1 : 0));
  const unmapped = countGroup(unmappedRows, (r) => r[0]);
  return { groups, unmapped };
}

/**
 * 全池分组计数：锚点池 + 四板块池（各含子行业分组与 unmapped）+ 全池合计；
 * 三重互检（子行业求和=池、锚点+四池=total、与 5C-1 逐位），不满足抛错。
 */
export function countBySector(eventRows, maps, eventCounts) {
  const byDataset = {};
  const group = (dataset) => byDataset[dataset] ?? (byDataset[dataset] = []);
  for (const r of eventRows) group(r[1]).push(r);

  const total = countGroup(eventRows, (r) => `${r[1]}:${r[0]}`);
  const anchorPool = { dataset: 'mainAnchor49', ...countGroup(byDataset.mainAnchor49 ?? [], (r) => r[0]) };
  const sectors = {};
  for (const dataset of POOL_ORDER) {
    const rows = byDataset[dataset] ?? [];
    const pool = countGroup(rows, (r) => r[0]);
    const { groups, unmapped } = subCounts(dataset, rows, maps);
    // 每只股票恰有一个分组标签：子行业求和+unmapped 必须逐位等于池计数。
    const sum = groups.reduce(
      (a, g) => ({
        rawN: a.rawN + g.rawN, stockN: a.stockN + g.stockN,
        watch: a.watch + g.byMaxState.watch, warning: a.warning + g.byMaxState.warning, confirmed: a.confirmed + g.byMaxState.confirmed,
      }),
      { rawN: unmapped.rawN, stockN: unmapped.stockN, watch: unmapped.byMaxState.watch, warning: unmapped.byMaxState.warning, confirmed: unmapped.byMaxState.confirmed },
    );
    if (sum.rawN !== pool.rawN || sum.stockN !== pool.stockN || sum.watch !== pool.byMaxState.watch
      || sum.warning !== pool.byMaxState.warning || sum.confirmed !== pool.byMaxState.confirmed) {
      throw new Error(`${dataset} 子行业分组求和与池计数不一致，禁止落盘`);
    }
    sectors[dataset] = { ...pool, [SECTOR_SOURCES[dataset].subKey]: groups, unmapped };
  }
  // 锚点池 + 四板块池 = 全池合计（未知池事件行会在此暴露）。
  const poolSum = [anchorPool, ...POOL_ORDER.map((d) => sectors[d])].reduce(
    (a, c) => ({
      rawN: a.rawN + c.rawN, stockN: a.stockN + c.stockN,
      watch: a.watch + c.byMaxState.watch, warning: a.warning + c.byMaxState.warning, confirmed: a.confirmed + c.byMaxState.confirmed,
    }),
    { rawN: 0, stockN: 0, watch: 0, warning: 0, confirmed: 0 },
  );
  if (poolSum.rawN !== total.rawN || poolSum.stockN !== total.stockN || poolSum.watch !== total.byMaxState.watch
    || poolSum.warning !== total.byMaxState.warning || poolSum.confirmed !== total.byMaxState.confirmed) {
    throw new Error('锚点池+四板块池求和与全池合计不一致，禁止落盘');
  }
  // 与 5C-1 events_counts.json 逐位互检（口径漂移在此暴露）。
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
  ref(anchorPool, eventCounts.datasets.mainAnchor49, '锚点池 mainAnchor49');
  for (const dataset of POOL_ORDER) ref(sectors[dataset], eventCounts.datasets[dataset], `板块池 ${dataset}`);
  return { total, anchorPool, sectors };
}

// ENSO 独立事件切片位置块：eventN 字段位置与切片口径登记 + 日历清单盘点
// （描述性数据事实，非切片取样结果——取样与实数属 9C-4）。
function ensoPosition() {
  const spec = DATASET_SPECS.find((s) => s.id === 'ensoEvents');
  const j = safeReadJson(path.resolve(spec.path, 'roni.json'));
  if (j.__error || !Array.isArray(j.events)) throw new Error(`ENSO 事件日历 roni.json 读取失败（禁止落盘）`);
  const events = j.events;
  return {
    state: 'position-registered',
    eventN: null,
    eventNPolicy: 'eventN 仅 ENSO 切片必填（上篇 §8.2）：字段位置由本块登记，切片取样与实数统计属 9C-4，本骨架不生成',
    notAnIndustrySector: true,
    sameEventRule: 'ENSO 是跨行业事件切片而非行业板块：不得伪装成一个行业板块、不与其他板块求和互检（上篇 §8.1/§8.2 交付顺序 5）；同一 ENSO 事件内多只股票不构成多次独立厄尔尼诺验证（《规范_算法研究与回测验收.md》二.1）',
    sourceInventory: {
      file: `${spec.path}/roni.json`,
      dataVersion: j.meta?.dataVersion ?? null,
      events: events.length,
      warm: events.filter((e) => e.type === 'warm').length,
      cold: events.filter((e) => e.type === 'cold').length,
      eventIdRange: [events[0]?.eventId ?? null, events[events.length - 1]?.eventId ?? null],
      note: '日历事件清单盘点（描述性数据事实，非切片取样结果，未做样本窗口过滤）',
    },
  };
}

/**
 * 分组计数落盘（5D-2）：by_sector.json，summary 类小文件可读写出；可重复运行，
 * 内容除 generatedAt 外逐位确定。
 */
export function writeSectorCounts(outDir, eventRows, eventCounts, metaParams) {
  const maps = buildSectorMaps();
  const counts = countBySector(eventRows, maps, eventCounts);
  const payload = {
    description: '筹码松动分组输出骨架（5D-2）：全池/科技-银行-零售板块/子行业/ENSO 分组计数与字段位置登记，纯描述性计数，不含胜率/期望/收益等结论性判断',
    scriptVersion: metaParams.scriptVersion,
    algorithmVersion: metaParams.algorithmVersion,
    generatedAt: new Date().toISOString(),
    dataSource: '5B-1 候选事件行（candidate_events_{dataset}*.json 同源内存数据，每事件一行、以 detectedAt 只计一次）+ 分组标签源（industry_map.json / 三专项池 pool.json，SECTOR_SOURCES 单源登记）',
    priceMode: 'TR',
    thresholdsChanged: false,
    groupPolicy: {
      deliveryOrder: '全池 total → 科技/银行/零售板块 → 子行业（科技子行业/银行四层/零售四子行业）→ 中证500一级行业按样本量降序 → ENSO 独立事件切片（上篇 §8.2 交付顺序）',
      sectorColumn: '41 列台账 sector 列由 sectorOf 填充（plannedBy=5D-2）：csi500Pit=一级行业、techSector=科技子行业、bankSector=银行四层、retailSector=零售四子行业、mainAnchor49 恒 null；fixed_sample_fields.json sector 列保持 null 占位（5B-3 契约，台账生成时填充）',
      anchorPolicy: SECTOR_SOURCES.mainAnchor49.note,
      subGroupOrder: '子行业/一级行业按 rawN 降序、并列按标签升序（确定性排序，重跑幂等）',
      unmapped: '分组标签缺失（csi500Pit 行业映射缺口 / pool.json 缺分组字段）的事件计入该池 unmapped 组：计入池级与全池计数、不进入子行业分册',
      stockN: '组内按 code 去重、全池按 dataset+code（跨池双计，与 5C-1 stockN 口径逐位同源）；每只股票恰有一个分组标签，子行业 stockN 求和+unmapped=池 stockN（运行时断言）',
      biasDeclaration: `${SECTOR_SOURCES.csi500Pit.bias}；三专项池分组为其池定义口径（当前成分回填历史，上篇 §8.1 各池限制）`,
      ensoPolicy: 'ENSO 为跨行业独立事件切片（非行业板块）：eventN 位置登记于 enso 块、实数属 9C-4；不入池级分组计数、不与其他板块求和互检',
      crossCheck: '组内互斥和=组 rawN；子行业+unmapped 求和=池计数（rawN 与 stockN）；锚点池+四板块池=全池 total；全部与 5C-1 events_counts.json 逐位互检——运行时断言，不满足抛错禁止落盘',
    },
    filePlan: {
      poolVolumes: 'events_{dataset}.json 池级分册五册（events_schema.json filePolicy 已登记）：科技/银行/零售子行业视图优先由分册行内 sector 列承载',
      sectorVolumePattern: 'events_{dataset}__{sector}.json 子行业/一级行业拆分册（5D-2 登记）：中证500全池分册按一级行业拆分，行业清单与拆分顺序=sectors.csi500Pit.byIndustry 数组序（样本量降序）；科技/银行/零售子行业分册仅在池级分册超限时启用',
      industryOverflow: '单行业分册仍超 2MB 时按事件年份合并分块（沿用 5B-1 candidate_events 先例，文件名带年份区间后缀），禁止改存 CSV/Excel',
      materialization: '分册文件在事件台账生成阶段物化，本骨架只登记命名模式与拆分顺序（eventsGenerated=false）',
    },
    deferredCounts: {
      hitNByHorizon: '各分组三窗口命中数——台账生成时按 hit5/10/20 列统计（池级口径已由 5C-2 落盘 events_hit_counts.json）',
      effectiveN: '各分组调用点已由 5D-4 effective_n_plan.json 登记；须等 7A-2/7A-3 配对明细后由 7C-3 运行，当前不得用 rawN 或 0 冒充',
      eventN: 'ENSO 独立事件数——位置已登记（enso.eventN），切片取样与实数属 9C-4',
    },
    noVerdict: true,
    total: counts.total,
    anchorPool: { ...counts.anchorPool, note: SECTOR_SOURCES.mainAnchor49.note },
    sectors: counts.sectors,
    enso: ensoPosition(),
  };
  const file = path.join(outDir, SECTORS_FILE);
  const bytes = writePrettyJson(file, payload);
  return { file, bytes, counts };
}
