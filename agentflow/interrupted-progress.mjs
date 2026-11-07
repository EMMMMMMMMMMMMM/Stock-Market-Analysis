import fs from 'node:fs/promises';
import path from 'node:path';
import { sameExecution, executionIdentity } from './execution-identity.mjs';

/** 旧版重连异常未保存原闸门时，以同轮磁盘证据恢复，绝不把旧FAIL当本轮裁定。 */
export async function restoreInterruptedProgress(flow, state) {
  if (state.protocolVersion !== '1.4.0' || state.executor || state.reviewRequest
    || state.interruptedAction !== 'execute' || state.lastExecution?.status !== 'ERROR'
    || !state.lastExecutor?.cleanupConfirmedAt || !state.networkRetry?.nextRetryAt
    || !sameExecution(state, state.lastExecutor.identity)
    || !sameExecution(state, state.networkRetry.identity)) return false;
  const error = String(state.lastExecution.error || '');
  if (!/EOF|connection (?:reset|refused|closed)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|\b50[234]\b/i.test(error)) return false;
  const runDir = path.join(flow.runtimeDir, 'runs', state.runId);
  const relative = state.lastRoundDir && path.relative(runDir, state.lastRoundDir);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  if (await fs.access(path.join(state.lastRoundDir, 'antigravity.result.json')).then(() => true, () => false)) return false;
  const file = path.join(state.lastRoundDir, 'network-attempt.result.json');
  const disk = await fs.readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  if (!disk || JSON.stringify(disk) !== JSON.stringify(state.lastExecution)) return false;
  state.phase = 'BLOCKED';
  state.gateReason = 'ANTIGRAVITY_NOT_SUCCESS';
  state.activity = '已核对同轮网络中断与退出证据，等待沿原轮次恢复';
  state.networkProgressRecovery = { identity: executionIdentity(state), file };
  state.recoveryBaseline ||= {
    statusFile: path.join(state.lastRoundDir, 'before.status.txt'),
    patchFile: path.join(state.lastRoundDir, 'before.patch'),
  };
  return true;
}
