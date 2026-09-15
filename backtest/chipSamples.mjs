/**
 * 筹码松动固定对拍样本模块（5B-2 起）。
 *
 * 职责：按确定性规则从 5B-1 候选筛选结果中选取三类对拍样本
 * （高位疑似触发 / 非高位不触发 / 数据边界，另补「高位不触发」对照），
 * 写出冻结清单 fixed_samples.json——首次生成后不随数据更新自动改写，
 * 供 5B-3 对拍字段输出与 7C-2 源敏感性检查按同一份样本复用。
 * 红线：不调阈值（日级判定直接调用前端 chipLooseningDay，不复制算法口径）、不写胜率结论。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureCore, loadBarsFor, safeReadJson, writeCompactTable, MAX_JSON_BYTES } from './chipScreen.mjs';

export const SAMPLES_FILE = 'fixed_samples.json';
// 数据边界样本的池回退链：主池优先，主池无该边界时按序回退。
const POOL_CHAIN = ['mainAnchor49', 'csi500Pit', 'techSector', 'bankSector', 'retailSector'];
const SAMPLE_FIELD_NAMES = ['sampleId', 'class', 'subClass', 'code', 'dataset', 'name', 'date', 'dateRole', 'note'];

const byCode = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const byDate = (a, b) => (a[2] < b[2] ? -1 : 1);
const rowsOf = (screening, datasetId) => screening.stockRows.filter((r) => r[1] === datasetId);
const eventsOf = (screening, code, datasetId) => screening.eventRows.filter((r) => r[0] === code && r[1] === datasetId);

// 日级扫描：返回满足谓词的全部重放日索引（t>=119，判定来自前端 chipLooseningDay）。
function scanDayIndexes(core, bars, pred) {
  const out = [];
  for (let t = 119; t < bars.length; t++) {
    if (pred(core.chipLooseningDay(bars, t, 'TR'))) out.push(t);
  }
  return out;
}

// 三类样本确定性选取（全部规则可由 meta.selectionRules 复现）。
async function selectFixedSamples(screening, metaParams) {
  const core = await ensureCore();
  const mainRows = rowsOf(screening, 'mainAnchor49').sort(byCode);
  const rows = [];
  const used = new Set();
  const mk = (sampleId, cls, subClass, row, date, dateRole, note) =>
    [sampleId, cls, subClass, row[0], row[1], row[2], date, dateRole, note];

  // 主池内按代码序找首个其事件列表满足条件的事件股；preferFresh 时跳过已选股。
  const findEvent = (filter, preferFresh) => {
    for (const row of mainRows) {
      if (preferFresh && used.has(row[0])) continue;
      const hit = filter(eventsOf(screening, row[0], 'mainAnchor49'));
      if (hit) return { row, ev: hit };
    }
    for (const row of mainRows) {
      if (used.has(row[0])) continue;
      const hit = filter(eventsOf(screening, row[0], 'mainAnchor49'));
      if (hit) return { row, ev: hit };
    }
    return null;
  };

  // T1 确认事件（对拍 confirmedAt 与确认保留）
  const t1 = findEvent((evs) => evs.filter((e) => e[3] != null).sort(byDate)[0] ?? null, false);
  if (t1) {
    used.add(t1.row[0]);
    rows.push(mk('T1', '高位疑似触发', 'confirmed', t1.row, t1.ev[2], 'detectedAt',
      `confirmedAt=${t1.ev[3]}，maxRawState=${t1.ev[4]}，endedAt=${t1.ev[5] ?? '未结束'}`));
  }
  // T2 警告事件（对拍 warning 升级与展示态降低）
  const t2 = findEvent((evs) => evs.filter((e) => e[4] === 'warning').sort(byDate)[0] ?? null, true);
  if (t2) {
    used.add(t2.row[0]);
    rows.push(mk('T2', '高位疑似触发', 'warning', t2.row, t2.ev[2], 'detectedAt',
      `maxRawState=warning（未确认），endedAt=${t2.ev[5] ?? '未结束'}`));
  }
  // T3 观察事件（对拍 watch 最低档与事件起止）
  const t3 = findEvent((evs) => evs.filter((e) => e[4] === 'watch').sort(byDate)[0] ?? null, true);
  if (t3) {
    used.add(t3.row[0]);
    rows.push(mk('T3', '高位疑似触发', 'watch', t3.row, t3.ev[2], 'detectedAt',
      `maxRawState=watch（仅观察档），endedAt=${t3.ev[5] ?? '未结束'}`));
  }
  // T4 开放事件（对拍 open 语义与消失去抖末端）
  const t4 = findEvent((evs) => {
    const last = evs[evs.length - 1];
    return last && last[6] ? last : null;
  }, true);
  if (t4) {
    rows.push(mk('T4', '高位疑似触发', 'open', t4.row, t4.ev[2], 'detectedAt',
      `open=true（截至数据末端未结束），maxRawState=${t4.ev[4]}，confirmedAt=${t4.ev[3] ?? 'null'}`));
  }

  // C1~C3 非高位不触发日：主池 ok 股（不足补 ok-with-limited）中位日（对拍非高位门控）
  const controlCandidates = [
    ...mainRows.filter((r) => r[3] === 'ok'),
    ...mainRows.filter((r) => r[3] === 'ok-with-limited'),
  ];
  let ci = 0;
  for (const row of controlCandidates) {
    if (ci >= 3) break;
    const loaded = loadBarsFor('mainAnchor49', row[0]);
    if (!loaded) continue;
    const idx = scanDayIndexes(core, loaded.bars, (d) => d.quality === 'ok' && !d.highZone && d.rawState === 'none');
    if (!idx.length) continue;
    ci += 1;
    const t = idx[Math.floor(idx.length / 2)];
    rows.push(mk(`C${ci}`, '非高位不触发', 'noneDay', row, loaded.bars[t].date, 'noneDay',
      `该股共 ${idx.length} 个非高位不触发日，取中位日（quality=ok 且 highZone=false 且 rawState=none）`));
  }

  // C4 高位不触发日（补充对照）：高位但得分不足不触发（对拍高位内得分门控）
  for (const row of mainRows) {
    if (row[3] !== 'ok' && row[3] !== 'ok-with-limited') continue;
    const loaded = loadBarsFor('mainAnchor49', row[0]);
    if (!loaded) continue;
    const idx = scanDayIndexes(core, loaded.bars, (d) => d.quality === 'ok' && d.highZone && d.rawState === 'none');
    if (!idx.length) continue;
    const t = idx[Math.floor(idx.length / 2)];
    rows.push(mk('C4', '高位不触发（补充）', 'highNoneDay', row, loaded.bars[t].date, 'highNoneDay',
      `该股共 ${idx.length} 个高位不触发日，取中位日（quality=ok 且 highZone=true 且 rawState=none，验证得分门控）`));
    break;
  }

  // B1 数据边界-透明穿越：ok-with-limited 首个 limited 重放日（主池优先，无则按池链回退）
  let bi = 0;
  for (const datasetId of POOL_CHAIN) {
    const first = rowsOf(screening, datasetId).filter((r) => r[3] === 'ok-with-limited').sort(byCode)[0];
    if (!first) continue;
    const loaded = loadBarsFor(datasetId, first[0]);
    if (!loaded) continue;
    const idx = scanDayIndexes(core, loaded.bars, (d) => d.quality !== 'ok');
    if (!idx.length) continue;
    bi += 1;
    const t = idx[0];
    rows.push(mk(`B${bi}`, '数据边界', 'ok-with-limited', first, loaded.bars[t].date, 'limitedDay',
      `该股共 ${first[7]} 个不可计算重放日，取首个 limited 日（状态机透明穿越：不计数、不建事件、不结束事件）`));
    break;
  }
  // B 系其余：missing-file 全量登记（无行情，date=null）
  for (const row of screening.stockRows.filter((r) => r[3] === 'missing-file').sort((a, b) => (a[1] === b[1] ? byCode(a, b) : a[1] < b[1] ? -1 : 1))) {
    bi += 1;
    rows.push(mk(`B${bi}`, '数据边界', 'missing-file', row, null, null, row[4]));
  }

  return {
    meta: {
      description: '筹码松动固定对拍样本（5B-2）：三类样本代码与日期冻结清单，供 5B-3 对拍字段输出与 7C-2 源敏感性检查按同一份样本复用；生成后不随数据更新自动改写（重新选样须删除本文件后重跑）',
      frozen: true,
      frozenAt: new Date().toISOString(),
      scriptVersion: metaParams.scriptVersion,
      algorithmVersion: metaParams.algorithmVersion,
      coreFunction: 'chipLooseningDay / buildChipLooseningEvents 直接 import 前端源码（冻结参数，未复制算法口径）',
      priceMode: 'TR',
      thresholdsChanged: false,
      poolPolicy: '触发/对照样本取主池 mainAnchor49（锚点与对拍样本池）；数据边界 ok-with-limited 样本按主池→PIT→科技→银行→零售链取首个存在该边界的池',
      selectionRules: {
        T1: '主池最小代码股中存在 confirmedAt 非空事件者，取该股最早确认事件的 detectedAt（对拍确认保留与 confirmedAt）',
        T2: '优先排除已用股，主池最小代码股中存在 maxRawState=warning 事件者，取其最早该类事件 detectedAt',
        T3: '优先排除已用股，主池最小代码股中存在 maxRawState=watch 事件者，取其最早该类事件 detectedAt',
        T4: '主池最小代码股中最后一个事件 open=true 者，取该事件 detectedAt（对拍 open 语义与末端消失去抖）',
        C1toC3: '主池 dataClass=ok 股按代码序取前 3 只（不足补 ok-with-limited），每只取全部 quality=ok 且 highZone=false 且 rawState=none 日的中位日',
        C4: '主池最小代码股中存在 quality=ok 且 highZone=true 且 rawState=none 日者，取该类中位日（补充对照：验证高位门控内得分不足不触发）',
        B1: 'ok-with-limited 股按池链取最小代码股，取其首个 quality≠ok 重放日（透明穿越边界）',
        B2toBn: '全部 missing-file 股逐只登记（当前为零售池 200058/900923/920065），date=null',
        insufficientInvalid: '当前样本池 insufficient/invalid 均为 0 只，无此类真实样本；该边界由 2D 系合成夹具单测覆盖',
      },
      classNotes: {
        高位疑似触发: '主池真实事件样本 T1~T4（confirmed/warning/watch/open 四型），对拍五因子、事件状态机与逐前缀时点',
        非高位不触发: '日级对照 C1~C3：quality=ok 且 highZone=false 且 rawState=none 的中位日（对拍非高位门控与空状态）',
        高位不触发补充: '日级对照 C4：quality=ok 且 highZone=true 且 rawState=none 的中位日（对拍高位内得分门控）',
        数据边界: 'B 系：ok-with-limited 首个 limited 日（透明穿越）与 missing-file 全量（无行情登记）',
      },
      fieldNotes: {
        sampleId: '样本编号：T=触发、C=对照、B=边界（冻结后不变）',
        class: '样本大类（高位疑似触发 / 非高位不触发 / 高位不触发（补充） / 数据边界）',
        subClass: '样本子类（confirmed/warning/watch/open/noneDay/highNoneDay/ok-with-limited/missing-file）',
        code: '股票代码（6 位）',
        dataset: '样本池标识',
        name: '股票名称',
        date: '样本日期（missing-file 为 null）',
        dateRole: '日期语义：detectedAt/noneDay/highNoneDay/limitedDay（missing-file 为 null）',
        note: '样本上下文（confirmedAt、事件状态、中位日说明等）',
      },
      screeningSnapshot: {
        description: '冻结时的 5B-1 候选筛选快照（样本池构成溯源用）',
        stocks: screening.stockRows.length,
        events: screening.eventTotal,
        byClass: screening.byClassTotal,
      },
      rowCount: rows.length,
      maxFileSizeBytes: MAX_JSON_BYTES,
      csvAllowed: false,
    },
    fieldNames: SAMPLE_FIELD_NAMES,
    rows,
  };
}

/**
 * 冻结读或建：fixed_samples.json 已存在则原样读回（不重新选样），
 * 并对照当前筛选结果记录漂移样本（股票已不在池内）；不存在则按确定性规则生成并写出。
 */
export async function readOrFreezeSamples(outDir, screening, metaParams) {
  const file = path.join(outDir, SAMPLES_FILE);
  if (fs.existsSync(file)) {
    const parsed = safeReadJson(file);
    if (parsed.__error || !Array.isArray(parsed.rows) || !Array.isArray(parsed.fieldNames)) {
      throw new Error(`${SAMPLES_FILE} 已存在但结构非法：${parsed.__error ?? 'rows/fieldNames 缺失'}`);
    }
    const present = new Set(screening.stockRows.map((r) => `${r[1]}:${r[0]}`));
    const drifted = parsed.rows.filter((r) => !present.has(`${r[4]}:${r[3]}`)).map((r) => r[0]);
    return { file, state: 'frozen-existing', samples: parsed, drifted };
  }
  const samples = await selectFixedSamples(screening, metaParams);
  writeCompactTable(file, samples);
  return { file, state: 'created', samples, drifted: [] };
}
