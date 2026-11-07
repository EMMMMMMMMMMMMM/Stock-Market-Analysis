import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { updateExecution } from './execution-identity.mjs';
import { currentRoundBudget } from './round-budget.mjs';

const fields = { totalTokens: 'total_tokens', inputTokens: 'input_tokens', outputTokens: 'output_tokens',
  thinkingTokens: 'thinking_tokens', cacheReadTokens: 'cache_read_tokens' };

/** 仅凭逐步用量与会话累计报告相互印证，修正已证实的同会话累计报告重复加账；保留审计且不改执行次数。 */
export async function reconcilePriorNetworkUsage(flow, runId, identity, logDir) {
  const initial = await flow.getState(runId);
  const previous = initial.lastExecution;
  if (!previous?.conversation_id || !['ERROR', 'SUCCESS'].includes(previous.status)
    || initial.networkRetry?.identity?.taskId !== identity.taskId || initial.networkRetry?.identity?.round !== identity.round) return;
  if (previous.status === 'SUCCESS' && !initial.lastExecutor?.cleanupConfirmedAt) return;
  const taskRoot = path.dirname(logDir);
  const reports = [];
  let incomplete = false;
  async function scan(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const resultFile = path.join(directory, 'network-attempt.result.json');
    const eventsFile = path.join(directory, 'antigravity.events.jsonl');
    let reportHash;
    const report = await fs.readFile(resultFile, 'utf8').then(text => {
      reportHash = crypto.createHash('sha256').update(text).digest('hex'); return JSON.parse(text);
    }).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const events = await fs.readFile(eventsFile, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const steps = new Map();
    for (const line of events.split('\n')) {
      let step;
      try { step = JSON.parse(line).step_update; } catch { continue; }
      if (step?.usage && Number.isInteger(step.step_index)) steps.set(step.step_index, step.usage);
    }
    if (!report && steps.size) incomplete = true;
    if (report?.conversation_id === previous.conversation_id && report.last_step_index <= previous.last_step_index) {
      reports.push({ file: resultFile, report, steps, reportHash,
        eventsFile, eventsHash: crypto.createHash('sha256').update(events).digest('hex') });
    }
    for (const entry of entries) if (entry.isDirectory() && /^network-retry-\d+$/.test(entry.name)) await scan(path.join(directory, entry.name));
  }
  for (const entry of await fs.readdir(taskRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && (/^round-(\d+)(?:-attempt-\d+)?$/.test(entry.name) && Number(entry.name.match(/^round-(\d+)/)[1]) <= identity.round)) {
      await scan(path.join(taskRoot, entry.name));
    }
  }
  reports.sort((a, b) => a.report.last_step_index - b.report.last_step_index);
  if (reports.length < 2 || JSON.stringify(reports.at(-1).report.usage) !== JSON.stringify(previous.usage)) return;
  const corrections = {};
  for (const [name, raw] of Object.entries(fields)) {
    const values = reports.map(({ report }) => report.usage?.[raw]);
    if (values.every((v) => v === undefined)) continue;
    if (!values.every((v) => Number.isFinite(v) && v >= 0)) return;
    for (let i = 1; i < reports.length; i++) {
      const steps = [...reports[i].steps].filter(([index]) => index > reports[i - 1].report.last_step_index);
      const stepTotal = steps.reduce((sum, [, usage]) => sum + (usage[raw] || 0), 0);
      if (values[i] < values[i - 1] || stepTotal !== values[i] - values[i - 1]) return;
    }
    corrections[name] = values.slice(0, -1).reduce((sum, value) => sum + value, 0);
  }
  // 累计报告集合增长时，只核销尚未核销的重叠部分，旧审计不改写。
  const paths = new Set(reports.map(item => item.file));
  for (const audit of initial.networkUsageCorrections || []) {
    if (!audit.proof?.length || !audit.proof.every(item => paths.has(item.file))) continue;
    for (const name of Object.keys(corrections)) corrections[name] -= audit.removedDuplicates?.[name] || 0;
  }
  if (Object.values(corrections).some(value => value < 0) || !Object.values(corrections).some(value => value > 0)) return;
  const proof = reports.map(({ file, report, reportHash, eventsHash }) => ({ file, reportHash, eventsHash, usage: report.usage, lastStepIndex: report.last_step_index }));
  const key = crypto.createHash('sha256').update(JSON.stringify(proof)).digest('hex');
  await updateExecution(flow, runId, identity, async (state) => {
    for (const item of reports) {
      if (crypto.createHash('sha256').update(await fs.readFile(item.file)).digest('hex') !== item.reportHash
        || crypto.createHash('sha256').update(await fs.readFile(item.eventsFile)).digest('hex') !== item.eventsHash) throw new Error('原始用量证据已变化，拒绝核销');
    }
    if (state.executor || JSON.stringify(state.lastExecution) !== JSON.stringify(previous)) throw new Error('用量核查期间执行状态已变化。');
    if (state.networkUsageCorrections?.some((item) => item.key === key)) return state;
    for (const [name, amount] of Object.entries(corrections)) {
      if (!Number.isFinite(state.tokenUsage?.[name]) || state.tokenUsage[name] < amount) throw new Error('用量核查无法对照原始总账，保留原账。');
    }
    const taskUsage = state.taskTokenUsage?.[identity.taskId];
    const roundUsage = currentRoundBudget(state)?.usage;
    if (roundUsage && (roundUsage.totalTokens || 0) < (corrections.totalTokens || 0)) throw new Error('本轮用量无法核对重复修正，保留原账。');
    if (roundUsage) for (const [name, amount] of Object.entries(corrections)) {
      if (Number.isFinite(roundUsage[name])) roundUsage[name] -= amount;
    }
    if (taskUsage && (taskUsage.totalTokens || 0) < (corrections.totalTokens || 0)) throw new Error('节点用量无法核对重复修正，保留原账。');
    if (taskUsage) for (const [name, amount] of Object.entries(corrections)) {
      if (Number.isFinite(taskUsage[name])) taskUsage[name] -= amount;
    }
    const before = structuredClone(state.tokenUsage);
    for (const [name, amount] of Object.entries(corrections)) state.tokenUsage[name] -= amount;
    if (incomplete) state.budget.unknownUsage = true;
    state.networkUsageCorrections ||= [];
    state.networkUsageCorrections.push({ key, at: new Date().toISOString(), before, after: structuredClone(state.tokenUsage),
      removedDuplicates: corrections, proof, incomplete });
    state.timeline.push({ at: new Date().toISOString(), type: 'network_usage_reconciled', message: '逐步用量印证旧会话累计报告重复加账，已保留原账与修正审计；执行次数不变' });
    return state;
  });
}
