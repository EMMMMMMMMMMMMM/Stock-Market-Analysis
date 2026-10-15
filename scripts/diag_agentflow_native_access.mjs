import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { launchScope, markerPrefix, requestScopeStop, confirmScopeEmpty, nativeRequest } from '../agentflow/native-scope.mjs';
import { writeMarker } from '../agentflow/atomic-marker.mjs';
import { ensureMacHelper } from '../agentflow/mac-helper.mjs';

// 仅运行实际原生入口的权限预检，绝不创建模型启动许可或改写业务运行状态。
const cwd = await fs.realpath(process.cwd());
const helper = await ensureMacHelper(cwd);
const executionId = crypto.randomUUID();
const markerDir = await fs.mkdtemp(path.join('/private/tmp', 'agentflow-access-'));
await fs.chmod(markerDir, 0o700);
const record = { executionId, markerDir };
const prefix = markerPrefix(record);
let confirmed = false;
let heartbeatPromise = Promise.resolve();
const heartbeat = () => {
  heartbeatPromise = heartbeatPromise.then(async () => {
    const clock = await nativeRequest({ action: 'clock' });
    await writeMarker(`${prefix}.heartbeat`, { executionId, at: Date.now(), awakeMs: clock.awakeMs, boot: clock.boot });
  });
  return heartbeatPromise;
};
await heartbeat();
const timer = setInterval(() => { void heartbeat(); }, 200);
try {
  const plan = 'docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md';
  const ready = await launchScope(record, { command: '/usr/bin/true', args: [], cwd,
    access: { readFiles: ['AGENTS.md', 'PROJECT_MEMORY.md', plan, ...process.argv.slice(2)].map(file => path.resolve(cwd, file)),
      writeDirs: [cwd, path.join(cwd, '.agentflow', 'runs', 'run_munu6k4b_b7b97b73', 'T001', 'round-05')] } }, () => {});
  Object.assign(record, { scope: ready.scope, guardian: ready.identity });
  const access = await ready.waitAccess();
  await requestScopeStop(record);
  for (let i = 0; i < 120; i++) {
    if (await confirmScopeEmpty(record)) { confirmed = true; break; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  console.log(JSON.stringify({ projectRoot: cwd, helperApp: helper.app, authorizationSaved: !!helper.authorization,
    access, cleanupConfirmed: confirmed, modelPermits: 0 }, null, 2));
  if (!access?.ok || !confirmed) process.exitCode = 1;
} finally {
  clearInterval(timer);
  await heartbeatPromise;
  if (confirmed) await fs.rm(markerDir, { recursive: true, force: true });
  else console.error(`清理证据尚未确认，保留本次私有运行目录：${markerDir}`);
}
