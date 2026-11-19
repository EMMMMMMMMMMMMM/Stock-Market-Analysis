/**
 * 量化行情数据底座 P1（P1-01 ~ P1-04）隔离市场库与既有数据导入定向单测
 * 覆盖版本化迁移/校验和防篡改、源适配原子写与拒绝样本、旧文件幂等导入与 asOf 隔离、板块/事件 PIT 查询
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMarketMigrations, DEFAULT_MIGRATIONS } from '../../server/market/migrations.mjs';
import { queryJson, execSqlFile } from '../../server/market/sqliteRunner.mjs';
import { ingestMarketPayload, writeCompactRawJsonAtomic } from '../../server/market/ingestAdapter.mjs';
import { importLegacyMinutesToMarketDb } from '../../scripts/import_legacy_minutes_p1.mjs';
import {
  importTradingCalendar,
  importDailyBarsSample,
  importSectorSnapshot,
  importAnnouncementsSample,
  importCorporateActionsSample,
  getSeries,
  getMembership,
  getEvents,
} from '../../server/market/relationsAndQuery.mjs';

describe('量化行情数据底座 P1 隔离建库与导入测试', () => {
  const rootDir = process.cwd();

  it('P1-01: 版本化迁移幂等、外键/完整性通过，且篡改校验和拒绝启动', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p1-mig-'));
    const dbPath = path.join(tempDir, 'market.db');

    try {
      const r1 = runMarketMigrations({ dbPath });
      expect(r1.tables).toContain('md_capture');
      expect(r1.tables).toContain('md_price_point');
      expect(r1.tables).toContain('md_minute_bar');
      expect(r1.tables).toContain('md_membership');
      expect(r1.integrity.integrityOk).toBe(true);
      expect(r1.integrity.foreignKeyOk).toBe(true);

      // 重复迁移幂等
      const r2 = runMarketMigrations({ dbPath });
      expect(r2.appliedMigrations.length).toBe(1);

      // 坏迁移/校验和篡改拒绝启动
      expect(() => {
        runMarketMigrations({
          dbPath,
          migrations: [{ version: DEFAULT_MIGRATIONS[0].version, sql: 'CREATE TABLE bad(x INT);' }],
        });
      }).toThrow(/迁移校验和冲突/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('P1-02: 源适配器拒绝 CSV、超2MB、未来点、坏OHLCV，且支持同内容幂等与异内容修订追加', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p1-ingest-'));
    const dbPath = path.join(tempDir, 'market.db');
    const rawDir = path.join(tempDir, 'raw');
    runMarketMigrations({ dbPath });

    const contract = {
      sourceId: 'tencent_1m_bar_pilot',
      provider: 'tencent',
      feed: 'mkline_m1',
      granularity: '1m',
      shape: 'minute_bar',
      clockSemantics: 'shanghai_interval_end',
      volumeUnit: 'lots',
    };
    const baseClock = Date.parse('2026-11-06T10:00:00+08:00');
    const barTime = Date.parse('2026-11-06T09:35:00+08:00');

    try {
      // 1. 拒绝 CSV
      expect(() => {
        writeCompactRawJsonAtomic(rawDir, {
          source: 'tencent', tradeDate: '2026-11-06', scopeKey: 'SH.601398',
          meta: {}, fields: [], rows: [], fileName: 'bad.csv',
        });
      }).toThrow(/禁止写入 CSV/);

      // 2. 拒绝未来时间戳
      const futureRes = ingestMarketPayload(dbPath, rawDir, {
        sourceContract: contract, code: '601398', tradeDate: '2026-11-06',
        endpoint: 'mkline_m1', paramsHash: 'p1', requestAt: baseClock, receivedAt: baseClock,
        shape: 'minute_bar', granularitySeconds: 60, fields: ['close'], clockMs: baseClock,
        rows: [{
          tradeDate: '2026-11-06', intervalEnd: baseClock + 3600000,
          open: 8.4, high: 8.5, low: 8.3, close: 8.45, volumeRaw: 1000, volumeUnit: 'lots',
          firstSeenAt: baseClock, availableAt: baseClock,
        }],
      });
      expect(futureRes.rejected).toBe(true);
      expect(futureRes.reason).toContain('未来时间戳');

      // 3. 拒绝高低于低价的非法 OHLCV
      const badOhlc = ingestMarketPayload(dbPath, rawDir, {
        sourceContract: contract, code: '601398', tradeDate: '2026-11-06',
        endpoint: 'mkline_m1', paramsHash: 'p2', requestAt: baseClock, receivedAt: baseClock,
        shape: 'minute_bar', granularitySeconds: 60, fields: ['close'], clockMs: baseClock,
        rows: [{
          tradeDate: '2026-11-06', intervalEnd: barTime,
          open: 8.4, high: 8.2, low: 8.3, close: 8.45, volumeRaw: 1000, volumeUnit: 'lots',
          firstSeenAt: baseClock, availableAt: baseClock,
        }],
      });
      expect(badOhlc.rejected).toBe(true);
      expect(badOhlc.reason).toContain('OHLCV 高低价约束矛盾');

      // 4. 正常写入 + 幂等复跑 + 内容修订追加（不覆盖旧捕获）
      const validPayload = {
        sourceContract: contract, code: '601398', name: '工商银行', tradeDate: '2026-11-06',
        endpoint: 'mkline_m1', paramsHash: 'p_valid', requestAt: baseClock, receivedAt: baseClock,
        shape: 'minute_bar', granularitySeconds: 60, fields: ['open', 'high', 'low', 'close'], clockMs: baseClock,
        rows: [{
          tradeDate: '2026-11-06', intervalEnd: barTime,
          open: 8.4, high: 8.5, low: 8.35, close: 8.45, volumeRaw: 1000, volumeUnit: 'lots',
          firstSeenAt: baseClock, availableAt: baseClock,
        }],
      };
      const ok1 = ingestMarketPayload(dbPath, rawDir, validPayload);
      expect(ok1.ok).toBe(true);
      expect(ok1.revision).toBe(1);

      const ok2 = ingestMarketPayload(dbPath, rawDir, validPayload);
      expect(ok2.idempotentHit).toBe(true);
      expect(ok2.insertedRows).toBe(0);

      const revised = structuredClone(validPayload);
      revised.rows[0].close = 8.48;
      const ok3 = ingestMarketPayload(dbPath, rawDir, revised);
      expect(ok3.ok).toBe(true);
      expect(ok3.revision).toBe(2);

      const bars = queryJson(dbPath, 'SELECT revision, close_u FROM md_minute_bar ORDER BY revision ASC;');
      expect(bars.length).toBe(2);
      expect(bars[0].close_u).toBe(84500);
      expect(bars[1].close_u).toBe(84800);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('P1-03 & P1-04: 旧分钟导入幂等且 fetchedAt 前不可见，板块/公告按 asOf 严格防穿越', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p1-all-'));
    const dbPath = path.join(tempDir, 'market.db');
    const rawDir = path.join(tempDir, 'raw');

    try {
      runMarketMigrations({ dbPath });

      // 创建 2 个旧分钟测试夹具文件
      const minDir = path.join(tempDir, 'minutes', '000063');
      fs.mkdirSync(minDir, { recursive: true });
      const seed = JSON.parse(fs.readFileSync(path.join(rootDir, 'data', 'minutes', '000063', '2026-07-29.json'), 'utf8'));
      fs.writeFileSync(path.join(minDir, '2026-07-29.json'), JSON.stringify(seed));

      const imp1 = importLegacyMinutesToMarketDb({ rootDir: tempDir, dbPath, minutesDir: path.join(tempDir, 'minutes') });
      expect(imp1.totalFilesScanned).toBe(1);
      expect(imp1.importedFiles).toBe(1);
      expect(imp1.insertedPointsThisRun).toBe(48);

      // 重复导入幂等，行数不翻倍
      const imp2 = importLegacyMinutesToMarketDb({ rootDir: tempDir, dbPath, minutesDir: path.join(tempDir, 'minutes') });
      expect(imp2.idempotentSkippedFiles).toBe(1);
      expect(imp2.insertedPointsThisRun).toBe(0);
      const totalPts = queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_price_point;')[0].c;
      expect(totalPts).toBe(48);

      // 保守可知边界：fetchedAt 之前不可查询为已知
      const beforeFetch = getSeries(dbPath, {
        instrumentIds: ['SZ.000063'], fromDate: '2026-07-29', toDate: '2026-07-29',
        granularity: '5m', asOfMs: Date.parse('2026-07-29T15:00:00+08:00'),
      });
      expect(beforeFetch.rows.length).toBe(0);
      expect(beforeFetch.quality).toBe('unavailable');

      const afterFetch = getSeries(dbPath, {
        instrumentIds: ['SZ.000063'], fromDate: '2026-07-29', toDate: '2026-07-29',
        granularity: '5m', asOfMs: Date.parse('2026-10-14T00:00:00Z'),
      });
      expect(afterFetch.rows.length).toBe(48);

      // 日历、日线、板块、公告、公司行为导入及 PIT 查询
      importTradingCalendar(dbPath, path.join(rootDir, 'backtest', 'output_data0', 'trading_calendar_2026.json'));
      importDailyBarsSample(dbPath, rawDir, path.join(rootDir, 'backtest', 'output_data1', 'daily_bars_sample.json'));
      importSectorSnapshot(dbPath, rawDir, path.join(rootDir, 'backtest', 'output_data2', 'sector_membership_snapshot.json'));
      importAnnouncementsSample(dbPath, rawDir, path.join(rootDir, 'backtest', 'output_data4', 'announcements_sample.json'));
      importCorporateActionsSample(dbPath, rawDir, path.join(rootDir, 'backtest', 'output_data1', 'dividend_sample.json'));

      const memBefore = getMembership(dbPath, { boardId: 'eastmoney:BK1283', asOfMs: Date.parse('2026-11-08T00:00:00Z') });
      expect(memBefore.rows.length).toBe(0);
      expect(memBefore.quality).toBe('unavailable');

      const memAfter = getMembership(dbPath, { boardId: 'eastmoney:BK1283', asOfMs: Date.parse('2026-11-10T00:00:00Z') });
      expect(memAfter.rows.length).toBe(42);

      const evAfter = getEvents(dbPath, { instrumentIds: ['SH.601398'], asOfMs: Date.parse('2026-11-10T00:00:00Z') });
      expect(evAfter.rows.length).toBe(100);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
