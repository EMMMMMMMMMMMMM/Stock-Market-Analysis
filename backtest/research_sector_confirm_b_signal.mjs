/**
 * 板块强势确认与 B 信号增强研究 · 阶段 1 打标骨架。
 *
 * 本脚本只做事件收集、板块归属准入与价格类状态打标；当历史 PIT 归属不足时，
 * 明确落盘 blocked 结果并停止收益扫描，严禁用当前成分快照回填历史。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildAudit } from './diag_sector_confirm_data.mjs';
import { applyCooldown, computeTiers, DATA_DIR, loadStocks, readCsv, toWeekly } from './portfolio/signals.mjs';
import { runModeB } from './portfolio/engine.mjs';
import { INDEXES } from './fetch_sector_pit.mjs';
import { loadMembershipSources, lookupMembership } from './sector_pit_membership.mjs';

export const SCRIPT_VERSION = 'research-sector-confirm-b-signal-v1';
export const OUT_DIR = path.resolve('backtest/output_sector_confirm');
export const CASES_FILE = path.join(OUT_DIR, 'sector_confirm_cases.json');
export const SUMMARY_FILE = path.join(OUT_DIR, 'sector_confirm_summary.json');
export const VERDICT_FILE = path.join(OUT_DIR, 'sector_confirm_verdict.json');
export const REPORT_FILE = path.join(OUT_DIR, 'sector_confirm_report.md');
export const SECTOR_DATA_DIR = path.resolve('backtest/data_sector_pit');

const INITIAL_CASH = 1_000_000;
const K = 10;
const RANK_IMPROVE_THRESHOLD = 0.2;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sma(vals, n) {
  const out = new Array(vals.length).fill(null);
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    sum += vals[i];
    if (i >= n) sum -= vals[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

function loadMa40Gate() {
  const idxFile = fs.readdirSync(DATA_DIR).find((file) => /^idx_000300_.*_日K_总回报\.csv$/.test(file));
  if (!idxFile) throw new Error('缺少沪深300总回报指数文件，无法计算 MA40 生产过滤');
  const weekly = toWeekly(readCsv(idxFile));
  const ma40 = sma(weekly.map((bar) => bar.close), 40);
  const aboveAt = (date) => {
    const i = weekly.findIndex((bar) => bar.date > date);
    const j = (i === -1 ? weekly.length : i) - 1;
    return j >= 0 && ma40[j] != null && weekly[j].close > ma40[j];
  };
  return { idxFile, aboveAt };
}

function tierOf(atrRatio) {
  return atrRatio == null ? 'B' : (atrRatio <= 0.053 ? 'A' : atrRatio > 0.069 ? 'C' : 'B');
}

export function latestKnownMembership(rows, code, sigDate) {
  return lookupMembership({ historyRows: [], snapshotRows: rows }, code, sigDate);
}

function pctReturn(now, prev) {
  return Number.isFinite(now) && Number.isFinite(prev) && prev !== 0 ? now / prev - 1 : null;
}

function enrichSectorWeekly(rows) {
  return rows.map((bar, i) => {
    const ret1w = i >= 1 ? pctReturn(bar.close, rows[i - 1].close) : null;
    const ret2w = i >= 2 ? pctReturn(bar.close, rows[i - 2].close) : null;
    const ret4w = i >= 4 ? pctReturn(bar.close, rows[i - 4].close) : null;
    return { ...bar, ret1w, ret2w, ret4w };
  });
}

function compactIndexToWeekly(payload) {
  const rows = (payload.rows ?? []).map((row) => ({
    date: row[0],
    open: row[1],
    high: row[1],
    low: row[1],
    close: row[1],
    volume: 0,
  }));
  return enrichSectorWeekly(toWeekly(rows));
}

export function buildRankTable(weeklyByIndex) {
  const byDate = new Map();
  for (const [indexCode, rows] of weeklyByIndex.entries()) {
    for (const row of rows) {
      if (row.ret1w == null) continue;
      if (!byDate.has(row.date)) byDate.set(row.date, []);
      byDate.get(row.date).push({ indexCode, ret1w: row.ret1w });
    }
  }
  const out = new Map();
  for (const [date, rows] of byDate.entries()) {
    const ranked = rows.sort((a, b) => b.ret1w - a.ret1w);
    out.set(date, ranked.map((row, i) => ({
      ...row,
      rank: i + 1,
      rankPct: ranked.length <= 1 ? 0 : i / (ranked.length - 1),
      total: ranked.length,
    })));
  }
  return out;
}

function loadSectorPrices(dataDir = SECTOR_DATA_DIR) {
  const weeklyByIndex = new Map();
  const metaByIndex = new Map(INDEXES.map((index) => [index.code, index]));
  for (const index of INDEXES) {
    const file = path.join(dataDir, `index_${index.code}.json`);
    if (!fs.existsSync(file)) continue;
    weeklyByIndex.set(index.code, compactIndexToWeekly(readJson(file)));
  }
  return { weeklyByIndex, rankByDate: buildRankTable(weeklyByIndex), metaByIndex };
}

function previousRankPct(rankByDate, indexCode, dates, pos) {
  const vals = [];
  for (let i = Math.max(0, pos - 4); i < pos; i++) {
    const row = rankByDate.get(dates[i])?.find((item) => item.indexCode === indexCode);
    if (row) vals.push(row.rankPct);
  }
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

export function sectorStateAt(indexCode, sigDate, sectorPrices) {
  if (!indexCode) return null;
  const rows = sectorPrices.weeklyByIndex.get(indexCode) ?? [];
  const pos = rows.findIndex((row) => row.date === sigDate);
  if (pos < 0) return null;
  const row = rows[pos];
  const prev = rows[pos - 1] ?? null;
  const rankRow = sectorPrices.rankByDate.get(sigDate)?.find((item) => item.indexCode === indexCode) ?? null;
  const dates = rows.map((item) => item.date);
  const prevRankAvg4 = previousRankPct(sectorPrices.rankByDate, indexCode, dates, pos);
  const rankImprove = rankRow && prevRankAvg4 != null ? rankRow.rankPct - prevRankAvg4 : null;
  return {
    sectorClose: row.close,
    sectorRet1w: row.ret1w,
    sectorRet2w: row.ret2w,
    sectorRet4w: row.ret4w,
    sectorUp2: row.ret1w != null && prev?.ret1w != null ? row.ret1w > 0 && prev.ret1w > 0 : null,
    sectorRank: rankRow?.rank ?? null,
    sectorRankTotal: rankRow?.total ?? null,
    sectorRankPct: rankRow?.rankPct ?? null,
    sectorRankTop20: rankRow ? rankRow.rankPct < 0.2 : null,
    sectorRankTop30: rankRow ? rankRow.rankPct < 0.3 : null,
    sectorMomentumImprove: rankImprove != null ? rankImprove <= -RANK_IMPROVE_THRESHOLD : null,
    sectorRankPctDelta4w: rankImprove,
  };
}

function collectL3Events() {
  const gate = loadMa40Gate();
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, {
    K,
    maxPositions: 8,
    initialCash: INITIAL_CASH,
    tWeight: 0.5,
    signalFilter: (sig) => gate.aboveAt(sig.date),
  });

  const base = [];
  const push = (source, status, reason = null) => {
    for (const row of source) {
      base.push({
        code: row.code,
        name: row.name,
        sigDate: row.sigDate,
        execDate: row.execDate,
        tier: row.tier,
        accountStatus: status,
        accountReason: reason ?? row.reason ?? row.exitReason ?? null,
        pnl: row.pnl ?? null,
        netReturn: row.netReturn ?? null,
        comboReturn: row.comboReturn ?? null,
        forecastCombo: row.forecastCombo ?? null,
      });
    }
  };
  push(result.closed, 'closed');
  push(result.floating, 'floating');
  push(result.rejected, 'rejected');
  return {
    rows: base.sort((a, b) => a.sigDate.localeCompare(b.sigDate) || a.code.localeCompare(b.code)),
    signalStats: result.signalStats,
    ma40IndexFile: gate.idxFile,
  };
}

function summarizeCases(cases) {
  const by = (keyFn) => {
    const m = new Map();
    for (const row of cases) m.set(keyFn(row), (m.get(keyFn(row)) ?? 0) + 1);
    return Object.fromEntries([...m.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'zh-Hans-CN')));
  };
  return {
    rawN: cases.length,
    hitN: cases.filter((row) => row.sector !== 'unknown').length,
    stockN: new Set(cases.map((row) => row.code)).size,
    unknownN: cases.filter((row) => row.sector === 'unknown').length,
    accountStatus: by((row) => row.accountStatus),
    sectorSource: by((row) => row.sectorSource),
    sector: by((row) => row.sector),
  };
}

function writePrettyJson(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 1)}\n`, 'utf8');
}

function writeReport({ summary, verdict }) {
  const lines = [
    '# 板块强势确认与 B 信号增强研究 · 阶段 1 打标报告',
    '',
    `生成时间：${summary.meta.generatedAt}`,
    '',
    '## 结论',
    '',
    `- [${verdict.stage1ScanReady ? 'x' : ' '}] 阶段 1 收益扫描准入：${verdict.stage1ScanReady ? '允许' : '暂不允许'}`,
    `- [x] 已读取 L3 B 信号事件骨架：rawN=${summary.coverage.rawN}、stockN=${summary.coverage.stockN}`,
    `- [${summary.coverage.hitN > 0 ? 'x' : ' '}] 已绑定可用 PIT 板块归属：hitN=${summary.coverage.hitN}`,
    `- [x] unknown 不编造：unknownN=${summary.coverage.unknownN}`,
    '',
    '## 阻塞原因',
    '',
    ...verdict.blockingReasons.map((item) => `- ${item}`),
    '',
    '## 下一步',
    '',
    `- [ ] ${verdict.nextAction}`,
    '',
  ];
  fs.writeFileSync(REPORT_FILE, `${lines.join('\n')}\n`, 'utf8');
}

export function buildSectorConfirmDataset() {
  const audit = buildAudit();
  const membership = loadMembershipSources(SECTOR_DATA_DIR);
  const sectorPrices = loadSectorPrices();
  const events = collectL3Events();
  const cases = events.rows.map((event) => {
    const membershipRow = lookupMembership(membership, event.code, event.sigDate);
    const state = sectorStateAt(membershipRow.indexCode, event.sigDate, sectorPrices);
    return {
      ...event,
      sector: membershipRow.sector,
      sectorSource: membershipRow.sectorSource,
      sectorIndexCode: membershipRow.indexCode ?? null,
      membershipKnownAt: membershipRow.knownAt ?? null,
      membershipSourceDate: membershipRow.sourceDate ?? null,
      membershipStartDate: membershipRow.membershipStartDate ?? null,
      membershipEndDate: membershipRow.membershipEndDate ?? null,
      membershipRawSource: membershipRow.source ?? null,
      sectorMissingReason: membershipRow.reason,
      ...(state ?? {
        sectorClose: null,
        sectorRet1w: null,
        sectorRet2w: null,
        sectorRet4w: null,
        sectorUp2: null,
        sectorRank: null,
        sectorRankTotal: null,
        sectorRankPct: null,
        sectorRankTop20: null,
        sectorRankTop30: null,
        sectorMomentumImprove: null,
        sectorRankPctDelta4w: null,
      }),
      sectorMoneyInflow: null,
      sectorRadarHigh: null,
    };
  });
  const coverage = summarizeCases(cases);
  const stage1ScanReady = audit.verdict.stage1ScanReady && coverage.unknownN === 0;
  const blockingReasons = [
    ...audit.verdict.blockingReasons,
    ...(coverage.unknownN > 0 ? [`${coverage.unknownN}/${coverage.rawN} 个 L3 事件缺少信号日前可用的 PIT 板块归属`] : []),
  ];
  const summary = {
    meta: {
      generatedAt: new Date().toISOString(),
      script: 'backtest/research_sector_confirm_b_signal.mjs',
      scriptVersion: SCRIPT_VERSION,
      scope: '阶段 1 事件打标；默认不运行收益扫描，不修改生产配置',
    },
    frozenScope: audit.frozenScope,
    l3Events: {
      signalStats: events.signalStats,
      ma40IndexFile: events.ma40IndexFile,
    },
    sectorAssets: audit.assets.sectorPrice,
    coverage,
    hypotheses: audit.hypotheses,
  };
  const verdict = {
    stage1DatasetBuilt: true,
    stage1ScanReady,
    productionMutationAllowed: false,
    blocked: !stage1ScanReady,
    blockingReasons,
    nextAction: stage1ScanReady
      ? 'PIT 归属与价格打标均已就绪，可进入 A/B/F 账户级扫描；C/D/E 仍需短窗或前向观察单列。'
      : '等待可授权历史 PIT 归属，或继续 knownAt 前向积累；在归属补齐前不得启动 A/B/F 收益扫描。',
  };
  return { cases, summary, verdict };
}

export function writeSectorConfirmDataset() {
  const payload = buildSectorConfirmDataset();
  writePrettyJson(CASES_FILE, {
    meta: payload.summary.meta,
    fieldPolicy: {
      missingSector: 'unknown',
      noFutureFunction: '只使用 knownAt <= sigDate 的板块归属',
      productionMutationAllowed: false,
    },
    cases: payload.cases,
  });
  writePrettyJson(SUMMARY_FILE, payload.summary);
  writePrettyJson(VERDICT_FILE, payload.verdict);
  writeReport(payload);
  return payload;
}

function main() {
  const { summary, verdict } = writeSectorConfirmDataset();
  console.log(`阶段 1 打标骨架已写入：${path.relative(process.cwd(), OUT_DIR)}`);
  console.log(`L3 事件：${summary.coverage.rawN} 条；PIT 命中：${summary.coverage.hitN}；unknown：${summary.coverage.unknownN}`);
  console.log(`阶段 1 收益扫描：${verdict.stage1ScanReady ? '允许' : '暂不允许'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
