import { describe, it, expect } from 'vitest';
import { readEncryptedBackup } from '../modelSettings';
describe('备份文件载入边界', () => {
  it('无效文件或明文密钥文件不回显内容', async () => {
    const privateText = 'sk-test-secret-should-never-render';
    for (const text of [privateText, JSON.stringify({ apiKey: privateText })]) {
      await expect(readEncryptedBackup(new File([text], 'test.json'))).rejects.toThrow('正确的加密JSON文件');
      try { await readEncryptedBackup(new File([text], 'test.json')); } catch (e) { expect(String(e)).not.toContain(privateText); }
    }
  });
  it('超大包拒绝，合法结构仅保留必要加密字段', async () => {
    await expect(readEncryptedBackup(new File(['a'.repeat(8193)], 'test.json'))).rejects.toThrow('过大');
    const value = await readEncryptedBackup(new File([JSON.stringify({ version: 1, kdf: { name: 'scrypt', N:32768,r:8,p:1 }, salt:'YWJj', nonce:'YWJj', tag:'YWJj', ciphertext:'YWJj', unexpected:'不应载入' })], 'test.json'));
    expect(value).not.toHaveProperty('unexpected');
  });
});
