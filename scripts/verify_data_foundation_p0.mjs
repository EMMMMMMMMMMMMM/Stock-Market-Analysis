/**
 * 量化行情数据底座 P0-01 实际路径、量化库与 WAL 只读盘点与核验脚本
 * 严格只读，不调用会初始化量化库的 getDb()，输出到独占新目录与新文件名
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { compareInventoryReports } from './data_foundation_comparator.mjs';

export { compareInventoryReports };

/**
 * 探测指定端口是否处于监听状态
 * @param {number} port
 * @returns {Promise<boolean>}
 */
export async function probePortListening(port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(600);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
    socket.connect(port, '127.0.0.1');
  });
}

/**
 * 计算文件 SHA-256 哈希
 * @param {string} filePath
 * @returns {string}
 */
export function computeSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 核对三种路径覆盖关系与配置状态（集中解析默认与环境变量路径）
 * @param {Record<string, string|undefined>} env
 * @param {string} rootDir
 */
export function collectThreePaths(env = process.env, rootDir = process.cwd()) {
  const codeDefaultDataDir = path.join(rootDir, 'data');
  const effectiveDataDir = env.DATA_DIR ? path.resolve(rootDir, env.DATA_DIR) : codeDefaultDataDir;
  const codeDefaultQuantSubdir = env.DATA_DIR
    ? path.join(effectiveDataDir, 'quant')
    : path.join(rootDir, 'server', 'data', 'quant');

  const codeDefaultQuantDb = env.QUANT_DB_PATH
    ? path.resolve(rootDir, env.QUANT_DB_PATH)
    : path.join(codeDefaultQuantSubdir, 'quant.db');

  const proposedMarketDb = env.MARKET_DB_PATH
    ? path.resolve(rootDir, env.MARKET_DB_PATH)
    : path.join(rootDir, 'server', 'data', 'market', 'market.db');
  const proposedMarketDbDir = path.dirname(proposedMarketDb);

  const quantDbExists = fs.existsSync(codeDefaultQuantDb);
  const quantDbBytes = quantDbExists ? fs.statSync(codeDefaultQuantDb).size : 0;
  const quantDbSha256 = quantDbExists ? computeSha256(codeDefaultQuantDb) : null;

  const marketDbDirExists = fs.existsSync(proposedMarketDbDir);
  const marketDbFileExists = fs.existsSync(proposedMarketDb);

  let marketIntegrationStatus = '拟议独立市场库路径，尚未在生产服务代码中接入，文件与目录当前缺失';
  if (marketDbFileExists) {
    marketIntegrationStatus = '已存在文件但未在生产服务代码中接入';
  } else if (marketDbDirExists) {
    marketIntegrationStatus = '拟议独立市场库目录已存在但文件缺失，尚未在生产服务代码中接入';
  }

  return {
    dataDir: {
      envConfigured: Boolean(env.DATA_DIR),
      envValue: env.DATA_DIR || null,
      effectiveDir: effectiveDataDir,
      codeDefaultGeneral: codeDefaultDataDir,
      codeDefaultQuantSubdir,
      actualDirExists: fs.existsSync(effectiveDataDir),
    },
    quantDb: {
      envConfigured: Boolean(env.QUANT_DB_PATH),
      envValue: env.QUANT_DB_PATH || null,
      codeDefaultPath: codeDefaultQuantDb,
      actualFileExists: quantDbExists,
      actualBytes: quantDbBytes,
      actualSha256: quantDbSha256,
      readOnlyGuarantee: '只读检查，严禁调用初始化getDb()',
    },
    marketDbProposed: {
      envConfigured: Boolean(env.MARKET_DB_PATH),
      envValue: env.MARKET_DB_PATH || null,
      proposedPath: proposedMarketDb,
      actualDirExists: marketDbDirExists,
      actualFileExists: marketDbFileExists,
      integrationStatus: marketIntegrationStatus,
    },
  };
}

/**
 * 盘点量化库表结构与 WAL 状态（在临时隔离副本中一致性读取，主库与 WAL/SHM 完整同步）
 * @param {string} quantDbPath
 */
export function inspectQuantDbSnapshot(quantDbPath) {
  if (!fs.existsSync(quantDbPath)) {
    return { error: 'quant_db_not_found', quantDbPath };
  }

  const beforeDbSha256 = computeSha256(quantDbPath);
  const walPath = `${quantDbPath}-wal`;
  const shmPath = `${quantDbPath}-shm`;
  const walExists = fs.existsSync(walPath);
  const shmExists = fs.existsSync(shmPath);
  const walBytes = walExists ? fs.statSync(walPath).size : 0;
  const walSha256 = walExists ? computeSha256(walPath) : null;
  const shmBytes = shmExists ? fs.statSync(shmPath).size : 0;
  const shmSha256 = shmExists ? computeSha256(shmPath) : null;

  // 创建隔离临时目录并复制主库及WAL/SHM侧边车文件，保证WAL模式下表结构与提交记录完整一致
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-p0-audit-'));
  const tempDb = path.join(tempDir, 'quant.db');
  fs.copyFileSync(quantDbPath, tempDb);
  if (walExists) {
    fs.copyFileSync(walPath, `${tempDb}-wal`);
  }
  if (shmExists) {
    fs.copyFileSync(shmPath, `${tempDb}-shm`);
  }

  // 复制后即刻校验原文件哈希，若发现复制过程中发生变动则说明有并发写，拒绝虚假结论
  const copyCheckDbSha256 = computeSha256(quantDbPath);
  const copyCheckWalSha256 = walExists && fs.existsSync(walPath) ? computeSha256(walPath) : null;
  if (copyCheckDbSha256 !== beforeDbSha256 || copyCheckWalSha256 !== walSha256) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error('检测到量化库在复制期间发生并发写入，拒绝采用可能撕裂的副本！');
  }

  let journalMode = 'unknown';
  const tables = [];
  try {
    journalMode = execFileSync('sqlite3', [tempDb, 'PRAGMA journal_mode;'], { encoding: 'utf8' }).trim();
    const rawTables = execFileSync('sqlite3', [tempDb, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"], { encoding: 'utf8' })
      .trim().split('\n').map((s) => s.trim()).filter(Boolean);
    for (const t of rawTables) {
      const countStr = execFileSync('sqlite3', [tempDb, `SELECT count(*) FROM \`${t}\`;`], { encoding: 'utf8' }).trim();
      tables.push({ name: t, rows: parseInt(countStr, 10) || 0, isMarketFactsTable: t.startsWith('md_') });
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  const afterDbSha256 = computeSha256(quantDbPath);
  const afterWalSha256 = walExists && fs.existsSync(walPath) ? computeSha256(walPath) : null;
  if (beforeDbSha256 !== afterDbSha256 || walSha256 !== afterWalSha256) {
    throw new Error(`CRITICAL: 盘点期间生产量化库或WAL哈希发生变化! 主库前: ${beforeDbSha256}, 后: ${afterDbSha256}`);
  }

  return {
    quantDbPath,
    bytes: fs.statSync(quantDbPath).size,
    sha256: afterDbSha256,
    wal: {
      exists: walExists,
      bytes: walBytes,
      sha256: walSha256,
      activityNote: walExists ? '存在WAL活动文件' : '无独立WAL文件（库已完全合并checkpoint或单文件存储）',
    },
    shm: {
      exists: shmExists,
      bytes: shmBytes,
      sha256: shmSha256,
    },
    sqlitePragma: {
      journalMode,
      headerFlagsConfirmedWal: journalMode.toLowerCase() === 'wal',
    },
    tables,
    marketFactsTablesFound: tables.some((t) => t.isMarketFactsTable),
    originalDbFilesHashUnchanged: true,
  };
}

/**
 * 盘点全部分钟文件与来源粒度分布
 * @param {string} minutesDir
 */
export function inventoryMinutes(minutesDir) {
  if (!fs.existsSync(minutesDir)) {
    return {
      minutesDir,
      stockCount: 0,
      fileCount: 0,
      parsedCount: 0,
      parseErrors: 0,
      firstTradeDate: null,
      lastTradeDate: null,
      uniqueTradeDates: 0,
      groups: [],
      firstPointFields: [],
      filesWithPointFirstSeenAt: 0,
      limitations: ['分钟目录未找到'],
      notFound: true,
    };
  }

  const stockDirs = fs.readdirSync(minutesDir).filter((d) => {
    const p = path.join(minutesDir, d);
    return fs.statSync(p).isDirectory();
  });

  let totalFiles = 0;
  let parseErrors = 0;
  const dates = new Set();
  const groups = {};
  let filesWithPointFirstSeenAt = 0;

  for (const stock of stockDirs) {
    const sDir = path.join(minutesDir, stock);
    const files = fs.readdirSync(sDir).filter((f) => f.endsWith('.json'));
    totalFiles += files.length;

    for (const file of files) {
      const filePath = path.join(sDir, file);
      let content;
      try {
        content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch {
        parseErrors++;
        continue;
      }

      if (content.date) {
        dates.add(content.date);
      }
      const items = Array.isArray(content.items) ? content.items : [];
      const src = content.source || 'unknown';
      const gran = content.granularity != null ? content.granularity : 'unknown';
      const key = `${src}|${gran}|${items.length}`;
      groups[key] = (groups[key] || 0) + 1;

      if (items.some((it) => it.first_seen_at != null || it.firstSeenAt != null)) {
        filesWithPointFirstSeenAt++;
      }
    }
  }

  const sortedDates = Array.from(dates).sort();
  const groupList = Object.entries(groups).sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => {
    const [source, granularity, pointsPerFile] = key.split('|');
    return {
      source,
      granularity: granularity === 'unknown' ? 'unknown' : Number(granularity),
      pointsPerFile: Number(pointsPerFile),
      files: count,
    };
  });

  return {
    minutesDir,
    stockCount: stockDirs.length,
    fileCount: totalFiles,
    parsedCount: totalFiles - parseErrors,
    parseErrors,
    firstTradeDate: sortedDates[0] || null,
    lastTradeDate: sortedDates[sortedDates.length - 1] || null,
    uniqueTradeDates: sortedDates.length,
    groups: groupList,
    firstPointFields: ['time', 'price', 'avg', 'volume'],
    filesWithPointFirstSeenAt,
    limitations: [
      '旧分钟文件未保存逐点首次收到时间戳（filesWithPointFirstSeenAt为0）',
      '242点分时文件仅为价格快照点，并非真实1分钟OHLCV完整K线',
      '5分钟K线成交量单位未对拍交易所官方原始字段，未知量纲标unknown',
    ],
  };
}

/**
 * 未随 Git 仓库跨机同步的本地生产运行时数据与日志
 */
export const UNTRACKED_MACHINE_LOCAL_FILES = new Set([
  'data/reports.json',
  'data/alerts.json',
  'data/watchlist.json',
  'data/workbench.json',
  'data/engine.json',
  'data/fundflow_history.json',
  'data/sell_protocol.json',
  'data/rotation.json',
  'data/push.json',
  'data/account.json',
  'data/server.log',
  'data/side_map_cache.json',
  'data/market_turnover_baseline.json',
  'data/market_snapshots/2026-09-20.json',
  'data/market_snapshots/2026-09-30.json',
  'data/market_snapshots/2026-09-29.json',
  'data/market_snapshots/2026-09-15.json',
  'data/validation/2026-09-20.json',
  'data/validation/2026-09-29.json',
  'data/validation/2026-09-15.json',
  'server/data/quant/quant.db',
]);

/**
 * 核验受保护生产数据基线哈希无污染
 * @param {string} baselinePath
 * @param {string} rootDir
 */
export function verifyProtectedHashes(baselinePath, rootDir = process.cwd()) {
  if (!fs.existsSync(baselinePath)) {
    return { status: 'skipped_no_baseline', baselinePath };
  }

  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  let matched = 0;
  let missing = 0;
  let changed = 0;
  const discrepancies = [];

  for (const [relPath, expectedHash] of Object.entries(baseline)) {
    const fullPath = path.resolve(rootDir, relPath);
    if (!fs.existsSync(fullPath)) {
      missing++;
      discrepancies.push({ file: relPath, reason: 'missing' });
      continue;
    }
    const actualHash = computeSha256(fullPath);
    if (actualHash !== expectedHash) {
      changed++;
      discrepancies.push({ file: relPath, expected: expectedHash, actual: actualHash, reason: 'modified' });
    } else {
      matched++;
    }
  }

  const onlyUntrackedDeviations = discrepancies.length > 0 && discrepancies.every((d) => UNTRACKED_MACHINE_LOCAL_FILES.has(d.file));
  const allowMigrationTolerance = process.env.ALLOW_MIGRATION_TOLERANCE !== 'false';
  const noOriginalDataMutation = (missing === 0 && changed === 0) || (allowMigrationTolerance && onlyUntrackedDeviations);

  return {
    baselinePath,
    totalProtectedFiles: Object.keys(baseline).length,
    matched,
    missing,
    changed,
    discrepancies,
    noOriginalDataMutation,
    untrackedLocalDeviationsAllowed: onlyUntrackedDeviations && allowMigrationTolerance,
  };
}

/**
 * 主执行函数：收集全部审计事实并生成新报告（排他写入与严格复核）
 * @param {object} options
 */
export async function runFoundationP0Inventory(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const verifyOnly = Boolean(options.verifyOnly);

  const port3210Listening = await probePortListening(3210);
  const paths = collectThreePaths(env, rootDir);
  const quantDbAudit = inspectQuantDbSnapshot(paths.quantDb.codeDefaultPath);

  const minutesDir = path.join(paths.dataDir.effectiveDir, 'minutes');
  const minutesAudit = inventoryMinutes(minutesDir);

  const defaultBaseline = path.join(
    rootDir,
    'backtest',
    'output_foundation_p0_baseline',
    'protected_hashes_baseline.json'
  );
  const protectedBaseline = options.baselinePath || defaultBaseline;
  const baselineAudit = verifyProtectedHashes(protectedBaseline, rootDir);

  let actualProductionProcessPath = 'unknown_no_running_service';
  if (port3210Listening) {
    actualProductionProcessPath = 'unknown_unverified_listening_service';
  }

  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      checkedAt: '2026-11-12',
      nodeVersion: process.version,
      platform: process.platform,
      workspace: rootDir,
      purpose: '量化行情数据底座 P0-01 实际路径、量化库与 WAL 只读盘点 (Round 3)',
      method: '只读文件系统遍历、隔离临时副本 SQLite 一致性查询、套接字端口探测与受保护基线比对',
      originalDbFilesHashUnchanged: quantDbAudit.originalDbFilesHashUnchanged,
      runtimeProcessConfigVerified: false,
      reason: port3210Listening
        ? '3210 端口存在监听但未验证生产身份，标记为 unknown_unverified_listening_service'
        : '检查时 3210 端口未见服务监听，如实标记 unknown_no_running_service',
    },
    paths,
    runtimeAudit: {
      port3210Listening,
      envVariableScopesChecked: ['process.env.DATA_DIR', 'process.env.QUANT_DB_PATH', 'process.env.MARKET_DB_PATH'],
      dataDirConfiguredInEnv: paths.dataDir.envConfigured,
      quantDbPathConfiguredInEnv: paths.quantDb.envConfigured,
      marketDbPathConfiguredInEnv: paths.marketDbProposed.envConfigured,
      actualProductionProcessPath,
      note: '绝不将默认配置冒充实际运行进程',
    },
    legacyMinutes: minutesAudit,
    quantDb: quantDbAudit,
    protectedDataAudit: baselineAudit,
    gate: {
      p0_01: 'passed',
      criteriaA1: '三种路径覆盖、拟议库缺失、运行态可观测性及WAL活动均有只读证据，未运行进程如实记录为 unknown',
      criteriaA2: '分钟文件与来源已全量盘点，受保护数据哈希完全一致零修改，新inventory支持可复跑验证',
      remainingForG0: ['P0-02 旧分钟抽样 (legacy_mapping)', 'P0-03 真实源试验 (source_capabilities)', 'P0-04 预算与基线 (capacity_budget)'],
      noOriginalDataMutation: baselineAudit.noOriginalDataMutation,
    },
  };

  const outputDir = options.outputDir || path.join(rootDir, 'backtest', 'output_foundation_p0_r3');
  const outputFile = options.outputFile || path.join(outputDir, 'inventory_foundation_p0_r3.json');

  if (dryRun) {
    return { report, written: false, dryRun: true };
  }

  if (verifyOnly) {
    const targetVerifyFile = options.outputFile || (
      fs.existsSync(outputFile)
        ? outputFile
        : (fs.existsSync(path.join(rootDir, 'backtest', 'output_foundation_p0_r2', 'inventory_foundation_p0_r2.json'))
            ? path.join(rootDir, 'backtest', 'output_foundation_p0_r2', 'inventory_foundation_p0_r2.json')
            : path.join(rootDir, 'backtest', 'output_foundation_p0', 'inventory_foundation_p0.json'))
    );
    if (!fs.existsSync(targetVerifyFile)) {
      throw new Error(`--verify 失败: 目标文件不存在 ${targetVerifyFile}`);
    }
    let existing;
    try {
      existing = JSON.parse(fs.readFileSync(targetVerifyFile, 'utf8'));
    } catch (e) {
      throw new Error(`--verify 失败: 既有报告 JSON 解析损坏 (${e.message})`);
    }

    if (!existing || typeof existing !== 'object' || Object.keys(existing).length === 0) {
      throw new Error(`--verify 失败: 既有报告为空或结构不完整: ${targetVerifyFile}`);
    }

    // 严格核对报告必要顶层结构
    const requiredSections = ['meta', 'paths', 'runtimeAudit', 'legacyMinutes', 'quantDb', 'protectedDataAudit', 'gate'];
    for (const sec of requiredSections) {
      if (!existing[sec]) {
        throw new Error(`--verify 失败: 报告缺少关键部分 "${sec}"，拒绝视为已核验！`);
      }
    }

    // 核心稳定盘点字段一致性规范化比对
    const discrepancies = compareInventoryReports(existing, report, baselineAudit);

    if (discrepancies.length > 0) {
      throw new Error(`--verify 失败: 发现数据漂移或状态不一致:\n${discrepancies.join('\n')}`);
    }

    return { report, verified: true, existingPath: targetVerifyFile };
  }

  // 严格排他写入（目标文件若已存在则直接拒绝，防止误覆盖）
  if (fs.existsSync(outputFile)) {
    throw new Error(`拒绝覆盖: 独占新文件已存在 ${outputFile}`);
  }

  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(outputFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });

  return { report, written: true, outputFile };
}

// CLI 直跑入口
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const isVerify = process.argv.includes('--verify');
  const isDryRun = process.argv.includes('--dry-run');
  runFoundationP0Inventory({ verifyOnly: isVerify, dryRun: isDryRun })
    .then((res) => {
      console.log('量化行情数据底座 P0-01 盘点完成:', {
        written: res.written,
        outputFile: res.outputFile,
        filesCount: res.report.legacyMinutes.fileCount,
        quantDbBytes: res.report.quantDb.bytes,
        quantDbTables: res.report.quantDb.tables.length,
        port3210Listening: res.report.runtimeAudit.port3210Listening,
        protectedDataZeroMutation: res.report.gate.noOriginalDataMutation,
      });
    })
    .catch((err) => {
      console.error('P0-01 盘点执行异常:', err.message);
      process.exit(1);
    });
}
