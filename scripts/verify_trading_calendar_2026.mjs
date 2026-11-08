import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const baselinePath = path.join(root, 'backtest', 'output_data0', 'trading_calendar_2026.json');
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const fileIndex = args.indexOf('--file');
if (fileIndex >= 0 && (!args[fileIndex + 1] || args[fileIndex + 1].startsWith('--'))) {
  throw new Error('--file后须提供本机节假日文件路径');
}
const target = fileIndex >= 0 ? path.resolve(args[fileIndex + 1]) : path.join(root, 'data', 'holidays.json');
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const official = baseline.meta?.officialClosedWeekdays;
if (!Array.isArray(official) || official.length !== 19 || new Set(official).size !== 19 || !official.every(d => /^2026-\d{2}-\d{2}$/.test(d))) {
  throw new Error('2026年基准休市日不完整或格式错误');
}
const current = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : [];
if (!Array.isArray(current) || !current.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d))) {
  throw new Error('本机节假日文件格式错误，拒绝覆盖');
}
const missing = official.filter(d => !current.includes(d));
const extra2026 = current.filter(d => d.startsWith('2026-') && !official.includes(d));
if (apply && missing.length) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify([...new Set([...current, ...official])].sort(), null, 2)}\n`);
}
const status = {
  target,
  baseline: baselinePath,
  officialClosedWeekdays: official.length,
  existingDates: current.length,
  addedDates: apply ? missing : [],
  missingDates: apply ? [] : missing,
  extra2026Preserved: extra2026,
  changed: apply && missing.length > 0,
};
console.log(JSON.stringify(status));
if (missing.length && !apply) process.exitCode = 1;
