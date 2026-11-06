import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupPlanCache } from '../plan-cache-cleanup.mjs';

const roots = [];
const original = 'docs/待实现的计划/设计方案_甲.md';
const archived = 'docs/已实现的计划/设计方案_甲.md';
const other = 'docs/待实现的计划/设计方案_乙.md';
const oldRun = 'run_1_00000001';
const currentRun = 'run_2_00000002';
const otherRun = 'run_3_00000003';
const round = run => `.agentflow/runs/${run}/T001/round-01`;
const cache = `${round(currentRun)}/context-a123.patch`;
const oldCache = `${round(oldRun)}/antigravity.stderr.log`;
const otherCache = `${round(otherRun)}/context-b234.patch`;
const keepPatch = `${round(currentRun)}/context-c345.patch`;
const tracked = `${round(currentRun)}/commit-d456.patch`;
const accepted = `${round(currentRun)}/dialogue-review-pass.json`;
const finalReview = `.agentflow/runs/${currentRun}/batch-review/dialogue-review-final.json`;
const compiled = '.agentflow/prepared/plan_1234567890abcdef.json';
const compiledWorkflow = '.agentflow/prepared/plan_1234567890abcdef.workflow.json';
const otherCompiled = '.agentflow/prepared/plan_fedcba0987654321.json';
const shared = '.agentflow/validation/真实验收.json';

async function put(root, file, contents) {
  const full = path.join(root, file);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, typeof contents === 'string' ? contents : JSON.stringify(contents));
}
async function get(root, file) {
  return fs.readFile(path.join(root, file), 'utf8');
}
const statePath = id => `.agentflow/runs/${id}/state.json`;

function state(runId, planPath, phase, extra = {}) {
  return {
    runId, planPath, phase, mode: 'conversation', updatedAt: '2026-11-06',
    tasks: [{ id: 'T001' }], completedTasks: 0, ...extra,
  };
}

function passed(extra = {}) {
  return state(currentRun, original, 'COMPLETED', {
    completedTasks: 1, finalReviewPassed: true, finalReviewFile: finalReview,
    policy: { finalReview: true },
    nodeReceipts: [{ taskId: 'T001', valid: true, reviewFile: accepted }],
    ...extra,
  });
}

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentflow-cache-test-')));
  roots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  await Promise.all([
    put(root, archived, '正式验收条款'),
    put(root, other, '另一个计划'),
    put(root, statePath(oldRun), state(oldRun, original, 'STOPPED')),
    put(root, statePath(currentRun), passed()),
    put(root, statePath(otherRun), state(otherRun, other, 'WAITING_USER')),
    put(root, cache, '本计划可重建补丁'),
    put(root, oldCache, '本计划旧批调试日志'),
    put(root, otherCache, '其他计划缓存'),
    put(root, keepPatch, '文档引用的证据'),
    put(root, tracked, '已纳入版本控制'),
    put(root, accepted, { verdict: 'PASS' }),
    put(root, finalReview, { verdict: 'PASS' }),
    put(root, shared, { evidence: keepPatch }),
    put(root, compiled, { planPath: original, preparedId: 'plan_1234567890abcdef' }),
    put(root, compiledWorkflow, { planPath: original }),
    put(root, otherCompiled, { planPath: other }),
    put(root, '.agentflow/latest-run.txt', otherRun),
    put(root, 'data/engine.json', '生产文件'),
  ]);
  execFileSync('git', ['add', '-f', '--', tracked], { cwd: root });
  return root;
}

const options = projectRoot => ({ projectRoot, plan: archived, basis: 'archived' });
afterEach(async () => Promise.all(roots.splice(0).map(root => fs.rm(root, { force: true, recursive: true }))));

describe('按已完成计划清理临时缓存', () => {
  it('先预览，只清理该计划未引用的缓存并保留正式记录', async () => {
    const root = await fixture();
    const preview = await cleanupPlanCache(options(root));
    expect(preview.mode).toBe('preview');
    expect(preview.entries.map(file => file.path).sort()).toEqual([cache, oldCache, compiled, compiledWorkflow].sort());
    expect(preview.keep).toEqual({ tracked: 1, referenced: 1 });
    expect(await get(root, cache)).toBe('本计划可重建补丁');
    const applied = await cleanupPlanCache({ ...options(root), confirm: preview.digest, authorization: '用户明确确认本清单' });
    expect(applied.removed).toBe(4);
    const events = (await get(root, applied.receipt)).trim().split('\n').map(JSON.parse);
    expect(events.map(x => x.event)).toEqual(['start', 'removed', 'removed', 'removed', 'removed', 'complete']);
    for (const deleted of [cache, oldCache, compiled, compiledWorkflow]) {
      await expect(get(root, deleted)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    for (const kept of [otherCache, keepPatch, tracked, accepted, finalReview, shared, archived, otherCompiled, statePath(currentRun), 'data/engine.json']) {
      expect(await get(root, kept)).toBeTruthy();
    }
    expect(await get(root, '.agentflow/latest-run.txt')).toBe(otherRun);
  });

  it('仅在全局空闲时清理无归属的自测输出并保留被引用和其他计划的输出', async () => {
    const root = await fixture();
    const report = '.agentflow/validation/临时自测.json';
    const linked = '.agentflow/validation/正式证据/自测.json';
    const foreign = '.agentflow/validation/其他运行.json';
    const own = '.agentflow/validation/已结束运行.json';
    const unknown = '.agentflow/validation/未知格式.bin';
    const result = { success: true, testResults: [], numTotalTests: 0 };
    await Promise.all([
      put(root, report, result),
      put(root, linked, result),
      put(root, foreign, { content: [], structuredContent: { runId: otherRun } }),
      put(root, own, { content: [], structuredContent: { runId: currentRun } }),
      put(root, unknown, { pass: true }),
      put(root, 'PROJECT_MEMORY.md', '正式证据见 .agentflow/validation/正式证据/'),
    ]);

    const opts = { ...options(root), includeLocalArtifacts: true };
    expect((await cleanupPlanCache(opts)).entries.map(item => item.path)).not.toContain(report);
    await put(root, statePath(otherRun), state(otherRun, other, 'STOPPED'));
    const entries = (await cleanupPlanCache(opts)).entries.map(item => item.path);
    expect(entries).toEqual(expect.arrayContaining([report, own]));
    for (const file of [foreign, linked, unknown]) expect(entries).not.toContain(file);
  });

  it('完整盘点可清理截图、任务拆分和重试副本，同时保留正式证据', async () => {
    const root = await fixture();
    await put(root, statePath(otherRun), state(otherRun, other, 'STOPPED'));
    const file = name => `.agentflow/validation/${name}`;
    const disposable = [file('self-test/output.png'), file('retry.log'), file('prepared-workflow.json')];
    const official = [file('formal/accepted.png'), file('final-verdict.json'), file('foreign/preview.png'), file('probe.mjs')];
    await Promise.all([
      put(root, disposable[0], '截图'),
      put(root, disposable[1], '临时重试记录'),
      put(root, disposable[2], { tasks: [{ id: 'T001' }] }),
      put(root, official[0], '正式验收截图'),
      put(root, official[1], { verdict: 'PASS' }),
      put(root, official[2], '其他计划截图'),
      put(root, official[3], '自测代码'),
      put(root, file('foreign/context.json'), { runId: otherRun }),
      put(root, accepted, { verdict: 'PASS', evidence: official[0] }),
    ]);

    const opts = { ...options(root), includeLocalArtifacts: true };
    const preview = await cleanupPlanCache(opts);
    expect(preview.entries.map(item => item.path)).toEqual(expect.arrayContaining(disposable));
    for (const item of official) expect(preview.entries.map(entry => entry.path)).not.toContain(item);
    await cleanupPlanCache({ ...opts, confirm: preview.digest, authorization: '用户确认清理临时验收副本' });
    for (const item of disposable) await expect(get(root, item)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const item of official) expect(await get(root, item)).toBeTruthy();
  });

  it('用同一行的报告路径定位同名截图，生成脚本的输出名不保留历史副本', async () => {
    const root = await fixture();
    await put(root, statePath(otherRun), state(otherRun, other, 'STOPPED'));
    const retained = '.agentflow/validation/formal/shot.png';
    const copy = '.agentflow/validation/copy/shot.png';
    const transcript = `${round(currentRun)}/antigravity.events.jsonl`;
    await Promise.all([
      put(root, retained, '截图'),
      put(root, copy, '截图副本'),
      put(root, transcript, { observedFile: copy }),
      put(root, archived, `验收见 \`.agentflow/validation/formal/report.json\` 与 \`shot.png\`。\n执行流水见 ${transcript}。`),
      put(root, 'scripts/screenshot.mjs', "await page.screenshot({ path: path.join(dir, 'shot.png') });"),
    ]);
    const entries = (await cleanupPlanCache({ ...options(root), includeLocalArtifacts: true })).entries.map(item => item.path);
    expect(entries).toContain(copy);
    expect(entries).not.toContain(retained);
    expect(entries).not.toContain(transcript);
  });

  it('允许已验收但仍在待实现目录的方案按用户确认收尾', async () => {
    const root = await fixture();
    await fs.unlink(path.join(root, archived));
    await put(root, original, '用户确认完成的正式条款');
    const preview = await cleanupPlanCache({ ...options(root), plan: original, basis: 'confirmed' });
    expect(preview.entries.some(item => item.path === cache)).toBe(true);
    await expect(cleanupPlanCache({ ...options(root), plan: original })).rejects.toThrow('已实现目录');
  });

  it('存在同名活动与归档文档时拒绝合并两者的缓存', async () => {
    const root = await fixture();
    await put(root, original, '另一份同名计划');
    await expect(cleanupPlanCache(options(root))).rejects.toThrow('无法唯一确认计划归属');
    expect(await get(root, cache)).toBeTruthy();
  });

  it('同计划有待继续的运行时保留缓存，即使旧运行有完整通过记录', async () => {
    const root = await fixture();
    await put(root, statePath(otherRun), state(otherRun, original, 'WAITING_USER'));
    await expect(cleanupPlanCache(options(root))).rejects.toThrow('仍有未结束');
    expect(await get(root, cache)).toBeTruthy();
  });

  it('清理已结束批次未引用的接力快照，保留引用、交接凭据和锁入口', async () => {
    const root = await fixture();
    const handoffId = '00000000-0000-4000-8000-000000000001';
    const claimId = '00000000-0000-4000-8000-000000000002';
    const handoffs = run => `.agentflow/runs/${run}/handoffs`;
    const handoffPatch = `${handoffs(oldRun)}/handoff-${handoffId}.patch`;
    const claimSnapshot = `${handoffs(currentRun)}/claim-${claimId}.status.txt`;
    const referenced = `${handoffs(currentRun)}/handoff-${handoffId}.status.txt`;
    const packet = `${handoffs(currentRun)}/${handoffId}.json`;
    const stalePacket = `${handoffs(oldRun)}/${claimId}.json`;
    const claim = `.agentflow/claims/${handoffId}.json`;
    const otherSnapshot = `${handoffs(otherRun)}/claim-${claimId}.patch`;
    const wrongDirectory = `${round(currentRun)}/claim-${claimId}.patch`;
    const mutex = `${statePath(currentRun)}.mutex`;
    const kept = [referenced, packet, claim, otherSnapshot, wrongDirectory, mutex];
    await Promise.all([...kept, handoffPatch, claimSnapshot].map(file => put(root, file, '样本')));
    await put(root, packet, { runId: currentRun, handoffId, checkpoint: { statusFile: referenced } });
    await put(root, stalePacket, { runId: oldRun, handoffId: claimId });
    await put(root, statePath(currentRun), passed({ handoff: { packetFile: packet } }));

    const preview = await cleanupPlanCache(options(root));
    const entries = preview.entries.map(item => item.path);
    expect(entries).toEqual(expect.arrayContaining([handoffPatch, claimSnapshot, stalePacket]));
    for (const file of kept) expect(entries).not.toContain(file);

    await cleanupPlanCache({ ...options(root), confirm: preview.digest, authorization: '用户确认清理未引用的接力快照' });
    for (const file of [handoffPatch, claimSnapshot, stalePacket]) {
      await expect(get(root, file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    for (const file of kept) expect(await get(root, file)).toBeTruthy();
  });

  it('完整路径仅保护命中的补丁，同名短引用仍保守处理', async () => {
    const root = await fixture();
    const earlier = `${round(oldRun)}/before.patch`;
    const later = `${round(currentRun)}/before.patch`;
    const ambiguous = [`${round(oldRun)}/after.patch`, `${round(currentRun)}/after.patch`];
    await Promise.all([earlier, later, ...ambiguous].map(file => put(root, file, '临时补丁')));
    await put(root, shared, { evidence: path.join(root, later) });
    await put(root, 'PROJECT_MEMORY.md', '旧报告仅记录文件名 after.patch。');

    const preview = await cleanupPlanCache(options(root));
    const entries = preview.entries.map(file => file.path);
    expect(entries).toContain(earlier);
    for (const file of [later, ...ambiguous]) expect(entries).not.toContain(file);
  });

  it('同行明确标注批次和轮次的短文件名只保护对应证据', async () => {
    const root = await fixture();
    const earlier = `${round(oldRun)}/antigravity.events.jsonl`;
    const later = `${round(currentRun)}/antigravity.events.jsonl`;
    const anotherRound = `.agentflow/runs/${currentRun}/T001/round-02/antigravity.events.jsonl`;
    await Promise.all([earlier, later, anotherRound].map(file => put(root, file, '事件日志')));
    await put(root, 'PROJECT_MEMORY.md', `原始证据：${round(currentRun)}/antigravity.result.json 和 antigravity.events.jsonl。`);

    const entries = (await cleanupPlanCache(options(root))).entries.map(file => file.path);
    expect(entries).toEqual(expect.arrayContaining([earlier, anotherRound]));
    expect(entries).not.toContain(later);
  });

  it('保留正式记录引用的完整链路，临时文件之间的引用可以同批清理', async () => {
    const root = await fixture();
    const retainedLog = `${round(currentRun)}/antigravity.stderr.log`;
    const temporaryLog = `${round(oldRun)}/antigravity.stderr.log`;
    await put(root, retainedLog, { evidence: keepPatch });
    await put(root, temporaryLog, { evidence: cache });
    await put(root, shared, { evidence: retainedLog });

    const entries = (await cleanupPlanCache(options(root))).entries.map(file => file.path);
    expect(entries).toEqual(expect.arrayContaining([temporaryLog, cache]));
    expect(entries).not.toContain(retainedLog);
    expect(entries).not.toContain(keepPatch);
  });

  it('仅清理唯一归属已结束计划且无引用的领取资料', async () => {
    const root = await fixture();
    const handoffId = '00000000-0000-4000-8000-000000000001';
    const claim = name => `.agentflow/claims/${name}.json`;
    const byPacket = claim(handoffId);
    const byRequest = claim('request');
    const referenced = claim('referenced');
    const conflicting = claim('conflicting');
    const unknown = claim('unknown');
    const active = claim('active');
    await Promise.all([
      put(root, `.agentflow/runs/${oldRun}/handoffs/${handoffId}.json`, { handoffId, runId: oldRun }),
      put(root, byPacket, { claimRequestId: '原领取请求', receiverToken: '原接收方' }),
      put(root, byRequest, { arguments: { runId: currentRun } }),
      put(root, referenced, { runId: oldRun }),
      put(root, conflicting, { runId: currentRun, arguments: { runId: otherRun } }),
      put(root, unknown, { controllerToken: '无法匹配' }),
      put(root, active, { snapshot: { runId: otherRun } }),
      put(root, shared, { evidence: referenced }),
    ]);

    const preview = await cleanupPlanCache(options(root));
    const entries = preview.entries.map(file => file.path);
    const kept = [referenced, conflicting, unknown, active];
    expect(entries).toEqual(expect.arrayContaining([byPacket, byRequest]));
    for (const file of kept) expect(entries).not.toContain(file);
    await cleanupPlanCache({ ...options(root), confirm: preview.digest, authorization: '用户确认清理旧领取资料' });
    for (const file of [byPacket, byRequest]) await expect(get(root, file)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const file of kept) expect(await get(root, file)).toBeTruthy();
  });

  it('组合验收未过或最新运行停止未验收时拒绝预览', async () => {
    const root = await fixture();
    await put(root, statePath(currentRun), passed({ finalReviewPassed: false }));
    await expect(cleanupPlanCache(options(root))).rejects.toThrow('缺少完整通过证据');
    await put(root, statePath(currentRun), passed());
    await put(root, statePath(otherRun), state(otherRun, original, 'STOPPED'));
    await expect(cleanupPlanCache(options(root))).rejects.toThrow('缺少完整通过证据');
  });

  it('没有用户确认、文件改变或新增引用时拒绝使用旧清单执行', async () => {
    const root = await fixture();
    const preview = await cleanupPlanCache(options(root));
    const apply = { ...options(root), confirm: preview.digest, authorization: '用户明确确认本清单' };
    await expect(cleanupPlanCache({ ...apply, authorization: '' })).rejects.toThrow('用户确认记录');
    await put(root, cache, '修改后的补丁');
    await expect(cleanupPlanCache(apply)).rejects.toThrow('重新预览');
    const renewed = await cleanupPlanCache(options(root));
    await put(root, 'PROJECT_MEMORY.md', `引用 ${cache}`);
    await expect(cleanupPlanCache({ ...apply, confirm: renewed.digest })).rejects.toThrow('重新预览');
    expect(await get(root, cache)).toBe('修改后的补丁');
  });

  it('忽略链接并保留链接目标', async () => {
    const root = await fixture();
    const link = path.join(root, round(currentRun), 'context-f456.patch');
    await fs.symlink(path.join(root, 'data/engine.json'), link);
    const preview = await cleanupPlanCache(options(root));
    expect(preview.entries.some(item => item.path.endsWith('context-f456.patch'))).toBe(false);
    await cleanupPlanCache({ ...options(root), confirm: preview.digest, authorization: '用户明确确认本清单' });
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await get(root, 'data/engine.json')).toBe('生产文件');
  });
});
