import { test, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectCodexModel, resolveCodexModel } from '../codex-model.mjs';

const catalog = { models: [
  { slug: 'hidden', visibility: 'hide', priority: 0 },
  { slug: 'second', visibility: 'list', priority: 3 },
  { slug: 'first', visibility: 'list', priority: 1 },
] };

test('按账户优先级选择可见模型，忽略隐藏模型和旧缓存默认值', () => {
  expect(selectCodexModel(catalog)).toBe('first');
});
test('显式覆盖只接受账户目录中的模型，不静默回退', () => {
  expect(selectCodexModel(catalog, ' second ')).toBe('second');
  expect(() => selectCodexModel(catalog, 'gpt-5.5')).toThrow('不在当前账户目录');
});
test('空目录、结构损坏与仅隐藏模型时明确拒绝', () => {
  expect(() => selectCodexModel({})).toThrow('目录格式无效');
  expect(() => selectCodexModel({ models: [] })).toThrow('没有可见');
  expect(() => selectCodexModel({ models: [catalog.models[0]] })).toThrow('没有可见');
});

async function withCommand(source, verify) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-catalog-'));
  const command = path.join(dir, 'catalog.mjs');
  await fs.writeFile(command, '#!/usr/bin/env node\n' + source, { mode: 0o755 });
  try { await verify({ command, cwd: dir, env: { ...process.env, AGENTFLOW_CODEX_MODEL: '' } }); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('真实子进程查询账户目录，返回选模证据且保留显式覆盖', async () => {
  await withCommand(`console.log(JSON.stringify(${JSON.stringify(catalog)}));`, async options => {
    const result = await resolveCodexModel(options);
    expect(result).toMatchObject({ model: 'first', source: 'account_priority', availableModels: ['hidden', 'second', 'first'] });
    const explicit = await resolveCodexModel({ ...options, env: { ...options.env, AGENTFLOW_CODEX_MODEL: 'second' } });
    expect(explicit).toMatchObject({ model: 'second', source: 'explicit' });
  });
});
test('命令失败和非JSON输出不会发起模型验收', async () => {
  await withCommand('process.exit(2);', async options => {
    await expect(resolveCodexModel(options)).rejects.toThrow('目录查询失败');
  });
  await withCommand('console.log("not-json");', async options => {
    await expect(resolveCodexModel(options)).rejects.toThrow('有效JSON');
  });
});
test('目录查询超时会回收探针，不无限等待', async () => {
  await withCommand('setInterval(() => {}, 1000);', async options => {
    await expect(resolveCodexModel({ ...options, timeout: 100 })).rejects.toThrow('目录查询超时');
  });
});
test('刷新失败即使返回缓存目录和零退出码，也不能启动验收', async () => {
  await withCommand(`console.error('failed to refresh available models: timeout waiting for child process');
    console.log(JSON.stringify(${JSON.stringify(catalog)}));`, async options => {
    await expect(resolveCodexModel(options)).rejects.toThrow('拒绝使用回退缓存');
  });
});
