/**
 * 板块强势确认研究阶段 0 数据审计。
 *
 * 只检查本地可复查资产与假设准入条件，不抓取数据、不运行收益扫描、
 * 不修改生产配置。审计结果用于决定 A~F 哪些假设可以进入阶段 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { INDUSTRY_MAP } from './portfolio/industryMap.mjs';
import { HISTORY_FILE_NAME, loadMembershipSources } from './sector_pit_membership.mjs';

export const SCRIPT_VERSION = 'diag-sector-confirm-data-v2';
export const DEFAULT_OUT = path.resolve('backtest/output_sector_confirm/data_audit.json');
const AUDIT_FILE = path.resolve('backtest/output_portfolio/final_production_audit.json');
const STOCK_DIR = path.resolve('backtest/data15tr');
const SECTOR_DATA_DIR = path.resolve('backtest/data_sector_pit');
const HISTORY_SOURCE_AUDIT_FILE = path.join(SECTOR_DATA_DIR, 'history_source_audit.json');
const FUND_FLOW_FILE = path.resolve('data/fundflow_history.json');
const RADAR_SNAPSHOT_DIR = path.resolve('data/market_snapshots');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sortedUnique(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

function dateSpan(dates) {
  const sorted = sortedUnique(dates);
  return {
    count: sorted.length,
    first: sorted[0] ?? null,
    last: sorted.at(-1) ?? null,
  };
}

function codeOfFile(file) {
  return file.match(/^d_(\d{6})_/)?.[1] ?? null;
}

function readCsvDateSpan(file) {
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  return dateSpan(lines.slice(1).map((line) => line.slice(0, 10)));
}

export function summarizeMainPool(stockDir = STOCK_DIR, industryMap = INDUSTRY_MAP) {
  if (!fs.existsSync(stockDir)) {
    return { exists: false, stockCount: 0, indexCount: 0, mappedCount: 0, unknownCodes: [] };
  }
  const files = fs.readdirSync(stockDir).filter((file) => file.endsWith('.csv')).sort();
  const stockFiles = files.filter((file) => /^d_\d{6}_/.test(file));
  const indexFiles = files.filter((file) => /^idx_/.test(file));
  const codes = stockFiles.map(codeOfFile).filter(Boolean);
  const unknownCodes = codes.filter((code) => !industryMap[code]);
  const spans = stockFiles.map((file) => readCsvDateSpan(path.join(stockDir, file)));
  return {
    exists: true,
    stockCount: stockFiles.length,
    codes,
    indexCount: indexFiles.length,
    mappedCount: codes.length - unknownCodes.length,
    unknownCodes,
    firstDate: sortedUnique(spans.map((span) => span.first))[0] ?? null,
    lastDate: sortedUnique(spans.map((span) => span.last)).at(-1) ?? null,
    mappingSource: '东财 f127 当前行业快照（非 point-in-time）',
    pointInTimeReady: false,
  };
}

export function summarizeFundFlow(payload) {
  const stocks = payload?.stocks && typeof payload.stocks === 'object' ? payload.stocks : {};
  const allDates = [];
  const perStockDays = [];
  for (const stock of Object.values(stocks)) {
    const dates = Object.keys(stock?.days ?? {});
    allDates.push(...dates);
    perStockDays.push(dates.length);
  }
  const span = dateSpan(allDates);
  return {
    exists: true,
    updated: payload?.updated ?? null,
    stockCount: Object.keys(stocks).length,
    tradingDayCount: span.count,
    firstDate: span.first,
    lastDate: span.last,
    minDaysPerStock: perStockDays.length ? Math.min(...perStockDays) : 0,
    maxDaysPerStock: perStockDays.length ? Math.max(...perStockDays) : 0,
    fifteenYearComparable: false,
    allowedUse: '短窗证据或前向观察，不并入 15 年 B 侧总账',
  };
}

export function summarizeSnapshots(snapshotDir = RADAR_SNAPSHOT_DIR) {
  if (!fs.existsSync(snapshotDir)) {
    return {
      exists: false,
      fileCount: 0,
      firstDate: null,
      lastDate: null,
      replayableHistory: false,
      fifteenYearComparable: false,
    };
  }
  const files = fs.readdirSync(snapshotDir).filter((file) => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort();
  const firstDate = files[0]?.slice(0, 10) ?? null;
  return {
    exists: true,
    fileCount: files.length,
    firstDate,
    lastDate: files.at(-1)?.slice(0, 10) ?? null,
    replayableHistory: files.length > 0,
    fifteenYearComparable: Boolean(firstDate && firstDate <= '2010-01-01'),
  };
}

export function assessHypotheses({ sectorPriceReady, sectorPriceHistoryReady = false, fundFlow, radar }) {
  const priceReason = sectorPriceReady
    ? '存在可回放且无未来函数的板块价格序列'
    : sectorPriceHistoryReady
      ? '行业指数价格已齐备，但缺少覆盖历史回测期的 point-in-time 个股归属'
      : '缺少可回放的历史板块价格序列与 point-in-time 个股归属';
  const fundReason = fundFlow.fifteenYearComparable
    ? '资金流覆盖满足长窗比较'
    : `资金流仅覆盖 ${fundFlow.tradingDayCount ?? 0} 个交易日，只能作为短窗证据`;
  const radarReason = radar.fifteenYearComparable
    ? '雷达快照覆盖满足长窗比较'
    : radar.replayableHistory
    ? `雷达快照仅覆盖 ${radar.fileCount ?? 0} 个交易日，不能并入 15 年扫描，只能作短窗或前向观察`
    : '不存在可回放的历史雷达快照，只能前向积累';
  return {
    A: { condition: 'sectorUp2', ready: sectorPriceReady, reason: priceReason },
    B: { condition: 'sectorRankTop20', ready: sectorPriceReady, reason: priceReason },
    C: { condition: 'sectorMoneyInflow', ready: false, reason: fundReason },
    D: { condition: 'sectorRadarHigh', ready: false, reason: radarReason },
    E: { condition: 'sectorUp2 && sectorMoneyInflow', ready: false, reason: fundReason },
    F: { condition: 'sectorUp2 && sectorRankTop20', ready: sectorPriceReady, reason: priceReason },
  };
}

function summarizeBaseline(file = AUDIT_FILE) {
  if (!fs.existsSync(file)) return { exists: false, l3Found: false };
  const audit = readJson(file);
  const l3 = audit.layers?.find((layer) => layer.id === 'L3');
  return {
    exists: true,
    generatedAt: audit.meta?.generatedAt ?? null,
    l3Found: Boolean(l3),
    config: l3?.config ?? null,
    account: l3?.metrics?.account ?? null,
    mainPlusTActual: l3?.metrics?.calibers?.mainPlusTActual ?? null,
  };
}

export function sectorReadiness(summary, baselineStart = '2010-01-01') {
  const firstSnapshot = summary.snapshotDates?.[0] ?? null;
  const priceHistoryReady = summary.indexCount === 11;
  const historyReady = Boolean(
    summary.history?.exists
    && (summary.history.validation?.ok ?? summary.history.validationOk)
    && summary.history.authorized
    && summary.history.historicalBackfillAllowed
    && summary.history.missingRequiredCodes?.length === 0,
  );
  const membershipHistoryReady = Boolean(
    historyReady
    || (
      summary.historicalBackfillAllowed
      && firstSnapshot
      && firstSnapshot <= baselineStart
      && summary.assignedCount === summary.requiredStockCount
    ),
  );
  return {
    priceHistoryReady,
    membershipHistoryReady,
    replayableHistoryReady: priceHistoryReady && membershipHistoryReady,
  };
}

function summarizeSectorAssets(dataDir = SECTOR_DATA_DIR, requiredStockCount = 49, requiredCodes = []) {
  if (!fs.existsSync(dataDir)) {
    return {
      indexCount: 0,
      snapshotDates: [],
      assignedCount: 0,
      requiredStockCount,
      historicalBackfillAllowed: false,
      ...sectorReadiness({ indexCount: 0, snapshotDates: [], assignedCount: 0, requiredStockCount, historicalBackfillAllowed: false }),
    };
  }
  const indexFiles = fs.readdirSync(dataDir).filter((file) => /^index_.+\.json$/.test(file)).sort();
  const membershipFile = path.join(dataDir, 'membership_snapshots.json');
  const historySourceFile = path.join(dataDir, path.basename(HISTORY_SOURCE_AUDIT_FILE));
  const membership = fs.existsSync(membershipFile) ? readJson(membershipFile) : { meta: {}, rows: [] };
  const history = loadMembershipSources(dataDir, []).history;
  const historySourceAudit = fs.existsSync(historySourceFile) ? readJson(historySourceFile) : null;
  const snapshotDates = sortedUnique((membership.rows ?? []).map((row) => row[0]));
  const assignedCount = new Set((membership.rows ?? []).map((row) => row[4])).size;
  const codeSet = new Set(requiredCodes.length ? requiredCodes : (membership.rows ?? []).map((row) => row[4]));
  const historyWithCoverage = loadMembershipSources(dataDir, [...codeSet]).history;
  const base = {
    indexCount: indexFiles.length,
    files: indexFiles,
    snapshotDates,
    assignedCount,
    requiredStockCount,
    historicalBackfillAllowed: membership.meta?.historicalBackfillAllowed === true,
    history: {
      file: HISTORY_FILE_NAME,
      exists: history.exists,
      authorized: history.authorized,
      historicalBackfillAllowed: history.historicalBackfillAllowed,
      rowCount: history.rowCount,
      stockCount: history.stockCount,
      firstStartDate: history.firstStartDate ?? null,
      lastEndDate: history.lastEndDate ?? null,
      validationOk: history.validation?.ok === true,
      validationErrors: history.validation?.errors ?? [],
      missingRequiredCodes: historyWithCoverage.missingRequiredCodes ?? [],
    },
    historySourceAudit: historySourceAudit ? {
      exists: true,
      fetchedAt: historySourceAudit.meta?.fetchedAt ?? null,
      pitCapable: historySourceAudit.summary?.pitCapable === true,
      conclusion: historySourceAudit.summary?.conclusion ?? null,
    } : { exists: false, pitCapable: false, conclusion: null },
  };
  return { ...base, ...sectorReadiness(base) };
}

export function buildAudit() {
  const baseline = summarizeBaseline();
  const mainPool = summarizeMainPool();
  const sectorPrice = summarizeSectorAssets(SECTOR_DATA_DIR, mainPool.stockCount, mainPool.codes ?? []);
  const fundFlow = fs.existsSync(FUND_FLOW_FILE)
    ? summarizeFundFlow(readJson(FUND_FLOW_FILE))
    : { exists: false, stockCount: 0, tradingDayCount: 0, fifteenYearComparable: false };
  const radar = summarizeSnapshots();
  const sectorPriceReady = sectorPrice.replayableHistoryReady;
  const hypotheses = assessHypotheses({
    sectorPriceReady,
    sectorPriceHistoryReady: sectorPrice.priceHistoryReady,
    fundFlow,
    radar,
  });
  return {
    meta: {
      generatedAt: new Date().toISOString(),
      script: 'backtest/diag_sector_confirm_data.mjs',
      scriptVersion: SCRIPT_VERSION,
      scope: '阶段 0 本地数据准入审计；不抓取数据、不运行收益扫描、不修改生产配置',
    },
    frozenScope: {
      sectorDefinition: '行业板块与概念板块必须分开；第一轮优先行业板块',
      baseline: 'L3：沪深300 MA40 + N=8 + 正 T 半仓 w=0.5',
      priceHypotheses: ['A', 'B', 'F'],
      forwardOnlyHypotheses: ['C', 'D', 'E'],
      missingPolicy: '缺失统一标记 unknown 或排除，禁止 mock 回退',
      productionMutationAllowed: false,
    },
    assets: {
      baseline,
      mainPool,
      sectorPrice,
      fundFlow,
      radar,
    },
    hypotheses,
    verdict: {
      phase0Complete: true,
      stage1ScanReady: Object.values(hypotheses).some((item) => item.ready),
      blockingReasons: [
        ...(sectorPrice.priceHistoryReady ? [] : ['缺少历史板块价格序列']),
        ...(sectorPrice.membershipHistoryReady ? [] : ['缺少覆盖历史回测期的 point-in-time 板块归属']),
        ...(fundFlow.fifteenYearComparable ? [] : ['资金流只能进入短窗/前向观察']),
        ...(radar.fifteenYearComparable ? [] : ['雷达分只能进入短窗/前向观察']),
      ],
      nextAction: sectorPrice.membershipHistoryReady && sectorPrice.priceHistoryReady
        ? '板块价格与历史 PIT 归属已就绪，准许执行 A/B/F 账户级扫描（或已完成扫描）；C/D/E 保持短窗或前向观察。'
        : sectorPrice.historySourceAudit?.exists && !sectorPrice.historySourceAudit.pitCapable
          ? '官方公开接口已核验但未提供历史 PIT 区间；等待获得可授权的历史成分源，或按 knownAt 前向积累。历史归属未齐前不得启动 A/B/F，C/D/E 保持前向观察。'
          : '行业指数价格已补齐；继续寻找可信历史成分源，或按 knownAt 前向积累归属快照。历史归属未齐前不得启动 A/B/F，C/D/E 保持前向观察。',
    },
  };
}

export function writeAudit(outFile = DEFAULT_OUT) {
  const audit = buildAudit();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(audit, null, 2)}\n`, 'utf8');
  return audit;
}

function main() {
  const audit = writeAudit();
  console.log(`板块强势确认阶段 0 审计已写入：${DEFAULT_OUT}`);
  console.log(`L3 锚点：${audit.assets.baseline.l3Found ? '存在' : '缺失'}`);
  console.log(`主池行业映射：${audit.assets.mainPool.mappedCount}/${audit.assets.mainPool.stockCount}`);
  console.log(`板块价格长窗：${audit.assets.sectorPrice.priceHistoryReady ? '可用' : '未就绪'}`);
  console.log(`历史 PIT 归属：${audit.assets.sectorPrice.membershipHistoryReady ? '可用' : '未就绪'}`);
  console.log(`资金流覆盖：${audit.assets.fundFlow.tradingDayCount} 个交易日`);
  console.log(`雷达快照：${audit.assets.radar.fileCount} 个交易日`);
  console.log(`阶段 1 扫描：${audit.verdict.stage1ScanReady ? '允许' : '暂不允许'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
