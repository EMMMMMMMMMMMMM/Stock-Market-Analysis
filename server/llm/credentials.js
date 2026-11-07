// 密钥只在服务端内存中使用，系统错误输出不得进入响应或日志。
const { execFile } = require('node:child_process');
function createCredentialStore(service = 'StockRadar.DeepSeek', account = 'deepseek-api-key') {
  if (!/^[A-Za-z0-9._-]+$/.test(service + account)) throw new Error('凭据标识不合法');
function readApiKey() {
  if (process.platform !== 'darwin') return Promise.reject(new Error('当前平台尚未支持系统钥匙串'));
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/security', ['find-generic-password', '-a', account, '-s', service, '-w'],
      { timeout: 15000, maxBuffer: 4096 }, (error, stdout) => {
        if (error || !stdout.trim()) {
          const failure = new Error('无法读取系统钥匙串中的DeepSeek凭据，请解锁或配置钥匙串');
          failure.code = error?.code === 44 ? 'CREDENTIAL_NOT_FOUND' : 'CREDENTIAL_UNAVAILABLE';
          return reject(failure);
        }
        resolve(stdout.trim());
      });
  });
}

function validateKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{10,512}$/.test(value)) throw new Error('密钥格式不正确');
}
function saveApiKey(value) {
  validateKey(value);
  if (process.platform !== 'darwin') return Promise.reject(new Error('当前平台尚未支持安全凭据存储'));
  // 通过标准输入传给系统工具，避免密钥进入进程命令行参数。
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/security', ['-i'], { timeout: 15000, maxBuffer: 4096 }, async error => {
      if (error) reject(new Error('系统钥匙串保存失败，原配置未替换'));
      else {
        try { if (await readApiKey() !== value) throw new Error(); resolve(); }
        catch { reject(new Error('系统钥匙串保存校验失败')); }
      }
    });
    child.stdin.on('error', () => reject(new Error('系统钥匙串输入失败')));
    child.stdin.end(`add-generic-password -U -a ${account} -s ${service} -w ${value}\n`);
  });
}
async function credentialStatus() {
  if (process.platform !== 'darwin') return { configured: false, supported: false, platform: process.platform };
  try { await readApiKey(); return { configured: true, supported: true, platform: process.platform }; }
  catch (error) {
    if (error.code === 'CREDENTIAL_NOT_FOUND') return { configured: false, supported: true, platform: process.platform };
    throw new Error('系统钥匙串暂不可访问，请解锁后重试');
  }
}
return { readApiKey, saveApiKey, credentialStatus, validateKey };
}
module.exports = { ...createCredentialStore(), createCredentialStore };
