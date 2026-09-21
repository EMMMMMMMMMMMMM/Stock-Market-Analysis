/**
 * 历史 PIT 板块归属文件校验器（官方授权或人工交叉审计代理口径）。
 *
 * 默认检查 backtest/data_sector_pit/membership_history.json。当前没有就绪文件时，
 * 脚本只提示缺失并保持通过；一旦文件存在，任何格式、准入声明或覆盖问题都会失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HISTORY_FILE_NAME, summarizeEventCoverage, summarizeHistoryPayload } from './sector_pit_membership.mjs';

const DEFAULT_FILE = path.resolve('backtest/data_sector_pit', HISTORY_FILE_NAME);
const STOCK_DIR = path.resolve('backtest/data15tr');
const CASES_FILE = path.resolve('backtest/output_sector_confirm/sector_confirm_cases.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function mainPoolCodes(stockDir = STOCK_DIR) {
  return fs.readdirSync(stockDir)
    .map((file) => file.match(/^d_(\d{6})_/)?.[1])
    .filter(Boolean)
    .sort();
}

function loadRequiredEvents(file = CASES_FILE) {
  if (!fs.existsSync(file)) return [];
  const payload = readJson(file);
  return (payload.cases ?? []).map((row) => ({ code: row.code, sigDate: row.sigDate }));
}

export function validateHistoryFile(file = DEFAULT_FILE, requiredCodes = mainPoolCodes(), requiredEvents = []) {
  if (!fs.existsSync(file)) {
    return {
      file,
      exists: false,
      ok: true,
      scanReady: false,
      message: '未发现授权历史 PIT 归属文件；阶段 1 收益扫描继续关闭',
    };
  }
  const summary = summarizeHistoryPayload(readJson(file), requiredCodes);
  const eventCoverage = summarizeEventCoverage(summary.validation.rows, requiredEvents);
  const errors = [
    ...summary.validation.errors,
    ...summary.missingRequiredCodes.map((code) => `缺少主池代码 ${code}`),
    ...eventCoverage.missingEvents.map((event) => `缺少事件日归属 ${event.code} ${event.sigDate}`),
  ];
  return {
    file,
    exists: true,
    ok: errors.length === 0,
    scanReady: errors.length === 0,
    rowCount: summary.rowCount,
    stockCount: summary.stockCount,
    firstStartDate: summary.firstStartDate,
    lastEndDate: summary.lastEndDate,
    eventCoverage,
    errors,
  };
}

function main() {
  const file = path.resolve(process.argv[2] ?? DEFAULT_FILE);
  const result = validateHistoryFile(file, mainPoolCodes(), loadRequiredEvents());
  console.log(`历史 PIT 文件：${path.relative(process.cwd(), result.file)}`);
  if (!result.exists) {
    console.log(result.message);
    return;
  }
  console.log(`行数：${result.rowCount}；股票数：${result.stockCount}；覆盖：${result.firstStartDate} ~ ${result.lastEndDate}`);
  if (result.eventCoverage.requiredEventCount > 0) {
    console.log(`事件日覆盖：${result.eventCoverage.coveredEventCount}/${result.eventCoverage.requiredEventCount}`);
  }
  console.log(`扫描准入：${result.scanReady ? '允许' : '禁止'}`);
  if (!result.ok) {
    for (const error of result.errors.slice(0, 80)) console.error(`- ${error}`);
    if (result.errors.length > 80) console.error(`- 其余 ${result.errors.length - 80} 条略`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
