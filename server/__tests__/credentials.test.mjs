import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('../llm/credentials.js', import.meta.url), 'utf8');
function storeWithExit(code) {
  const context = { module: {exports:{}}, process: {platform:'darwin'}, require: () => ({execFile: (_file, _args, _opts, callback) => { callback({code}, ''); }}) };
  vm.runInNewContext(source, context);
  return context.module.exports;
}
test('钥匙串不存在与暂不可访问严格区分', async () => {
  assert.equal((await storeWithExit(44).credentialStatus()).configured, false);
  await assert.rejects(storeWithExit(36).credentialStatus(), /暂不可访问/);
});
