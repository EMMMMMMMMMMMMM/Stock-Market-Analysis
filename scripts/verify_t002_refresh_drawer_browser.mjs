/**
 * T002 刷新结束与诊断版本控制 受控端到端浏览器自动化验证脚本（主入口）
 * 依据 T002 AC001～AC004 及整改计划 I001～I006：
 * 采用模块化拆分架构（≤400行目标，≤600行红线），主入口仅负责调度编排、报告聚合与资源生命周期。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { startRefreshServer } from './browser/refresh-server.mjs';
import {
  verifyUnchangedFingerprint,
  verifyUpdatedFingerprint,
  verifyLaggingResponse,
  verifyEmptyDailyBars,
} from './browser/refresh-scenarios-basic.mjs';
import {
  verifyNetworkError,
  verifyConcurrentClicks,
  verifySwitchStock,
  verifyDrawerClose,
  verifyAuditGuards,
} from './browser/refresh-scenarios-advanced.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const evidenceDir = process.env.T002_EVIDENCE_DIR || path.join(root, '.agentflow/validation/t002-refresh');
const report = {
  scope: 'T002 刷新结束与诊断版本控制受控浏览器验收',
  status: 'PENDING',
  scenarios: [],
};

// 预期500网络响应精确审计过滤规则（供探针与全量审计断言复用）
export function auditErrorFilterProbe(audit, injectedUrls) {
  const unexpectedErrors = audit.errors.filter(
    (e) => !(e.kind === 'console' && injectedUrls.some((u) => (e.text.includes(u) || (e.locationUrl && e.locationUrl.includes(u))) && (e.text.includes('500') || e.text.includes('Failed to load resource'))))
  );
  return unexpectedErrors;
}

await fs.mkdir(evidenceDir, { recursive: true });
let browser;
let server;

try {
  const started = await startRefreshServer(root);
  server = started.server;
  report.origin = started.origin;

  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
    defaultViewport: { width: 1440, height: 1000 },
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });

  console.log('--- 开始 T002 受控端到端浏览器自动化验收 ---');

  await verifyUnchangedFingerprint(browser, started.origin, report);
  console.log('✓ 场景 1：相同收盘指纹刷新结束加载通过（沿用已存snapshotId，新contextId，不重复落盘）');

  await verifyUpdatedFingerprint(browser, started.origin, report);
  console.log('✓ 场景 2：变化收盘指纹刷新采用新数据通过（新快照落盘，载荷价格188.88校验通过）');

  await verifyLaggingResponse(browser, started.origin, report);
  console.log('✓ 场景 3：滞后日K响应核验丢弃且按钮结束加载通过（日K与收盘不倒退）');

  await verifyEmptyDailyBars(browser, started.origin, report);
  console.log('✓ 场景 4：空日K响应拒绝与重试恢复通过（三态错误呈现，重试正常）');

  await verifyNetworkError(browser, started.origin, report);
  console.log('✓ 场景 5：刷新接口抛错与错误捕获通过（异常捕获，恢复后重试正常）');

  await verifyConcurrentClicks(browser, started.origin, report);
  console.log('✓ 场景 6：连续多次并发点击在途门控通过（最后请求获胜，按钮可再次操作）');

  await verifySwitchStock(browser, started.origin, report);
  console.log('✓ 场景 7：刷新在途期间换股隔离通过（旧失败不覆盖新标的诊断）');

  await verifyDrawerClose(browser, started.origin, report);
  console.log('✓ 场景 8：刷新在途期间关闭抽屉生命周期安全通过（Hook忙碌状态立即解除，重开正常）');

  await verifyAuditGuards(browser, started.origin, report);
  console.log('✓ 场景 9：全量审计反证通过（错误与未知请求零容忍）');

  report.status = 'PASS';
  console.log(`\n🎉 T002 全部 9 大浏览器受控验收场景全部通过！证据写入 ${evidenceDir}`);
} catch (error) {
  report.status = 'FAIL';
  report.error = error.message;
  console.error('\n❌ T002 浏览器验证失败：', error);
  process.exitCode = 1;
} finally {
  await fs.writeFile(path.join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2));
  if (browser) await browser.close();
  if (server) await server.close();
  process.exit(process.exitCode || 0);
}
