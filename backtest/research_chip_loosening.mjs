/**
 * 筹码松动代理预警研究脚本。
 *
 * 阶段 5D-4 effectiveN 调用点骨架：直接复用 csi500Research.mjs::twoWayClusterMean，
 * 冻结 pairedRet20/pairedDd20 主端点、全池/板块/子行业/三段调用矩阵、输入契约与阻塞提示；
 * 7A-2/7A-3 配对明细尚未生成，故不提前运行 7C-3、不写伪 effectiveN。
 * - 5A/5B/5C/5D-1~5D-3 骨架与落盘产物全部保留。
 *
 * 数据解析、全池扫描与候选落盘组件化于 backtest/chipScreen.mjs；
 * 固定样本选取组件化于 backtest/chipSamples.mjs；
 * 对拍字段输出组件化于 backtest/chipEventFields.mjs；
 * 事件计数口径组件化于 backtest/chipCounts.mjs；
 * 未来窗口命中口径组件化于 backtest/chipHits.mjs；
 * 未来收益与回撤统计组件化于 backtest/chipFwd.mjs；
 * 三段时间切分口径组件化于 backtest/chipSplits.mjs；
 * 分组输出骨架组件化于 backtest/chipSectors.mjs；
 * 源敏感性骨架组件化于 backtest/chipSourceSens.mjs（规范三：超限文件新增内容剥离）。
 * effectiveN 调用点骨架组件化于 backtest/chipEffectiveN.mjs。
 *
 * 用法（Node 26 原生 TS 剥离；Node 22 须加 --experimental-strip-types）：
 *   node backtest/research_chip_loosening.mjs
 *   node backtest/research_chip_loosening.mjs --out-dir backtest/output_chip_loosening
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  MAX_JSON_BYTES, CORE_FILE, DATASET_SPECS,
  writeCompactTable, writePrettyJson, safeReadJson, screenAllPools, writeCandidateFiles,
} from './chipScreen.mjs';
import { readOrFreezeSamples, SAMPLES_FILE } from './chipSamples.mjs';
import { buildFixedSampleFields, FIELDS_FILE } from './chipEventFields.mjs';
import { writeEventCounts, COUNTS_FILE } from './chipCounts.mjs';
import { writeHitCounts, HITS_FILE } from './chipHits.mjs';
import { writeFwdStats, FWD_FILE } from './chipFwd.mjs';
import { writeSplitCounts, splitOf, SPLIT, SPLITS_FILE } from './chipSplits.mjs';
import { writeSectorCounts, SECTOR_SOURCES, SECTORS_FILE, buildSectorMaps, sectorOf } from './chipSectors.mjs';
import { writeSensitivity, SOURCE_SENS_FILE, COMPARE_MODES, FLIP_RULES } from './chipSourceSens.mjs';
import { writeEffectiveNPlan, EFFECTIVE_N_FILE, CLUSTER_CONFIG, EFFECTIVE_N_ENDPOINTS, estimateEndpoint, estimatePrimaryPair } from './chipEffectiveN.mjs';

const SCRIPT_VERSION = 'research-chip-loosening-v13';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');

// 事件明细字段名数组（两段式紧凑 JSON 的列定义，rows[i][j] 对应 name）。
// plannedBy 标注该字段由哪个微任务填充；5A-3 只登记定义，数据行由 5B-3 起填充。
const EVENT_FIELD_SPECS = [
  { name: 'code', note: '股票代码（6 位）', plannedBy: '5B-3' },
  { name: 'dataset', note: '样本池标识（mainAnchor49/csi500Pit/techSector/bankSector/retailSector/ensoEvents），9D 去重与 5D-3 源敏感性共用', plannedBy: '5B-3' },
  { name: 'sector', note: '板块/子行业分组标签（chipSectors.mjs sectorOf 填充）：csi500Pit=一级行业（industry_map 当前快照，偏差画像）、techSector=科技子行业、bankSector=银行四层、retailSector=零售四子行业（三池 pool.json）、mainAnchor49 恒 null（锚点池不进板块交付）、标签缺失为 null（计入 by_sector.json unmapped）', plannedBy: '5D-2' },
  { name: 'split', note: '三段切分 development/validation/recentEvaluation（按 detectedAt 闭区间归属，越界为 null，边界冻结于 chipSplits.mjs，2023-07-01 起段不得称 sealed holdout）', plannedBy: '5D-1' },
  { name: 'asOf', note: '事件参照日，恒等于 detectedAt（事件以首检日只计一次）', plannedBy: '5B-3' },
  { name: 'detectedAt', note: '事件首次检测日（首个非 none 原始状态日）', plannedBy: '5B-3' },
  { name: 'confirmedAt', note: '首次确认日，未确认为 null', plannedBy: '5B-3' },
  { name: 'state', note: '事件达到的最高原始等级 watch/warning/confirmed（互斥计数口径，三者之和=rawN）', plannedBy: '5B-3' },
  { name: 'score', note: 'detectedAt 当日总分，后续升级不重写', plannedBy: '5B-3' },
  { name: 'windowEnd', note: '当时使用的数据窗口结束日', plannedBy: '5B-3' },
  { name: 'dataQuality', note: '事件检测日数据质量（事件行恒为 ok，limited/invalid 不入台账）', plannedBy: '5B-3' },
  { name: 'sourceHash', note: '源文件级 sha256，无需为每个滚动窗口重复保存', plannedBy: '5B-3' },
  { name: 'aScore', note: 'A 高位交换加速得分（0/15/25）', plannedBy: '5B-3' },
  { name: 'volRatio5', note: 'A 原始值：5/20 日量比（分母无效为 null）', plannedBy: '5B-3' },
  { name: 'bScore', note: 'B 价格效率下降得分（0/15/25）', plannedBy: '5B-3' },
  { name: 'ret5', note: 'B 原始值：前 5 日收益 close[t]/close[t-5]-1', plannedBy: '5B-3' },
  { name: 'range5', note: 'B 原始值：前 5 日高低幅 / close[t-5]', plannedBy: '5B-3' },
  { name: 'efficiency5', note: 'B 原始值：|ret5|/max(range5,0.001)', plannedBy: '5B-3' },
  { name: 'bearish5', note: 'B 原始值：近 5 日收阴根数', plannedBy: '5B-3' },
  { name: 'lastBear', note: 'B 原始值：末根是否收阴', plannedBy: '5B-3' },
  { name: 'cScore', note: 'C 疲弱收盘结构得分（0~20）', plannedBy: '5B-3' },
  { name: 'weakCloseDays', note: 'C 原始值：近 5 日弱收盘天数', plannedBy: '5B-3' },
  { name: 'shadowDays', note: 'C 原始值：近 5 日长上影天数', plannedBy: '5B-3' },
  { name: 'dScore', note: 'D 成本结构得分（0~20）', plannedBy: '5B-3' },
  { name: 'centerShift', note: 'D 原始值：近 20 日重心位移（分母无效为 null）', plannedBy: '5B-3' },
  { name: 'topShare', note: 'D 原始值：顶部 12% 价格带成交占比（分母无效为 null）', plannedBy: '5B-3' },
  { name: 'costBandLow', note: 'D 原始值：成本带下沿（并列取低价带；无 costBand 为 null）', plannedBy: '5B-3' },
  { name: 'costBandHigh', note: 'D 原始值：成本带上沿（无 costBand 为 null）', plannedBy: '5B-3' },
  { name: 'eScore', note: 'E 转弱确认得分（0/10）', plannedBy: '5B-3' },
  { name: 'breakClose10', note: 'E 布尔命中：收盘破前 10 日最低收盘', plannedBy: '5B-3' },
  { name: 'dropFromHigh20', note: 'E 布尔命中：自 20 日高点回撤 ≥3%', plannedBy: '5B-3' },
  { name: 'hit5', note: '未来 5 交易日窗口是否完整（不足窗口从 hitNByHorizon 排除）', plannedBy: '5C-2' },
  { name: 'hit10', note: '未来 10 交易日窗口是否完整', plannedBy: '5C-2' },
  { name: 'hit20', note: '未来 20 交易日窗口是否完整', plannedBy: '5C-2' },
  { name: 'fwdRet5', note: '未来第 5 日收益 close[t+5]/close[t]-1（与因子 ret5 命名区分，t=detectedAt）', plannedBy: '5C-3' },
  { name: 'fwdRet10', note: '未来第 10 日收益', plannedBy: '5C-3' },
  { name: 'fwdRet20', note: '未来第 20 日收益', plannedBy: '5C-3' },
  { name: 'fwdDd5', note: '未来 5 日最大回撤 min(low[t+1..t+5])/close[t]-1', plannedBy: '5C-3' },
  { name: 'fwdDd10', note: '未来 10 日最大回撤', plannedBy: '5C-3' },
  { name: 'fwdDd20', note: '未来 20 日最大回撤', plannedBy: '5C-3' },
  { name: 'inL3Path', note: '是否处于 L3 回测持仓期间（不读取或记录真实账户金额）', plannedBy: '10A-1' },
];

// 事件明细分文件策略：按上篇 §8.2 交付顺序登记板块分册文件名。
// 子行业/一级行业拆分册命名 events_{dataset}__{sector}.json（5D-2 登记，见 filePolicy.sectorVolumes
// 与 by_sector.json filePlan：中证500按一级行业样本量降序拆分，科技/银行/零售优先由池级分册
// 行内 sector 列承载）；主池 mainAnchor49 是锚点与对拍样本池（5B-2 对拍落盘承载），不进入板块事件明细交付。
const EVENT_FILE_SCOPES = [
  { file: 'events_csi500.json', scope: 'csi500Pit', note: '交付顺序 1：中证500 PIT 全池' },
  { file: 'events_tech.json', scope: 'techSector', note: '交付顺序 2：科技专项池' },
  { file: 'events_bank.json', scope: 'bankSector', note: '交付顺序 2：银行专项池' },
  { file: 'events_retail.json', scope: 'retailSector', note: '交付顺序 2：零售专项池' },
  { file: 'events_enso.json', scope: 'ensoEvents', note: '交付顺序 5：ENSO 独立事件切片，另报 eventN，不伪装行业板块' },
];

function parseArgs(argv) {
  const args = { outDir: DEFAULT_OUT_DIR, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--out-dir 需要跟输出目录');
      args.outDir = path.resolve(value);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return args;
}

function printHelp() {
  console.log([
    '用法：node backtest/research_chip_loosening.mjs [--out-dir DIR]',
    '',
    '阶段 5D-4：effectiveN 调用点骨架——直接复用 csi500Research.twoWayClusterMean，',
    '登记 pairedRet20/pairedDd20 主端点、全池/板块/子行业/三段调用矩阵及输入契约；',
    '7A-2/7A-3 配对明细尚未生成，明确阻塞并保留 null，不提前运行 7C-3、不写伪结果。',
  ].join('\n'));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readChipVersion(file) {
  const source = fs.readFileSync(file, 'utf8');
  const match = source.match(/export\s+const\s+CHIP_LOOSENING_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (!match) throw new Error(`未能从 ${file} 读取 CHIP_LOOSENING_VERSION`);
  return match[1];
}

function compactManifestMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const keep = ['description', 'desc', 'source', 'sourceHash', 'fetchDate', 'fetchedAt', 'screenDate', 'memberVersion', 'uniqueCodes', 'intervalRecords', 'bias', 'counts'];
  return Object.fromEntries(keep.filter((key) => key in meta).map((key) => [key, meta[key]]));
}

function summarizeJsonManifest(file) {
  if (!fs.existsSync(file)) return { exists: false };
  const parsed = safeReadJson(file);
  if (parsed.__error) return { exists: true, parseOk: false, error: parsed.__error };
  return {
    exists: true,
    parseOk: true,
    meta: compactManifestMeta(parsed.meta),
    stockN: Array.isArray(parsed.stocks) ? parsed.stocks.length : null,
    memberN: Array.isArray(parsed.members) ? parsed.members.length : null,
  };
}

function scanDataset(spec) {
  const dir = path.resolve(spec.path);
  const exists = fs.existsSync(dir);
  const files = exists ? fs.readdirSync(dir).sort() : [];
  const dataFiles = files.filter((file) => spec.filePattern.test(file));
  const required = Object.fromEntries((spec.requiredFiles ?? []).map((file) => {
    const full = path.join(dir, file);
    return [file, summarizeJsonManifest(full)];
  }));
  return {
    id: spec.id,
    role: spec.role,
    path: spec.path,
    kind: spec.kind,
    status: exists ? 'registered-not-connected' : 'missing',
    directoryExists: exists,
    dataFileCount: dataFiles.length,
    sampleFiles: dataFiles.slice(0, 3),
    required,
    limitation: spec.limitation,
    nextStep: exists
      ? '5B-1 起行情池已接通解析与候选筛选；事件台账字段填充见 5B-3。'
      : '数据目录不存在，后续不得编造样本。',
  };
}

// events_schema.json 的 meta 头部：字段说明、分文件策略、体积与来源口径（规范二 meta 要求）。
function buildEventSchemaMeta(algorithmVersion) {
  return {
    description: '筹码松动代理预警事件明细紧凑 JSON schema 载体（骨架，零数据行）',
    schemaOnly: true,
    scriptVersion: SCRIPT_VERSION,
    algorithmVersion,
    generatedAt: new Date().toISOString(),
    format: '两段式：fieldNames 字段名数组 + rows 行数组，rows[i][j] 对应 fieldNames[j]',
    fieldNotes: Object.fromEntries(EVENT_FIELD_SPECS.map((f) => [f.name, f.note])),
    fieldPlannedBy: Object.fromEntries(EVENT_FIELD_SPECS.map((f) => [f.name, f.plannedBy])),
    filePolicy: {
      pattern: 'events_{scope}.json',
      scopes: EVENT_FILE_SCOPES,
      sectorVolumes: '子行业/一级行业拆分册 events_{dataset}__{sector}.json（5D-2 登记）：中证500全池分册按一级行业拆分（清单与顺序=by_sector.json byIndustry 数组序，样本量降序）；科技/银行/零售子行业视图优先由池级分册行内 sector 列承载，池级分册超限时按子行业拆分；单册仍超限按事件年份合并分块（5B-1 先例）；主池 mainAnchor49 为锚点与对拍样本池（5B-2 对拍落盘承载），不进入板块事件明细交付',
      overflow: `单文件超过 ${MAX_JSON_BYTES} 字节时按更细板块继续拆分，禁止改存 CSV/Excel`,
    },
    sourcePolicy:
      '事件行 dataset 对应样本池；主池/PIT/专项池行情一律 TR 总回报口径；'
        + '源哈希按文件级记录于事件行 sourceHash，算法参数版本见 algorithmVersion；'
        + '前复权(qfq)对照口径与翻转判定由 5D-3 source_sensitivity.json 登记（qfq 侧 7C-2 填充）',
    maxFileSizeBytes: MAX_JSON_BYTES,
    csvAllowed: false,
    rowCount: 0,
  };
}

function buildPayload(args, screening, written, samples, fields, counts, hits, fwd, splits, sectors, sens, effectiveN) {
  const algorithmVersion = readChipVersion(CORE_FILE);
  const datasets = DATASET_SPECS.map(scanDataset).map((d) => ({
    ...d,
    status: screening.pools.some((p) => p.id === d.id) ? 'price-scanned' : d.status,
  }));
  const samplesByClass = {};
  for (const r of samples.samples.rows) samplesByClass[r[1]] = (samplesByClass[r[1]] ?? 0) + 1;
  return {
    meta: {
      script: 'research_chip_loosening.mjs',
      scriptVersion: SCRIPT_VERSION,
      algorithmVersion,
      generatedAt: new Date().toISOString(),
      split: SPLIT,
      sourceFiles: {
        core: {
          path: path.relative(process.cwd(), CORE_FILE),
          sha256: sha256File(CORE_FILE),
        },
      },
      outputPolicy: {
        directory: path.relative(process.cwd(), args.outDir),
        format: 'json',
        maxFileSizeBytes: MAX_JSON_BYTES,
        csvAllowed: false,
      },
    },
    status: {
      stage: '5D-4',
      state: 'effective-n-callpoint-written',
      message:
        'effectiveN 调用点骨架已落盘：直接复用 csi500Research.mjs::twoWayClusterMean，冻结 pairedRet20/pairedDd20 连续差值区间与二元不利方向率 effectiveN、全池/板块/子行业/三段调用矩阵、输入契约及阻塞原因；7A-2/7A-3 配对明细未生成，故 computed=false/effectiveN=null，待 7C-3 显式运行，不用 rawN 或 0 冒充。',
      dataReadersConnected: true,
      dataReadersRegistered: true,
      compactWriterReady: true,
      candidateEventsGenerated: true,
      samplesFrozen: true,
      sampleFieldsWritten: true,
      eventCountsWritten: true,
      hitCountsWritten: true,
      fwdStatsWritten: true,
      splitCountsWritten: true,
      sectorCountsWritten: true,
      sourceSensWritten: true,
      effectiveNCallpointWritten: true,
      effectiveNComputed: false,
      eventsGenerated: false,
      fakeResultsAllowed: false,
      thresholdsChanged: false,
    },
    effectiveN: {
      file: EFFECTIVE_N_FILE,
      state: effectiveN.state,
      callable: effectiveN.callable,
      computed: effectiveN.computed,
      value: null,
      implementation: '直接 import csi500Research.mjs::twoWayClusterMean，reps=1000/seed=500，算法零复制',
      endpoints: EFFECTIVE_N_ENDPOINTS.map((e) => e.id),
      aggregation: '连续差值保留原始区间；effectiveN 按二元不利方向率折算，两个主端点取较小值',
      callsPlanned: effectiveN.callN,
      blockers: effectiveN.blockerN,
      unblockTask: '7A-2/7A-3 明细就绪后由 7C-3 调用；字段缺失抛错，禁止用 rawN 或 0 冒充',
      noVerdict: true,
    },
    sourceSens: {
      file: SOURCE_SENS_FILE,
      state: 'written',
      sampleCount: sens.sampleCount,
      compareModes: 'TR 总回报=基准（data15tr 本地，与事件台账/对拍字段同源）/前复权=对照（腾讯 fqkline，7C-2 运行时抓取），单源登记于 chipSourceSens.mjs COMPARE_MODES',
      compareFields: '日级 quality/highZone/position120/distHigh120/rawState/score + 事件级 eventExists/detectedAt/confirmedAt/maxRawState（事件级仅 T 系事件行适用）',
      flipRules: 'F1 高位门控翻转 / F2 单日状态翻转 / F3 触发门槛翻转(score>=40) / F4 事件结论翻转（存在性或等级；C/B 行不适用），冻结定义见文件 meta.flipRules',
      trBaseline: '固定样本 TR 基线已落盘，与 5B-3 fixed_sample_fields.json（daySnapshot 六字段+行内 score/detectedAt/confirmedAt/state）逐位互检（运行时断言，不一致抛错禁止落盘）',
      qfq: `占位（awaiting-7c2-run）：7C-2 按 COMPARE_MODES.qfq 登记协议分段抓取 ${sens.fetchPlanN} 股前复权日 K（范围=fetchPlan 各股 TR 序列首尾日期），同套 sensSide/flipsOf 填充 perSample.qfq/flips/fieldDiff 与 flipCounts`,
      verdictPolicy: '翻转事实由 7C-2 落盘；任一主要结论翻转判为不稳健的最终裁定属 7E-2',
      noVerdict: true,
    },
    eventSectors: {
      file: SECTORS_FILE,
      state: 'written',
      rawN: sectors.counts.total.rawN,
      stockN: sectors.counts.total.stockN,
      poolsRawN: Object.fromEntries(['csi500Pit', 'techSector', 'bankSector', 'retailSector'].map(
        (d) => [d, sectors.counts.sectors[d].rawN],
      )),
      anchorPoolRawN: sectors.counts.anchorPool.rawN,
      subGroupN: Object.fromEntries(['csi500Pit', 'techSector', 'bankSector', 'retailSector'].map(
        (d) => [d, sectors.counts.sectors[d][SECTOR_SOURCES[d].subKey].length],
      )),
      groupPolicy: '分组标签来源单源登记于 chipSectors.mjs SECTOR_SOURCES（csi500Pit=industry_map 一级行业当前快照仅标注偏差画像、techSector/bankSector/retailSector=pool.json 子行业/四层/四子行业、mainAnchor49 恒 null 不进板块交付）；子行业/一级行业按 rawN 降序、并列标签升序；标签缺失入各池 unmapped 组',
      crossCheck: '子行业+unmapped 求和=池计数（rawN 与 stockN）、锚点池+四板块池=全池 total、全部与 5C-1 events_counts.json 逐位互检（运行时断言）',
      dataSource: '5B-1 候选事件行同源内存数据 + 分组标签源文件（industry_map.json / 三专项池 pool.json）',
      enso: '独立事件切片位置已登记（enso 块：eventN 占位、notAnIndustrySector、日历清单盘点），切片取样与实数属 9C-4',
      deferred: 'hitNByHorizon 分组命中（台账生成时按 hit* 列统计）/effectiveN 调用点已由 5D-4 登记（实数属 7C-3）/eventN（位置已登记，实数属 9C-4）',
      noVerdict: true,
    },
    eventSplits: {
      file: SPLITS_FILE,
      state: 'written',
      rawN: splits.counts.total.rawN,
      bySplitRawN: Object.fromEntries(['development', 'validation', 'recentEvaluation'].map(
        (name) => [name, splits.counts.total.splits[name].rawN],
      )),
      outOfRangeN: splits.counts.total.outOfRange.rawN,
      splitPolicy: 'development=2007-01-04..2018-12-31 / validation=2019-01-01..2023-06-30 / recentEvaluation=2023-07-01..2026-09-10，按 detectedAt 闭区间归属，冻结边界不重新划界（上篇 §8.1）',
      naming: '第三段 recentEvaluation 不称 sealed holdout（汇总结果已在其他研究公开，P0-F）',
      crossCheck: '三段和+outOfRange === 5C-1 rawN/stockN/byMaxState（落盘前逐位互检）',
      dataSource: '5B-1 候选事件行同源内存数据（与 candidate_events_{dataset} 分册逐位同源）',
      deferred: '三段方向统计（7C-1）/effectiveN 调用点已由 5D-4 登记（实数属 7C-3）/eventN（ENSO 位置已由 5D-2 by_sector.json 登记，实数属 9C-4）',
      noVerdict: true,
    },
    eventFwd: {
      file: FWD_FILE,
      state: 'written',
      rawN: fwd.stats.total.rawN,
      totalByHorizon: Object.fromEntries([5, 10, 20].map((h) => [h, fwd.stats.total.byHorizon[h]])),
      fwdPolicy: 'fwdRet[h]=close[t+h]/close[t]-1；fwdDd[h]=min(low[t+1..t+h])/close[t]-1；窗口不完整整窗 null',
      crossCheck: '各组各窗口 n === 5C-2 hitNByHorizon[h]（落盘前逐位互检）',
      statPolicy: 'meanRet/medianRet/downRate（fwdRet<0 占比，非交易胜率）/meanDd/medianDd/worstDd',
      pairedControl: '对照日与配对差异不入事件台账，由 7A-3 独立文件落盘；事件级明细由 computeFwd 幂等复算，明细分册属 7A-2',
      dataSource: '5B-1 候选事件行 + 各股日 K 序列（逐股加载一次）',
      deferred: 'pairedDiff（7A-3）/三段方向分组（7C-1，切分口径已由 5D-1 落盘）/effectiveN 调用点已由 5D-4 登记（实数属 7C-3）/eventN（ENSO 位置已由 5D-2 by_sector.json 登记，实数属 9C-4）',
      noVerdict: true,
    },
    eventHits: {
      file: HITS_FILE,
      state: 'written',
      rawN: hits.counts.total.rawN,
      hitNByHorizon: hits.counts.total.hitNByHorizon,
      hitN: hits.counts.total.hitN,
      excludedByHorizon: hits.counts.total.excludedByHorizon,
      windowPolicy: 't=detectedAt 序列 index，t+h 存在即第 h 窗口完整（停牌日不在序列不计入交易日）',
      exclusionPolicy: '不足 h 窗口只从 hitNByHorizon[h] 排除，不从 rawN 排除（事件保留于其他满足窗口与无条件画像）',
      monotonicInvariant: 'hit5 >= hit10 >= hit20（运行时断言，全池与各池）',
      dataSource: '5B-1 候选事件行 + 各股日 K 序列（逐股加载一次）',
      deferred: 'fwdRet/fwdDd 数值（5C-3）/effectiveN 调用点已由 5D-4 登记（实数属 7C-3）/eventN（ENSO 位置已由 5D-2 by_sector.json 登记，实数属 9C-4）',
      noVerdict: true,
    },
    eventCounts: {
      file: COUNTS_FILE,
      state: 'written',
      rawN: counts.counts.total.rawN,
      stockN: counts.counts.total.stockN,
      byMaxState: counts.counts.total.byMaxState,
      openN: counts.counts.total.openN,
      confirmedAtN: counts.counts.total.confirmedAtN,
      mutexInvariant: 'watch+warning+confirmed === rawN（硬不变式，运行时断言）',
      stockNCrossPoolPolicy: '全池 stockN=各池之和（跨池重复股票不去重，统一去重由 9D 处理）',
      dataSource: '5B-1 候选事件行同源内存数据（与 candidate_events_{dataset} 分册逐位同源）',
      deferred: 'hitNByHorizon.{5,10,20} 已由 5C-2 落盘 events_hit_counts.json；effectiveN 调用点已由 5D-4 登记、实数属 7C-3；eventN 位置已由 5D-2 by_sector.json 登记（实数属 9C-4）',
      noVerdict: true,
    },
    fixedSamples: {
      file: SAMPLES_FILE,
      state: samples.state,
      frozenAt: samples.samples.meta.frozenAt,
      sampleCount: samples.samples.rows.length,
      byClass: samplesByClass,
      driftPolicy: '已冻结样本对照当前筛选结果检查股票级漂移（股票不在池内）并在此登记；日期级漂移不检查（历史日期不受数据追加影响）',
      driftedSampleIds: samples.drifted,
      regenerationPolicy: '重新选样须删除 fixed_samples.json 后重跑（无 --force 参数，防止意外覆盖冻结清单）',
    },
    fixedSampleFields: {
      file: FIELDS_FILE,
      state: 'written',
      rowCount: fields.rowCount,
      sampleCount: samples.samples.rows.length,
      rowOrder: '行序与 fixed_samples.json 完全一致（meta.sampleIds 按行序登记）',
      filledBy: '5B-3：code/dataset/asOf/detectedAt/confirmedAt/state/score/windowEnd/dataQuality/sourceHash/五因子得分与原始值/costBandLow/High',
      rowSemantics: 'T 系事件行 + C/B1 日级对照边界行（detectedAt/asOf=null）+ B2~B4 登记行（除 code/dataset 外全 null），详见文件 meta.rowSemantics',
      deferred: 'sector（5D-2）/split（5D-1）/hit*（5C-2）/fwd*（5C-3）/inL3Path（10A-1）本阶段 null 占位',
      daySnapshot: 'meta.daySnapshot 登记单日完整判定摘要（quality/highZone/position120/distHigh120/rawState），供 5D-3 源敏感性 TR 基线互检与 7C-2 前复权对照、人工复算对拍',
      noVerdict: true,
    },
    screening: {
      scope: '仅既有样本池（不新抓数据）；ENSO 为事件日历非行情池，不参与股票级候选筛选（5D-2/9C-4 处理）',
      overlapPolicy: '各池独立登记，跨池重复股票由 9D 去重，本清单不合并',
      candidateClassesFor5B2: {
        高位疑似触发: "dataClass='ok' 且 eventCount>0（事件日期见 candidate_events_{dataset}*.json）",
        非高位不触发: "dataClass='ok' 且 eventCount=0",
        数据边界: "insufficient / invalid / ok-with-limited / missing-file",
      },
      dataClassNotes: {
        ok: '整序列合法且无可计算日为 limited（全部重放日可计算）',
        'ok-with-limited': '整序列合法但存在不可计算日（长停牌间隔/正量日不足），状态机透明穿越',
        insufficient: '不足 120 根日 K',
        invalid: '非法 K 线/日期非严格升序/文件解析异常',
        'missing-file': 'pool.json 定义但目录无数据文件（如零售池 200058/900923/920065）',
      },
      pools: screening.pools,
      totals: {
        stocks: screening.stockRows.length,
        events: screening.eventTotal,
        byClass: screening.byClassTotal,
      },
      outputFiles: {
        candidates: { file: path.basename(written.candidatesFile), rowCount: screening.stockRows.length },
        candidateEvents: written.eventsWritten,
      },
    },
    compactOutput: {
      format: 'fieldNames + rows 两段式（字段名数组 + 按行数组，禁止逐条记录重复长键名）',
      eventFieldCount: EVENT_FIELD_SPECS.length,
      eventScopeFiles: EVENT_FILE_SCOPES.map((s) => s.file),
      schemaFile: 'events_schema.json',
      maxFileSizeBytes: MAX_JSON_BYTES,
      csvAllowed: false,
    },
    datasets,
    outputsPlanned: ['summary.json', 'candidates.json', 'candidate_events_{dataset}分册.json', SAMPLES_FILE, FIELDS_FILE, COUNTS_FILE, HITS_FILE, FWD_FILE, SPLITS_FILE, 'by_sector.json', SOURCE_SENS_FILE, EFFECTIVE_N_FILE, 'events_schema.json', 'events_{scope}.json'],
    results: null,
    verdict: null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const screening = await screenAllPools();
  const algorithmVersion = readChipVersion(CORE_FILE);
  fs.mkdirSync(args.outDir, { recursive: true });
  const written = writeCandidateFiles(args.outDir, { scriptVersion: SCRIPT_VERSION, algorithmVersion }, screening);
  const samples = await readOrFreezeSamples(args.outDir, screening, { scriptVersion: SCRIPT_VERSION, algorithmVersion });
  const fields = await buildFixedSampleFields(args.outDir, samples.samples, EVENT_FIELD_SPECS, { scriptVersion: SCRIPT_VERSION, algorithmVersion });
  const counts = writeEventCounts(args.outDir, screening.eventRows, { scriptVersion: SCRIPT_VERSION, algorithmVersion });
  const hits = writeHitCounts(args.outDir, screening.eventRows, { scriptVersion: SCRIPT_VERSION, algorithmVersion });
  const fwd = writeFwdStats(args.outDir, screening.eventRows, hits.counts, { scriptVersion: SCRIPT_VERSION, algorithmVersion });
  const splits = writeSplitCounts(args.outDir, screening.eventRows, counts.counts, { scriptVersion: SCRIPT_VERSION, algorithmVersion });
  const sectors = writeSectorCounts(args.outDir, screening.eventRows, counts.counts, { scriptVersion: SCRIPT_VERSION, algorithmVersion });
  const sens = await writeSensitivity(args.outDir, samples.samples, { scriptVersion: SCRIPT_VERSION, algorithmVersion });
  const effectiveN = writeEffectiveNPlan(args.outDir, { scriptVersion: SCRIPT_VERSION, algorithmVersion });

  const summaryFile = path.join(args.outDir, 'summary.json');
  const summaryBytes = writePrettyJson(summaryFile, buildPayload(args, screening, written, samples, fields, counts, hits, fwd, splits, sectors, sens, effectiveN));

  const schemaFile = path.join(args.outDir, 'events_schema.json');
  writeCompactTable(schemaFile, {
    meta: buildEventSchemaMeta(algorithmVersion),
    fieldNames: EVENT_FIELD_SPECS.map((f) => f.name),
    rows: [],
  });

  console.log(`已写出研究 summary：${path.relative(process.cwd(), summaryFile)}（${summaryBytes} bytes）`);
  console.log(`已写出股票级候选清单：${path.relative(process.cwd(), written.candidatesFile)}（${written.candidatesBytes} bytes，${screening.stockRows.length} 行）`);
  for (const w of written.eventsWritten) {
    console.log(`已写出事件级候选清单：${w.file}（${w.bytes} bytes，${w.rowCount} 行${w.yearRange ? `，${w.yearRange[0]}~${w.yearRange[1]}` : ''}）`);
  }
  console.log(`候选分类合计：${JSON.stringify(screening.byClassTotal)}（事件 ${screening.eventTotal} 条）`);
  const s = samples.samples;
  console.log(`固定对拍样本（${SAMPLES_FILE}）：${samples.state === 'created' ? '本次按确定性规则生成并冻结' : '已存在，沿用冻结清单未重选'}（${s.rows.length} 个样本，frozenAt=${s.meta.frozenAt}）`);
  for (const r of s.rows) {
    console.log(`  ${r[0]} ${r[1]} ${r[3]} ${r[2]} ${r[5] ?? ''} ${r[6] ?? 'date=null'}`);
  }
  if (samples.drifted.length) console.log(`漂移提示：样本 ${samples.drifted.join(', ')} 的股票已不在当前样本池`);
  console.log(`对拍字段落盘（${FIELDS_FILE}）：${fields.rowCount} 行 × ${EVENT_FIELD_SPECS.length} 列（${fields.bytes} bytes，行序与冻结清单一致）`);
  const t = counts.counts.total;
  console.log(`事件计数落盘（${COUNTS_FILE}）：rawN=${t.rawN} / stockN=${t.stockN} / 互斥计数 watch=${t.byMaxState.watch} warning=${t.byMaxState.warning} confirmed=${t.byMaxState.confirmed}（和=rawN 不变式持有）`);
  const h = hits.counts.total;
  console.log(`窗口命中介数落盘（${HITS_FILE}）：hitNByHorizon 5=${h.hitNByHorizon[5]} 10=${h.hitNByHorizon[10]} 20=${h.hitNByHorizon[20]}（hitN=hit20=${h.hitN}，单调不变式持有；排除 5/10/20=${h.excludedByHorizon[5]}/${h.excludedByHorizon[10]}/${h.excludedByHorizon[20]}）`);
  const fh = fwd.stats.total.byHorizon;
  console.log(`收益回撤统计落盘（${FWD_FILE}）：全池三窗口 n=${fh[5].n}/${fh[10].n}/${fh[20].n}（与 5C-2 命中逐位互检通过），meanRet20=${fh[20].meanRet.toFixed(4)} / medianRet20=${fh[20].medianRet.toFixed(4)} / downRate20=${fh[20].downRate.toFixed(4)} / worstDd20=${fh[20].worstDd.toFixed(4)}`);
  const sp = splits.counts.total.splits;
  console.log(`三段切分计数落盘（${SPLITS_FILE}）：development=${sp.development.rawN} / validation=${sp.validation.rawN} / recentEvaluation=${sp.recentEvaluation.rawN} / outOfRange=${splits.counts.total.outOfRange.rawN}（三段和+越界=rawN=${splits.counts.total.rawN}，与 5C-1 逐位互检通过）`);
  const sec = sectors.counts;
  const subN = Object.fromEntries(Object.entries(sec.sectors).map(([d, c]) => [d, c[SECTOR_SOURCES[d].subKey].length]));
  const unmappedN = Object.fromEntries(Object.entries(sec.sectors).map(([d, c]) => [d, c.unmapped.rawN]).filter(([, n]) => n > 0));
  console.log(`分组计数落盘（${SECTORS_FILE}）：全池 rawN=${sec.total.rawN}/stockN=${sec.total.stockN}（与 5C-1 逐位互检通过）；板块池 中证500=${sec.sectors.csi500Pit.rawN}/科技=${sec.sectors.techSector.rawN}/银行=${sec.sectors.bankSector.rawN}/零售=${sec.sectors.retailSector.rawN}（锚点池 mainAnchor49=${sec.anchorPool.rawN} 不进板块交付）；子行业组数 ${JSON.stringify(subN)}；unmapped=${JSON.stringify(unmappedN)}；ENSO eventN 位置已登记（实数属 9C-4）`);
  console.log(`源敏感性骨架落盘（${SOURCE_SENS_FILE}）：参与样本 ${sens.sampleCount.participating}/${sens.sampleCount.total}（B2~B4 missing-file 排除登记），TR 基线与 5B-3 对拍字段逐位互检通过；qfq 侧与翻转判定 F1~F4 占位（fetchPlan ${sens.fetchPlanN} 股，7C-2 运行时填充）`);
  console.log(`effectiveN 调用点骨架落盘（${EFFECTIVE_N_FILE}）：${effectiveN.callN} 个分组调用位置、${effectiveN.blockerN} 项阻塞；权威函数可调用但未运行（effectiveN=null，待 7A-2/7A-3→7C-3）`);
  console.log('状态：effective-n-callpoint-written（5D-4 调用契约已输出；不提前运行簇区间、不写伪 effectiveN，results/verdict 恒 null）');
}

// 供验证脚本（verify_*/tmp_*）直接复用写出函数与字段定义（5A-3 契约保持，写出函数来自 chipScreen 模块；
// 切分口径来自 chipSplits 模块、分组口径来自 chipSectors 模块、源敏感性口径来自 chipSourceSens 模块）；
// 直接执行时才运行 main。
export { writeCompactTable, writePrettyJson, EVENT_FIELD_SPECS, EVENT_FILE_SCOPES, MAX_JSON_BYTES, DATASET_SPECS, SPLIT, splitOf, SECTOR_SOURCES, buildSectorMaps, sectorOf, SOURCE_SENS_FILE, COMPARE_MODES, FLIP_RULES, EFFECTIVE_N_FILE, CLUSTER_CONFIG, EFFECTIVE_N_ENDPOINTS, estimateEndpoint, estimatePrimaryPair };

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();
