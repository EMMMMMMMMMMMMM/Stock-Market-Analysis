export interface ModelStatus { configured: boolean; supported: boolean; platform: string; model: string; effort: string }
/** 管理接口仅用于本机页面，不接收或回显已保存密钥。 */
export async function modelSettingsRequest<T>(path = '', method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(`/api/model-settings${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'X-StockRadar-Local': 'model-settings' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '模型设置请求失败');
  return result as T;
}

/** 仅载入加密包字段，解析失败不回显文件中的任何片段。 */
export async function readEncryptedBackup(file: File): Promise<Record<string, unknown>> {
  if (file.size > 8192) throw new Error('备份文件过大');
  try {
    const value = JSON.parse(await file.text());
    if (!value || value.version !== 1 || value.kdf?.name !== 'scrypt' || value.kdf?.N !== 32768 || value.kdf?.r !== 8 || value.kdf?.p !== 1 ||
      !['salt', 'nonce', 'tag', 'ciphertext'].every(name => typeof value[name] === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(value[name]))) throw new Error();
    const { version, kdf, salt, nonce, tag, ciphertext } = value;
    return { version, kdf, salt, nonce, tag, ciphertext };
  } catch { throw new Error('无法读取加密备份，请选择正确的加密JSON文件'); }
}
