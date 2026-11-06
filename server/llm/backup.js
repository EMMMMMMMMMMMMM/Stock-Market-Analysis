const { randomBytes, scrypt: derive, createCipheriv, createDecipheriv } = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(derive);
const KDF = { name: 'scrypt', N: 32768, r: 8, p: 1 };
function checkPassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) throw new Error('备份口令需12至256个字符');
}
async function keyFrom(password, salt) { return scrypt(password, salt, 32, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 64 * 1024 * 1024 }); }
async function encryptBackup(secret, password) {
  checkPassword(password);
  const salt = randomBytes(16), nonce = randomBytes(12);
  const key = await keyFrom(password, salt);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from('StockRadar.DeepSeek.backup.v1'));
    const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return { version: 1, kdf: KDF, salt: salt.toString('base64'), nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: encrypted.toString('base64') };
  } finally { key.fill(0); }
}
function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('备份包格式错误');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== length) throw new Error('备份包长度错误');
  return bytes;
}
async function decryptBackup(bundle, password) {
  checkPassword(password);
  if (!bundle || JSON.stringify(bundle).length > 8192 || bundle.version !== 1 || JSON.stringify(bundle.kdf) !== JSON.stringify(KDF)) throw new Error('备份版本或KDF参数不受信');
  const salt = decode(bundle.salt, 16), nonce = decode(bundle.nonce, 12), tag = decode(bundle.tag, 16);
  if (typeof bundle.ciphertext !== 'string' || bundle.ciphertext.length > 2048) throw new Error('备份包过大');
  const encrypted = Buffer.from(bundle.ciphertext, 'base64');
  const key = await keyFrom(password, salt);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from('StockRadar.DeepSeek.backup.v1'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch { throw new Error('口令错误或备份包被篡改'); }
  finally { key.fill(0); }
}
module.exports = { encryptBackup, decryptBackup };
