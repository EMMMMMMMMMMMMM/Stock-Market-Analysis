import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { encryptBackup, decryptBackup } = require('../llm/backup');
const { createSettingsRouter, rejectIsolatedModelSettings } = require('../llm/settingsRouter');
const express = require('express');
const secret = 'sk-test-only-not-production';
const password = '独立口令-testing-2026';
test('随机认证加密跨实例恢复，不携带明文与口令', async () => {
  const a = await encryptBackup(secret, password), b = await encryptBackup(secret, password);
  assert.notEqual(a.salt, b.salt); assert.notEqual(a.nonce, b.nonce);
  assert.equal(await decryptBackup(JSON.parse(JSON.stringify(a)), password), secret);
  assert.ok(!JSON.stringify(a).includes(secret)); assert.ok(!JSON.stringify(a).includes(password));
});
test('错误口令、篡改、恶意KDF参数与超大包拒绝', async () => {
  const a = await encryptBackup(secret, password);
  await assert.rejects(decryptBackup(a, 'wrong-password-long-enough'));
  for (const changed of [{ ...a, tag: Buffer.alloc(16).toString('base64') }, { ...a, kdf: { ...a.kdf, N: 2 ** 30 } }, { ...a, ciphertext: 'a'.repeat(10000) }]) await assert.rejects(decryptBackup(changed, password));
});
test('管理接口禁止跨源与密钥回显，失败导入保持原密钥', async () => {
  let stored = secret;
  const store = { validateKey: value => { if (typeof value !== 'string') throw new Error(); }, readApiKey: async () => stored, saveApiKey: async key => { stored = key; }, credentialStatus: async () => ({ configured: true, supported: true, platform: 'darwin' }) };
  const app = express(); app.use(createSettingsRouter(store, async () => ({ model: 'deepseek-flash', effort: 'high' })));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.on('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/model-settings`;
  const headers = { 'Content-Type': 'application/json', 'X-StockRadar-Local': 'model-settings', Origin: 'http://localhost:5173' };
  try {
    assert.equal((await fetch(url)).status, 403);
    assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://attacker.example' } })).status, 403);
    assert.equal((await fetch(url, { headers: { ...headers, 'X-StockRadar-Client-Address': '192.168.1.12' } })).status, 403);
    const status = await (await fetch(url, { headers })).text(); assert.ok(!status.includes(secret));
    const saved = await fetch(url.replace('/api/model-settings', '/API/MODEL-SETTINGS/'), {
      method: 'PUT', headers, body: JSON.stringify({ apiKey: secret }),
    });
    assert.equal(saved.status, 200);
    const connected = await fetch(url + '/test/', { method: 'POST', headers });
    assert.deepEqual(await connected.json(), { ok: true, model: 'deepseek-flash', effort: 'high' });
    const exported = await (await fetch(url + '/export', { method: 'POST', headers, body: JSON.stringify({ password }) })).json();
    const bad = await fetch(url + '/import', { method: 'POST', headers, body: JSON.stringify({ password: 'incorrect-password', bundle: exported }) });
    assert.equal(bad.status, 400); assert.equal(stored, secret);
    stored = 'new-machine-empty';
    const imported = await fetch(url + '/import', { method: 'POST', headers, body: JSON.stringify({ password, bundle: exported }) });
    assert.equal(imported.status, 200); assert.equal(stored, secret);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
test('安全存储失败不产生成功回执，解析失败不回显请求片段', async () => {
  const app = express(); app.use(express.json());
  const store = { validateKey: () => {}, saveApiKey: async () => { throw new Error('系统拒绝'); } };
  app.use(createSettingsRouter(store)); app.use(require('../llm/errors').hideSensitiveErrors);
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.on('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/model-settings`;
  const headers = {'Content-Type':'application/json','X-StockRadar-Local':'model-settings',Origin:'http://localhost:5173'};
  try {
    const failed = await fetch(url,{method:'PUT',headers,body:JSON.stringify({apiKey:secret})});
    assert.equal(failed.status,400);assert.ok(!(await failed.text()).includes(secret));
    const malformed = await fetch(url,{method:'PUT',headers,body:'{"apiKey":"'+secret+'" broken}'});
    assert.equal(malformed.status,400);assert.ok(!(await malformed.text()).includes(secret));
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
test('默认隔离模式与单次许可模式在进入凭据层前拒绝整个 /api/model-settings 路径族 (R811C1)', async () => {
  let credCalls = 0;
  let connectCalls = 0;
  const store = {
    validateKey: () => { credCalls++; },
    readApiKey: async () => { credCalls++; return secret; },
    saveApiKey: async () => { credCalls++; },
    credentialStatus: async () => { credCalls++; return { configured: true }; },
  };
  const connect = async () => { connectCalls++; return { model: 'deepseek-flash', effort: 'high' }; };
  const app = express();
  app.use(rejectIsolatedModelSettings);
  app.use(createSettingsRouter(store, connect));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.on('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-StockRadar-Local': 'model-settings', Origin: 'http://localhost:5173' };
  const oldGate = process.env.LLM_GATE_TOKEN;
  const oldPermits = process.env.LLM_GATE_PERMITS;
  try {
    for (const permits of ['0', '1']) {
      process.env.LLM_GATE_TOKEN = 'isolated-test-token';
      process.env.LLM_GATE_PERMITS = permits;
      for (const [method, pathSuffix] of [
        ['GET', '/api/model-settings'],
        ['GET', '/API/MODEL-SETTINGS/'],
        ['PUT', '/api/model-settings'],
        ['PUT', '/Api/Model-Settings/'],
        ['POST', '/api/model-settings/test'],
        ['POST', '/API/MODEL-SETTINGS/TEST/'],
        ['POST', '/api/model-settings/export'],
        ['POST', '/api/model-settings/export/'],
        ['POST', '/api/model-settings/import'],
        ['POST', '/API/MODEL-SETTINGS/IMPORT/?x=1'],
      ]) {
        const res = await fetch(base + pathSuffix, {
          method,
          headers,
          body: method === 'GET' ? undefined : JSON.stringify({ apiKey: secret, password }),
        });
        assert.equal(res.status, 403, `路径 ${method} ${pathSuffix} (permits=${permits}) 应返回 403`);
      }
    }
    assert.equal(credCalls, 0, '隔离模式下凭据层调用次数必须为 0');
    assert.equal(connectCalls, 0, '隔离模式下模型连接测试调用次数必须为 0');
  } finally {
    if (oldGate === undefined) delete process.env.LLM_GATE_TOKEN;
    else process.env.LLM_GATE_TOKEN = oldGate;
    if (oldPermits === undefined) delete process.env.LLM_GATE_PERMITS;
    else process.env.LLM_GATE_PERMITS = oldPermits;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
