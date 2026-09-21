/**
 * 板块 PIT 归属共享模块。
 *
 * 支持两类来源：
 * 1. membership_history.json：历史区间（官方授权或人工交叉审计代理口径），声明准入后允许用于历史回测；
 * 2. membership_snapshots.json：前向 knownAt 快照，只能用于信号日之后的前向积累。
 */
import fs from 'node:fs';
import path from 'node:path';

export const HISTORY_FILE_NAME = 'membership_history.json';
export const SNAPSHOT_FILE_NAME = 'membership_snapshots.json';
export const HISTORY_FIELDS = ['startDate', 'endDate', 'indexCode', 'sector', 'stockCode', 'stockName', 'source'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function normalizeRows(payload) {
  const fields = payload.fieldNames ?? [];
  return (payload.rows ?? []).map((row) => Object.fromEntries(fields.map((field, i) => [field, row[i]])));
}

function isDate(value) {
  return value == null || (typeof value === 'string' && DATE_RE.test(value));
}

export function validateHistoryPayload(payload) {
  const errors = [];
  const fields = payload.fieldNames ?? [];
  for (const field of HISTORY_FIELDS) {
    if (!fields.includes(field)) errors.push(`缺少字段 ${field}`);
  }
  if (payload.meta?.authorized !== true) errors.push('meta.authorized 必须为 true');
  if (payload.meta?.historicalBackfillAllowed !== true) errors.push('meta.historicalBackfillAllowed 必须为 true');

  const rows = normalizeRows(payload);
  const byStock = new Map();
  for (const [i, row] of rows.entries()) {
    const tag = `第 ${i + 1} 行`;
    if (!isDate(row.startDate) || row.startDate == null) errors.push(`${tag} startDate 非法`);
    if (!isDate(row.endDate)) errors.push(`${tag} endDate 非法`);
    if (!row.indexCode) errors.push(`${tag} indexCode 为空`);
    if (!row.sector) errors.push(`${tag} sector 为空`);
    if (!/^\d{6}$/.test(String(row.stockCode ?? ''))) errors.push(`${tag} stockCode 非法`);
    if (row.endDate && row.startDate && row.endDate < row.startDate) errors.push(`${tag} endDate 早于 startDate`);
    const code = String(row.stockCode ?? '');
    if (!byStock.has(code)) byStock.set(code, []);
    byStock.get(code).push(row);
  }

  for (const [code, list] of byStock.entries()) {
    const sorted = list.sort((a, b) => a.startDate.localeCompare(b.startDate));
    for (let i = 1; i < sorted.length; i++) {
      const prevEnd = sorted[i - 1].endDate ?? '9999-12-31';
      if (sorted[i].startDate <= prevEnd) errors.push(`${code} 存在重叠 PIT 区间`);
    }
  }
  return { ok: errors.length === 0, errors, rows };
}

export function summarizeHistoryPayload(payload, requiredCodes = []) {
  const validation = validateHistoryPayload(payload);
  const codes = new Set(validation.rows.map((row) => row.stockCode));
  const required = new Set(requiredCodes);
  return {
    exists: true,
    authorized: payload.meta?.authorized === true,
    historicalBackfillAllowed: payload.meta?.historicalBackfillAllowed === true,
    source: payload.meta?.source ?? null,
    rowCount: validation.rows.length,
    stockCount: codes.size,
    firstStartDate: validation.rows.map((row) => row.startDate).filter(Boolean).sort()[0] ?? null,
    lastEndDate: validation.rows.map((row) => row.endDate ?? '9999-12-31').filter(Boolean).sort().at(-1) ?? null,
    missingRequiredCodes: [...required].filter((code) => !codes.has(code)).sort(),
    validation,
  };
}

export function summarizeEventCoverage(historyRows, requiredEvents = []) {
  const missingEvents = [];
  for (const event of requiredEvents) {
    const code = event.code ?? event.stockCode;
    const sigDate = event.sigDate ?? event.date;
    if (!code || !sigDate) continue;
    const hit = lookupHistory(historyRows, code, sigDate);
    if (!hit) missingEvents.push({ code, sigDate });
  }
  return {
    requiredEventCount: requiredEvents.length,
    coveredEventCount: requiredEvents.length - missingEvents.length,
    missingEventCount: missingEvents.length,
    missingEvents,
  };
}

export function loadMembershipSources(dataDir, requiredCodes = []) {
  const historyFile = path.join(dataDir, HISTORY_FILE_NAME);
  const snapshotFile = path.join(dataDir, SNAPSHOT_FILE_NAME);
  const historyPayload = fs.existsSync(historyFile) ? readJson(historyFile) : null;
  const snapshotPayload = fs.existsSync(snapshotFile) ? readJson(snapshotFile) : { meta: {}, fieldNames: [], rows: [] };
  const history = historyPayload
    ? summarizeHistoryPayload(historyPayload, requiredCodes)
    : { exists: false, authorized: false, historicalBackfillAllowed: false, rowCount: 0, stockCount: 0, missingRequiredCodes: [...requiredCodes].sort(), validation: { ok: false, errors: ['缺少 membership_history.json'], rows: [] } };
  return {
    history,
    historyRows: history.validation.rows,
    snapshotPayload,
    snapshotRows: normalizeRows(snapshotPayload),
  };
}

function lookupHistory(rows, code, sigDate) {
  const matches = rows.filter((row) => (
    row.stockCode === code
    && row.startDate <= sigDate
    && (row.endDate == null || sigDate <= row.endDate)
  ));
  if (matches.length === 0) return null;
  const row = matches.sort((a, b) => b.startDate.localeCompare(a.startDate))[0];
  return {
    sector: row.sector,
    sectorSource: 'pitInterval',
    indexCode: row.indexCode,
    membershipStartDate: row.startDate,
    membershipEndDate: row.endDate ?? null,
    source: row.source ?? null,
    reason: null,
  };
}

function lookupKnownAt(rows, code, sigDate) {
  const eligible = rows
    .filter((row) => row.stockCode === code && row.knownAt <= sigDate)
    .sort((a, b) => b.knownAt.localeCompare(a.knownAt) || b.sourceDate.localeCompare(a.sourceDate));
  if (eligible.length === 0) return null;
  const row = eligible[0];
  return {
    sector: row.sector,
    sectorSource: 'knownAt',
    indexCode: row.indexCode,
    knownAt: row.knownAt,
    sourceDate: row.sourceDate,
    reason: null,
  };
}

export function lookupMembership(sources, code, sigDate) {
  const historyHit = lookupHistory(sources.historyRows ?? [], code, sigDate);
  if (historyHit) return historyHit;
  const knownAtHit = lookupKnownAt(sources.snapshotRows ?? [], code, sigDate);
  if (knownAtHit) return knownAtHit;
  return {
    sector: 'unknown',
    sectorSource: 'unknown',
    reason: '信号日前没有 point-in-time 或 knownAt 板块归属',
  };
}
