import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { withStateLock } from './state-lock.mjs';
import { assertRepositoryAvailable } from './repository-lease.mjs';
import { findLocalValidation } from './plan-cache-validation.mjs';
import { findReferences } from './plan-cache-references.mjs';

const runIdPattern = /^run_[a-z0-9]+_[a-f0-9]{8}$/;
const preparedPattern = /^(plan_[a-f0-9]{16})\.json$/;
const snapshotPattern = /^(?:before|after|(?:context|submit|commit|recheck|records|records-commit|external-review)-[a-f0-9-]+)\.(?:patch|status\.txt)$/;
const handoffSnapshotPattern = /^(?:handoff|claim)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:patch|status\.txt)$/;
const handoffIdPattern = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g;
const handoffPacketPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/;
const logPattern = /^antigravity\.(?:prompt\.txt|events\.jsonl|stderr\.log)$/;
const hash = data => createHash('sha256').update(data).digest('hex');
const relativePath = (root, file) => path.relative(root, file).split(path.sep).join('/');
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const compare = (a, b) => a.localeCompare(b, 'en');

function planLocation(root, file) {
  const relative = relativePath(root, path.resolve(root, file));
  const match = /^docs\/(待实现的计划|已实现的计划)\/(.+\.md)$/.exec(relative);
  if (!match) throw new Error('请指定项目待实现或已归档目录下的单一方案文件。');
  return { relative, key: match[2], archived: match[1] === '已实现的计划' };
}

async function directoryEntries(dir) {
  return fs.readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

async function* filesUnder(dir) {
  for (const entry of await directoryEntries(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* filesUnder(full);
    else if (entry.isFile()) yield full;
  }
}

async function assertPlainPath(file) {
  if (await fs.realpath(file) !== file) throw new Error(`拒绝经链接访问 ${file}`);
}

function isFullyAccepted(state) {
  if (state.phase !== 'COMPLETED' || !state.tasks?.length ||
      state.completedTasks !== state.tasks.length ||
      (state.policy?.finalReview && !state.finalReviewPassed)) return false;
  if (state.mode === 'conversation') {
    return state.tasks.every(task => state.nodeReceipts?.some(receipt => receipt.taskId === task.id && receipt.valid));
  }
  return state.lastReview?.verdict === 'PASS';
}

async function readRuns(runtime) {
  const runs = [];
  for (const entry of await directoryEntries(path.join(runtime, 'runs'))) {
    if (!entry.isDirectory() || !runIdPattern.test(entry.name)) continue;
    const file = path.join(runtime, 'runs', entry.name, 'state.json');
    await assertPlainPath(file);
    const state = await readJson(file);
    if (state.runId !== entry.name) throw new Error(`运行状态与目录不一致：${entry.name}`);
    runs.push({ state, file });
  }
  return runs.sort((a, b) => compare(a.file, b.file));
}

function planRuns(root, plan, runs) {
  return runs.filter(({ state }) => {
    if (typeof state.planPath !== 'string') return false;
    try { return planLocation(root, state.planPath).key === plan.key; } catch { return false; }
  });
}

async function findClosedClaims(runtime, allRuns, runs) {
  const runIds = new Set(runs.map(({ state }) => state.runId));
  const ownersByIdentifier = new Map();
  const record = (id, runId) => {
    if (typeof id !== 'string' || !id) return;
    if (!ownersByIdentifier.has(id)) ownersByIdentifier.set(id, new Set());
    ownersByIdentifier.get(id).add(runId);
  };
  const credentialKeys = ['claimToken', 'claimRequestId', 'receiverToken', 'controllerToken'];
  for (const { state, file } of allRuns) {
    record(state.handoff?.handoffId, state.runId);
    for (const key of credentialKeys) {
      record(state[key], state.runId);
      record(state.handoff?.[key], state.runId);
    }
    for (const entry of await directoryEntries(path.join(path.dirname(file), 'handoffs'))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const packet = await readJson(path.join(path.dirname(file), 'handoffs', entry.name)).catch(error => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (packet?.runId !== state.runId || entry.name !== `${packet.handoffId}.json`) continue;
      record(packet.handoffId, state.runId);
      record(packet.claimToken, state.runId);
    }
  }

  const claims = [];
  const dir = path.join(runtime, 'claims');
  for (const entry of await directoryEntries(dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = path.join(dir, entry.name);
    const data = await readJson(file).catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (!data || typeof data !== 'object') continue;
    const owners = new Set();
    const addOwners = id => {
      for (const owner of ownersByIdentifier.get(id) || []) owners.add(owner);
    };
    for (const match of entry.name.matchAll(handoffIdPattern)) addOwners(match[0]);
    for (const part of [data, data.arguments, data.snapshot]) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.runId === 'string') owners.add(part.runId);
      addOwners(part.handoffId);
      for (const key of credentialKeys) addOwners(part[key]);
    }
    if (owners.size === 1 && runIds.has(owners.values().next().value)) claims.push(file);
  }
  return claims;
}

async function findCandidates(runtime, runs, root, plan) {
  const files = new Set();
  for (const run of runs) {
    const runDir = path.dirname(run.file);
    for await (const file of filesUnder(runDir)) {
      const name = path.basename(file);
      if (snapshotPattern.test(name) || logPattern.test(name)) files.add(file);
      if (path.dirname(file) !== path.join(runDir, 'handoffs')) continue;
      if (handoffSnapshotPattern.test(name)) files.add(file);
      if (handoffPacketPattern.test(name)) {
        const packet = await readJson(file).catch(error => {
          if (error instanceof SyntaxError) return null;
          throw error;
        });
        if (packet?.runId === run.state.runId && name === `${packet.handoffId}.json`) files.add(file);
      }
    }
  }
  const preparedDir = path.join(runtime, 'prepared');
  for (const entry of await directoryEntries(preparedDir)) {
    const match = preparedPattern.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const file = path.join(preparedDir, entry.name);
    const prepared = await readJson(file);
    if (typeof prepared.planPath !== 'string') continue;
    let location;
    try { location = planLocation(root, prepared.planPath); } catch { continue; }
    if (location.key !== plan.key) continue;
    files.add(file);
    for (const suffix of ['.workflow.json', '.workflow.json.schema.json']) {
      const sibling = path.join(preparedDir, match[1] + suffix);
      const stat = await fs.lstat(sibling).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (stat?.isFile()) files.add(sibling);
    }
  }
  return files;
}

async function fileIdentity(root, file) {
  await assertPlainPath(file);
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile()) throw new Error(`清理候选已不再是常规文件：${relativePath(root, file)}`);
  const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
  return { path: relativePath(root, file), bytes: Number(stat.size), identity };
}

async function verifyReviewFiles(root, runtime, state) {
  if (state.mode !== 'conversation') return;
  const runDir = path.join(runtime, 'runs', state.runId);
  const files = state.tasks.map(task => state.nodeReceipts.find(item => item.taskId === task.id && item.valid).reviewFile);
  if (state.policy?.finalReview) files.push(state.finalReviewFile);
  for (const file of files) {
    if (typeof file !== 'string') throw new Error('缺少正式验收回执，保留全部缓存。');
    const full = path.resolve(root, file);
    if (!full.startsWith(runDir + path.sep)) throw new Error('验收回执超出当前运行目录。');
    await assertPlainPath(full);
    if ((await readJson(full)).verdict !== 'PASS') throw new Error('验收回执未通过，保留全部缓存。');
  }
}

async function buildPreview(root, runtime, plan, basis, includeLocalArtifacts) {
  if (!['archived', 'confirmed'].includes(basis)) throw new Error('收尾依据须为 archived 或 confirmed。');
  if (basis === 'archived' && !plan.archived) throw new Error('归档依据要求使用已实现目录内的方案文件。');
  const planFile = path.join(root, plan.relative);
  await assertPlainPath(planFile);
  const planStat = await fs.lstat(planFile);
  if (!planStat.isFile()) throw new Error('计划须为常规文件。');
  const alternate = path.join(root, 'docs', plan.archived ? '待实现的计划' : '已实现的计划', plan.key);
  const duplicate = await fs.lstat(alternate).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (duplicate) throw new Error('待实现与已归档路径同时存在，无法唯一确认计划归属。');
  const allRuns = await readRuns(runtime);
  const runs = planRuns(root, plan, allRuns);
  if (runs.some(({ state }) => state.executor || !['STOPPED', 'COMPLETED'].includes(state.phase))) {
    throw new Error('本计划仍有未结束的运行，保留全部缓存。');
  }
  const latest = runs.map(({ state }) => state).sort((a, b) =>
    compare(a.createdAt || '', b.createdAt || '') || compare(a.runId, b.runId)).at(-1);
  if (!latest || !isFullyAccepted(latest)) {
    throw new Error('此计划最新运行缺少完整通过证据，保留全部缓存。');
  }
  await verifyReviewFiles(root, runtime, latest);
  const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--', '.agentflow'], { cwd: root, encoding: 'utf8' }).split('\0'));
  const candidates = await findCandidates(runtime, runs, root, plan);
  for (const file of await findClosedClaims(runtime, allRuns, runs)) candidates.add(file);
  for (const file of await findLocalValidation(runtime, allRuns, runs, filesUnder, includeLocalArtifacts)) candidates.add(file);
  const referenced = await findReferences(root, runtime, candidates, tracked, filesUnder, relativePath);
  const keep = { tracked: 0, referenced: 0 };
  const entries = [];
  for (const file of [...candidates].sort(compare)) {
    if (tracked.has(relativePath(root, file))) { keep.tracked++; continue; }
    if (referenced.has(file)) { keep.referenced++; continue; }
    entries.push(await fileIdentity(root, file));
  }
  const record = {
    plan: plan.relative, basis, planHash: hash(await fs.readFile(planFile)),
    runs: runs.map(({ state }) => ({ runId: state.runId, phase: state.phase, updatedAt: state.updatedAt })),
    ...(includeLocalArtifacts ? { includeLocalArtifacts: true } : {}),
    entries, keep,
  };
  return { ...record, digest: hash(JSON.stringify(record)), bytes: entries.reduce((total, item) => total + item.bytes, 0) };
}

async function lockRuns(runs, operation, index = 0) {
  if (index === runs.length) return operation();
  return withStateLock(runs[index].file, () => lockRuns(runs, operation, index + 1));
}

export async function cleanupPlanCache({ projectRoot, plan: filename, basis, confirm, authorization, includeLocalArtifacts = false }) {
  const root = await fs.realpath(projectRoot);
  const plan = planLocation(root, filename);
  const runtime = path.join(root, '.agentflow');
  await assertPlainPath(runtime);
  for (const dir of ['runs', 'prepared', 'validation', 'claims']) {
    const full = path.join(runtime, dir);
    try { await assertPlainPath(full); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (confirm === undefined) return { ...await buildPreview(root, runtime, plan, basis, includeLocalArtifacts), mode: 'preview' };
  if (!/^[a-f0-9]{64}$/.test(confirm) || !authorization?.trim()) {
    throw new Error('清理须提供预览摘要和用户确认记录。');
  }
  return withStateLock(path.join(runtime, 'latest-run.txt'), async () => {
    await assertRepositoryAvailable(root);
    const runs = planRuns(root, plan, await readRuns(runtime));
    return lockRuns(runs, async () => {
      const result = await buildPreview(root, runtime, plan, basis, includeLocalArtifacts);
      if (result.digest !== confirm) throw new Error('计划、运行或清理清单已变化，请重新预览。');
      if (!result.entries.length) return { ...result, mode: 'applied', removed: 0 };
      const receiptDir = path.join(runtime, 'cache-cleanup');
      await fs.mkdir(receiptDir, { recursive: true });
      await assertPlainPath(receiptDir);
      const receipt = path.join(receiptDir, `${confirm}-${randomUUID()}.jsonl`);
      const log = (event, fields = {}) => fs.appendFile(receipt, JSON.stringify({ event, at: new Date().toISOString(), ...fields }) + '\n');
      await fs.writeFile(receipt, JSON.stringify({ event: 'start', at: new Date().toISOString(), authorization, ...result }) + '\n', { flag: 'wx', mode: 0o600 });
      let removed = 0;
      try {
        for (const entry of result.entries) {
          const file = path.join(root, entry.path);
          const current = await fileIdentity(root, file);
          if (JSON.stringify(current.identity) !== JSON.stringify(entry.identity)) {
            throw new Error(`清理候选已变化：${entry.path}`);
          }
          await fs.unlink(file);
          removed++;
          await log('removed', { path: entry.path, bytes: entry.bytes });
        }
      } catch (error) {
        await log('interrupted', { removed, error: error.message });
        throw error;
      }
      await log('complete', { removed });
      return { ...result, mode: 'applied', removed, receipt: relativePath(root, receipt) };
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: { plan: { type: 'string' }, basis: { type: 'string' },
        confirm: { type: 'string' }, authorization: { type: 'string' }, 'include-local-artifacts': { type: 'boolean' } },
    });
    if (!values.plan) throw new Error('请使用 --plan 指定计划，并用 --basis 指定收尾依据。');
    console.log(JSON.stringify(await cleanupPlanCache({ projectRoot: process.cwd(), ...values, includeLocalArtifacts: values['include-local-artifacts'] }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
