/**
 * p1NewsLiveCollector.mjs · A股轮动研究 P1 真实新闻与政策公告采集存证模块
 *
 * 核心职责与安全门禁：
 * 1. 独立保存原始服务端响应内容（.raw 纯文本/字节）与 raw_sha256，严禁仅存二次包装对象；
 * 2. 严格拦截无效响应：HTTP 200 的 HTML 拒绝访问页面、解析失败等严禁标 SUCCESS，绝不冒充零结果；
 * 3. 依据真实分页字段判定终点：存在 next_cursor、has_more 为 true 或页数未完时标 PAGINATION_INCOMPLETE；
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

  // 2. 检查网络错误与 HTML / 格式异常
  let isHtml = isHtmlResponse(rawText);
  let parsedBody = null;
  let parseError = null;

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

  const isFailed = Boolean(networkError || parseError || !rawText);

  // ---------------------------------------------------------------------------
  // 失败分支 (网络失败、HTTP异常、HTML阻断或非合法JSON)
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
      query_date_range: `${yearMonth.replace('-', '')}01-${yearMonth.replace('-', '')}28`,
      endpoint_or_params: endpointOrParams || url,
      pages_planned: 1,
      pages_completed: 0,
      pagination_end: 'FAILED_ABORT',
      records_returned: 0,
      status: 'FAILED',
      pagination_status: 'FAILED',
      coverage_scope: isFullMonth ? 'FULL_MONTH' : 'PARTIAL_WEEK',
      covered_weeks: coveredWeeks,
      is_full_month: isFullMonth,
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
        },
      ],
    };
  }

  // ---------------------------------------------------------------------------
  // 成功解析 JSON：提取记录并依据真实分页字段严格判定终点
  // ---------------------------------------------------------------------------
  let records = [];
  if (recordParser && typeof recordParser === 'function') {
    try {
      records = recordParser(parsedBody);
    } catch (e) {
      records = [];
      parseError = `RECORD_PARSER_ERROR: ${e.message}`;
    }
  } else if (Array.isArray(parsedBody.records)) {
    records = parsedBody.records;
  } else if (Array.isArray(parsedBody.items)) {
    records = parsedBody.items;
  } else if (Array.isArray(parsedBody.data)) {
    records = parsedBody.data;
  }

  // 严格分页状态判定：检查是否仍有下一页未完结
  const hasMore = Boolean(parsedBody.has_more ?? parsedBody.hasMore ?? parsedBody.is_truncated ?? false);
  const nextCursor = parsedBody.next_cursor || parsedBody.nextCursor || parsedBody.cursor_next || null;
  const totalPages = Number(parsedBody.total_pages ?? parsedBody.totalPages ?? 1);
  const currentPage = Number(parsedBody.page ?? parsedBody.page_no ?? 1);
  const declaredLast = parsedBody.is_last_page != null ? Boolean(parsedBody.is_last_page) : (parsedBody.isLastPage != null ? Boolean(parsedBody.isLastPage) : null);

  const hasNextPage = hasMore || nextCursor != null || (totalPages > 1 && currentPage < totalPages) || (declaredLast === false);
  const isLastPage = !hasNextPage;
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
    cursor: parsedBody.cursor || 'live_start',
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
    query_date_range: `${yearMonth.replace('-', '')}01-${yearMonth.replace('-', '')}28`,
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
      has_next_page: hasNextPage,
    },
    pages: [
      {
        page: currentPage,
        cursor: parsedBody.cursor || 'live_start',
        next_cursor: nextCursor,
        is_last_page: isLastPage,
        pagination_end: paginationEnd,
        response_path: relJsonPath,
        response_sha256: actualSha,
        raw_response_path: relRawPath,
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
