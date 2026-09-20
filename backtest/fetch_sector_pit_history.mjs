/**
 * 板块历史 PIT 归属官方来源审计。
 *
 * 只验证公开接口是否真的提供历史成分区间，不把当前分类回填到过去。
 * 审计结果落为紧凑 JSON，供阶段准入脚本引用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { INDEXES, MAX_JSON_BYTES } from './fetch_sector_pit.mjs';

export const OUT_FILE = path.resolve('backtest/data_sector_pit/history_source_audit.json');
export const SCRIPT_VERSION = 'fetch-sector-pit-history-v1';
const CNI_HOST = 'https://www.cnindex.com.cn';
const SWS_CLASSIFICATION_URL = 'https://www.swsresearch.com/institute-sw/api/download_center/all_trade_classification_download/?page=1&page_size=100&indextype=%E4%B8%80%E7%BA%A7%E8%A1%8C%E4%B8%9A';
const PROBE_MONTHS = ['2010-06', '2018-12', '2024-12'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchResponse(url, options = {}, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      const response = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(attempt * 1000);
    }
  }
  throw lastError;
}

async function fetchBytes(url, options = {}, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchResponse(url, options, 1);
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(attempt * 1500);
    }
  }
  throw lastError;
}

function stripHtml(value) {
  return value.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
}

export function parseCniAdjustmentResponse(bytes) {
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isZip) return { available: true, format: 'xlsx', message: null };
  const message = new TextDecoder('utf-8').decode(bytes).trim();
  return {
    available: false,
    format: 'text',
    message,
  };
}

export function parseSwsClassificationHtml(html, poolCodes = []) {
  const rows = [...html.matchAll(/<tr>(.*?)<\/tr>/gis)].map((match) =>
    [...match[1].matchAll(/<t[dh][^>]*>(.*?)<\/t[dh]>/gis)].map((cell) => stripHtml(cell[1])),
  ).filter((row) => row.length === 5 && /^\d{6}$/.test(row[1]));
  const pool = new Set(poolCodes);
  const poolRows = rows.filter((row) => pool.has(row[1]));
  const codeCounts = new Map();
  for (const row of rows) codeCounts.set(row[1], (codeCounts.get(row[1]) ?? 0) + 1);
  return {
    rowCount: rows.length,
    distinctCodeCount: codeCounts.size,
    endedRowCount: rows.filter((row) => row[4]).length,
    duplicateCodeCount: [...codeCounts.values()].filter((count) => count > 1).length,
    poolMatchedCount: new Set(poolRows.map((row) => row[1])).size,
    poolRowCount: poolRows.length,
    historicalIntervalsPresent: rows.some((row) => row[4]) || [...codeCounts.values()].some((count) => count > 1),
  };
}

function mainPoolCodes() {
  const dir = path.resolve('backtest/data15tr');
  return fs.readdirSync(dir)
    .map((file) => file.match(/^d_(\d{6})_/)?.[1])
    .filter(Boolean)
    .sort();
}

async function auditCniAdjustment(index) {
  const url = `${CNI_HOST}/sample-detail/download-adjustment?indexcode=${index.code}`;
  const bytes = await fetchBytes(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      Referer: `${CNI_HOST}/module/index-detail.html?indexCode=${index.code}`,
    },
  });
  const parsed = parseCniAdjustmentResponse(bytes);
  return ['国证历史调样', index.code, 'download-adjustment', null, null, parsed.available, parsed.available, parsed.message];
}

async function auditCniHistoricalQuery(index, month) {
  const query = new URLSearchParams({
    indexcode: index.code,
    dateStr: month,
    pageNum: '1',
    rows: '5',
  });
  const url = `${CNI_HOST}/sample-detail/detail?${query}`;
  const response = await fetchResponse(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      Referer: `${CNI_HOST}/module/index-detail.html?indexCode=${index.code}`,
    },
  });
  const payload = await response.json();
  const returnedDate = String(payload?.data?.rows?.[0]?.dateStr ?? '').slice(0, 10) || null;
  const honored = Boolean(returnedDate?.startsWith(month));
  return ['国证历史月份查询', index.code, 'sample-detail/detail', month, returnedDate, true, honored, honored ? null : '请求历史月份但接口返回当前样本'];
}

async function auditSwsClassification(poolCodes) {
  const bytes = await fetchBytes(SWS_CLASSIFICATION_URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      Referer: 'https://www.swsresearch.com/institute_sw/',
      clientType: '4',
      'Accept-Encoding': 'identity',
      Connection: 'close',
    },
  });
  const html = new TextDecoder('gbk').decode(bytes);
  return parseSwsClassificationHtml(html, poolCodes);
}

function writeCompactJson(payload) {
  const content = `${JSON.stringify(payload)}\n`;
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_JSON_BYTES) throw new Error(`历史来源审计 ${bytes} 字节，超过 2MB 红线`);
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, content, 'utf8');
  return bytes;
}

export async function runAudit() {
  const fetchedAt = new Date().toISOString();
  const poolCodes = mainPoolCodes();
  const indices = [{ code: '399311', name: '国证1000', sector: '母指数' }, ...INDEXES];
  const rows = [];
  for (const index of indices) {
    rows.push(await auditCniAdjustment(index));
    console.log(`${index.code} 历史调样：${rows.at(-1)[5] ? '存在' : '不存在'}`);
    await sleep(150);
  }
  for (const month of PROBE_MONTHS) {
    rows.push(await auditCniHistoricalQuery(indices[0], month));
    await sleep(150);
  }
  const sws = await auditSwsClassification(poolCodes);
  rows.push([
    '申万一级行业分类',
    'ALL',
    'all_trade_classification_download',
    null,
    null,
    sws.poolMatchedCount === poolCodes.length,
    sws.historicalIntervalsPresent,
    `主池 ${sws.poolMatchedCount}/${poolCodes.length}；终止记录 ${sws.endedRowCount}；重复代码 ${sws.duplicateCodeCount}`,
  ]);

  const pitCapable = rows.some((row) => row[6] === true);
  const payload = {
    meta: {
      source: '国证指数官网与申万宏源研究官网公开接口',
      fetchedAt,
      script: 'backtest/fetch_sector_pit_history.mjs',
      scriptVersion: SCRIPT_VERSION,
      purpose: '核验历史 PIT 行业归属来源，禁止把当前样本或当前分类回填到历史',
      historicalBackfillAllowed: false,
    },
    fieldNames: ['source', 'indexCode', 'probe', 'requestedDate', 'returnedDate', 'available', 'pitCapable', 'detail'],
    rows,
    summary: {
      pitCapable,
      cniAdjustmentAvailableCount: rows.filter((row) => row[0] === '国证历史调样' && row[5]).length,
      cniHistoricalQueryHonoredCount: rows.filter((row) => row[0] === '国证历史月份查询' && row[6]).length,
      swsClassification: sws,
      requiredStockCount: poolCodes.length,
      conclusion: pitCapable
        ? '发现可提供历史区间的官方来源，需继续解析并交叉校验'
        : '公开接口未提供可用历史区间；保持历史扫描关闭，只允许 knownAt 前向积累',
    },
  };
  writeCompactJson(payload);
  return payload;
}

async function main() {
  const result = await runAudit();
  console.log(`历史 PIT 来源：${result.summary.pitCapable ? '发现候选' : '未发现可用官方历史区间'}`);
  console.log(`审计输出：${OUT_FILE}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`历史来源审计失败：${error.message}`);
    process.exitCode = 1;
  });
}
