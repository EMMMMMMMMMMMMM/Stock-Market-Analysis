/**
 * 国证行业指数历史价格与前向成分快照抓取。
 *
 * 价格源：国证指数官网历史行情接口。
 * 归属源：国证指数官网当前样本接口；该接口会忽略历史月份，因此只允许从抓取日
 * 向前积累快照，严禁把当前样本回填为历史成分。
 *
 * 输出均为紧凑 JSON，两段式行情文件单个不得超过 2MB。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DATA_DIR = path.resolve('backtest/data_sector_pit');
export const MEMBERSHIP_FILE = path.join(DATA_DIR, 'membership_snapshots.json');
export const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const INDEXES = Object.freeze([
  { code: '399381', name: '1000能源', sector: '能源' },
  { code: '399382', name: '1000材料', sector: '原材料' },
  { code: '399383', name: '1000工业', sector: '工业' },
  { code: '399384', name: '1000可选', sector: '可选消费' },
  { code: '399385', name: '1000消费', sector: '主要消费' },
  { code: '399386', name: '1000医药', sector: '医药卫生' },
  { code: '399387', name: '1000金融', sector: '金融' },
  { code: '399388', name: '1000信息', sector: '信息技术' },
  { code: '399389', name: '国证通信', sector: '通信服务' },
  { code: '399390', name: '1000公用', sector: '公用事业' },
  { code: '399367', name: '1000地产', sector: '房地产' },
]);

const HISTORY_HOST = 'https://hq.cnindex.com.cn';
const SITE_HOST = 'https://www.cnindex.com.cn';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function localDate() {
  const now = new Date(Date.now() + 8 * 3600_000);
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
}

async function fetchJson(url, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          Referer: `${SITE_HOST}/module/index-detail.html`,
        },
      });
      clearTimeout(timer);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(attempt * 1500);
    }
  }
  throw lastError;
}

export function normalizeIndexRows(payload) {
  const rows = payload?.data?.data;
  if (!Array.isArray(rows)) throw new Error('行业指数历史行情缺少 data.data');
  const byDate = new Map();
  for (const row of rows) {
    const date = String(row?.[0] ?? '').slice(0, 10);
    const close = Number(row?.[5]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(close)) byDate.set(date, [date, close]);
  }
  return [...byDate.values()].sort((a, b) => a[0].localeCompare(b[0]));
}

export function mergeMembershipRows(existingRows, incomingRows) {
  const byKey = new Map();
  for (const row of [...existingRows, ...incomingRows]) {
    const key = `${row[0]}|${row[2]}|${row[4]}`;
    byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) => {
    const dateCmp = a[0].localeCompare(b[0]);
    if (dateCmp !== 0) return dateCmp;
    const indexCmp = a[2].localeCompare(b[2]);
    return indexCmp !== 0 ? indexCmp : a[4].localeCompare(b[4]);
  });
}

export function encodedSize(payload) {
  return Buffer.byteLength(`${JSON.stringify(payload)}\n`, 'utf8');
}

function writeCompactJson(file, payload) {
  const content = `${JSON.stringify(payload)}\n`;
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_JSON_BYTES) throw new Error(`${file} 体积 ${bytes} 超过 2MB 红线`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return bytes;
}

function mainPoolCodes() {
  const dir = path.resolve('backtest/data15tr');
  return new Set(fs.readdirSync(dir)
    .map((file) => file.match(/^d_(\d{6})_/)?.[1])
    .filter(Boolean));
}

async function fetchIndexHistory(index, endDate) {
  const query = new URLSearchParams({
    indexCode: index.code,
    startDate: '2010-01-01',
    endDate,
    frequency: 'day',
  });
  const payload = await fetchJson(`${HISTORY_HOST}/market/market/getIndexDailyDataWithDataFormat?${query}`);
  const rows = normalizeIndexRows(payload);
  if (rows.length === 0) throw new Error(`${index.code} ${index.name} 无有效历史行情`);
  return rows;
}

async function fetchCurrentMembers(index) {
  const query = new URLSearchParams({
    indexcode: index.code,
    dateStr: localDate().slice(0, 7),
    pageNum: '1',
    rows: '2000',
  });
  const payload = await fetchJson(`${SITE_HOST}/sample-detail/detail?${query}`);
  const rows = payload?.data?.rows;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`${index.code} ${index.name} 无当前样本`);
  return rows;
}

function loadMembership() {
  if (!fs.existsSync(MEMBERSHIP_FILE)) return [];
  const payload = JSON.parse(fs.readFileSync(MEMBERSHIP_FILE, 'utf8'));
  if (payload.fieldNames?.[0] !== 'knownAt') return [];
  const activeCodes = new Set(INDEXES.map((index) => index.code));
  return Array.isArray(payload.rows) ? payload.rows.filter((row) => activeCodes.has(row[2])) : [];
}

export async function runFetch() {
  const fetchedAt = new Date().toISOString();
  const endDate = localDate();
  const poolCodes = mainPoolCodes();
  const summary = [];
  let membershipRows = loadMembership();

  for (const index of INDEXES) {
    const priceRows = await fetchIndexHistory(index, endDate);
    const pricePayload = {
      meta: {
        source: '国证指数官网 hq.cnindex.com.cn 历史行情接口',
        sourceUrl: `${HISTORY_HOST}/market/market/getIndexDailyDataWithDataFormat`,
        fetchedAt,
        indexCode: index.code,
        indexName: index.name,
        sector: index.sector,
        adjustment: '指数点位，不适用个股复权',
        usage: '板块强势确认研究价格状态；不能替代 point-in-time 个股归属',
      },
      fieldNames: ['date', 'close'],
      rows: priceRows,
    };
    const outFile = path.join(DATA_DIR, `index_${index.code}.json`);
    const bytes = writeCompactJson(outFile, pricePayload);

    const members = await fetchCurrentMembers(index);
    const incoming = members
      .filter((row) => poolCodes.has(String(row.seccode)))
      .map((row) => [
        endDate,
        String(row.dateStr).slice(0, 10),
        index.code,
        index.sector,
        String(row.seccode),
        String(row.secname ?? ''),
        Number(row.weight) || null,
      ]);
    membershipRows = mergeMembershipRows(membershipRows, incoming);
    summary.push({
      indexCode: index.code,
      sector: index.sector,
      priceRows: priceRows.length,
      firstDate: priceRows[0][0],
      lastDate: priceRows.at(-1)[0],
      mainPoolMembers: incoming.length,
      bytes,
    });
    console.log(`${index.code} ${index.name}：价格 ${priceRows.length} 行，主池成分 ${incoming.length} 只`);
    await sleep(250);
  }

  const membershipPayload = {
    meta: {
      source: '国证指数官网 sample-detail/detail 当前样本接口',
      sourceUrl: `${SITE_HOST}/sample-detail/detail`,
      fetchedAt,
      scope: '仅保存 data15tr 主池与 11 个国证行业指数的交集',
      pitPolicy: '接口忽略历史月份；knownAt 使用实际抓取日，sourceDate 单列接口数据日期，严禁向过去回填',
      historicalBackfillAllowed: false,
    },
    fieldNames: ['knownAt', 'sourceDate', 'indexCode', 'sector', 'stockCode', 'stockName', 'weightPct'],
    rows: membershipRows,
  };
  const membershipBytes = writeCompactJson(MEMBERSHIP_FILE, membershipPayload);
  const summaryPayload = {
    meta: { fetchedAt, source: 'fetch_sector_pit.mjs 汇总' },
    indexCount: INDEXES.length,
    membershipSnapshotDates: [...new Set(membershipRows.map((row) => row[0]))].sort(),
    membershipSourceDates: [...new Set(membershipRows.map((row) => row[1]))].sort(),
    assignedMainPoolCodes: [...new Set(membershipRows.map((row) => row[4]))].sort(),
    indices: summary,
    membershipBytes,
  };
  writeCompactJson(path.join(DATA_DIR, 'summary.json'), summaryPayload);
  return summaryPayload;
}

async function main() {
  const summary = await runFetch();
  console.log(`完成：${summary.indexCount} 个行业指数，主池已归属 ${summary.assignedMainPoolCodes.length} 只`);
  console.log(`快照日期：${summary.membershipSnapshotDates.join(', ') || '无'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`抓取失败：${error.message}`);
    process.exitCode = 1;
  });
}
