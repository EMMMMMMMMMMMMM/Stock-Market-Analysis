import { after } from 'node:test';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const topology = fileURLToPath(new URL('../../data/industry_chains', import.meta.url));

/** 导入持久化模块前绑定测试专用库，任何调用方式均不得写入默认业务库。 */
export function openIsolatedQuantDb() {
  const modulePath = require.resolve('../../quant/db.js');
  if (require.cache[modulePath]) throw new Error('量化持久化模块已加载，拒绝在未确认隔离时运行测试');

  const directory = mkdtempSync(path.join(tmpdir(), 'quant-db-test-'));
  const database = path.join(directory, 'quant.db');
  const previous = { QUANT_DB_PATH: process.env.QUANT_DB_PATH, DATA_DIR: process.env.DATA_DIR };
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  };

  try {
    cpSync(topology, path.join(directory, 'industry_chains'), { recursive: true });
    process.env.QUANT_DB_PATH = database;
    process.env.DATA_DIR = directory;
    const db = require(modulePath);
    after(() => {
      try {
        if (existsSync(database)) db.getDb().close();
      } finally {
        restore();
      }
    });
    return db;
  } catch (error) {
    restore();
    throw error;
  }
}
