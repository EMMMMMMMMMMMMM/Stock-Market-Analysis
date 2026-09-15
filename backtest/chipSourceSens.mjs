/**
 * 筹码松动源敏感性骨架模块（5D-3 起）。
 *
 * 职责：登记前复权(qfq)/TR 总回报两种价格口径的对照字段与翻转判定规则（F1~F4 冻结定义），
 * 对 fixed_samples.json 冻结样本输出 TR 基线侧字段（与 5B-3 fixed_sample_fields.json 落盘值
 * 逐位互检），qfq 对照侧与逐样本翻转判定占位——7C-2 运行时按 COMPARE_MODES.qfq 登记的协议
 * 抓取腾讯前复权日 K，用同一套 sensDay/sensEvent/sensSide/flipsOf 纯函数填充。
 * 红线：本骨架不触网、不调阈值（判定直接 import 前端 chipLoosening，priceMode 参数仅为
 * 口径标签不改计算）、不写结论性裁定（翻转→不稳健的最终裁定属 7E-2，本文件只登记翻转事实）。
 */
import path from 'node:path';
import { ensureCore, loadBarsFor, safeReadJson, writePrettyJson, MAX_JSON_BYTES } from './chipScreen.mjs';
import { FIELDS_FILE } from './chipEventFields.mjs';

export const SOURCE_SENS_FILE = 'source_sensitivity.json';

// watch 触发门槛（仅 F3 对照用）：与 chipLoosening.ts 状态机一致（score>=40 → watch，非高位区
// 仍 none）；状态计算一律来自前端函数 import，本常量不参与任何状态判定，仅做跨门槛对照。
export const WATCH_TRIGGER_SCORE = 40;

// 对照模式单源登记（meta 无重复口径）。
export const COMPARE_MODES = {
  tr: {
    label: 'TR 总回报（基准）',
    priceMode: 'TR',
    source: 'backtest/data15tr/ 本地 CSV（chipScreen.loadBarsFor 加载，与事件台账/对拍字段同源文件同口径）',
    volumeUnit: '股（TR 缓存既有口径；A/D 因子只使用成交量比值或成交量加权占比，整段常数换算不改变结果）',
  },
  qfq: {
    label: '前复权（对照）',
    priceMode: 'QFQ',
    source: '腾讯 fqkline：https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={sz|sh}{code},day,{beg},{end},640,qfq（UA: Mozilla/5.0；要素序 date/open/close/high/low/volume(手)；每段返回 end 前最近 640 根、向前滚动截止日分页——协议同 fetch_bank_pool.mjs 腾讯备选源与前端 fetchKLine），抓取范围=各股 TR 序列首尾日期，缓存 backtest/data15qfq/{code}.json（紧凑两段式+meta：来源/抓取日/复权方式=前复权，规范二）',
    volumeUnit: '手（腾讯 fqkline 原始口径；与 TR 缓存相差固定 100 倍不影响 A/D 比值类计算）',
    anchorNote: '前复权以抓取时点为锚回溯全部历史除权（与前端页面实时口径一致），锚点随抓取日漂移属口径固有属性；7C-2 必须缓存源文件并登记 fetchedAt/sourceHash 才可复现，本骨架不触网',
  },
};

// 对照字段登记：7C-2 逐样本两口径计算后逐字段对照（fieldDiff 全量差异明细）。
export const SENS_FIELDS = {
  dayLevel: {
    quality: '数据质量 ok/limited（停牌间隔与交易日历两口径同源；差异属数据源差异，登记不翻转）',
    highZone: '高位门控（F1 翻转判定）',
    position120: '120 日窗内收盘位置 0~1（数值对照，不设翻转规则）',
    distHigh120: '距 120 日高点回撤（数值对照，不设翻转规则）',
    rawState: '单日原始状态 none/watch/warning/confirmed（F2 翻转判定）',
    score: '单日总分 0~100（F3 以 score>=40 触发门槛对照）',
  },
  eventLevel: {
    eventExists: '样本日是否为事件首检日（detectedAt 精确匹配，F4 翻转判定；仅 T 系事件行适用）',
    detectedAt: '事件首检日（数值对照）',
    confirmedAt: '首次确认日（数值对照；单独漂移不改事件等级结论，仅进 fieldDiff）',
    maxRawState: '事件最高原始等级（F4 翻转判定）',
  },
};

// 翻转判定规则（冻结定义，7C-2 逐样本判定；F2 捕档位升降、F3 捕非高位区得分跨线，两规则非冗余）。
export const FLIP_RULES = {
  F1: '高位门控翻转：day.highZone 两口径不一致',
  F2: '单日状态翻转：day.rawState 档位两口径不一致（含 none 与触发档互换及 watch/warning/confirmed 升降）',
  F3: `触发门槛翻转：(day.score >= ${WATCH_TRIGGER_SCORE}) 两口径不一致（watch 触发门槛；非高位区得分跨线不改 rawState，仍属结论敏感差异）`,
  F4: '事件结论翻转：T 系事件行样本日事件存在性（eventExists）或事件最高等级（maxRawState）两口径不一致；C/B 行不适用（恒 null）',
};

// 日级对照字段：给定 K 线序列与日期取单日 6 字段（判定直接调前端 chipLooseningDay，口径零复制）。
export function sensDay(core, bars, date, priceMode) {
  const t = bars.findIndex((b) => b.date === date);
  if (t < 0) throw new Error(`样本日期 ${date} 不在 ${priceMode} 日 K 序列中`);
  const day = core.chipLooseningDay(bars, t, priceMode);
  return {
    quality: day.quality,
    ...(day.reason ? { reason: day.reason } : {}),
    highZone: day.highZone,
    position120: day.position120,
    distHigh120: day.distHigh120,
    rawState: day.rawState,
    score: day.score,
  };
}

// 事件级对照字段：T 系事件行专用——样本日事件首检匹配与事件三要素（detectedAt 精确匹配）。
export function sensEvent(core, bars, date, priceMode) {
  const replay = core.buildChipLooseningEvents(bars, priceMode);
  const ev = replay.events.find((e) => e.detectedAt === date);
  return {
    eventExists: !!ev,
    detectedAt: ev?.detectedAt ?? null,
    confirmedAt: ev?.confirmedAt ?? null,
    maxRawState: ev?.maxRawState ?? null,
  };
}

// 单侧完整对照结果：按冻结样本行语义组装 day + event（仅 T 系事件行计算事件级，C/B 行 event=null）。
export function sensSide(core, bars, sampleRow, priceMode) {
  const date = sampleRow[6];
  const dateRole = sampleRow[7];
  return {
    day: sensDay(core, bars, date, priceMode),
    event: dateRole === 'detectedAt' ? sensEvent(core, bars, date, priceMode) : null,
  };
}

// 翻转判定（F1~F4）：tr/qfq 为 sensSide 结果；event 任一侧为 null（非事件行）时 F4 不适用为 null。
export function flipsOf(trSide, qfqSide) {
  const { day: t, event: te } = trSide;
  const { day: q, event: qe } = qfqSide;
  return {
    F1: t.highZone !== q.highZone,
    F2: t.rawState !== q.rawState,
    F3: (t.score >= WATCH_TRIGGER_SCORE) !== (q.score >= WATCH_TRIGGER_SCORE),
    F4: te && qe
      ? te.eventExists !== qe.eventExists || (te.eventExists && te.maxRawState !== qe.maxRawState)
      : null,
  };
}

// TR 基线互检：与 5B-3 fixed_sample_fields.json 逐位比对（daySnapshot 单日摘要 + 行内事件字段）。
function crossCheckBaseline(sampleId, day, event, snap, row, idx) {
  for (const f of ['quality', 'reason', 'highZone', 'position120', 'distHigh120', 'rawState']) {
    if ((day[f] ?? null) !== (snap[f] ?? null)) {
      throw new Error(`样本 ${sampleId} TR 基线互检失败：day.${f}=${day[f] ?? null} 与 5B-3 daySnapshot=${snap[f] ?? null} 不一致`);
    }
  }
  if (day.score !== row[idx.score]) {
    throw new Error(`样本 ${sampleId} TR 基线互检失败：day.score=${day.score} 与 5B-3 行内 score=${row[idx.score]} 不一致`);
  }
  if (!event) return;
  const pairs = [['detectedAt', idx.detectedAt], ['confirmedAt', idx.confirmedAt], ['maxRawState', idx.state]];
  for (const [f, col] of pairs) {
    if ((event[f] ?? null) !== (row[col] ?? null)) {
      throw new Error(`样本 ${sampleId} TR 基线互检失败：event.${f}=${event[f] ?? null} 与 5B-3 行内=${row[col] ?? null} 不一致`);
    }
  }
}

/**
 * 源敏感性骨架落盘（5D-3）：source_sensitivity.json——TR 基线真实值 + qfq 侧/翻转判定占位；
 * 可重复运行，内容除 generatedAt 外逐位确定。
 */
export async function writeSensitivity(outDir, samples, metaParams) {
  const core = await ensureCore();
  const fields = safeReadJson(path.join(outDir, FIELDS_FILE));
  if (fields.__error || !Array.isArray(fields.rows) || !Array.isArray(fields.fieldNames)) {
    throw new Error(`${FIELDS_FILE} 缺失或结构非法，TR 基线互检无从对拍（须先完成 5B-3 输出）`);
  }
  const idx = Object.fromEntries(fields.fieldNames.map((n, i) => [n, i]));

  const perSample = [];
  const excluded = [];
  const fetchPlanByCode = new Map();
  samples.rows.forEach((s, i) => {
    const [sampleId, , , code, dataset, name, date, dateRole] = s;
    if (fields.meta.sampleIds[i] !== sampleId) {
      throw new Error(`TR 基线互检行序错位：${FIELDS_FILE} 第 ${i} 行 ${fields.meta.sampleIds[i]} 与冻结清单 ${sampleId} 不一致`);
    }
    if (date == null) {
      excluded.push({ sampleId, code, dataset, reason: 'missing-file 登记行，无 TR 行情文件，不参与源敏感性对照' });
      return;
    }
    const loaded = loadBarsFor(dataset, code);
    if (!loaded) throw new Error(`参与样本 ${sampleId} 的 TR 源文件缺失：${dataset}/${code}`);
    const side = sensSide(core, loaded.bars, s, 'TR');
    crossCheckBaseline(sampleId, side.day, side.event, fields.meta.daySnapshot[sampleId], fields.rows[i], idx);
    perSample.push({
      sampleId, code, dataset, name, date, dateRole,
      tr: side,
      qfq: null,
      flips: null,
      fieldDiff: null,
    });
    if (!fetchPlanByCode.has(code)) {
      fetchPlanByCode.set(code, {
        code, dataset, name,
        beg: loaded.bars[0].date,
        end: loaded.bars[loaded.bars.length - 1].date,
      });
    }
  });

  const payload = {
    meta: {
      description: '筹码松动源敏感性骨架（5D-3）：前复权(qfq)/TR 总回报对照字段与翻转判定（F1~F4）冻结登记，固定样本 TR 基线落盘并与 5B-3 对拍字段逐位互检；qfq 对照侧与翻转判定占位，7C-2 运行时填充',
      scriptVersion: metaParams.scriptVersion,
      algorithmVersion: metaParams.algorithmVersion,
      generatedAt: new Date().toISOString(),
      coreFunction: 'chipLooseningDay / buildChipLooseningEvents 直接 import 前端源码（冻结参数，算法口径零复制；priceMode 参数仅为口径标签，不改计算——核心纯函数只承诺相同输入逐位一致）',
      thresholdsChanged: false,
      sampleSource: { file: 'fixed_samples.json', frozenAt: samples.meta.frozenAt, sampleCount: samples.rows.length },
      compareModes: COMPARE_MODES,
      compareFields: SENS_FIELDS,
      flipRules: FLIP_RULES,
      watchTriggerScore: WATCH_TRIGGER_SCORE,
      participationPolicy: 'fixed_samples.json 全部样本中 date 非空的参与对照（T1~T4 事件行 / C1~C4 对照行 / B1 limited 边界行，共 9 个）；B2~B4 missing-file 登记行无 TR 行情文件不参与（excludedSamples 登记）；事件级对照仅 T 系事件行（dateRole=detectedAt）适用',
      trBaselinePolicy: 'TR 基线=参与样本按 TR 序列重放的单日/事件对照字段（sensSide 纯函数）；与 5B-3 fixed_sample_fields.json 的 daySnapshot（quality/reason/highZone/position120/distHigh120/rawState）与行内 score/detectedAt/confirmedAt/state 逐位互检，不一致抛错禁止落盘',
      qfqRunPolicy: '7C-2 按 compareModes.qfq.source 登记协议分段抓取各股前复权日 K（范围=qfq.fetchPlan 的 beg~end），缓存紧凑 JSON 并登记 fetchedAt/sourceHash，用本模块同套 sensSide/flipsOf 计算 qfq 侧并填充 perSample.qfq/flips/fieldDiff 与 flipCounts；fieldDiff 登记全部对照字段差异明细（翻转规则只裁定结论级差异）',
      verdictPolicy: '本文件只登记翻转事实，不写裁定；任一样本任一规则翻转判为不稳健的最终裁定属 7E-2（上篇 §8.0/§2.3）',
      noVerdict: true,
      maxFileSizeBytes: MAX_JSON_BYTES,
      csvAllowed: false,
    },
    state: 'skeleton-tr-baseline-only',
    sampleCount: { total: samples.rows.length, participating: perSample.length, excluded: excluded.length },
    excludedSamples: excluded,
    perSample,
    qfq: {
      state: 'awaiting-7c2-run',
      runTask: '7C-2',
      fetchedAt: null,
      fetchPlan: [...fetchPlanByCode.values()].sort((a, b) => (a.code < b.code ? -1 : 1)),
    },
    flipCounts: null,
  };
  const file = path.join(outDir, SOURCE_SENS_FILE);
  const bytes = writePrettyJson(file, payload);
  return { file, bytes, state: payload.state, sampleCount: payload.sampleCount, fetchPlanN: payload.qfq.fetchPlan.length };
}
