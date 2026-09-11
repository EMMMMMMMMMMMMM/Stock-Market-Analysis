/**
 * 全量回放 trades 快照（engineWeeklySignals · 320 周窗口，与 verify_pending_stop 同口径）：
 * 用于 lastExitI 数据边缘修复的前后对比——已平仓交易应零变化，仅数据边缘重叠幽灵仓被清理
 * 运行：node --experimental-strip-types --import ./scripts/register-ts.mjs scripts/dump_engine_trades.mjs <out.json>
 */
import fs from 'node:fs';
import path from 'node:path';
import { engineWeeklySignals } from '../app/src/core/indicators.ts';
import { toWeekly } from '../backtest/weekKey.mjs';

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'backtest/data15');
const FILE_RE = /^d_\d{6}_.*_日K_后复权\.csv$/;

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    bars.push({ date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5] });
  }
  return bars;
}

const out = {};
for (const f of fs.readdirSync(DATA_DIR).filter((x) => FILE_RE.test(x)).sort()) {
  const week = toWeekly(readCsv(f)).slice(-320);
  const eng = engineWeeklySignals(week);
  out[f] = { trades: eng.trades, openTrade: eng.openTrade };
}
const dest = process.argv[2] ?? 'data/tmp_engine_trades.json';
fs.writeFileSync(dest, JSON.stringify(out, null, 1));
console.log(`dumped ${Object.keys(out).length} files -> ${dest}`);
