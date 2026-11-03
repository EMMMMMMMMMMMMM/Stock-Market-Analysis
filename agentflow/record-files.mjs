import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { createReadStream } from 'node:fs';

export const progressRecords = ['PROJECT_MEMORY.md', 'docs/已实现的计划/README.md', 'docs/待实现的计划/README.md', 'docs/记忆/记忆_生产状态与总账.md'];

/** 文件完整版本仍包含权限与内容；只有明确核对的记录更新才能移动基线。 */
export async function fileVersion(root, name) {
  const file = path.join(root, name);
  const stat = await fs.lstat(file).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!stat) return null;
  const hash = crypto.createHash('sha256');
  if (stat.isSymbolicLink()) hash.update(await fs.readlink(file));
  else for await (const chunk of createReadStream(file)) hash.update(chunk);
  return `${stat.mode}:${hash.digest('hex')}`;
}
