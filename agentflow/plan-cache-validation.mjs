import fs from 'node:fs/promises';
import path from 'node:path';

const runIdPattern = /\brun_[a-z0-9]+_[a-f0-9]{8}\b/g;
const generatedExtensions = new Set(['.json', '.jsonl', '.log', '.txt', '.patch', '.png']);

function isLocalOutput(data) {
  return data && (
    (Array.isArray(data.testResults) && Number.isInteger(data.numTotalTests) && typeof data.success === 'boolean') ||
    (Array.isArray(data.content) && (Object.hasOwn(data, 'structuredContent') || data.isError === true)) ||
    (typeof data.name === 'string' && data.name.startsWith('agentflow_') && data.arguments && typeof data.arguments === 'object')
  );
}

function isFormalRecord(data, file) {
  return data && (data.finalReviewPassed === true || Object.hasOwn(data, 'integrityCheck') ||
    (['PASS', 'FAIL', 'BLOCKED'].includes(data.verdict) && !path.basename(file).includes('-draft')));
}

export async function findLocalValidation(runtime, allRuns, planRuns, filesUnder, includeLocalArtifacts) {
  const eligible = new Set(planRuns.map(({ state }) => state.runId));
  const workspaceIdle = allRuns.every(({ state }) => !state.executor && ['STOPPED', 'COMPLETED'].includes(state.phase));
  const foreignRuns = new Set(allRuns.filter(({ state }) => !eligible.has(state.runId)).map(({ state }) => state.runId));
  const otherPlans = allRuns.filter(({ state }) => !eligible.has(state.runId) && typeof state.planPath === 'string')
    .map(({ state }) => path.basename(state.planPath));
  const candidates = [];
  const validation = path.join(runtime, 'validation');
  const foreignDirectories = new Set();
  const includeGenerated = includeLocalArtifacts && workspaceIdle;
  for await (const file of filesUnder(validation)) {
    const extension = path.extname(file);
    if (!generatedExtensions.has(extension) && (!includeGenerated || !['.md', '.mjs', '.ts'].includes(extension))) continue;
    const raw = extension === '.png' ? '' : await fs.readFile(file, 'utf8');
    const identity = `${path.relative(validation, file)}\n${raw}`;
    const ids = new Set([...identity.matchAll(runIdPattern)].map(match => match[0]));
    const foreign = [...ids].some(id => foreignRuns.has(id)) || otherPlans.some(plan => identity.includes(plan));
    if (foreign) {
      const directory = path.dirname(file);
      if (directory !== validation) foreignDirectories.add(directory);
      continue;
    }
    if (!generatedExtensions.has(extension) || [...ids].some(id => !eligible.has(id))) continue;
    let data = null;
    if (extension === '.json') {
      try { data = JSON.parse(raw); } catch { continue; }
    }
    if (isFormalRecord(data, file)) continue;
    if (includeGenerated || (ids.size && isLocalOutput(data))) candidates.push(file);
  }
  return candidates.filter(file => ![...foreignDirectories].some(directory => file.startsWith(directory + path.sep)));
}
