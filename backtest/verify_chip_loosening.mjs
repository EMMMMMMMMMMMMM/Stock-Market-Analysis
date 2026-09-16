/**
 * 筹码松动代理预警同构验证脚本。
 *
 * 阶段 6B-2：模拟页面最近 320 根日 K 输入，校验末端信号与 historyTruncated 边界。
 *
 * 用法（需支持原生 TS 剥离的 Node，并加载 scripts/register-ts.mjs 补相对导入后缀）：
 *   /path/to/node --import ./scripts/register-ts.mjs backtest/verify_chip_loosening.mjs
 *   /path/to/node --import ./scripts/register-ts.mjs backtest/verify_chip_loosening.mjs --out-dir backtest/output_chip_loosening
 *   /path/to/node --import ./scripts/register-ts.mjs backtest/verify_chip_loosening.mjs --no-write
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DATASET_SPECS,
  EVENT_FIELD_SPECS,
  MAX_JSON_BYTES,
  writePrettyJson,
} from './research_chip_loosening.mjs';
import { CORE_FILE, loadBarsFor, safeReadJson, screenAllPools } from './chipScreen.mjs';
import { COUNTS_FILE } from './chipCounts.mjs';
import { HITS_FILE } from './chipHits.mjs';
import { FWD_FILE } from './chipFwd.mjs';
import { SPLITS_FILE } from './chipSplits.mjs';
import { SECTORS_FILE } from './chipSectors.mjs';
import { SOURCE_SENS_FILE } from './chipSourceSens.mjs';
import { EFFECTIVE_N_FILE } from './chipEffectiveN.mjs';

const SCRIPT_VERSION = 'verify-chip-loosening-v3';
const PAGE_BAR_LIMIT = 320;
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const DEFAULT_VERIFY_FILE = 'verify_chip_loosening.json';
const REQUIRED_CORE_EXPORTS = [
  'CHIP_LOOSENING_VERSION',
  'chipLooseningDay',
  'buildChipLooseningEvents',
  'supportsChipLooseningCode',
];

const REQUIRED_TABLES = [
  { file: 'candidates.json', kind: 'table', sourceTask: '5B-1' },
  { file: 'events_schema.json', kind: 'table', sourceTask: '5A-3' },
  { file: COUNTS_FILE, kind: 'json', sourceTask: '5C-1' },
  { file: HITS_FILE, kind: 'json', sourceTask: '5C-2' },
  { file: FWD_FILE, kind: 'json', sourceTask: '5C-3' },
  { file: SPLITS_FILE, kind: 'json', sourceTask: '5D-1' },
  { file: SECTORS_FILE, kind: 'json', sourceTask: '5D-2' },
  { file: SOURCE_SENS_FILE, kind: 'json', sourceTask: '5D-3' },
  { file: EFFECTIVE_N_FILE, kind: 'json', sourceTask: '5D-4' },
];

function parseArgs(argv) {
  const args = { outDir: DEFAULT_OUT_DIR, write: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--out-dir 需要跟输出目录');
      args.outDir = path.resolve(value);
    } else if (arg === '--no-write') {
      args.write = false;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return args;
}

function printHelp() {
  console.log([
    '用法：node backtest/verify_chip_loosening.mjs [--out-dir DIR] [--no-write]',
    '',
    '阶段 6B-2：读取既有研究输出，通过前端 chipLoosening.ts 完整历史复放，并模拟页面 320 根截断输入。',
  ].join('\n'));
}

function bytesOf(file) {
  return fs.existsSync(file) ? fs.statSync(file).size : null;
}

function readRequiredOutput(outDir, spec) {
  const full = path.join(outDir, spec.file);
  const bytes = bytesOf(full);
  if (bytes == null) {
    return { ...spec, exists: false, bytes: null, ok: false, error: 'missing-file' };
  }
  const parsed = safeReadJson(full);
  if (parsed.__error) {
    return { ...spec, exists: true, bytes, ok: false, error: parsed.__error };
  }
  const tableShape = spec.kind === 'table'
    ? {
        hasFieldNames: Array.isArray(parsed.fieldNames),
        hasRows: Array.isArray(parsed.rows),
        rowCount: Array.isArray(parsed.rows) ? parsed.rows.length : null,
        fieldCount: Array.isArray(parsed.fieldNames) ? parsed.fieldNames.length : null,
      }
    : {};
  return {
    ...spec,
    exists: true,
    bytes,
    ok: true,
    metaDescription: parsed.meta?.description ?? parsed.description ?? null,
    ...tableShape,
  };
}

function readCandidateEventFiles(outDir) {
  if (!fs.existsSync(outDir)) return [];
  return fs.readdirSync(outDir)
    .filter((file) => /^candidate_events_.+\.json$/.test(file))
    .sort()
    .map((file) => {
      const full = path.join(outDir, file);
      const parsed = safeReadJson(full);
      if (parsed.__error) {
        return { file, exists: true, ok: false, bytes: bytesOf(full), error: parsed.__error };
      }
      return {
        file,
        exists: true,
        ok: true,
        bytes: bytesOf(full),
        fieldCount: Array.isArray(parsed.fieldNames) ? parsed.fieldNames.length : null,
        rowCount: Array.isArray(parsed.rows) ? parsed.rows.length : null,
        yearRange: parsed.meta?.yearRange ?? null,
      };
    });
}

function readSummary(outDir) {
  const file = path.join(outDir, 'summary.json');
  if (!fs.existsSync(file)) return { exists: false, ok: false, error: 'missing-file' };
  const parsed = safeReadJson(file);
  if (parsed.__error) return { exists: true, ok: false, error: parsed.__error };
  return {
    exists: true,
    ok: true,
    scriptVersion: parsed.meta?.scriptVersion ?? null,
    algorithmVersion: parsed.meta?.algorithmVersion ?? null,
    stage: parsed.status?.stage ?? null,
    state: parsed.status?.state ?? null,
    eventsGenerated: parsed.status?.eventsGenerated ?? null,
    resultsNull: parsed.results === null,
    verdictNull: parsed.verdict === null,
    outputPolicy: parsed.meta?.outputPolicy ?? null,
  };
}

function readCompactRows(file) {
  const parsed = safeReadJson(file);
  if (parsed.__error) throw new Error(`${file} 读取失败：${parsed.__error}`);
  if (!Array.isArray(parsed.fieldNames) || !Array.isArray(parsed.rows)) {
    throw new Error(`${file} 不是 fieldNames + rows 两段式紧凑 JSON`);
  }
  return { fieldNames: parsed.fieldNames, rows: parsed.rows };
}

function stableRowKey(row) {
  return JSON.stringify(row);
}

function compareRows(actualRows, expectedRows, label) {
  const actual = actualRows.map(stableRowKey).sort();
  const expected = expectedRows.map(stableRowKey).sort();
  const mismatch = [];
  let i = 0;
  let j = 0;
  while ((i < actual.length || j < expected.length) && mismatch.length < 8) {
    if (actual[i] === expected[j]) {
      i += 1;
      j += 1;
    } else if (j >= expected.length || (i < actual.length && actual[i] < expected[j])) {
      mismatch.push({ type: 'unexpected', row: JSON.parse(actual[i]) });
      i += 1;
    } else {
      mismatch.push({ type: 'missing', row: JSON.parse(expected[j]) });
      j += 1;
    }
  }
  return {
    label,
    ok: actual.length === expected.length && mismatch.length === 0,
    actualN: actual.length,
    expectedN: expected.length,
    mismatch,
  };
}

function loadCandidateOutputs(outDir) {
  const candidates = readCompactRows(path.join(outDir, 'candidates.json'));
  const eventFiles = readCandidateEventFiles(outDir);
  const eventRows = [];
  for (const f of eventFiles) {
    if (!f.ok) continue;
    const table = readCompactRows(path.join(outDir, f.file));
    eventRows.push(...table.rows);
  }
  return {
    candidateFieldNames: candidates.fieldNames,
    candidateRows: candidates.rows,
    eventRows,
    eventFiles,
  };
}

async function runFullHistoryReplay(outDir, coreImport) {
  if (!coreImport.ok) {
    return {
      ok: false,
      state: 'blocked-core-import-failed',
      error: coreImport.error,
      copiedAlgorithm: false,
    };
  }
  try {
    const expected = loadCandidateOutputs(outDir);
    const actual = await screenAllPools();
    const stockCompare = compareRows(actual.stockRows, expected.candidateRows, 'candidates.json stockRows');
    const eventCompare = compareRows(actual.eventRows, expected.eventRows, 'candidate_events rows');
    const poolSummary = actual.pools.map((p) => ({
      id: p.id,
      stocksDefined: p.stocksDefined,
      events: p.events,
      openEvents: p.openEvents,
      byClass: p.byClass,
    }));
    return {
      ok: stockCompare.ok && eventCompare.ok,
      state: stockCompare.ok && eventCompare.ok ? 'full-history-replay-ready' : 'full-history-replay-mismatch',
      copiedAlgorithm: false,
      coreFunction: 'screenAllPools() -> buildChipLooseningEvents 直接 import 前端源码逐股完整历史重放',
      stockCompare,
      eventCompare,
      pools: poolSummary,
      byClassTotal: actual.byClassTotal,
      eventTotal: actual.eventTotal,
      eventFiles: expected.eventFiles.map((x) => ({
        file: x.file,
        rowCount: x.rowCount,
        bytes: x.bytes,
        yearRange: x.yearRange ?? null,
      })),
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      state: 'full-history-replay-error',
      copiedAlgorithm: false,
      error: `${err.name}: ${err.message}`,
    };
  }
}

function compactSignal(signal) {
  return {
    asOf: signal.asOf,
    quality: signal.dataQuality?.quality ?? null,
    score: signal.score,
    rawState: signal.rawState,
    state: signal.state,
    highZone: signal.highZone,
    confirmed: signal.confirmed,
    confirmationHeld: signal.confirmationHeld,
    pendingRelease: signal.pendingRelease,
    detectedAt: signal.detectedAt ?? null,
    confirmedAt: signal.confirmedAt ?? null,
    historyTruncated: signal.historyTruncated,
  };
}

function sameSignalForPage(a, b) {
  const ka = compactSignal(a);
  const kb = compactSignal(b);
  return JSON.stringify(ka) === JSON.stringify(kb);
}

async function runPageTruncationCheck(outDir, coreImport, fullReplay) {
  if (!coreImport.ok) {
    return { ok: false, state: 'blocked-core-import-failed', error: coreImport.error, copiedAlgorithm: false };
  }
  if (!fullReplay.ok) {
    return { ok: false, state: 'blocked-full-replay-failed', error: fullReplay.error ?? fullReplay.state, copiedAlgorithm: false };
  }
  try {
    const core = await import(pathToFileURL(CORE_FILE).href);
    const candidates = readCompactRows(path.join(outDir, 'candidates.json'));
    const idx = Object.fromEntries(candidates.fieldNames.map((name, i) => [name, i]));
    const rows = candidates.rows.filter((r) => r[idx.dataClass] !== 'missing-file');
    const mismatches = [];
    const truncatedTrue = [];
    const truncatedFalse = [];
    const insufficient = [];
    let checked = 0;
    let sameAsFull = 0;
    let diffExplained = 0;
    let activeOpenN = 0;
    let truncatedBoundaryN = 0;
    for (const r of rows) {
      const code = r[idx.code];
      const dataset = r[idx.dataset];
      const loaded = loadBarsFor(dataset, code);
      if (!loaded) {
        mismatches.push({ code, dataset, type: 'missing-bars-after-candidates' });
        continue;
      }
      const bars = loaded.bars;
      const full = core.buildChipLooseningEvents(bars, 'TR');
      const start = Math.max(0, bars.length - PAGE_BAR_LIMIT);
      const pageBars = bars.slice(start);
      const page = core.buildChipLooseningEvents(pageBars, 'TR');
      const active = page.events.find((e) => e.open) ?? null;
      const expectedTruncated = !!active && active.detectedIdx === page.firstComputableIdx;
      const fullActive = full.events.find((e) => e.open) ?? null;
      const fullActiveBeforePageComputable = !!fullActive && fullActive.detectedIdx < start + page.firstComputableIdx;
      checked += 1;
      if (bars.length < PAGE_BAR_LIMIT) insufficient.push({ code, dataset, bars: bars.length });
      if (fullActive) activeOpenN += 1;
      if (page.signal.historyTruncated) {
        truncatedBoundaryN += 1;
        if (truncatedTrue.length < 8) truncatedTrue.push({ code, dataset, bars: bars.length, pageStart: pageBars[0]?.date ?? null, firstComputable: pageBars[page.firstComputableIdx]?.date ?? null, detectedAt: page.signal.detectedAt ?? null, fullDetectedAt: full.signal.detectedAt ?? null });
      } else if (truncatedFalse.length < 8) {
        truncatedFalse.push({ code, dataset, bars: bars.length, pageStart: pageBars[0]?.date ?? null, firstComputable: page.firstComputableIdx >= 0 ? pageBars[page.firstComputableIdx]?.date : null, detectedAt: page.signal.detectedAt ?? null });
      }
      if (page.signal.historyTruncated !== expectedTruncated) {
        mismatches.push({ code, dataset, type: 'historyTruncated-boundary', expectedTruncated, signal: compactSignal(page.signal), firstComputableIdx: page.firstComputableIdx, active });
        continue;
      }
      if (sameSignalForPage(page.signal, full.signal)) {
        sameAsFull += 1;
      } else if (page.signal.historyTruncated || fullActiveBeforePageComputable) {
        diffExplained += 1;
      } else {
        mismatches.push({ code, dataset, type: 'unexpected-tail-signal-diff', full: compactSignal(full.signal), page: compactSignal(page.signal), start, firstComputableIdx: page.firstComputableIdx, fullActiveBeforePageComputable });
      }
      if (mismatches.length >= 8) break;
    }
    return {
      ok: mismatches.length === 0,
      state: mismatches.length === 0 ? 'page-320-replay-ready' : 'page-320-replay-mismatch',
      copiedAlgorithm: false,
      pageBarLimit: PAGE_BAR_LIMIT,
      checked,
      sameAsFull,
      diffExplainedByTruncation: diffExplained,
      activeOpenN,
      historyTruncatedN: truncatedBoundaryN,
      insufficientPageBarsN: insufficient.length,
      examples: { historyTruncatedTrue: truncatedTrue, historyTruncatedFalse: truncatedFalse, insufficientPageBars: insufficient.slice(0, 8) },
      mismatch: mismatches,
      error: null,
    };
  } catch (err) {
    return { ok: false, state: 'page-320-replay-error', copiedAlgorithm: false, error: `${err.name}: ${err.message}` };
  }
}

async function probeCoreImport() {
  try {
    const mod = await import(pathToFileURL(CORE_FILE).href);
    const missing = REQUIRED_CORE_EXPORTS.filter((name) => !(name in mod));
    const wrongType = [
      ['chipLooseningDay', 'function'],
      ['buildChipLooseningEvents', 'function'],
      ['supportsChipLooseningCode', 'function'],
    ].filter(([name, type]) => typeof mod[name] !== type).map(([name]) => name);
    return {
      ok: missing.length === 0 && wrongType.length === 0,
      source: path.relative(process.cwd(), CORE_FILE),
      algorithmVersion: mod.CHIP_LOOSENING_VERSION ?? null,
      requiredExports: REQUIRED_CORE_EXPORTS,
      missing,
      wrongType,
      importMode: 'dynamic import(pathToFileURL(CORE_FILE).href)，依赖 Node 原生 TS 剥离与 scripts/register-ts.mjs 补相对导入后缀',
      copiedAlgorithm: false,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      source: path.relative(process.cwd(), CORE_FILE),
      algorithmVersion: null,
      requiredExports: REQUIRED_CORE_EXPORTS,
      missing: REQUIRED_CORE_EXPORTS,
      wrongType: [],
      importMode: 'dynamic import(pathToFileURL(CORE_FILE).href)，依赖 Node 原生 TS 剥离与 scripts/register-ts.mjs 补相对导入后缀',
      copiedAlgorithm: false,
      error: `${err.name}: ${err.message}`,
    };
  }
}

async function buildSkeleton(args) {
  const required = REQUIRED_TABLES.map((spec) => readRequiredOutput(args.outDir, spec));
  const eventFiles = readCandidateEventFiles(args.outDir);
  const summary = readSummary(args.outDir);
  const coreImport = await probeCoreImport();
  const fullReplay = await runFullHistoryReplay(args.outDir, coreImport);
  const pageTruncation = await runPageTruncationCheck(args.outDir, coreImport, fullReplay);
  const missing = [
    ...required.filter((x) => !x.ok).map((x) => x.file),
    ...(summary.ok ? [] : ['summary.json']),
  ];
  const oversized = [
    ...required.filter((x) => x.bytes != null && x.bytes > MAX_JSON_BYTES).map((x) => x.file),
    ...eventFiles.filter((x) => x.bytes != null && x.bytes > MAX_JSON_BYTES).map((x) => x.file),
  ];

  return {
    meta: {
      script: 'verify_chip_loosening.mjs',
      scriptVersion: SCRIPT_VERSION,
      generatedAt: new Date().toISOString(),
      outDir: path.relative(process.cwd(), args.outDir),
      description: '筹码松动同构验证（6B-2）：验证脚本 CLI、研究输出读取、前端纯函数 import、完整历史复放与页面 320 根截断复放',
      sourceTask: '6B-2',
      maxFileSizeBytes: MAX_JSON_BYTES,
    },
    status: {
      stage: '6B-2',
      state: missing.length || oversized.length || !coreImport.ok || !fullReplay.ok || !pageTruncation.ok ? pageTruncation.state : 'page-320-replay-ready',
      pass: missing.length === 0 && oversized.length === 0 && coreImport.ok && fullReplay.ok && pageTruncation.ok,
      coreImportReady: coreImport.ok,
      fullReplayReady: fullReplay.ok,
      truncatedReplayReady: pageTruncation.ok,
      noVerdict: true,
    },
    summary,
    coreImport,
    fullReplay,
    pageTruncation,
    inputInventory: {
      required,
      candidateEventFiles: eventFiles,
      datasetSpecs: DATASET_SPECS.map((x) => ({
        id: x.id,
        kind: x.kind,
        path: x.path,
        role: x.role,
      })),
      eventFieldCount: EVENT_FIELD_SPECS.length,
    },
    plannedChecks: {
      '6C': '运行同构验证并记录通过/失败项',
    },
    blockers: {
      missing,
      oversized,
    },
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
  const payload = await buildSkeleton(args);
  if (args.write) {
    const file = path.join(args.outDir, DEFAULT_VERIFY_FILE);
    const bytes = writePrettyJson(file, payload);
    console.log(`已写出同构验证骨架：${path.relative(process.cwd(), file)}（${bytes} bytes）`);
  }
  console.log(`6B-2 页面 320 根截断：${payload.status.pass ? '通过' : '失败'}；股票行 ${payload.fullReplay.stockCompare?.actualN ?? 'n/a'}/${payload.fullReplay.stockCompare?.expectedN ?? 'n/a'}，事件行 ${payload.fullReplay.eventCompare?.actualN ?? 'n/a'}/${payload.fullReplay.eventCompare?.expectedN ?? 'n/a'}，截断检查 ${payload.pageTruncation.checked ?? 'n/a'} 只，historyTruncated=${payload.pageTruncation.historyTruncatedN ?? 'n/a'}`);
  console.log(`状态：${payload.status.state}（下一步 6C）`);
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();

export {
  DEFAULT_OUT_DIR,
  DEFAULT_VERIFY_FILE,
  REQUIRED_TABLES,
  buildSkeleton,
  parseArgs,
};
