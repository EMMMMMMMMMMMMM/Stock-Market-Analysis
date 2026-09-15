/**
 * 筹码松动候选筛选模块（5B-1 起）：数据解析、全池扫描与候选清单落盘。
 *
 * 从 research_chip_loosening.mjs 剥离（组件化，规范三 §3）：本模块只做
 * 「读既有样本池行情 → 直接 import 前端冻结算法 → 三类候选分类 → 紧凑两段式落盘」，
 * 不含 CLI、meta 组装与事件台账 schema（留在研究脚本主文件）。
 * 红线：不新抓数据、不调阈值（算法口径唯一来自 chipLoosening.ts 动态 import）、不写胜率结论。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 单个入库 JSON 体积上限（规范二硬约束），所有写出口径共用。
export const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const CORE_FILE = path.resolve('app/src/core/chipLoosening.ts');

// 样本池登记表（5A-2 骨架沿用）：行情池四类 + ENSO 事件日历（非行情池）。
export const DATASET_SPECS = [
  {
    id: 'mainAnchor49', role: '权威锚点池：复现既有 L3 基线，确认关闭档零漂移',
    path: 'backtest/data15tr', kind: 'csv-tr-daily',
    filePattern: /^d_\d{6}_.+_日K_总回报\.csv$/,
    limitation: '49 只主池样本少，不单独证明筹码规则；CSV 为历史存量只读，不新增。',
  },
  {
    id: 'csi500Pit', role: '中证500 PIT 全池：扩大事件和交易样本，按当时成员关系取样',
    path: 'backtest/data500pit', kind: 'json-pit-daily',
    filePattern: /^\d{6}\.json$/,
    requiredFiles: ['membership.json', 'industry_map.json', 'pool.json'],
    limitation: '成员关系 point-in-time；行业映射是当前快照，只能标注偏差画像。',
  },
  {
    id: 'techSector', role: '科技专项池：科技及子行业画像、跨池方向复核',
    path: 'backtest/data15tech', kind: 'json-sector-daily',
    filePattern: /^\d{6}\.json$/, requiredFiles: ['pool.json'],
    limitation: '2026 筛选日市值排序，含幸存者/赢家偏差。',
  },
  {
    id: 'bankSector', role: '银行专项池：银行四层画像',
    path: 'backtest/data15bank', kind: 'json-sector-daily',
    filePattern: /^\d{6}\.json$/, requiredFiles: ['pool.json'],
    limitation: '当前行业分类回填历史。',
  },
  {
    id: 'retailSector', role: '零售专项池：一般零售/专业连锁/电商/旅游零售画像',
    path: 'backtest/data15retail', kind: 'json-sector-daily',
    filePattern: /^\d{6}\.json$/, requiredFiles: ['pool.json'],
    limitation: '当前成分回填历史；缺可用日 K 的股票只登记，不补抓。',
  },
  {
    id: 'ensoEvents', role: 'ENSO 事件池：厄尔尼诺阶段独立切片',
    path: 'backtest/data15enso', kind: 'json-event-calendar',
    filePattern: /^roni\.json$/, requiredFiles: ['roni.json'],
    limitation: '跨行业事件切片，必须另报 eventN，不得伪装成行业板块。',
  },
];

const PRICE_POOL_IDS = new Set(['mainAnchor49', 'csi500Pit', 'techSector', 'bankSector', 'retailSector']);
const STATE_LEVEL = { none: 0, watch: 1, warning: 2, confirmed: 3 };

export function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return { __error: err.message };
  }
}

// 统一体积守卫：单个入库 JSON 序列化后不得超过 2MB（规范二硬约束）。
function assertJsonSize(text, file) {
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_JSON_BYTES) {
    throw new Error(
      `${file} 序列化后 ${bytes} 字节超过 ${MAX_JSON_BYTES} 上限：` +
        '事件明细按更细板块继续拆分为 events_{scope}.json，禁止改存 CSV/Excel',
    );
  }
  return bytes;
}

// 两段式紧凑写出：{ meta, fieldNames, rows }，rows[i][j] 对应 fieldNames[j]（紧凑序列化无缩进）。
export function writeCompactTable(file, table) {
  const text = `${JSON.stringify(table)}\n`;
  const bytes = assertJsonSize(text, file);
  fs.writeFileSync(file, text);
  return bytes;
}

// 可读 JSON 写出（summary/meta 类小文件），同样受 2MB 守卫约束。
export function writePrettyJson(file, payload) {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  const bytes = assertJsonSize(text, file);
  fs.writeFileSync(file, text);
  return bytes;
}

let coreFns = null;
// 直接 import 前端核心源码（Node 原生 TS 剥离）——「不调阈值」的实现保证：算法口径唯一来自 chipLoosening.ts。
export async function ensureCore() {
  if (!coreFns) coreFns = await import(pathToFileURL(CORE_FILE).href);
  return coreFns;
}

// 主池 CSV 解析（历史存量只读）：表头定位列，数值非法由 chipInputQuality 兜底判 invalid。
function parseCsvBars(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const head = lines[0].split(',');
  const c = Object.fromEntries(['date', 'open', 'high', 'low', 'close', 'volume'].map((k) => [k, head.indexOf(k)]));
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    bars.push({ date: p[c.date], open: +p[c.open], high: +p[c.high], low: +p[c.low], close: +p[c.close], volume: +p[c.volume] });
  }
  return bars;
}

// 紧凑 JSON 解析（三专项池/PIT：cols 字段名数组 + rows 按行数组），列序按 cols 实际定位不写死。
function parseJsonBars(file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = Object.fromEntries(j.cols.map((k, i) => [k, i]));
  const bars = j.rows.map((r) => ({
    date: r[c.date], open: r[c.open], high: r[c.high], low: r[c.low], close: r[c.close], volume: r[c.volume],
  }));
  return { bars, name: j.meta?.name ?? '' };
}

// 按样本池与代码定位并解析单只股票日 K（固定样本选取/对拍字段输出等定向复读用）。
// 返回 { bars, name, file }（file 为源文件绝对路径，5B-3 源哈希用）；文件不存在（missing-file 股）返回 null。
export function loadBarsFor(datasetId, code) {
  const spec = DATASET_SPECS.find((s) => s.id === datasetId);
  if (!spec) throw new Error(`未知样本池：${datasetId}`);
  const dir = path.resolve(spec.path);
  if (spec.kind === 'csv-tr-daily') {
    const files = fs.readdirSync(dir).filter((f) => spec.filePattern.test(f) && f.startsWith(`d_${code}_`));
    if (!files.length) return null;
    const file = path.join(dir, files[0]);
    const m = /^d_(\d{6})_(.+)_日K_总回报\.csv$/.exec(files[0]);
    return { bars: parseCsvBars(file), name: m?.[2] ?? '', file };
  }
  const file = path.join(dir, `${code}.json`);
  if (!fs.existsSync(file)) return null;
  return { ...parseJsonBars(file), file };
}

// 单股扫描：一次全序列重放（冻结参数），分三类候选口径（供 5B-2 挑样本）。
function scanStock(build, code, datasetId, name, bars) {
  const replay = build(bars, 'TR');
  const q = replay.signal.dataQuality.quality;
  let dataClass;
  let reason = null;
  let computableDays = 0;
  let limitedDays = 0;
  if (q === 'insufficient' || q === 'invalid') {
    dataClass = q;
    reason = replay.signal.dataQuality.reason ?? null;
  } else {
    for (let t = 119; t < replay.rawLevel.length; t++) {
      if (replay.rawLevel[t] === 255) limitedDays += 1;
      else computableDays += 1;
    }
    dataClass = limitedDays > 0 ? 'ok-with-limited' : 'ok';
  }
  let maxStateAll = 'none';
  for (const ev of replay.events) {
    if (STATE_LEVEL[ev.maxRawState] > STATE_LEVEL[maxStateAll]) maxStateAll = ev.maxRawState;
  }
  return {
    stock: [
      code, datasetId, name, dataClass, reason, bars.length, computableDays, limitedDays,
      replay.events.length, replay.events.filter((e) => e.open).length, maxStateAll,
    ],
    events: replay.events.map((ev) => [code, datasetId, ev.detectedAt, ev.confirmedAt, ev.maxRawState, ev.endedAt, ev.open]),
  };
}

// 全池筛选：主池 49 CSV + 三专项池/PIT 紧凑 JSON，ENSO 非行情池跳过；单文件异常归 invalid 不中断全池。
export async function screenAllPools() {
  const { buildChipLooseningEvents } = await ensureCore();
  const stockRows = [];
  const eventRows = [];
  const pools = [];
  for (const spec of DATASET_SPECS) {
    if (!PRICE_POOL_IDS.has(spec.id)) continue;
    const dir = path.resolve(spec.path);
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).sort().filter((f) => spec.filePattern.test(f)) : [];
    const stats = { id: spec.id, stocksDefined: files.length, byClass: {}, events: 0, openEvents: 0 };
    const bump = (row) => {
      stats.byClass[row[3]] = (stats.byClass[row[3]] ?? 0) + 1;
      stats.events += row[8];
      stats.openEvents += row[9];
    };

    if (spec.kind === 'csv-tr-daily') {
      for (const f of files) {
        const m = /^d_(\d{6})_(.+)_日K_总回报\.csv$/.exec(f);
        if (!m) continue;
        try {
          const r = scanStock(buildChipLooseningEvents, m[1], spec.id, m[2], parseCsvBars(path.join(dir, f)));
          stockRows.push(r.stock);
          eventRows.push(...r.events);
          bump(r.stock);
        } catch (err) {
          const row = [m[1], spec.id, m[2], 'invalid', `解析异常：${err.message}`, null, null, null, 0, 0, 'none'];
          stockRows.push(row);
          bump(row);
        }
      }
    } else {
      for (const f of files) {
        const code = f.replace(/\.json$/, '');
        try {
          const { bars, name } = parseJsonBars(path.join(dir, f));
          const r = scanStock(buildChipLooseningEvents, code, spec.id, name, bars);
          stockRows.push(r.stock);
          eventRows.push(...r.events);
          bump(r.stock);
        } catch (err) {
          const row = [code, spec.id, '', 'invalid', `解析异常：${err.message}`, null, null, null, 0, 0, 'none'];
          stockRows.push(row);
          bump(row);
        }
      }
      // 三专项池：pool.json 定义与目录文件比对，缺日 K 的股票登记为 missing-file 数据边界候选。
      const pool = safeReadJson(path.join(dir, 'pool.json'));
      if (!pool.__error && Array.isArray(pool.stocks)) {
        stats.stocksDefined = pool.stocks.length;
        const have = new Set(files.map((f) => f.replace(/\.json$/, '')));
        for (const s of pool.stocks) {
          if (have.has(s.code)) continue;
          const row = [s.code, spec.id, s.name ?? '', 'missing-file', 'pool.json 定义但目录无数据文件', null, null, null, 0, 0, 'none'];
          stockRows.push(row);
          bump(row);
        }
      }
    }
    pools.push(stats);
  }
  const byClassTotal = {};
  for (const p of pools) for (const [k, v] of Object.entries(p.byClass)) byClassTotal[k] = (byClassTotal[k] ?? 0) + v;
  return { pools, stockRows, eventRows, byClassTotal, eventTotal: eventRows.length };
}

// 候选清单 meta 公共口径（股票级/事件级共用来源与边界声明）。
function candidateMetaBase(metaParams) {
  const { scriptVersion, algorithmVersion, description, fieldNotes, note, rowCount, yearRange } = metaParams;
  return {
    description,
    scriptVersion,
    algorithmVersion,
    generatedAt: new Date().toISOString(),
    coreFunction: 'buildChipLooseningEvents 直接 import 前端源码（chip-loosening-v1 冻结参数，未复制算法口径）',
    priceMode: 'TR（主池/三专项池/PIT 均总回报口径）',
    thresholdsChanged: false,
    overlapPolicy: '各池独立登记，跨池重复股票由 9D 去重',
    ensoPolicy: 'ENSO 为事件日历非行情池，不参与股票级候选筛选',
    ...(note ? { note } : {}),
    ...(yearRange ? { yearRange } : {}),
    fieldNotes,
    ...(rowCount != null ? { rowCount } : {}),
    maxFileSizeBytes: MAX_JSON_BYTES,
    csvAllowed: false,
  };
}

/**
 * 候选清单落盘（股票级 candidates.json + 事件级按池拆分 candidate_events_{dataset}*.json）：
 * 事件级行数大（全池数万条），单文件必超 2MB——按池一册，池内仍超限按事件年份合并分块
 * （沿用正式台账 events_{scope}.json 超限细分策略），分块文件名带年份区间；仍禁 CSV/Excel。
 */
export function writeCandidateFiles(outDir, metaParams, screening) {
  const candidatesFile = path.join(outDir, 'candidates.json');
  const candidatesBytes = writeCompactTable(candidatesFile, {
    meta: candidateMetaBase({
      ...metaParams,
      description: '筹码松动真实股候选筛选（5B-1，股票级）：仅既有样本池，三类候选口径见 summary.screening.candidateClassesFor5B2',
      fieldNotes: {
        code: '股票代码（6 位）',
        dataset: '样本池标识',
        name: '股票名称（主池取自文件名，JSON 池取自 meta.name）',
        dataClass: 'ok / ok-with-limited / insufficient / invalid / missing-file',
        reason: '非 ok 类的失败原因（ok 类为 null）',
        barCount: '日 K 根数（missing-file 为 null）',
        computableDays: '可计算重放日数（t>=119 且 rawLevel!=255）',
        limitedDays: '不可计算重放日数（长停牌/正量日不足）',
        eventCount: '事件总数',
        openEventCount: '截至序列末端仍未结束的事件数',
        maxStateAll: '全部事件达到的最高原始等级（无事件为 none）',
      },
      rowCount: screening.stockRows.length,
    }),
    fieldNames: ['code', 'dataset', 'name', 'dataClass', 'reason', 'barCount', 'computableDays', 'limitedDays', 'eventCount', 'openEventCount', 'maxStateAll'],
    rows: screening.stockRows,
  });

  const fieldNames = ['code', 'dataset', 'detectedAt', 'confirmedAt', 'maxRawState', 'endedAt', 'open'];
  const eventMeta = (rowCount, yearRange) => candidateMetaBase({
    ...metaParams,
    description: '筹码松动真实股候选事件清单（5B-1，事件级）：供 5B-2 固定对拍样本挑选日期',
    note: '候选事件不含五因子原始值与源哈希；对拍完整字段由 5B-3 按正式事件台账输出',
    fieldNotes: {
      code: '股票代码（6 位）',
      dataset: '样本池标识',
      detectedAt: '事件首次检测日（首个非 none 原始状态日）',
      confirmedAt: '首次确认日（未确认为 null）',
      maxRawState: '事件达到的最高原始等级 watch/warning/confirmed',
      endedAt: '事件结束日（未结束为 null）',
      open: '截至序列末端是否仍未结束',
    },
    rowCount,
    ...(yearRange ? { yearRange } : {}),
  });

  const byDataset = new Map();
  for (const r of screening.eventRows) {
    const list = byDataset.get(r[1]) ?? [];
    list.push(r);
    byDataset.set(r[1], list);
  }
  const eventsWritten = [];
  for (const [dataset, dsRows] of [...byDataset.entries()].sort()) {
    const single = { meta: eventMeta(dsRows.length), fieldNames, rows: dsRows };
    if (Buffer.byteLength(JSON.stringify(single)) <= MAX_JSON_BYTES) {
      const file = `candidate_events_${dataset}.json`;
      const bytes = writeCompactTable(path.join(outDir, file), single);
      eventsWritten.push({ file, dataset, rowCount: dsRows.length, bytes });
      continue;
    }
    // 池内超限：按事件年份合并分块（每块含起止年份区间），直到加入下一年度会超限再切换文件。
    const byYear = new Map();
    for (const r of dsRows) {
      const y = r[2].slice(0, 4);
      const list = byYear.get(y) ?? [];
      list.push(r);
      byYear.set(y, list);
    }
    let chunk = [];
    let chunkYears = [];
    const flush = () => {
      const range = [chunkYears[0], chunkYears[chunkYears.length - 1]];
      const suffix = range[0] === range[1] ? `_${range[0]}` : `_${range[0]}-${range[1]}`;
      const file = `candidate_events_${dataset}${suffix}.json`;
      const bytes = writeCompactTable(path.join(outDir, file), { meta: eventMeta(chunk.length, range), fieldNames, rows: chunk });
      eventsWritten.push({ file, dataset, yearRange: range, rowCount: chunk.length, bytes });
      chunk = [];
      chunkYears = [];
    };
    for (const y of [...byYear.keys()].sort()) {
      const merged = chunk.concat(byYear.get(y));
      if (chunk.length && Buffer.byteLength(JSON.stringify({ meta: eventMeta(merged.length), fieldNames, rows: merged })) > MAX_JSON_BYTES) {
        flush();
      }
      chunk = chunk.concat(byYear.get(y));
      chunkYears.push(y);
    }
    if (chunk.length) flush();
  }
  return { candidatesFile, candidatesBytes, eventsWritten };
}
