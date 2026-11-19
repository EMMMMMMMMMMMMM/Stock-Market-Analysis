/**
 * 量化行情数据底座 P0-01 实际路径、量化库与 WAL 只读盘点脚本（兼容入口）
 * 核心逻辑由 verify_data_foundation_p0.mjs 统一承载，严格只读且排他保护
 */

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  probePortListening,
  computeSha256,
  collectThreePaths,
  inspectQuantDbSnapshot,
  inventoryMinutes,
  verifyProtectedHashes,
  runFoundationP0Inventory,
  compareInventoryReports,
} from './verify_data_foundation_p0.mjs';

export {
  probePortListening,
  computeSha256,
  collectThreePaths,
  inspectQuantDbSnapshot,
  inventoryMinutes,
  verifyProtectedHashes,
  runFoundationP0Inventory,
  compareInventoryReports,
};

// 保持 CLI 直跑入口向后兼容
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
