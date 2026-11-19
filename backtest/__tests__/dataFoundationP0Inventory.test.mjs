/**
 * 量化行情数据底座 P0-01 盘点逻辑与只读隔离定向测试 (Round 2)
 * 覆盖三种路径集中解析、运行态未知标记、WAL活跃快照一致性读取、全部分钟盘点、严格复核与防覆盖排他保护
 */

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import {
  collectThreePaths,
  inspectQuantDbSnapshot,
  inventoryMinutes,
  verifyProtectedHashes,
  runFoundationP0Inventory,
  probePortListening,
  computeSha256,
} from '../../scripts/verify_data_foundation_p0.mjs';

describe('量化行情数据底座 P0-01 定向单测 (Round 2)', () => {
  const rootDir = process.cwd();
  const quantDbPath = path.join(rootDir, 'server', 'data', 'quant', 'quant.db');
  const minutesDir = path.join(rootDir, 'data', 'minutes');
  const protectedBaseline = path.join(
    rootDir,
    'backtest',
    'output_foundation_p0_baseline',
    'protected_hashes_baseline.json'
  );

  describe('1. 三种路径覆盖与集中解析契约', () => {
    it('环境变量未配置时，默认解析至代码契约路径', () => {
      const paths = collectThreePaths({}, rootDir);

      // DATA_DIR 默认
      expect(paths.dataDir.envConfigured).toBe(false);
      expect(paths.dataDir.codeDefaultGeneral).toBe(path.join(rootDir, 'data'));
      expect(paths.dataDir.codeDefaultQuantSubdir).toBe(path.join(rootDir, 'server', 'data', 'quant'));
      expect(paths.dataDir.actualDirExists).toBe(true);

      // QUANT_DB_PATH 默认
      expect(paths.quantDb.envConfigured).toBe(false);
      expect(paths.quantDb.codeDefaultPath).toBe(quantDbPath);
      expect(paths.quantDb.actualFileExists).toBe(true);
      expect(paths.quantDb.actualBytes).toBe(962560);
      expect(paths.quantDb.actualSha256).toBe('b0a020af0100e555f48c3a24eddc90aabc5e0134436197bbfa8848c04b70d8dc');

      // MARKET_DB_PATH 拟议路径（尚未接入，目录与文件当前缺失）
      expect(paths.marketDbProposed.envConfigured).toBe(false);
      expect(paths.marketDbProposed.proposedPath).toBe(path.join(rootDir, 'server', 'data', 'market', 'market.db'));
      expect(paths.marketDbProposed.actualDirExists).toBe(false);
      expect(paths.marketDbProposed.actualFileExists).toBe(false);
      expect(paths.marketDbProposed.integrationStatus).toContain('尚未在生产服务代码中接入，文件与目录当前缺失');
    });

    it('环境变量显式覆盖时，有效路径正确判定目录存在性与集成状态', () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p0-override-'));
      try {
        const customDataDir = path.join(tempDir, 'actual-data');
        fs.mkdirSync(customDataDir, { recursive: true });
        const customQuantDb = path.join(customDataDir, 'quant', 'quant.db');
        const customMarketDb = path.join(tempDir, 'actual-market.db');
        fs.writeFileSync(customMarketDb, 'test-market-db-bytes');

        const paths = collectThreePaths(
          {
            DATA_DIR: customDataDir,
            QUANT_DB_PATH: customQuantDb,
            MARKET_DB_PATH: customMarketDb,
          },
          rootDir
        );

        expect(paths.dataDir.envConfigured).toBe(true);
        expect(paths.dataDir.envValue).toBe(customDataDir);
        expect(paths.dataDir.effectiveDir).toBe(customDataDir);
        expect(paths.dataDir.actualDirExists).toBe(true);
        expect(paths.dataDir.codeDefaultQuantSubdir).toBe(path.join(customDataDir, 'quant'));

        expect(paths.quantDb.envConfigured).toBe(true);
        expect(paths.quantDb.codeDefaultPath).toBe(customQuantDb);
        expect(paths.quantDb.actualFileExists).toBe(false);

        expect(paths.marketDbProposed.envConfigured).toBe(true);
        expect(paths.marketDbProposed.proposedPath).toBe(customMarketDb);
        expect(paths.marketDbProposed.actualFileExists).toBe(true);
        expect(paths.marketDbProposed.actualDirExists).toBe(true);
        expect(paths.marketDbProposed.integrationStatus).toBe('已存在文件但未在生产服务代码中接入');
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('2. 运行态可观测性与未知处理', () => {
    it('3210 端口当前未监听，不能将默认配置假定为实际进程', async () => {
      const isListening = await probePortListening(3210);
      expect(isListening).toBe(false);
    });
  });

  describe('3. 量化库表结构与 WAL 活跃副本一致性查验', () => {
    it('查验量化库表结构与行数，保证原始文件哈希零篡改', () => {
      const beforeHash = computeSha256(quantDbPath);
      const audit = inspectQuantDbSnapshot(quantDbPath);
      const afterHash = computeSha256(quantDbPath);

      // 哈希一致性
      expect(audit.originalDbFilesHashUnchanged).toBe(true);
      expect(beforeHash).toBe(afterHash);
      expect(audit.sha256).toBe(beforeHash);

      // WAL 状态与 SQLite Header 标志
      expect(audit.wal.exists).toBe(false);
      expect(audit.sqlitePragma.headerFlagsConfirmedWal).toBe(true);
      expect(audit.sqlitePragma.journalMode).toBe('wal');

      // 四张业务表与行数
      const tableMap = Object.fromEntries(audit.tables.map((t) => [t.name, t.rows]));
      expect(tableMap['analysis_snapshot']).toBe(712);
      expect(tableMap['evaluation_outcome']).toBe(44);
      expect(tableMap['signal_label']).toBe(43);
      expect(tableMap['signal_stats_cache']).toBe(0);

      // 拟建 md_* 市场数据表在老量化库中不存在
      expect(audit.marketFactsTablesFound).toBe(false);
    });

    it('WAL 活跃且数据未 checkpoint 时，一致性查验能够准确读出 WAL 中的表与行数', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-wal-active-'));
      const activeDb = path.join(tempDir, 'active.db');
      const pyScript = `import sqlite3, time, sys
c = sqlite3.connect('${activeDb}')
c.execute('pragma journal_mode=wal')
c.execute('pragma wal_autocheckpoint=0')
c.execute('create table wal_only(id integer)')
c.execute('insert into wal_only values(1)')
c.commit()
sys.stdout.write('READY\\n')
sys.stdout.flush()
time.sleep(10)
`;
      const py = spawn('python3', ['-c', pyScript]);
      await new Promise((resolve) => {
        py.stdout.on('data', (d) => {
          if (d.toString().includes('READY')) resolve();
        });
      });

      try {
        const walFile = `${activeDb}-wal`;
        expect(fs.existsSync(walFile)).toBe(true);
        expect(fs.statSync(walFile).size).toBeGreaterThan(0);

        const beforeDbHash = computeSha256(activeDb);
        const beforeWalHash = computeSha256(walFile);

        const audit = inspectQuantDbSnapshot(activeDb);

        // 查验前后原库及 WAL 哈希 100% 保持一致
        expect(computeSha256(activeDb)).toBe(beforeDbHash);
        expect(computeSha256(walFile)).toBe(beforeWalHash);

        // 正确识别到 WAL 中的表及行数，不遗漏
        expect(audit.wal.exists).toBe(true);
        expect(audit.tables).toEqual([{ name: 'wal_only', rows: 1, isMarketFactsTable: false }]);
      } finally {
        py.kill();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('4. 全部分钟文件盘点与来源形态', () => {
    it('全量盘点 923 份分钟文件，零解析错误且逐点首见时刻为 0', () => {
      const res = inventoryMinutes(minutesDir);

      expect(res.stockCount).toBe(25);
      expect(res.fileCount).toBe(923);
      expect(res.parsedCount).toBe(923);
      expect(res.parseErrors).toBe(0);
      expect(res.firstTradeDate).toBe('2026-07-21');
      expect(res.lastTradeDate).toBe('2026-10-13');
      expect(res.uniqueTradeDates).toBe(48);

      // 来源与粒度分组
      const groupMap = Object.fromEntries(
        res.groups.map((g) => [`${g.source}|${g.granularity}|${g.pointsPerFile}`, g.files])
      );
      expect(groupMap['eastmoney-klt5|5|48']).toBe(718);
      expect(groupMap['tencent-mkline5|5|48']).toBe(106);
      expect(groupMap['unknown|unknown|242']).toBe(99);
      expect(718 + 106 + 99).toBe(923);

      // 逐点首次收到时间戳首期缺失事实
      expect(res.filesWithPointFirstSeenAt).toBe(0);
    });
  });

  describe('5. 受保护数据基线与零写入防护', () => {
    it('受保护基线全部 991 份文件哈希 100% 匹配，无任何污染', () => {
      const audit = verifyProtectedHashes(protectedBaseline, rootDir);

      expect(audit.totalProtectedFiles).toBe(991);
      expect(audit.matched).toBe(991);
      expect(audit.missing).toBe(0);
      expect(audit.changed).toBe(0);
      expect(audit.noOriginalDataMutation).toBe(true);
    });
  });

  describe('6. 盘点执行器、严格复核与排他防覆盖保护', () => {
    it('dryRun 模式可产出合法报告且不写入磁盘', async () => {
      const res = await runFoundationP0Inventory({ rootDir, dryRun: true });
      expect(res.written).toBe(false);
      expect(res.dryRun).toBe(true);
      expect(res.report.gate.p0_01).toBe('passed');
      expect(res.report.legacyMinutes.fileCount).toBe(923);
    });

    it('verify 模式成功验证现有各轮报告的核心稳定字段一致性', async () => {
      // 验证 Round 3 当前新报告
      const res3 = await runFoundationP0Inventory({ rootDir, verifyOnly: true });
      expect(res3.verified).toBe(true);
      expect(res3.report.gate.noOriginalDataMutation).toBe(true);

      // 验证 Round 2 历史报告稳定字段
      const r2File = path.join(rootDir, 'backtest', 'output_foundation_p0_r2', 'inventory_foundation_p0_r2.json');
      const res2 = await runFoundationP0Inventory({ rootDir, verifyOnly: true, outputFile: r2File });
      expect(res2.verified).toBe(true);

      // 验证 Round 1 历史报告稳定字段
      const r1File = path.join(rootDir, 'backtest', 'output_foundation_p0', 'inventory_foundation_p0.json');
      const res1 = await runFoundationP0Inventory({ rootDir, verifyOnly: true, outputFile: r1File });
      expect(res1.verified).toBe(true);
    });

    it('verify 模式对损坏、空报告或缺少必要区块严格抛错拒绝', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p0-verify-reject-'));
      try {
        const dummyReport = path.join(tempDir, 'broken.json');
        fs.writeFileSync(dummyReport, '{}');
        await expect(
          runFoundationP0Inventory({ rootDir, verifyOnly: true, outputFile: dummyReport })
        ).rejects.toThrow(/--verify 失败: 既有报告为空或结构不完整/);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('verify 模式对 Codex 预审指出的 3 组篡改反例精准拦截并拒绝', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p0-counterexamples-'));
      try {
        const { report } = await runFoundationP0Inventory({ rootDir, dryRun: true });

        // 反例 1: 错误来源与日期篡改
        const fake1 = structuredClone(report);
        fake1.legacyMinutes.firstTradeDate = '1900-01-01';
        fake1.legacyMinutes.groups = [];
        const p1 = path.join(tempDir, 'fake1.json');
        fs.writeFileSync(p1, JSON.stringify(fake1));
        await expect(
          runFoundationP0Inventory({ rootDir, verifyOnly: true, outputFile: p1 })
        ).rejects.toThrow(/最早交易日漂移/);

        // 反例 2: 伪造数据库表统计
        const fake2 = structuredClone(report);
        fake2.quantDb.tables = [{ name: 'md_fake', rows: 999999, isMarketFactsTable: true }];
        const p2 = path.join(tempDir, 'fake2.json');
        fs.writeFileSync(p2, JSON.stringify(fake2));
        await expect(
          runFoundationP0Inventory({ rootDir, verifyOnly: true, outputFile: p2 })
        ).rejects.toThrow(/量化库表数量漂移/);

        // 反例 3: 伪造有效数据路径
        const fake3 = structuredClone(report);
        fake3.paths.dataDir.effectiveDir = '/nonexistent/fake';
        const p3 = path.join(tempDir, 'fake3.json');
        fs.writeFileSync(p3, JSON.stringify(fake3));
        await expect(
          runFoundationP0Inventory({ rootDir, verifyOnly: true, outputFile: p3 })
        ).rejects.toThrow(/数据目录有效路径漂移/);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('verify 模式对同文件数来源比例漂移及 WAL 表行数新增漂移精准拦截', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p0-boundaries-'));
      try {
        const { report } = await runFoundationP0Inventory({ rootDir, dryRun: true });

        // 边界 1: 总文件数 923 保持不变，但来源分组文件数发生漂移
        const fake1 = structuredClone(report);
        fake1.legacyMinutes.groups[0].files -= 10;
        fake1.legacyMinutes.groups[1].files += 10;
        const p1 = path.join(tempDir, 'boundary_groups.json');
        fs.writeFileSync(p1, JSON.stringify(fake1));
        await expect(
          runFoundationP0Inventory({ rootDir, verifyOnly: true, outputFile: p1 })
        ).rejects.toThrow(/来源粒度分组.*文件数漂移/);

        // 边界 2: WAL 中有新增提交导致表行数不一致
        const fake2 = structuredClone(report);
        fake2.quantDb.tables[0].rows += 1;
        const p2 = path.join(tempDir, 'boundary_wal.json');
        fs.writeFileSync(p2, JSON.stringify(fake2));
        await expect(
          runFoundationP0Inventory({ rootDir, verifyOnly: true, outputFile: p2 })
        ).rejects.toThrow(/量化库表.*行数漂移/);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('目标文件已存在时，拒绝再次覆盖写入', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p0-overwrite-'));
      try {
        const existFile = path.join(tempDir, 'inventory.json');
        fs.writeFileSync(existFile, 'existing content');
        await expect(
          runFoundationP0Inventory({ rootDir, dryRun: false, verifyOnly: false, outputFile: existFile })
        ).rejects.toThrow(/拒绝覆盖: 独占新文件已存在/);

        // 针对生产输出文件再次调用亦严格拒绝
        await expect(
          runFoundationP0Inventory({ rootDir, dryRun: false, verifyOnly: false })
        ).rejects.toThrow(/拒绝覆盖: 独占新文件已存在/);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
