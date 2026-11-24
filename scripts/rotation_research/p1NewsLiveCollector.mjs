/**
 * p1NewsLiveCollector.mjs · A股轮动研究 P1 真实新闻与政策公告采集存证模块
 *
 * 核心职责与安全门禁：
 * 1. 独立保存原始服务端响应内容（.raw 纯文本/字节）与 raw_sha256，严禁仅存二次包装对象；
 * 2. 严格拦截无效响应：HTTP 200 的 HTML 拒绝访问页面、业务错误码、未知结构、解析器抛错等一律标 FAILED，绝不冒充零结果；
 * 3. 依据真实分页字段（含顶层与嵌套对象）判定终点：存在 next_cursor、has_more 为 true 或页数未完时标 PAGINATION_INCOMPLETE；
 * 4. 严谨三态区分：全月完成 (COMPLETE)、局部周 (PARTIAL_WEEK)、接口失败 (FAILED)。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function sha256Hex(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * 判断响应文本是否为 HTML（如反爬、封禁、WAF或错误页面）
 */
export function isHtmlResponse(text) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html') || trimmed.startsWith('<?xml')) {
    return true;
  }
  return /<head[\s>]|<body[\s>]|<title[\s>]|403 Forbidden|Access Denied|拒绝访问|频繁/i.test(trimmed);
}

/**
 * 计算自然月起止日期范围（YYYYMMDD-YYYYMMDD）
 */
function buildMonthDateRange(yearMonth) {
  const [yStr, mStr] = String(yearMonth).split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (Number.isInteger(y) && Number.isInteger(m) && m >= 1 && m <= 12) {
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return `${yStr}${mStr.padStart(2, '0')}01-${yStr}${mStr.padStart(2, '0')}${String(lastDay).padStart(2, '0')}`;
  }
  const clean = String(yearMonth).replace('-', '');
  return `${clean}01-${clean}28`;
}

const OK_BUSINESS_CODES = new Set([0, 200, '0', '200', 'OK', 'SUCCESS', 'ok', 'success']);
const FAIL_STATUS_RE = /^(error|fail|failed|denied|forbidden|unauthorized|rejected)$/i;

/**
 * 检查响应 JSON 是否包含业务错误码或错误标志
 */
function detectBusinessError(parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return 'RESPONSE_NOT_JSON_OBJECT';
  }
  if (parsedBody.success === false || parsedBody.ok === false) {
    return `BUSINESS_ERROR_FLAG: ${parsedBody.message || parsedBody.msg || parsedBody.error || 'success=false'}`;
  }
  if (parsedBody.error !== undefined && parsedBody.error !== null && parsedBody.error !== false && parsedBody.error !== '') {
    const errText = typeof parsedBody.error === 'string' ? parsedBody.error : JSON.stringify(parsedBody.error);
    return `BUSINESS_ERROR_FIELD: ${errText}`;
  }
  if (parsedBody.errcode !== undefined && parsedBody.errcode !== null && parsedBody.errcode !== 0 && parsedBody.errcode !== '0') {
    return `BUSINESS_ERRCODE_${parsedBody.errcode}: ${parsedBody.errmsg || parsedBody.message || ''}`.trim();
  }
  if (parsedBody.errno !== undefined && parsedBody.errno !== null && parsedBody.errno !== 0 && parsedBody.errno !== '0') {
    return `BUSINESS_ERRNO_${parsedBody.errno}: ${parsedBody.errmsg || parsedBody.message || ''}`.trim();
  }
  if (parsedBody.code !== undefined && parsedBody.code !== null && !OK_BUSINESS_CODES.has(parsedBody.code)) {
    return `BUSINESS_ERROR_CODE_${parsedBody.code}: ${parsedBody.message || parsedBody.msg || ''}`.trim();
  }
  if (typeof parsedBody.status === 'string' && FAIL_STATUS_RE.test(parsedBody.status.trim())) {
    return `BUSINESS_ERROR_STATUS_${parsedBody.status.trim()}`;
  }
  return null;
}

/**
 * 明确提取记录数组，返回显式成功/失败状态；
 * 异常、业务错误码、未知结构或非数组返回值一律返回 { ok: false }。
 */
export function extractRecordsFromBody(parsedBody, recordParser = null) {
  const bizErr = detectBusinessError(parsedBody);
  if (bizErr) {
    return { ok: false, records: [], error: bizErr };
  }

  if (recordParser != null) {
    if (typeof recordParser !== 'function') {
      return { ok: false, records: [], error: 'RECORD_PARSER_NOT_FUNCTION' };
    }
    try {
      const parsed = recordParser(parsedBody);
      if (Array.isArray(parsed)) {
        return { ok: true, records: parsed, error: null };
      }
      if (parsed && typeof parsed === 'object') {
        if (parsed.ok === false) {
          return { ok: false, records: [], error: parsed.error || 'RECORD_PARSER_RETURNED_FAILURE' };
        }
        if (parsed.ok === true && Array.isArray(parsed.records)) {
          return { ok: true, records: parsed.records, error: null };
        }
      }
      return { ok: false, records: [], error: 'RECORD_PARSER_INVALID_RETURN_TYPE' };
    } catch (e) {
      return { ok: false, records: [], error: `RECORD_PARSER_ERROR: ${e.message}` };
    }
  }

  if (Array.isArray(parsedBody.records)) {
    return { ok: true, records: parsedBody.records, error: null };
  }
  if (Array.isArray(parsedBody.items)) {
    return { ok: true, records: parsedBody.items, error: null };
  }
  if (Array.isArray(parsedBody.data)) {
    return { ok: true, records: parsedBody.data, error: null };
  }
  if (Array.isArray(parsedBody.list)) {
    return { ok: true, records: parsedBody.list, error: null };
  }
  if (parsedBody.data && typeof parsedBody.data === 'object' && !Array.isArray(parsedBody.data)) {
    const nestedBizErr = detectBusinessError(parsedBody.data);
    if (nestedBizErr) {
      return { ok: false, records: [], error: nestedBizErr };
    }
    if (Array.isArray(parsedBody.data.records)) {
      return { ok: true, records: parsedBody.data.records, error: null };
    }
    if (Array.isArray(parsedBody.data.items)) {
      return { ok: true, records: parsedBody.data.items, error: null };
    }
    if (Array.isArray(parsedBody.data.list)) {
      return { ok: true, records: parsedBody.data.list, error: null };
    }
  }

  return { ok: false, records: [], error: 'UNKNOWN_RESPONSE_SCHEMA_NO_RECORDS_ARRAY' };
}

/**
 * 严格规范化分页布尔字段：仅接受布尔值、0/1 及明确真假字符串，未知类型返回失败，严禁静默当成结束
 */
function parseStrictBooleanField(value, fieldName) {
  if (typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (value === 1) return { ok: true, value: true };
    if (value === 0) return { ok: true, value: false };
    return { ok: false, error: `INVALID_PAGINATION_BOOLEAN_${fieldName}: ${value}` };
  }
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === 'true' || norm === '1' || norm === 'yes') return { ok: true, value: true };
    if (norm === 'false' || norm === '0' || norm === 'no') return { ok: true, value: false };
    return { ok: false, error: `INVALID_PAGINATION_BOOLEAN_${fieldName}: ${JSON.stringify(value)}` };
  }
  return { ok: false, error: `INVALID_PAGINATION_BOOLEAN_${fieldName}: unexpected type ${typeof value}` };
}

/**
 * 严格规范化分页正整数字段（page / total_pages 等）
 */
function parseStrictPositiveIntField(value, fieldName) {
  if (typeof value === 'boolean' || value === null || typeof value === 'object') {
    return { ok: false, error: `INVALID_PAGINATION_INT_${fieldName}: unexpected type ${typeof value}` };
  }
  const str = typeof value === 'string' ? value.trim() : String(value);
  if (!/^\d+$/.test(str)) {
    return { ok: false, error: `INVALID_PAGINATION_INT_${fieldName}: ${JSON.stringify(value)}` };
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < 1) {
    return { ok: false, error: `INVALID_PAGINATION_INT_${fieldName}: ${value}` };
  }
  return { ok: true, value: num };
}

/**
 * 严格规范化下一页游标字段
 */
function parseStrictCursorField(value, fieldName) {
  if (value === null || value === undefined || value === '' || value === false) {
    return { ok: true, value: null };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return { ok: true, value: trimmed.length > 0 ? trimmed : null };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, error: `INVALID_PAGINATION_CURSOR_${fieldName}: non-finite number` };
    }
    return { ok: true, value: value === 0 ? null : String(value) };
  }
  return { ok: false, error: `INVALID_PAGINATION_CURSOR_${fieldName}: unexpected type ${typeof value}` };
}

/**
 * 递归/分层提取顶层及常见嵌套容器（data/result/pagination/meta/pageInfo）的分页信号
 * 任意分页字段出现非法类型时返回 { ok: false, error }，绝不默认按分页结束放行
 */
export function extractPaginationInfo(parsedBody) {
  const candidates = [];
  const pushIfObj = (obj) => {
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      candidates.push(obj);
    }
  };

  pushIfObj(parsedBody);
  for (const key of ['data', 'result', 'pagination', 'meta', 'page_info', 'pageInfo', 'pager']) {
    const child = parsedBody?.[key];
    pushIfObj(child);
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      for (const subKey of ['pagination', 'meta', 'page_info', 'pageInfo', 'pager']) {
        pushIfObj(child[subKey]);
      }
    }
  }

  let hasMore = false;
  let nextCursor = null;
  let totalPages = 1;
  let currentPage = 1;
  let declaredLast = null;
  let cursor = 'live_start';

  const moreKeys = ['has_more', 'hasMore', 'has_next', 'hasNext', 'is_truncated', 'isTruncated'];
  const cursorKeys = ['next_cursor', 'nextCursor', 'cursor_next', 'next_page_token', 'nextPageToken', 'next_page', 'nextPage'];
  const totalPageKeys = ['total_pages', 'totalPages', 'page_count', 'pageCount'];
  const curPageKeys = ['page', 'page_no', 'pageNo', 'current_page', 'currentPage'];
  const lastPageKeys = ['is_last_page', 'isLastPage'];

  for (const obj of candidates) {
    for (const k of moreKeys) {
      if (obj[k] !== undefined && obj[k] !== null) {
        const res = parseStrictBooleanField(obj[k], k);
        if (!res.ok) return { ok: false, error: res.error };
        if (res.value === true) hasMore = true;
      }
    }

    for (const k of cursorKeys) {
      if (obj[k] !== undefined) {
        const res = parseStrictCursorField(obj[k], k);
        if (!res.ok) return { ok: false, error: res.error };
        if (res.value !== null) nextCursor = res.value;
      }
    }

    for (const k of totalPageKeys) {
      if (obj[k] !== undefined && obj[k] !== null) {
        const res = parseStrictPositiveIntField(obj[k], k);
        if (!res.ok) return { ok: false, error: res.error };
        if (res.value > totalPages) totalPages = res.value;
      }
    }

    for (const k of curPageKeys) {
      if (obj[k] !== undefined && obj[k] !== null) {
        const res = parseStrictPositiveIntField(obj[k], k);
        if (!res.ok) return { ok: false, error: res.error };
        currentPage = res.value;
      }
    }

    for (const k of lastPageKeys) {
      if (obj[k] !== undefined && obj[k] !== null) {
        const res = parseStrictBooleanField(obj[k], k);
        if (!res.ok) return { ok: false, error: res.error };
        if (res.value === false) declaredLast = false;
        else if (declaredLast === null) declaredLast = true;
      }
    }

    if (obj.cursor != null && obj.cursor !== '' && cursor === 'live_start') {
      cursor = String(obj.cursor);
    }
  }

  const hasNextPage = hasMore || nextCursor !== null || (totalPages > 1 && currentPage < totalPages) || declaredLast === false;
  return {
    ok: true,
    error: null,
    hasMore,
    nextCursor,
    totalPages,
    currentPage,
    declaredLast,
    cursor,
    hasNextPage,
    isLastPage: !hasNextPage,
  };
}

/**
 * 执行真实新闻采集并存证实际请求、原始响应和采集时间
 */
export async function collectNewsQueryLive({
  targetDir,
  sourceId,
  queryId,
  yearMonth,
  url,
  headers = {},
  endpointOrParams = '',
  timeoutMs = 10000,
  isFullMonth = true,
  coveredWeeks = [],
  fetchImpl = globalThis.fetch,
  recordParser = null,
}) {
  const receiptsDir = path.join(targetDir, 'receipts');
  const responsesDir = path.join(receiptsDir, 'responses');
  fs.mkdirSync(responsesDir, { recursive: true });

  const requestedAt = new Date().toISOString();
  const startTime = Date.now();
  const baseName = `resp_${sourceId.toLowerCase()}_${yearMonth.replace('-', '')}_${queryId.toLowerCase()}`;
  const relRawPath = `receipts/responses/${baseName}.raw`.replace(/\\/g, '/');
  const relJsonPath = `receipts/responses/${baseName}.json`.replace(/\\/g, '/');
  const fullRawPath = path.join(targetDir, relRawPath);
  const fullJsonPath = path.join(targetDir, relJsonPath);
  const queryDateRange = buildMonthDateRange(yearMonth);

  const requestMeta = {
    url,
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) StockMarketResearch/1.0',
      ...headers,
    },
    endpoint_or_params: endpointOrParams || url,
    requested_at: requestedAt,
  };

  let httpStatus = null;
  let rawText = '';
  let durationMs = 0;
  let networkError = null;

  try {
    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);

    const res = await fetchImpl(url, {
      method: 'GET',
      headers: requestMeta.headers,
      signal: controller.signal,
    });
    clearTimeout(timeoutTimer);

    durationMs = Date.now() - startTime;
    httpStatus = res.status;

    if (!res.ok) {
      networkError = `HTTP_${httpStatus}_${res.statusText || 'ERROR'}`;
    }
    rawText = await res.text();
  } catch (err) {
    durationMs = Date.now() - startTime;
    networkError = err.name === 'AbortError' ? 'REQUEST_TIMEOUT' : `NETWORK_ERROR: ${err.message}`;
  }

  const collectedAt = new Date().toISOString();

  // 1. 独立保存原始服务端响应内容及其独立 SHA256
  fs.writeFileSync(fullRawPath, rawText || '', 'utf8');
  const rawSha256 = sha256Hex(rawText || '');

  // 2. 检查网络错误、HTML、JSON 解析与记录提取（所有失败统一汇入 FAILED 分支）
  const isHtml = isHtmlResponse(rawText);
  let parsedBody = null;
  let parseError = null;
  let records = [];

  if (!networkError && rawText) {
    if (isHtml) {
      parseError = 'INVALID_HTML_RESPONSE_EXPECTED_JSON';
    } else {
      try {
        parsedBody = JSON.parse(rawText);
        if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
          parseError = 'RESPONSE_NOT_JSON_OBJECT';
        }
      } catch (e) {
        parseError = `JSON_PARSE_ERROR: ${e.message}`;
      }
    }
  }

  let paginationInfo = null;
  if (!networkError && !parseError && parsedBody) {
    const extracted = extractRecordsFromBody(parsedBody, recordParser);
    if (!extracted.ok) {
      parseError = extracted.error;
    } else {
      records = extracted.records;
      paginationInfo = extractPaginationInfo(parsedBody);
      if (!paginationInfo.ok) {
        parseError = paginationInfo.error;
      }
    }
  }

  const isFailed = Boolean(networkError || parseError || !rawText);

  // ---------------------------------------------------------------------------
  // 失败分支 (网络失败、HTTP异常、HTML阻断、非合法JSON、业务错误码、未知结构或解析器异常)
  // ---------------------------------------------------------------------------
  if (isFailed) {
    const failDetail = networkError || parseError || 'EMPTY_RESPONSE';
    const failPayload = {
      is_live_capture: true,
      capture_mode: 'LIVE_COLLECTOR',
      source_id: sourceId,
      query_id: queryId,
      year_month: yearMonth,
      endpoint_or_params: endpointOrParams || url,
      request_meta: requestMeta,
      response_meta: {
        http_status: httpStatus,
        duration_ms: durationMs,
        collected_at: collectedAt,
        raw_response_path: relRawPath,
        raw_response_sha256: rawSha256,
        is_html: isHtml,
        error: failDetail,
      },
      page: 1,
      is_last_page: true,
      pagination_end: 'FAILED_ABORT',
      records: [],
    };

    const failJson = JSON.stringify(failPayload, null, 2);
    fs.writeFileSync(fullJsonPath, failJson, 'utf8');
    const failSha = sha256Hex(failJson);

    return {
      is_live_capture: true,
      capture_mode: 'LIVE_COLLECTOR',
      query_id: queryId,
      source_id: sourceId,
      year_month: yearMonth,
      query_date_range: queryDateRange,
      endpoint_or_params: endpointOrParams || url,
      pages_planned: 1,
      pages_completed: 0,
      pagination_end: 'FAILED_ABORT',
      records_returned: 0,
      status: 'FAILED',
      pagination_status: 'FAILED',
      coverage_scope: isFullMonth ? 'FULL_MONTH' : 'PARTIAL_WEEK',
      covered_weeks: coveredWeeks,
      is_full_month: false,
      raw_response_path: relRawPath,
      raw_response_sha256: rawSha256,
      response_sha256: failSha,
      request_meta: requestMeta,
      response_meta: {
        http_status: httpStatus,
        duration_ms: durationMs,
        collected_at: collectedAt,
        raw_response_path: relRawPath,
        raw_response_sha256: rawSha256,
        is_html: isHtml,
        error: failDetail,
      },
      pages: [
        {
          page: 1,
          status: 'FAILED',
          response_path: relJsonPath,
          response_sha256: failSha,
          raw_response_path: relRawPath,
          raw_response_sha256: rawSha256,
        },
      ],
    };
  }

  // ---------------------------------------------------------------------------
  // 成功提取记录：依据真实分页字段（含顶层与嵌套对象）严格判定终点
  // ---------------------------------------------------------------------------
  const {
    nextCursor,
    totalPages,
    currentPage,
    cursor,
    hasNextPage,
    isLastPage,
  } = paginationInfo;

  const paginationEnd = hasNextPage ? 'HAS_MORE_UNFINISHED' : 'CURSOR_END';

  let status = 'SUCCESS';
  if (records.length === 0) status = 'SUCCESS_ZERO_RESULT';

  let paginationStatus = 'COMPLETE';
  if (hasNextPage) {
    paginationStatus = 'PAGINATION_INCOMPLETE';
  } else if (!isFullMonth) {
    paginationStatus = 'PARTIAL_WEEK';
  }

  const liveResponsePayload = {
    is_live_capture: true,
    capture_mode: 'LIVE_COLLECTOR',
    source_id: sourceId,
    query_id: queryId,
    year_month: yearMonth,
    endpoint_or_params: endpointOrParams || url,
    request_meta: requestMeta,
    response_meta: {
      http_status: httpStatus,
      duration_ms: durationMs,
      collected_at: collectedAt,
      raw_bytes_length: Buffer.byteLength(rawText, 'utf8'),
      raw_response_path: relRawPath,
      raw_response_sha256: rawSha256,
      has_next_page: hasNextPage,
      next_cursor: nextCursor,
      total_pages: totalPages,
    },
    page: currentPage,
    page_no: currentPage,
    cursor,
    next_cursor: nextCursor,
    is_last_page: isLastPage,
    pagination_end: paginationEnd,
    records,
  };

  const responseJson = JSON.stringify(liveResponsePayload, null, 2);
  fs.writeFileSync(fullJsonPath, responseJson, 'utf8');
  const actualSha = sha256Hex(responseJson);

  return {
    is_live_capture: true,
    capture_mode: 'LIVE_COLLECTOR',
    query_id: queryId,
    source_id: sourceId,
    year_month: yearMonth,
    query_date_range: queryDateRange,
    endpoint_or_params: endpointOrParams || url,
    pages_planned: Math.max(1, totalPages),
    pages_completed: currentPage,
    pagination_end: paginationEnd,
    records_returned: records.length,
    status,
    pagination_status: paginationStatus,
    coverage_scope: !isFullMonth ? 'PARTIAL_WEEK' : (hasNextPage ? 'PARTIAL_PAGES' : 'FULL_MONTH'),
    covered_weeks: coveredWeeks,
    is_full_month: isFullMonth && !hasNextPage,
    raw_response_path: relRawPath,
    raw_response_sha256: rawSha256,
    response_sha256: actualSha,
    request_meta: requestMeta,
    response_meta: {
      http_status: httpStatus,
      duration_ms: durationMs,
      collected_at: collectedAt,
      raw_bytes_length: Buffer.byteLength(rawText, 'utf8'),
      raw_response_path: relRawPath,
      raw_response_sha256: rawSha256,
      has_next_page: hasNextPage,
    },
    pages: [
      {
        page: currentPage,
        cursor,
        next_cursor: nextCursor,
        is_last_page: isLastPage,
        pagination_end: paginationEnd,
        response_path: relJsonPath,
        response_sha256: actualSha,
        raw_response_path: relRawPath,
        raw_response_sha256: rawSha256,
        status,
      },
    ],
  };
}

export function persistQueryReceipts(targetDir, receipts) {
  const receiptsDir = path.join(targetDir, 'receipts');
  fs.mkdirSync(receiptsDir, { recursive: true });
  const receiptJsonPath = path.join(receiptsDir, 'query_receipts.json');
  fs.writeFileSync(receiptJsonPath, JSON.stringify(receipts, null, 2) + '\n', 'utf8');
  return receiptJsonPath;
}
