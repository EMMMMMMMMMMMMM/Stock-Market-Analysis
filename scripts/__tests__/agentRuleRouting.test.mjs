import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const verifier = 'scripts/verify_agent_rule_routing.mjs';
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

// 只在内存替换指定源文本，反例不修改项目规范或调用模型。
async function probe(overrides = {}, unavailable = []) {
  const output = [];
  const errors = [];
  const processProbe = { cwd: () => root, argv: [], exitCode: 0 };
  const blocked = unavailable.map((file) => path.resolve(root, file));
  const files = Object.fromEntries(Object.entries(overrides).map(([file, text]) => [path.resolve(root, file), text]));
  const io = { ...fs, readFileSync(file, ...args) {
    const target = path.resolve(file);
    if (blocked.includes(target)) throw Object.assign(new Error('受控正文不可读'), { code: 'EACCES' });
    if (Object.hasOwn(files, target)) return args[0] ? files[target] : Buffer.from(files[target]);
    return fs.readFileSync(file, ...args);
  } };
  const source = read(verifier).replace(/^import .+;\r?\n/gm, '');
  await vm.runInNewContext(`(async () => { ${source}\n})()`, {
    fs: io, path, crypto, vm, assert, process: processProbe,
    console: { log: (text) => output.push(text), error: (text) => errors.push(text) },
  }, { timeout: 2000 });
  return { exitCode: processProbe.exitCode, result: JSON.parse(output[0]), errors: errors.join('\n') };
}

test('现状声明、必读正文和真实提示词构造通过', async () => {
  const result = await probe();
  expect(result.exitCode).toBe(0);
  expect(result.result.failed).toBe(0);
});

test('算法行删掉权威正文时不能用根简介链接冒充通过', async () => {
  const changed = read('AGENTS.md').split('\n').map((line) => line.startsWith('| 算法 |')
    ? line.replace('[BS权威](docs/BS信号计算逻辑.md)、', '') : line).join('\n');
  expect(changed).not.toBe(read('AGENTS.md'));
  const result = await probe({ 'AGENTS.md': changed });
  expect(result.exitCode).toBe(1);
  expect(result.errors).toContain('路由声明覆盖：信号协议回测读取权威与已证边界');
});

test('间接UI路径声明删掉后产生失败', async () => {
  const changed = read('AGENTS.md').replace('；main.tsx、Hook／颜色辅助按调用链', '');
  expect(changed).not.toBe(read('AGENTS.md'));
  const result = await probe({ 'AGENTS.md': changed });
  expect(result.exitCode).toBe(1);
  expect(result.errors).toContain('UI间接调用链与入口路径声明');
});

test('链接文件存在但权威正文不可读时不能通过', async () => {
  const result = await probe({}, ['docs/BS信号计算逻辑.md']);
  expect(result.exitCode).toBe(1);
  expect(result.errors).toContain('必读正文与实际示例路径可读取');
});

test('默认对话编译说明漏掉流程模块时被实际函数检查发现', async () => {
  const file = 'agentflow/preparation.mjs';
  const changed = read(file).replace('docs/规范/规范_AgentFlow控制.md', '模块遗漏');
  expect(changed).not.toBe(read(file));
  const result = await probe({ [file]: changed });
  expect(result.exitCode).toBe(1);
  expect(result.errors).toContain('实际默认对话编译说明：模块、核读与启动边界');
});

test('新报告可生成，重复运行拒绝覆盖既有字节', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rule-report-'));
  const reportFile = path.join(temporary, 'review.json');
  try {
    const args = [verifier, '--report', reportFile];
    const first = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    expect(first.status, first.stderr).toBe(0);
    const original = fs.readFileSync(reportFile);
    expect(JSON.parse(original).failed).toBe(0);
    const second = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    expect(second.status).toBe(1);
    expect(second.stderr).toContain('未覆盖历史证据');
    expect(fs.readFileSync(reportFile).equals(original)).toBe(true);
  } finally {
    // 仅清理本测试独占创建的报告与空目录，不递归删除计算路径。
    if (fs.existsSync(reportFile)) fs.unlinkSync(reportFile);
    fs.rmdirSync(temporary);
  }
});

test('报告路径缺失时明确失败', () => {
  const result = spawnSync(process.execPath, [verifier, '--report'], { cwd: root, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('缺少报告输出路径');
});
