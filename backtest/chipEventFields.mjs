/**
 * 筹码松动对拍字段输出模块（5B-3 起）。
 *
 * 职责：按 fixed_samples.json 冻结清单逐样本输出对拍字段——事件字段、五因子得分与
 * 原始值、源文件级 sha256，全部直接调用前端 chipLooseningDay / buildChipLooseningEvents
 * （冻结参数，算法口径零复制），不写结论性胜率判断。
 * 行结构复用正式事件台账 41 列 schema（EVENT_FIELD_SPECS）：5B-3 只填本微任务责任列，
 * 其余（sector/split/hit 系/hit 系外未来窗口列/inL3Path）null 占位由后续微任务填充；
 * meta.daySnapshot 另登记单日完整判定摘要（highZone/position120 等，供 7C-2 对拍复算）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureCore, loadBarsFor, writeCompactTable, MAX_JSON_BYTES } from './chipScreen.mjs';

export const FIELDS_FILE = 'fixed_sample_fields.json';

// 41 列中的五因子得分列（factors[].key 小写 + Score）；原始值列由 values 键名直接命中。
const FACTOR_SCORE_COLS = { A: 'aScore', B: 'bScore', C: 'cScore', D: 'dScore', E: 'eScore' };
// 五因子原始值列全集（limited 日/登记行全部记 null 的初始化清单）。
const FACTOR_VALUE_COLS = [
  'volRatio5', 'ret5', 'range5', 'efficiency5', 'bearish5', 'lastBear',
  'weakCloseDays', 'shadowDays', 'centerShift', 'topShare', 'costBandLow', 'costBandHigh',
  'breakClose10', 'dropFromHigh20',
];

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// 单日完整判定摘要（对拍辅助：highZone/position120/distHigh120 不在 41 列冻结 schema 内）。
function snapshotOfDay(day) {
  return {
    quality: day.quality,
    ...(day.reason ? { reason: day.reason } : {}),
    highZone: day.highZone,
    position120: day.position120,
    distHigh120: day.distHigh120,
    rawState: day.rawState,
    sampleBars: day.dataQuality.sampleBars,
  };
}

// 单日因子字段抽取：先全列置 null（limited 日 factors 为空数组，接口不提供明细），
// ok 日再按 factors[].score 与 values 填充；centerRecent 不在字段表内跳过；
// costBandLow/High 取顶层 costBand（无成本带为 null）。
function extractFactors(day, row, idx) {
  for (const col of Object.values(FACTOR_SCORE_COLS)) row[idx[col]] = null;
  for (const col of FACTOR_VALUE_COLS) row[idx[col]] = null;
  if (day.quality !== 'ok') return;
  for (const f of day.factors) {
    row[idx[FACTOR_SCORE_COLS[f.key]]] = f.score;
    for (const [k, v] of Object.entries(f.values)) {
      if (k !== 'centerRecent' && idx[k] != null) row[idx[k]] = v;
    }
  }
  if (day.costBand) {
    row[idx.costBandLow] = day.costBand.low;
    row[idx.costBandHigh] = day.costBand.high;
  }
}

// 按冻结样本逐行构造 41 列对拍行：dateRole 分派三类行语义（事件行/日级行/登记行）。
async function buildRows(samples, fieldNames) {
  const core = await ensureCore();
  const idx = Object.fromEntries(fieldNames.map((n, i) => [n, i]));
  const rows = [];
  const daySnapshot = {};
  for (const s of samples.rows) {
    const [sampleId, , , code, dataset, , date, dateRole] = s;
    const row = new Array(fieldNames.length).fill(null);
    row[idx.code] = code;
    row[idx.dataset] = dataset;
    if (dateRole == null) { // missing-file 登记行：无行情文件，除 code/dataset 外全 null
      daySnapshot[sampleId] = { quality: 'missing-file', note: s[8] };
      rows.push(row);
      continue;
    }
    const loaded = loadBarsFor(dataset, code);
    if (!loaded) throw new Error(`冻结样本 ${sampleId} 的源文件缺失：${dataset}/${code}`);
    const sourceHash = sha256File(loaded.file);
    const t = loaded.bars.findIndex((b) => b.date === date);
    if (t < 0) throw new Error(`冻结样本 ${sampleId} 日期 ${date} 不在 ${code} 日 K 序列中`);

    if (dateRole === 'detectedAt') { // T 系事件行：asOf=detectedAt=首检日，state=事件最高原始等级
      const replay = core.buildChipLooseningEvents(loaded.bars, 'TR');
      const ev = replay.events.find((e) => e.detectedAt === date);
      if (!ev) throw new Error(`冻结样本 ${sampleId} 在 ${code} 重放事件中找不到 detectedAt=${date}`);
      const day = core.chipLooseningDay(loaded.bars, ev.detectedIdx, 'TR');
      if (day.quality !== 'ok') throw new Error(`冻结样本 ${sampleId} 检测日质量非 ok：${day.quality}`);
      row[idx.asOf] = date;
      row[idx.detectedAt] = ev.detectedAt;
      row[idx.confirmedAt] = ev.confirmedAt;
      row[idx.state] = ev.maxRawState;
      row[idx.score] = day.score;
      row[idx.windowEnd] = date;
      row[idx.dataQuality] = day.quality;
      row[idx.sourceHash] = sourceHash;
      extractFactors(day, row, idx);
      daySnapshot[sampleId] = snapshotOfDay(day);
      rows.push(row);
      continue;
    }
    // C 系对照行与 B1 边界行：日级参照，非事件行——detectedAt/asOf 恒 null（不冒充事件首检日）
    const day = core.chipLooseningDay(loaded.bars, t, 'TR');
    row[idx.state] = day.rawState;
    row[idx.score] = day.score;
    row[idx.windowEnd] = date;
    row[idx.dataQuality] = day.quality;
    row[idx.sourceHash] = sourceHash;
    extractFactors(day, row, idx);
    daySnapshot[sampleId] = snapshotOfDay(day);
    rows.push(row);
  }
  return { rows, daySnapshot };
}

/**
 * 对拍字段落盘（5B-3）：fixed_sample_fields.json，行序与 fixed_samples.json 完全一致
 * （meta.sampleIds 按行序登记）；可重复运行，内容除 generatedAt 外逐位确定。
 */
export async function buildFixedSampleFields(outDir, samples, fieldSpecs, metaParams) {
  const fieldNames = fieldSpecs.map((f) => f.name);
  const { rows, daySnapshot } = await buildRows(samples, fieldNames);
  const meta = {
    description: '筹码松动固定对拍样本字段输出（5B-3）：按 fixed_samples.json 冻结清单逐样本输出事件字段、五因子得分与原始值及源文件级 sha256；不含胜率/期望/收益等结论性判断',
    scriptVersion: metaParams.scriptVersion,
    algorithmVersion: metaParams.algorithmVersion,
    generatedAt: new Date().toISOString(),
    coreFunction: 'chipLooseningDay / buildChipLooseningEvents 直接 import 前端源码（冻结参数，算法口径零复制）',
    priceMode: 'TR',
    thresholdsChanged: false,
    sampleSource: { file: 'fixed_samples.json', frozenAt: samples.meta.frozenAt, sampleCount: samples.rows.length },
    sampleIds: samples.rows.map((r) => r[0]),
    rowSemantics: {
      eventRow: 'T 系（dateRole=detectedAt）：asOf=detectedAt=事件首检日，score=首检日当日总分（事件内升级不重写），state=事件达到的最高原始等级（confirmedAt/open 语义见冻结清单 note）',
      dayRow: 'C/B1 系（noneDay/highNoneDay/limitedDay）：日级对照/边界行，detectedAt 与 asOf 恒 null（非事件行，不冒充事件首检日，不计入 watch/warning/confirmed 互斥计数）；windowEnd=样本参照日，score/state/五因子=该日当日值（state 恒 none）',
      registerRow: 'B2~B4 系（missing-file）：无行情文件，除 code/dataset 外全部 null，仅登记数据边界',
    },
    factorSource: '五因子得分与原始值取样本日 chipLooseningDay().factors[]（A~E 的 score 与 values）；costBandLow/High 取顶层 costBand（无成本带为 null）；D 因子 values.centerRecent 不在 41 列字段表内不输出；limited 日 factors 为空数组，五因子字段全 null（接口不提供 limited 日因子明细，score 仍按接口记 0）',
    sourceHashPolicy: '源文件级 sha256（整文件，TR 口径行情源）：同一股票多个样本共享同一源哈希；missing-file 无源文件为 null；无需为每个滚动窗口重复保存',
    daySnapshotPolicy: 'meta.daySnapshot 按样本 ID 登记单日完整判定摘要（quality/reason/highZone/position120/distHigh120/rawState/sampleBars），供 5D-3 源敏感性 TR 基线互检与 7C-2 前复权对照、人工复算对拍；行内 41 列为冻结 schema，highZone 等不在列内；T 系快照 rawState=首检日单日原始状态，与行内 state（事件最高等级）口径不同',
    deferredFields: { sector: '5D-2', split: '5D-1', hit5: '5C-2', hit10: '5C-2', hit20: '5C-2', fwdRet5: '5C-3', fwdRet10: '5C-3', fwdRet20: '5C-3', fwdDd5: '5C-3', fwdDd10: '5C-3', fwdDd20: '5C-3', inL3Path: '10A-1' },
    noVerdict: true,
    fieldNotes: Object.fromEntries(fieldSpecs.map((f) => [f.name, f.note])),
    fieldPlannedBy: Object.fromEntries(fieldSpecs.map((f) => [f.name, f.plannedBy])),
    rowCount: rows.length,
    maxFileSizeBytes: MAX_JSON_BYTES,
    csvAllowed: false,
    daySnapshot,
  };
  const file = path.join(outDir, FIELDS_FILE);
  const bytes = writeCompactTable(file, { meta, fieldNames, rows });
  return { file, bytes, rowCount: rows.length };
}
