import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve('data/minutes');
const output = path.resolve('backtest/output_data0/legacy_mapping.json');
const result = {
  meta: {
    checkedAt: new Date().toISOString(),
    purpose: 'DATA-0旧分钟文件结构与时间字段离线核对',
    root,
    readOnlyInput: true,
    unitBasis: 'unknown',
  },
  counts: {
    files: 0, parsed: 0, errors: 0, codeMismatch: 0, dateMismatch: 0,
    missingFetchedAt: 0, invalidFetchedAt: 0, filesWithPointFirstSeenAt: 0,
    filesWithDuplicateTime: 0, filesWithInvalidPoint: 0, filesWithOutOfSessionTime: 0,
  },
  groups: {},
  fetchedAtRange: { first: null, last: null },
  anomalySamples: [],
  limitations: [
    '旧文件未保存逐点首次收到时刻，不能按K线标签提前视为盘中可知',
    '成交量单位只按元数据原样记录，未以外部交易所数据独立核准',
    '本报告只检查本机目录，不推定全市场覆盖',
  ],
};

function note(file, reason) {
  if (result.anomalySamples.length < 30) result.anomalySamples.push({ file, reason });
}

for (const code of fs.readdirSync(root)) {
  const directory = path.join(root, code);
  if (!fs.statSync(directory).isDirectory()) continue;
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(directory, name);
    result.counts.files++;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
      result.counts.parsed++;
    } catch {
      result.counts.errors++;
      note(file, 'JSON解析失败');
      continue;
    }
    const fileDate = name.slice(0, -5);
    if (data.code !== code) {
      result.counts.codeMismatch++;
      note(file, '证券代码与目录不一致');
    }
    if (data.date !== fileDate) {
      result.counts.dateMismatch++;
      note(file, '交易日与文件名不一致');
    }
    const items = Array.isArray(data.items) ? data.items : [];
    const key = `${data.source ?? 'unknown'}|${data.granularity ?? 'unknown'}|${items.length}`;
    result.groups[key] = (result.groups[key] ?? 0) + 1;
    if (!data.fetchedAt) {
      result.counts.missingFetchedAt++;
      note(file, '缺少文件抓取时间');
    } else if (!Number.isFinite(Date.parse(data.fetchedAt))) {
      result.counts.invalidFetchedAt++;
      note(file, '文件抓取时间无效');
    } else {
      if (!result.fetchedAtRange.first || data.fetchedAt < result.fetchedAtRange.first) result.fetchedAtRange.first = data.fetchedAt;
      if (!result.fetchedAtRange.last || data.fetchedAt > result.fetchedAtRange.last) result.fetchedAtRange.last = data.fetchedAt;
    }
    const times = new Set();
    let duplicate = false;
    let invalid = false;
    let outOfSession = false;
    let hasFirstSeen = false;
    for (const item of items) {
      if (item?.firstSeenAt != null) hasFirstSeen = true;
      if (times.has(item?.time)) duplicate = true;
      times.add(item?.time);
      if (!/^\d{2}:\d{2}$/.test(item?.time ?? '') || !Number.isFinite(+item?.price) || !Number.isFinite(+item?.volume)) invalid = true;
      if (typeof item?.time === 'string' && (item.time < '09:30' || item.time > '15:00' || (item.time > '11:30' && item.time < '13:00'))) outOfSession = true;
    }
    if (hasFirstSeen) result.counts.filesWithPointFirstSeenAt++;
    if (duplicate) {
      result.counts.filesWithDuplicateTime++;
      note(file, '时间标签重复');
    }
    if (invalid) {
      result.counts.filesWithInvalidPoint++;
      note(file, '价格、成交量或时间标签异常');
    }
    if (outOfSession) {
      result.counts.filesWithOutOfSessionTime++;
      note(file, '交易时段外时间标签');
    }
  }
}

result.groups = Object.fromEntries(Object.entries(result.groups).sort(([a], [b]) => a.localeCompare(b)));
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(result));
console.log(JSON.stringify({ output, counts: result.counts, groups: result.groups }));
