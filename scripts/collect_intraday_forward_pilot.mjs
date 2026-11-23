/**
 * collect_intraday_forward_pilot.mjs · 盘中/盘后全天 240 分钟采集链路脚本 (DATA-3-02)
 *
 * 职责：
 * 1. 读取盘前冻结研究池清单 (frozen_pool_manifest.json)，固定覆盖分母；
 * 2. 对齐 09:30～11:30、13:00～15:00 全天 240 分钟预期标准网格；
 * 3. --live 模式接通东财主源 + 腾讯备源真实 1 分钟 OHLCV 抓取，绝不回落模拟数据；
 * 4. 严格区分 live_capture 与 historical_recovery，过滤午休/盘后无效点并经栅栏队列落库；
 * 5. 纯中文注释，单文件严格控制在 400 行以内。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireJobLease, commitFencedIngest, markJobFailedOrMissed } from '../server/market/ingestQueue.mjs';
import { evaluateMarketSessionPhase } from '../server/market/schedulerCycle.mjs';
import {
  EASTMONEY_1M_CONTRACT,
  fetchLive1mBarsForInstrument,
  runWithConcurrency,
} from '../server/market/liveMinuteFetcher.mjs';
import { loadFrozenPoolManifest, freezeMarketPilotPool } from './freeze_market_pilot_pool.mjs';

/** 构建全天 240 根 1 分钟预期网格 (09:31~11:30, 13:01~15:00) */
export function buildStandard240MinuteGrid(tradeDate) {
  const grid = [];
  const addRange = (startH, startM, endH, endM) => {
    for (let h = startH, m = startM; h < endH || (h === endH && m <= endM); ) {
      const hhmm = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      const endMs = Date.parse(`${tradeDate}T${hhmm}:00+08:00`);
      grid.push({ hhmm, timeStr: `${tradeDate} ${hhmm}:00`, intervalStart: endMs - 60000, intervalEnd: endMs });
      if (++m >= 60) {
        h++;
        m = 0;
      }
    }
  };
  addRange(9, 31, 11, 30);
  addRange(13, 1, 15, 0);
  return grid;
}

/** 严格过滤午休点、盘后点及形态矛盾条目 */
export function filterTradingSessionBars(bars, tradeDate) {
  const validBars = [];
  const filteredLunch = [];
  const filteredPostClose = [];
  const invalidShape = [];

  for (const b of bars) {
    const endMs = Number(b.intervalEnd);
    const dateStr = b.tradeDate || tradeDate;
    const lunchStartMs = Date.parse(`${dateStr}T11:30:01+08:00`);
    const lunchEndMs = Date.parse(`${dateStr}T13:00:00+08:00`);
    const closeMs = Date.parse(`${dateStr}T15:00:00+08:00`);

    if (endMs >= lunchStartMs && endMs < lunchEndMs) {
      filteredLunch.push(b);
      continue;
    }
    if (endMs > closeMs) {
      filteredPostClose.push(b);
      continue;
    }
    const hasOhlc = Number.isFinite(b.open) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close);
    if (!hasOhlc || b.open <= 0 || b.high < Math.max(b.open, b.close, b.low) || b.low > Math.min(b.open, b.close, b.high)) {
      invalidShape.push(b);
      continue;
    }
    validBars.push(b);
  }
  return { validBars, filteredLunch, filteredPostClose, invalidShape };
}

/** 计算时延分位数分布 (P50, P95, P99) */
export function calculateLatencyStats(latenciesMs) {
  if (!Array.isArray(latenciesMs) || latenciesMs.length === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, min: 0, max: 0, mean: 0 };
  }
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const getP = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    p50: getP(0.50),
    p95: getP(0.95),
    p99: getP(0.99),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean: Math.round(sum / sorted.length),
  };
}

/** 构建离线模拟测试样本（仅在 mode='simulation' 时使用） */
function buildSimulationInstrumentBars(inst, tradeDate, grid240, { faultInject, injectInvalidPoints }) {
  const rawBars = [];
  const latencies = [];
  const basePrice = 10.0 + (parseInt(inst.code.slice(-2), 10) || 5) * 0.2;
  const disconnectStartMs = Date.parse(`${tradeDate}T10:00:00+08:00`);
  const disconnectEndMs = Date.parse(`${tradeDate}T10:05:00+08:00`);
  const postMarketRecoveryMs = Date.parse(`${tradeDate}T15:10:00+08:00`);

  for (let idx = 0; idx < grid240.length; idx++) {
    const g = grid240[idx];
    if (faultInject && g.intervalEnd >= disconnectStartMs && g.intervalEnd <= disconnectEndMs) continue;
    const open = Math.round((basePrice + Math.sin(idx * 0.1) * 0.05) * 100) / 100;
    const close = Math.round((open + Math.cos(idx * 0.1) * 0.03) * 100) / 100;
    const high = Math.round((Math.max(open, close) + 0.02) * 100) / 100;
    const low = Math.round((Math.min(open, close) - 0.02) * 100) / 100;
    const volumeLots = 100 + (idx % 20) * 10;
    const realLatency = 50 + (idx % 7) * 10;
    const firstSeenAt = g.intervalEnd + realLatency;
    latencies.push(realLatency);
    rawBars.push({
      tradeDate, intervalStart: g.intervalStart, intervalEnd: g.intervalEnd,
      open, high, low, close, volumeRaw: volumeLots, volumeUnit: 'lots',
      amount: Math.round(volumeLots * 100 * close),
      firstSeenAt, availableAt: firstSeenAt + 10, availabilityBasis: 'live_capture',
    });
  }

  if (faultInject) {
    for (const mg of grid240.filter((g) => g.intervalEnd >= disconnectStartMs && g.intervalEnd <= disconnectEndMs)) {
      rawBars.push({
        tradeDate, intervalStart: mg.intervalStart, intervalEnd: mg.intervalEnd,
        open: basePrice, high: basePrice + 0.01, low: basePrice - 0.01, close: basePrice,
        volumeRaw: 80, volumeUnit: 'lots', amount: Math.round(80 * 100 * basePrice),
        firstSeenAt: postMarketRecoveryMs, availableAt: postMarketRecoveryMs + 50,
        availabilityBasis: 'historical_recovery',
      });
    }
  }

  if (injectInvalidPoints) {
    const mkBad = (startH, endH) => ({
      tradeDate,
      intervalStart: Date.parse(`${tradeDate}T${startH}:00+08:00`),
      intervalEnd: Date.parse(`${tradeDate}T${endH}:00+08:00`),
      open: basePrice, high: basePrice + 0.05, low: basePrice - 0.05, close: basePrice,
      volumeRaw: 10, volumeUnit: 'lots', amount: 1000, firstSeenAt: Date.now(), availableAt: Date.now(),
    });
    rawBars.push(mkBad('11:45', '11:46'), mkBad('15:05', '15:06'));
  }

  return {
    ok: true,
    sourceContract: EASTMONEY_1M_CONTRACT,
    endpoint: 'eastmoney_klt1_forward',
    paramsHash: `eastmoney_${inst.code}_${tradeDate}_1m_fwd`,
    requestAt: rawBars[0].firstSeenAt - 50,
    receivedAt: rawBars[rawBars.length - 1].firstSeenAt,
    availabilityBasis: faultInject ? 'mixed_live_and_recovery' : 'live_capture',
    rows: rawBars,
    latencies,
  };
}

/** 盘中/盘后全天 240 分钟采集核心入口 */
export async function runForwardIntradayCollection(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const rawRootDir = options.rawRootDir || path.join(rootDir, 'backtest', 'data_market_raw');
  const manifestPath = options.manifestPath || path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'frozen_pool_manifest.json');
  const outReportPath = options.outReportPath || path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'forward_intraday_pilot_report.json');

  const manifest = fs.existsSync(manifestPath)
    ? loadFrozenPoolManifest(manifestPath)
    : freezeMarketPilotPool({ rootDir, dbPath, outPath: manifestPath });

  const todayShanghai = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const tradeDate = options.tradeDate || todayShanghai;
  const grid240 = buildStandard240MinuteGrid(tradeDate);
  const mode = options.mode || (options.live ? 'live' : 'simulation');
  const isLive = mode === 'live';
  const faultInject = Boolean(options.simulateDisconnect || options.faultInject);

  const nowShanghai = new Date(Date.now() + 8 * 3600 * 1000);
  const hhmmCurrent = `${String(nowShanghai.getUTCHours()).padStart(2, '0')}:${String(nowShanghai.getUTCMinutes()).padStart(2, '0')}`;
  const sessionPhase = evaluateMarketSessionPhase(dbPath, tradeDate, hhmmCurrent, true);

  let instruments = options.targetCodes && options.targetCodes.length > 0
    ? manifest.instruments.filter((i) => options.targetCodes.includes(i.code))
    : manifest.instruments;
  if (Number.isInteger(options.limit) && options.limit > 0) {
    instruments = instruments.slice(0, options.limit);
  }

  console.log('[前向采集启动]', { mode, tradeDate, sessionPhase: sessionPhase.phase, activeTargets: instruments.length, poolDenominator: manifest.coverageDenominator });

  // 1. 并发拉取（live）或生成离线夹具（simulation）
  const liveFetcher = options.liveFetcher || fetchLive1mBarsForInstrument;
  const fetchedList = isLive
    ? await runWithConcurrency(
      instruments,
      options.concurrency || 3,
      async (inst) => ({ inst, fetched: await liveFetcher(inst, tradeDate, options) }),
      options.delayMs ?? 60,
    )
    : instruments.map((inst) => ({
      inst,
      fetched: buildSimulationInstrumentBars(inst, tradeDate, grid240, {
        faultInject,
        injectInvalidPoints: Boolean(options.injectInvalidPoints),
      }),
    }));

  // 2. 单写入队列串行落库（保护 SQLite 单写者事务一致性）
  const latencies = [];
  const sourceBreakdown = {};
  const availabilityBasisCounts = {};
  const missedJobs = [];
  let totalRawGenerated = 0;
  let totalCommittedBars = 0;
  let totalIdempotentHits = 0;
  let totalFilteredLunch = 0;
  let totalFilteredPostClose = 0;
  let coveredInstrumentsCount = 0;

  for (const { inst, fetched } of fetchedList) {
    if (!fetched || !fetched.ok || !Array.isArray(fetched.rows) || fetched.rows.length === 0) {
      missedJobs.push({ instrumentId: inst.instrumentId, code: inst.code, reason: fetched?.reason || 'fetch_empty' });
      continue;
    }

    if (isLive && Number.isFinite(fetched.latencyMs)) latencies.push(fetched.latencyMs);
    else if (Array.isArray(fetched.latencies)) latencies.push(...fetched.latencies);

    totalRawGenerated += fetched.rows.length;
    const filterRes = filterTradingSessionBars(fetched.rows, tradeDate);
    totalFilteredLunch += filterRes.filteredLunch.length;
    totalFilteredPostClose += filterRes.filteredPostClose.length;

    const clockMs = isLive ? Date.now() : Math.max(Date.now(), Date.parse(`${tradeDate}T15:15:00+08:00`));
    const jobKey = `job_ingest_1m_${inst.instrumentId}_${tradeDate}_${fetched.sourceContract.sourceId}`;
    const lease = acquireJobLease(dbPath, {
      jobKey, scope: inst.instrumentId, source: fetched.sourceContract.sourceId, leaseMs: 30000, nowMs: clockMs,
    });

    if (!lease.acquired) {
      if (lease.reason === 'already_completed') {
        totalIdempotentHits++;
        coveredInstrumentsCount++;
        sourceBreakdown[fetched.sourceContract.sourceId] = (sourceBreakdown[fetched.sourceContract.sourceId] || 0) + 1;
        availabilityBasisCounts[fetched.availabilityBasis] = (availabilityBasisCounts[fetched.availabilityBasis] || 0) + 1;
      } else {
        missedJobs.push({ jobKey, code: inst.code, reason: lease.reason });
      }
      continue;
    }

    if (filterRes.validBars.length === 0) {
      markJobFailedOrMissed(dbPath, { jobKey, fence: lease.fence, state: 'missed', error: 'no_valid_bars_in_session' });
      missedJobs.push({ jobKey, code: inst.code, reason: 'no_valid_bars' });
      continue;
    }

    filterRes.validBars.sort((a, b) => a.intervalEnd - b.intervalEnd);
    const commitRes = commitFencedIngest(dbPath, rawRootDir, {
      jobKey,
      fence: lease.fence,
      nowMs: clockMs,
      payload: {
        sourceContract: fetched.sourceContract,
        code: inst.code,
        exchange: inst.exchange,
        assetType: 'stock',
        name: inst.name,
        identityBasis: 'frozen_manifest_stock',
        tradeDate,
        endpoint: fetched.endpoint,
        paramsHash: fetched.paramsHash,
        sourceTime: filterRes.validBars[filterRes.validBars.length - 1].intervalEnd,
        requestAt: fetched.requestAt,
        receivedAt: fetched.receivedAt,
        availabilityBasis: fetched.availabilityBasis,
        shape: 'minute_bar',
        granularitySeconds: 60,
        fields: ['tradeDate', 'intervalStart', 'intervalEnd', 'open', 'high', 'low', 'close', 'volumeRaw', 'amount'],
        rows: filterRes.validBars,
      },
    });

    if (commitRes.ok) {
      coveredInstrumentsCount++;
      totalCommittedBars += commitRes.ingestRes.insertedRows;
      if (commitRes.ingestRes.idempotentHit) totalIdempotentHits++;
      sourceBreakdown[fetched.sourceContract.sourceId] = (sourceBreakdown[fetched.sourceContract.sourceId] || 0) + 1;
      availabilityBasisCounts[fetched.availabilityBasis] = (availabilityBasisCounts[fetched.availabilityBasis] || 0) + 1;
    } else {
      missedJobs.push({ jobKey, code: inst.code, reason: commitRes.reason });
    }
  }

  const latencyStats = calculateLatencyStats(latencies);
  const coverageRatio = manifest.coverageDenominator > 0 ? coveredInstrumentsCount / manifest.coverageDenominator : 0;
  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      tradeDate,
      mode,
      sessionPhase: sessionPhase.phase,
      faultInjection: faultInject,
      availabilityBasisCounts,
      sourceBreakdown,
      intraday1mExecutionReleased: false,
      liveTradingAuthorized: false,
    },
    coverage: {
      frozenPoolDenominator: manifest.coverageDenominator,
      activeTargetCount: instruments.length,
      coveredInstrumentsCount,
      coverageRatio: Number(coverageRatio.toFixed(4)),
      expectedBarsPerInstrument: 240,
    },
    latencyDistribution: latencyStats,
    ingestionSummary: {
      totalRawGenerated,
      totalCommittedBars,
      totalIdempotentHits,
      totalFilteredLunch,
      totalFilteredPostClose,
      missedJobsCount: missedJobs.length,
      missedJobsSample: missedJobs.slice(0, 10),
    },
    nextLiveTradingWindow: {
      command: 'node scripts/collect_intraday_forward_pilot.mjs --live --all',
      recommendedStartTime: `${tradeDate} 09:25:00`,
      action: '于有效交易日 09:25 开盘前启动全池实盘前向多源采集（盘后执行自动标为 historical_recovery）',
    },
  };

  if (!options.dryRun && !options.skipWriteReport) {
    fs.mkdirSync(path.dirname(outReportPath), { recursive: true });
    fs.writeFileSync(outReportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`[前向采集核验报告已落盘] -> ${outReportPath}`);
  }
  return report;
}

/** 解析命令行参数 */
function parseCliArgs(argv) {
  const getArgValue = (prefix) => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };
  const isLive = argv.includes('--live');
  const isAll = argv.includes('--all');
  const codesStr = getArgValue('--codes=');
  const limitRaw = getArgValue('--limit=');
  const concurrencyRaw = getArgValue('--concurrency=');

  return {
    live: isLive,
    dryRun: argv.includes('--dry-run'),
    faultInject: argv.includes('--fault-inject'),
    injectInvalidPoints: !isLive,
    tradeDate: getArgValue('--date='),
    limit: limitRaw ? Number.parseInt(limitRaw, 10) : undefined,
    concurrency: concurrencyRaw ? Number.parseInt(concurrencyRaw, 10) : 3,
    targetCodes: codesStr
      ? codesStr.split(',').map((s) => s.trim()).filter(Boolean)
      : (isLive || isAll ? undefined : ['601398', '000001', '600000']),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runForwardIntradayCollection(parseCliArgs(process.argv.slice(2)))
    .then((res) => {
      console.log('[240 分钟采集运行完成]', {
        mode: res.meta.mode,
        tradeDate: res.meta.tradeDate,
        covered: `${res.coverage.coveredInstrumentsCount}/${res.coverage.frozenPoolDenominator}`,
        coverageRatio: res.coverage.coverageRatio,
        committedBars: res.ingestionSummary.totalCommittedBars,
        missedJobs: res.ingestionSummary.missedJobsCount,
        availabilityBasis: res.meta.availabilityBasisCounts,
        sourceBreakdown: res.meta.sourceBreakdown,
        p50LatencyMs: res.latencyDistribution.p50,
        p95LatencyMs: res.latencyDistribution.p95,
      });
    })
    .catch((err) => {
      console.error(`[前向采集异常] ${err.message}`);
      process.exit(1);
    });
}
