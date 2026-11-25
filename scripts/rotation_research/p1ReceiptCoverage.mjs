/**
 * P1 真实查询回执加载、逐页响应内容校验、覆盖表派生与全来源逐月对账模块
 *
 * 职责边界：
 * 1. 离线入口仅消费已落盘的真实查询回执快照（receipts/query_receipts.json），严禁按月份凭空生成 SUCCESS/COMPLETE；
 * 2. 回执必须携带逐页响应文件路径、页码/游标、响应 SHA256 及分页终点；加载时实际读取响应文件、计算 SHA256 并与声明值逐项比对；
 * 3. 校验请求来源、月份、参数、分页连续性（拒绝缺中间页/重复页）与分页终点；从真实响应内容解析返回数量，绝不盲信回执计数；
 * 4. 通过 source_id + query_id 将响应记录与 events.csv 明细逐条关联核对；缺文件、哈希冲突、元数据不匹配或分页不完整均不得 COMPLETE；
 * 5. 回执与逐页响应文件纳入计算前冻结清单（frozen_inputs.json）；无外部快照月份如实标 MISSING_RECEIPT，不补造证据。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractPaginationInfo, validateRecordDatesAgainstMonth } from './p1NewsLiveCollector.mjs';

export const NEWS_PACKAGES = ['N1_POLICY', 'N2_EPAPER', 'N3_MACRO_STATS', 'N4_ANNOUNCEMENTS'];

const SHA256_RE = /^[a-f0-9]{64}$/i;
// 模块私有不可伪造令牌：严禁外部 JSON/对象/数组通过自带 verification 字段绕过磁盘真实响应核验
const DISK_VERIFIED_TOKEN = Symbol('P1_DISK_VERIFIED_TOKEN');

/**
 * 计算 Buffer 或字符串的 SHA256 十六进制摘要
 */
export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * 计算多页响应的确定性聚合哈希（单页直接等于该页哈希，多页为各页哈希换行拼接的 SHA256）
 */
export function computeAggregateResponseSha256(pageHashes = []) {
  if (!Array.isArray(pageHashes) || pageHashes.length === 0) return '';
  if (pageHashes.length === 1) return pageHashes[0];
  return sha256Hex(pageHashes.join('\n'));
}

/**
 * 规范化单页响应描述
 */
function normalizeReceiptPages(raw) {
  const rawPages = Array.isArray(raw?.pages)
    ? raw.pages
    : (Array.isArray(raw?.response_pages) ? raw.response_pages : null);

  const topRawPath = String(raw?.raw_response_path ?? raw?.rawResponsePath ?? raw?.response_meta?.raw_response_path ?? '').trim();
  const topRawSha = String(raw?.raw_response_sha256 ?? raw?.rawResponseSha256 ?? raw?.response_meta?.raw_response_sha256 ?? '').trim();

  if (rawPages) {
    return rawPages.map((p, idx) => ({
      page: p.page != null ? Number(p.page) : (p.page_no != null ? Number(p.page_no) : (p.pageNo != null ? Number(p.pageNo) : idx + 1)),
      cursor: p.cursor != null ? String(p.cursor) : '',
      nextCursor: p.next_cursor != null ? String(p.next_cursor) : (p.nextCursor != null ? String(p.nextCursor) : null),
      isLastPage: p.is_last_page != null ? Boolean(p.is_last_page) : (p.isLastPage != null ? Boolean(p.isLastPage) : null),
      responsePath: String(p.response_path ?? p.responsePath ?? '').trim(),
      responseSha256: String(p.response_sha256 ?? p.responseSha256 ?? '').trim(),
      rawResponsePath: String(p.raw_response_path ?? p.rawResponsePath ?? (rawPages.length === 1 ? topRawPath : '')).trim(),
      rawResponseSha256: String(p.raw_response_sha256 ?? p.rawResponseSha256 ?? (rawPages.length === 1 ? topRawSha : '')).trim(),
      paginationEnd: String(p.pagination_end ?? p.paginationEnd ?? '').trim(),
      status: String(p.status ?? '').trim(),
    }));
  }

  const singlePath = String(raw?.response_path ?? raw?.responsePath ?? '').trim();
  if (singlePath) {
    return [{
      page: Number(raw?.page ?? 1),
      cursor: String(raw?.cursor ?? ''),
      nextCursor: raw?.next_cursor != null ? String(raw.next_cursor) : (raw?.nextCursor != null ? String(raw.nextCursor) : null),
      isLastPage: raw?.is_last_page != null ? Boolean(raw.is_last_page) : true,
      responsePath: singlePath,
      responseSha256: String(raw?.response_sha256 ?? raw?.responseSha256 ?? '').trim(),
      rawResponsePath: topRawPath,
      rawResponseSha256: topRawSha,
      paginationEnd: String(raw?.pagination_end ?? raw?.paginationEnd ?? '').trim(),
      status: String(raw?.status ?? '').trim(),
    }];
  }

  return [];
}

/**
 * 规范化查询回执记录结构（兼容数组与对象入参）
 */
export function normalizeQueryReceipts(qRows = []) {
  return qRows.map(q => {
    if (Array.isArray(q)) {
      if (q.length >= 12) {
        return {
          queryId: String(q[0] ?? ''),
          sourceId: String(q[1] ?? ''),
          yearMonth: String(q[2] ?? '') || null,
          queryDateRange: String(q[3] ?? ''),
          endpointOrParams: String(q[4] ?? ''),
          pagesPlanned: Number(q[5] ?? 0),
          pagesCompleted: Number(q[6] ?? 0),
          paginationEnd: String(q[7] ?? ''),
          recordsReturned: Number(q[8] ?? 0),
          status: String(q[9] ?? ''),
          paginationStatus: String(q[10] ?? ''),
          responseSha256: String(q[11] ?? ''),
          pages: Array.isArray(q[12]) ? normalizeReceiptPages({ pages: q[12] }) : [],
          verification: null,
        };
      }
      if (q.length >= 10) {
        return {
          queryId: String(q[0] ?? ''),
          sourceId: String(q[1] ?? ''),
          yearMonth: String(q[2] ?? '') || null,
          queryDateRange: String(q[3] ?? ''),
          endpointOrParams: String(q[4] ?? ''),
          pagesPlanned: Number(q[5] ?? 0),
          pagesCompleted: Number(q[6] ?? 0),
          paginationEnd: '',
          recordsReturned: Number(q[7] ?? 0),
          status: String(q[8] ?? ''),
          paginationStatus: String(q[9] ?? ''),
          responseSha256: '',
          pages: [],
          verification: null,
        };
      }
      const st = String(q[5] ?? '');
      const isUnavail = st === 'UNAVAILABLE' || st === 'UNAVAILABLE_MISSING_ARCHIVE';
      return {
        queryId: String(q[0] ?? ''),
        sourceId: String(q[1] ?? ''),
        yearMonth: null,
        queryDateRange: String(q[2] ?? ''),
        endpointOrParams: String(q[3] ?? ''),
        pagesPlanned: isUnavail ? 0 : 1,
        pagesCompleted: (st === 'SUCCESS' || st === 'SUCCESS_ZERO_RESULT') ? 1 : 0,
        paginationEnd: '',
        recordsReturned: Number(q[4] ?? 0),
        status: st,
        paginationStatus: String(q[6] ?? ((st === 'SUCCESS' || st === 'SUCCESS_ZERO_RESULT') ? 'COMPLETE' : st)),
        responseSha256: '',
        pages: [],
        verification: null,
      };
    }
    return {
      queryId: String(q.query_id ?? q.queryId ?? ''),
      sourceId: String(q.source_id ?? q.sourceId ?? ''),
      yearMonth: String(q.year_month ?? q.yearMonth ?? '') || null,
      queryDateRange: String(q.query_date_range ?? q.queryDateRange ?? ''),
      endpointOrParams: String(q.endpoint_or_params ?? q.endpointOrParams ?? ''),
      pagesPlanned: q.pages_planned != null ? Number(q.pages_planned) : (q.pagesPlanned != null ? Number(q.pagesPlanned) : 0),
      pagesCompleted: q.pages_completed != null ? Number(q.pages_completed) : (q.pagesCompleted != null ? Number(q.pagesCompleted) : 0),
      paginationEnd: String(q.pagination_end ?? q.paginationEnd ?? ''),
      recordsReturned: Number(q.records_returned ?? q.recordsReturned ?? 0),
      status: String(q.status ?? ''),
      paginationStatus: String(q.pagination_status ?? q.paginationStatus ?? ''),
      coverageScope: String(q.coverage_scope ?? q.coverageScope ?? ''),
      isFullMonth: q.is_full_month != null ? Boolean(q.is_full_month) : (q.isFullMonth != null ? Boolean(q.isFullMonth) : true),
      coveredWeeks: Array.isArray(q.covered_weeks ?? q.coveredWeeks) ? (q.covered_weeks ?? q.coveredWeeks) : [],
      fixtureMode: String(q.fixture_mode ?? q.fixtureMode ?? ''),
      isTestFixture: Boolean(q.is_test_fixture ?? q.isTestFixture ?? (q.fixture_mode || q.fixtureMode)),
      isLiveCapture: Boolean(q.is_live_capture ?? q.isLiveCapture ?? (q.capture_mode === 'LIVE_COLLECTOR')),
      rawResponsePath: String(q.raw_response_path ?? q.rawResponsePath ?? q.response_meta?.raw_response_path ?? '').trim(),
      rawResponseSha256: String(q.raw_response_sha256 ?? q.rawResponseSha256 ?? q.response_meta?.raw_response_sha256 ?? '').trim(),
      responseSha256: String(q.response_sha256 ?? q.responseSha256 ?? ''),
      pages: normalizeReceiptPages(q),
      // 显式丢弃外部输入携带的任何 verification 状态，禁止从 JSON/对象/数组继承验证结果
      verification: null,
    };
  });
}

/**
 * 规范化事件记录结构（携带 source_id 与 query_id 追溯键）
 */
export function normalizeEvents(evRows = []) {
  return evRows.map(e => {
    if (Array.isArray(e)) {
      return {
        eventId: String(e[0] ?? ''),
        time: String(e[5] ?? ''),
        category: String(e[3] ?? ''),
        sourceId: String(e[11] ?? 'N1_POLICY'),
        queryId: String(e[12] ?? ''),
      };
    }
    return {
      eventId: String(e.event_id ?? e.eventId ?? ''),
      time: String(e.public_time ?? e.time ?? ''),
      category: String(e.category ?? ''),
      sourceId: String(e.source_id ?? e.sourceId ?? 'N1_POLICY'),
      queryId: String(e.query_id ?? e.queryId ?? ''),
    };
  });
}

/**
 * 校验单条回执的逐页真实响应文件：
 * 1. 实际读取每页响应文件并重算 SHA256，逐页核对声明哈希与聚合哈希；
 * 2. 校验来源、月份、请求参数、页码连续性（1..pagesPlanned 不可缺中间页或重复）、游标链与分页终点；
 * 3. 从响应体解析真实返回记录数与记录级 source_id/query_id/event_id，禁止盲信回执 records_returned。
 */
export function verifyReceiptAgainstDisk(q, targetDir, { allowFixtures = false } = {}) {
  const fail = (reason, detail) => ({
    verified: false,
    reason,
    detail,
    parsedRecordsCount: null,
    verifiedResponsePaths: [],
    recordEventIds: [],
    actualPageHashes: [],
  });

  if (!allowFixtures && (q.isTestFixture || q.fixtureMode)) {
    return fail('SYNTHETIC_FIXTURE_REJECTED', '正式入口默认拒绝合成测试夹具回执，必须由真实网络采集生成');
  }

  if (!targetDir || !fs.existsSync(targetDir)) {
    return fail('MISSING_TARGET_DIR', '未提供有效的快照根目录，无法读取响应文件');
  }
  if (!q.queryId || !q.sourceId || !q.yearMonth) {
    return fail('INVALID_RECEIPT_KEY', '回执缺少 query_id / source_id / year_month');
  }
  if (!q.endpointOrParams || !q.endpointOrParams.trim()) {
    return fail('MISSING_REQUEST_PARAMS', '回执缺少 endpoint_or_params');
  }
  if (!Number.isInteger(q.pagesPlanned) || q.pagesPlanned < 1) {
    return fail('INVALID_PAGES_PLANNED', `pages_planned 非法: ${q.pagesPlanned}`);
  }
  if (!Number.isInteger(q.pagesCompleted) || q.pagesCompleted < q.pagesPlanned) {
    return fail('PAGINATION_INCOMPLETE', `pages_completed(${q.pagesCompleted}) < pages_planned(${q.pagesPlanned})`);
  }
  if (!Array.isArray(q.pages) || q.pages.length === 0) {
    return fail('MISSING_RESPONSE_FILES', '回执未声明任何逐页响应文件路径');
  }
  if (q.pages.length !== q.pagesPlanned) {
    return fail('PAGINATION_INCOMPLETE', `响应页数(${q.pages.length})与计划页数(${q.pagesPlanned})不一致`);
  }

  // 检查页码严格连续 1..pagesPlanned（防止缺中间页或重复页）
  const sortedPages = [...q.pages].sort((a, b) => a.page - b.page);
  for (let i = 0; i < sortedPages.length; i++) {
    if (sortedPages[i].page !== i + 1) {
      return fail('PAGINATION_GAP', `分页不连续：期望第 ${i + 1} 页，实际第 ${sortedPages[i].page} 页`);
    }
  }

  const resolvedRoot = path.resolve(targetDir);
  const actualPageHashes = [];
  const verifiedResponsePaths = [];
  const recordEventIds = [];
  let parsedRecordsCount = 0;
  let prevNextCursor = null;

  for (let i = 0; i < sortedPages.length; i++) {
    const p = sortedPages[i];
    if (!p.responsePath) {
      return fail('MISSING_RESPONSE_PATH', `第 ${p.page} 页缺少响应文件路径`);
    }
    if (path.isAbsolute(p.responsePath)) {
      return fail('INVALID_RESPONSE_PATH', `第 ${p.page} 页响应路径必须为相对路径: ${p.responsePath}`);
    }
    const fullPath = path.resolve(resolvedRoot, p.responsePath);
    if (!fullPath.startsWith(resolvedRoot + path.sep)) {
      return fail('INVALID_RESPONSE_PATH', `第 ${p.page} 页响应路径越界: ${p.responsePath}`);
    }
    if (!fs.existsSync(fullPath)) {
      return fail('RESPONSE_FILE_NOT_FOUND', `第 ${p.page} 页响应文件不存在: ${p.responsePath}`);
    }
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size === 0) {
      return fail('EMPTY_RESPONSE_FILE', `第 ${p.page} 页响应文件为空: ${p.responsePath}`);
    }

    const rawBuf = fs.readFileSync(fullPath);
    const actualSha = sha256Hex(rawBuf);
    if (!SHA256_RE.test(p.responseSha256)) {
      return fail('INVALID_PAGE_HASH_FORMAT', `第 ${p.page} 页响应哈希格式非法`);
    }
    if (actualSha.toLowerCase() !== p.responseSha256.toLowerCase()) {
      return fail('RESPONSE_HASH_MISMATCH', `第 ${p.page} 页响应文件 SHA256 冲突 (声明 ${p.responseSha256}, 实际 ${actualSha})`);
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBuf.toString('utf8'));
    } catch (err) {
      return fail('RESPONSE_PARSE_ERROR', `第 ${p.page} 页响应文件非合法 JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fail('RESPONSE_SCHEMA_ERROR', `第 ${p.page} 页响应体必须为 JSON 对象`);
    }

    if (!allowFixtures && (parsed.fixture_mode || parsed.fixtureMode || parsed.is_test_fixture || parsed.isTestFixture)) {
      return fail('SYNTHETIC_FIXTURE_REJECTED', '正式入口默认拒绝合成测试夹具响应体，必须由真实网络采集生成');
    }

    // 校验原始服务端响应文件 (.raw) 的路径、存在性与 SHA256 哈希
    const parsedRawPath = String(parsed.response_meta?.raw_response_path ?? parsed.raw_response_path ?? parsed.rawResponsePath ?? '').trim();
    const parsedRawSha = String(parsed.response_meta?.raw_response_sha256 ?? parsed.raw_response_sha256 ?? parsed.rawResponseSha256 ?? '').trim();
    const pageRawPath = String(p.rawResponsePath ?? '').trim();
    const pageRawSha = String(p.rawResponseSha256 ?? '').trim();
    const isLivePage = Boolean(q.isLiveCapture || parsed.is_live_capture || parsed.capture_mode === 'LIVE_COLLECTOR');

    if (pageRawPath && parsedRawPath && pageRawPath.replace(/\\/g, '/') !== parsedRawPath.replace(/\\/g, '/')) {
      return fail('RAW_RESPONSE_METADATA_MISMATCH', `第 ${p.page} 页原始响应路径(${pageRawPath})与包装体(${parsedRawPath})不一致`);
    }
    if (pageRawSha && parsedRawSha && pageRawSha.toLowerCase() !== parsedRawSha.toLowerCase()) {
      return fail('RAW_RESPONSE_METADATA_MISMATCH', `第 ${p.page} 页原始响应哈希(${pageRawSha})与包装体(${parsedRawSha})不一致`);
    }

    const effectiveRawPath = (pageRawPath || parsedRawPath || (sortedPages.length === 1 ? String(q.rawResponsePath || '').trim() : '')).replace(/\\/g, '/');
    const effectiveRawSha = (pageRawSha || parsedRawSha || (sortedPages.length === 1 ? String(q.rawResponseSha256 || '').trim() : '')).trim();

    if (isLivePage || effectiveRawPath || effectiveRawSha) {
      if (!effectiveRawPath) {
        return fail('MISSING_RAW_RESPONSE_PATH', `第 ${p.page} 页真实采集缺少原始响应文件路径 raw_response_path`);
      }
      if (path.isAbsolute(effectiveRawPath)) {
        return fail('INVALID_RAW_RESPONSE_PATH', `第 ${p.page} 页原始响应路径必须为相对路径: ${effectiveRawPath}`);
      }
      const fullRawPath = path.resolve(resolvedRoot, effectiveRawPath);
      if (!fullRawPath.startsWith(resolvedRoot + path.sep)) {
        return fail('INVALID_RAW_RESPONSE_PATH', `第 ${p.page} 页原始响应路径越界: ${effectiveRawPath}`);
      }
      if (!fs.existsSync(fullRawPath) || !fs.statSync(fullRawPath).isFile()) {
        return fail('RAW_RESPONSE_FILE_NOT_FOUND', `第 ${p.page} 页原始响应文件不存在: ${effectiveRawPath}`);
      }
      if (!SHA256_RE.test(effectiveRawSha)) {
        return fail('INVALID_RAW_HASH_FORMAT', `第 ${p.page} 页原始响应缺少合法 64 位 raw_response_sha256`);
      }
      const rawFileBuf = fs.readFileSync(fullRawPath);
      const actualRawSha = sha256Hex(rawFileBuf);
      if (actualRawSha.toLowerCase() !== effectiveRawSha.toLowerCase()) {
        return fail('RAW_RESPONSE_HASH_MISMATCH', `第 ${p.page} 页原始响应文件 SHA256 冲突 (声明 ${effectiveRawSha}, 实际 ${actualRawSha})`);
      }
      // 对真实采集原始 JSON 内容复核嵌套分页（如 searchVO.totalpage）：
      // 中间页允许 hasNextPage=true（校验后续页衔接与总页数），仅末页严格要求无下一页
      const isLastRawPage = i === sortedPages.length - 1;
      try {
        const rawParsed = JSON.parse(rawFileBuf.toString('utf8'));
        if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
          const rawPag = extractPaginationInfo(rawParsed);
          if (!rawPag.ok) return fail('RAW_PAGINATION_INVALID', `第 ${p.page} 页原始响应分页结构非法: ${rawPag.error}`);
          if (rawPag.totalPages > q.pagesCompleted || rawPag.totalPages > sortedPages.length) {
            return fail('PAGINATION_INCOMPLETE', `第 ${p.page} 页原始响应声明共 ${rawPag.totalPages} 页，实际仅完成 ${q.pagesCompleted} 页`);
          }
          if (isLastRawPage && rawPag.hasNextPage) {
            return fail('PAGINATION_INCOMPLETE', `末页(第 ${p.page} 页)原始响应仍声明存在下一页 (hasNextPage=true, nextCursor=${rawPag.nextCursor ?? 'null'})`);
          }
          if (!isLastRawPage && rawPag.nextCursor) {
            const nextPageObj = sortedPages[i + 1];
            if (nextPageObj && nextPageObj.cursor && nextPageObj.cursor !== rawPag.nextCursor) {
              return fail('PAGINATION_CURSOR_MISMATCH', `第 ${p.page} 页原始响应 nextCursor(${rawPag.nextCursor})与第 ${nextPageObj.page} 页游标(${nextPageObj.cursor})不衔接`);
            }
          }
        }
      } catch {
        // 非 JSON 原始文本由上游 FAILED 分支处理
      }
      verifiedResponsePaths.push(effectiveRawPath);
    }

    // 校验响应内容中的来源、查询键、月份、请求参数、页码与游标链
    const respSource = String(parsed.source_id ?? parsed.sourceId ?? '');
    const respQueryId = String(parsed.query_id ?? parsed.queryId ?? '');
    const respYm = String(parsed.year_month ?? parsed.yearMonth ?? '');
    const respParams = String(parsed.endpoint_or_params ?? parsed.endpointOrParams ?? '');
    const respPage = parsed.page != null ? Number(parsed.page) : (parsed.page_no != null ? Number(parsed.page_no) : null);

    if (respSource !== q.sourceId) {
      return fail('RESPONSE_METADATA_MISMATCH', `第 ${p.page} 页响应 source_id(${respSource}) 与回执(${q.sourceId})不一致`);
    }
    if (respQueryId !== q.queryId) {
      return fail('RESPONSE_METADATA_MISMATCH', `第 ${p.page} 页响应 query_id(${respQueryId}) 与回执(${q.queryId})不一致`);
    }
    if (respYm !== q.yearMonth) {
      return fail('RESPONSE_METADATA_MISMATCH', `第 ${p.page} 页响应 year_month(${respYm}) 与回执(${q.yearMonth})不一致`);
    }
    if (respParams !== q.endpointOrParams) {
      return fail('RESPONSE_METADATA_MISMATCH', `第 ${p.page} 页响应请求参数与回执不一致`);
    }
    if (respPage !== p.page) {
      return fail('RESPONSE_PAGE_MISMATCH', `第 ${p.page} 页响应页码(${respPage})不匹配`);
    }

    // 游标连续性校验（若前页声明 next_cursor，后页 cursor 必须衔接）
    const respCursor = parsed.cursor != null ? String(parsed.cursor) : p.cursor;
    const respNextCursor = parsed.next_cursor !== undefined ? parsed.next_cursor : (parsed.nextCursor !== undefined ? parsed.nextCursor : p.nextCursor);
    if (i > 0 && prevNextCursor) {
      if (respCursor !== prevNextCursor) {
        return fail('PAGINATION_CURSOR_MISMATCH', `第 ${p.page} 页游标(${respCursor})与前页 next_cursor(${prevNextCursor})不衔接`);
      }
    }
    prevNextCursor = respNextCursor ? String(respNextCursor) : null;

    // 末页分页终点校验
    const isLast = i === sortedPages.length - 1;
    if (isLast) {
      const endMarker = String(parsed.pagination_end ?? parsed.paginationEnd ?? p.paginationEnd ?? q.paginationEnd ?? '').trim();
      const respIsLast = parsed.is_last_page !== undefined ? Boolean(parsed.is_last_page) : (p.isLastPage !== null ? p.isLastPage : true);
      if (!endMarker || !respIsLast || (respNextCursor !== null && respNextCursor !== '' && respNextCursor !== undefined)) {
        return fail('PAGINATION_END_MISSING', `末页缺少有效分页终点或仍存在未消费游标`);
      }
    }

    // 从真实响应体解析返回记录数组与逐条关联键
    const records = Array.isArray(parsed.records)
      ? parsed.records
      : (Array.isArray(parsed.items) ? parsed.items : (Array.isArray(parsed.data) ? parsed.data : null));
    if (!Array.isArray(records)) {
      return fail('RESPONSE_RECORDS_INVALID', `第 ${p.page} 页响应缺少 records/items/data 数组`);
    }

    const dateCheck = validateRecordDatesAgainstMonth(records, q.yearMonth);
    if (!dateCheck.ok) {
      return fail('RECORD_DATE_OUT_OF_MONTH_RANGE', `第 ${p.page} 页${dateCheck.error}`);
    }
    for (const rec of records) {
      if (rec && typeof rec === 'object') {
        const recSource = rec.source_id ?? rec.sourceId;
        const recQueryId = rec.query_id ?? rec.queryId;
        if (recSource != null && String(recSource) !== q.sourceId) {
          return fail('RECORD_KEY_MISMATCH', `响应记录 source_id(${recSource}) 与回执(${q.sourceId})冲突`);
        }
        if (recQueryId != null && String(recQueryId) !== q.queryId) {
          return fail('RECORD_KEY_MISMATCH', `响应记录 query_id(${recQueryId}) 与回执(${q.queryId})冲突`);
        }
        const evId = rec.event_id ?? rec.eventId;
        if (evId) recordEventIds.push(String(evId));
      }
    }

    parsedRecordsCount += records.length;
    actualPageHashes.push(actualSha);
    verifiedResponsePaths.push(p.responsePath.replace(/\\/g, '/'));
  }

  // 校验回执级响应哈希（必须与实际逐页响应哈希或聚合哈希一致）
  const expectedAggSha = computeAggregateResponseSha256(actualPageHashes);
  if (!SHA256_RE.test(q.responseSha256)) {
    return fail('INVALID_RECEIPT_HASH_FORMAT', '回执缺少 64 位 response_sha256');
  }
  if (q.responseSha256.toLowerCase() !== expectedAggSha.toLowerCase()) {
    return fail('RECEIPT_HASH_MISMATCH', `回执聚合 response_sha256 与逐页响应内容不符 (声明 ${q.responseSha256}, 实算 ${expectedAggSha})`);
  }

  // 校验从响应解析出的真实条数与回执声明条数一致
  if (parsedRecordsCount !== q.recordsReturned) {
    return fail('RECORD_COUNT_MISMATCH', `响应解析记录数(${parsedRecordsCount})与回执声明 records_returned(${q.recordsReturned})不一致`);
  }

  return {
    [DISK_VERIFIED_TOKEN]: true,
    verified: true,
    reason: 'OK',
    detail: `已核验 ${sortedPages.length} 页真实响应文件，解析 ${parsedRecordsCount} 条记录`,
    parsedRecordsCount,
    verifiedResponsePaths,
    recordEventIds,
    actualPageHashes,
  };
}

/**
 * 收集目标目录下需要纳入冻结清单的回执与响应文件相对路径
 */
export function collectReceiptFrozenPaths(targetDir) {
  const receiptJsonRel = 'receipts/query_receipts.json';
  const receiptJsonPath = path.join(targetDir, receiptJsonRel);
  if (!fs.existsSync(receiptJsonPath)) return [];

  const relSet = new Set([receiptJsonRel]);
  const addRel = (relPath) => {
    const clean = String(relPath || '').trim().replace(/\\/g, '/');
    if (clean && !path.isAbsolute(clean)) {
      relSet.add(clean);
    }
  };

  const parsed = JSON.parse(fs.readFileSync(receiptJsonPath, 'utf8'));
  const rawList = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.receipts) ? parsed.receipts : []);
  const normalized = normalizeQueryReceipts(rawList);
  for (const q of normalized) {
    addRel(q.rawResponsePath);
    for (const p of q.pages) {
      addRel(p.responsePath);
      addRel(p.rawResponsePath);
      if (p.responsePath && !path.isAbsolute(p.responsePath)) {
        const fullPagePath = path.join(targetDir, p.responsePath);
        if (fs.existsSync(fullPagePath) && fs.statSync(fullPagePath).isFile()) {
          try {
            const pageObj = JSON.parse(fs.readFileSync(fullPagePath, 'utf8'));
            addRel(pageObj?.response_meta?.raw_response_path ?? pageObj?.raw_response_path ?? pageObj?.rawResponsePath);
          } catch {
            // 忽略解析异常，由读盘校验阶段拦截
          }
        }
      }
    }
  }
  return [...relSet].sort();
}

/**
 * 按来源与自然月匹配查询回执
 */
export function findMatchedReceipts(qList, pkg, ym) {
  return qList.filter(q => {
    const matchSource = q.sourceId === pkg || q.sourceId === pkg.split('_')[0];
    if (!matchSource) return false;
    if (q.yearMonth) {
      return q.yearMonth === ym;
    }
    if (q.queryDateRange && q.queryDateRange.includes('-')) {
      const [startYm, endYm] = q.queryDateRange.split('-');
      const startClean = startYm.replace(/-/g, '').slice(0, 6);
      const endClean = endYm.replace(/-/g, '').slice(0, 6);
      const curClean = ym.replace(/-/g, '').slice(0, 6);
      return curClean >= startClean && curClean <= endClean;
    }
    return false;
  });
}

/**
 * 判断一条回执是否具备可核验的真实完成证据（成功状态 + 分页完整 + 逐页响应文件实算哈希与内容校验通过）
 * 严格门禁：
 * 1. 默认拒绝合成测试夹具（allowFixtures=false），必须由真实网络接口采集产出；
 * 2. 局部周覆盖 (PARTIAL_WEEK) 或非全月覆盖 (isFullMonth === false) 严禁认定为全月完成。
 */
export function isReceiptConfirmedComplete(q, { allowFixtures = false } = {}) {
  if (!allowFixtures && (q.isTestFixture || q.fixtureMode)) {
    return false;
  }
  if (q.coverageScope === 'PARTIAL_WEEK' || q.isFullMonth === false || q.paginationStatus === 'PARTIAL_WEEK') {
    return false;
  }
  const validStatus = q.status === 'SUCCESS' || q.status === 'SUCCESS_ZERO_RESULT';
  const validPagination = q.paginationStatus === 'COMPLETE' && q.pagesPlanned >= 1 && q.pagesCompleted >= q.pagesPlanned;
  const hasSnapshotProof = SHA256_RE.test(q.responseSha256) && q.paginationEnd.trim().length > 0;
  const diskVerified = Boolean(q.verification && q.verification[DISK_VERIFIED_TOKEN] === true && q.verification.verified === true);
  return validStatus && validPagination && hasSnapshotProof && diskVerified;
}

/**
 * 为回执列表附加磁盘响应文件实测校验结果
 * 每次调用均强制重新读取响应文件并核验哈希与内容，绝不信任外部自带或历史缓存的 verification 字段
 */
export function attachDiskVerifications(qList, targetDir = null, { allowFixtures = false } = {}) {
  return qList.map(q => {
    if (!targetDir) {
      return {
        ...q,
        verification: {
          verified: false,
          reason: 'UNVERIFIED_NO_RESPONSE_FILES',
          detail: '未提供真实响应快照目录，禁止仅凭哈希字符串或自报状态认定 COMPLETE',
          parsedRecordsCount: null,
          verifiedResponsePaths: [],
          recordEventIds: [],
          actualPageHashes: [],
        },
      };
    }
    return {
      ...q,
      verification: verifyReceiptAgainstDisk(q, targetDir, { allowFixtures }),
    };
  });
}

/**
 * 离线读取目标目录中真实存在的查询回执快照，并逐页校验磁盘响应文件（不凭空补造）
 */
export function loadPersistedQueryReceipts(targetDir, { allowFixtures = false } = {}) {
  const receiptJsonPath = path.join(targetDir, 'receipts', 'query_receipts.json');
  if (fs.existsSync(receiptJsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(receiptJsonPath, 'utf8'));
    const rawList = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.receipts) ? parsed.receipts : []);
    return attachDiskVerifications(normalizeQueryReceipts(rawList), targetDir, { allowFixtures });
  }
  return [];
}

/**
 * 校对已验证回执与事件明细的 source_id + query_id 关联一致性
 */
function reconcileConfirmedReceiptsWithMonthEvents(confirmedReceipts, actualEvents) {
  const confirmedByQueryId = new Map();
  for (const q of confirmedReceipts) {
    confirmedByQueryId.set(q.queryId, q);
  }

  // 每条事件明细的 query_id 必须归属某条已验证回执
  for (const ev of actualEvents) {
    if (!ev.queryId || !confirmedByQueryId.has(ev.queryId)) {
      return {
        ok: false,
        reason: `事件 ${ev.eventId} 的 query_id(${ev.queryId || 'EMPTY'}) 未关联到已验证回执`,
      };
    }
  }

  // 每条已验证回执的解析记录数与 event_id 必须与事件明细一一对应
  for (const q of confirmedReceipts) {
    const linkedEvents = actualEvents.filter(e => e.sourceId === q.sourceId && e.queryId === q.queryId);
    const parsedCount = q.verification?.parsedRecordsCount;
    if (parsedCount !== linkedEvents.length) {
      return {
        ok: false,
        reason: `回执 ${q.queryId} 响应解析 ${parsedCount} 条记录，但 events.csv 中按 (source_id=${q.sourceId}, query_id=${q.queryId}) 匹配到 ${linkedEvents.length} 条`,
      };
    }
    const respEventIds = q.verification?.recordEventIds || [];
    if (respEventIds.length > 0) {
      const actualIdSet = new Set(linkedEvents.map(e => e.eventId));
      for (const rid of respEventIds) {
        if (!actualIdSet.has(rid)) {
          return {
            ok: false,
            reason: `回执 ${q.queryId} 响应记录 event_id(${rid}) 未在 events.csv 中以匹配键出现`,
          };
        }
      }
    }
  }

  return { ok: true, reason: 'OK' };
}

/**
 * 严格由真实查询回执、磁盘响应内容与事件明细派生 coverage.csv 行
 * 空目录、缺响应文件、哈希冲突、缺中间页或查询键不匹配均严禁标 COMPLETE
 */
export function generateCoverageFromReceipts(months, evRows, qRows = [], packages = NEWS_PACKAGES, targetDir = null, { allowFixtures = false } = {}) {
  const evList = normalizeEvents(evRows);
  const qList = attachDiskVerifications(normalizeQueryReceipts(qRows), targetDir, { allowFixtures });
  const covRows = [];

  for (const ym of months) {
    for (const pkg of packages) {
      const actualEvents = evList.filter(e => e.sourceId === pkg && e.time && e.time.startsWith(ym));
      const matched = findMatchedReceipts(qList, pkg, ym);

      if (matched.length === 0) {
        covRows.push([ym, pkg, 'MISSING_RECEIPT', 0, actualEvents.length, actualEvents.length > 0 ? 'DETERMINISTIC_RULE' : 'NOT_APPLICABLE']);
        continue;
      }

      // 检查合成测试夹具：正式入口默认拒绝夹具冒充正式覆盖
      if (!allowFixtures) {
        const hasFixture = matched.some(q => q.isTestFixture || q.fixtureMode || q.verification?.reason === 'SYNTHETIC_FIXTURE_REJECTED');
        if (hasFixture) {
          covRows.push([ym, pkg, 'SYNTHETIC_FIXTURE_BLOCKED', 0, actualEvents.length, 'DETERMINISTIC_RULE']);
          continue;
        }
      }

      const qCount = matched.reduce((sum, q) => sum + (q.pagesCompleted > 0 ? q.pagesCompleted : 0), 0);
      const hasUnavailable = matched.some(q =>
        q.status === 'UNAVAILABLE' ||
        q.status === 'UNAVAILABLE_MISSING_ARCHIVE' ||
        q.paginationStatus === 'UNAVAILABLE'
      );
      if (hasUnavailable) {
        covRows.push([ym, pkg, 'MISSING_ARCHIVE', 0, 0, 'NOT_APPLICABLE']);
        continue;
      }

      // 检查接口失败或网络异常，严禁升级 COMPLETE
      const hasFailed = matched.some(q => q.status === 'FAILED' || q.paginationStatus === 'FAILED');
      if (hasFailed) {
        covRows.push([ym, pkg, 'FAILED_INTERRUPTED', qCount, actualEvents.length, 'DETERMINISTIC_RULE']);
        continue;
      }

      const hasIncompletePages = matched.some(q =>
        q.paginationStatus === 'PAGINATION_INCOMPLETE' ||
        q.paginationStatus === 'PARTIAL_PAGES' ||
        q.coverageScope === 'PARTIAL_PAGES' ||
        q.status === 'PAGINATION_INCOMPLETE' ||
        (q.pagesPlanned > 0 && q.pagesCompleted < q.pagesPlanned) ||
        q.verification?.reason === 'PAGINATION_INCOMPLETE' ||
        q.verification?.reason === 'PAGINATION_GAP' ||
        q.verification?.reason === 'PAGINATION_CURSOR_MISMATCH' ||
        q.verification?.reason === 'PAGINATION_END_MISSING'
      );
      if (hasIncompletePages) {
        const isSample = matched.some(q => q.status === 'SAMPLE_SUCCESS');
        covRows.push([ym, pkg, isSample ? 'SAMPLE_ONLY' : 'PAGINATION_INCOMPLETE', qCount, actualEvents.length, 'DETERMINISTIC_RULE']);
        continue;
      }

      // 检查局部周覆盖：若仅局部周覆盖，严禁冒称整月完成
      const hasPartialWeek = matched.some(q => q.coverageScope === 'PARTIAL_WEEK' || q.paginationStatus === 'PARTIAL_WEEK' || q.isFullMonth === false);
      if (hasPartialWeek) {
        covRows.push([ym, pkg, 'PARTIAL_WEEK', qCount, actualEvents.length, 'DETERMINISTIC_RULE']);
        continue;
      }

      const isSkipped = matched.every(q => q.status === 'SKIPPED_NO_ANOMALY');
      if (isSkipped) {
        covRows.push([ym, pkg, 'SKIPPED_NO_ANOMALY', 0, actualEvents.length, 'DETERMINISTIC_RULE']);
        continue;
      }

      const isDirected = matched.some(q => q.paginationStatus === 'DIRECTED_BACKTRACK');
      if (isDirected) {
        covRows.push([ym, pkg, 'DIRECTED_BACKTRACK', qCount, actualEvents.length, 'DETERMINISTIC_RULE']);
        continue;
      }

      // 任意回执存在响应哈希冲突、原始响应缺失/篡改或响应内容校验失败，禁止升级 COMPLETE
      const hasInvalidResponse = matched.some(q =>
        q.verification && !q.verification.verified &&
        [
          'RESPONSE_HASH_MISMATCH',
          'RECEIPT_HASH_MISMATCH',
          'RAW_RESPONSE_HASH_MISMATCH',
          'RAW_RESPONSE_FILE_NOT_FOUND',
          'INVALID_RAW_HASH_FORMAT',
          'INVALID_RAW_RESPONSE_PATH',
          'RAW_RESPONSE_METADATA_MISMATCH',
          'MISSING_RAW_RESPONSE_PATH',
          'RESPONSE_METADATA_MISMATCH',
          'RECORD_KEY_MISMATCH',
          'RECORD_COUNT_MISMATCH',
          'RECORD_DATE_OUT_OF_MONTH_RANGE',
          'RAW_PAGINATION_INVALID',
          'RESPONSE_PARSE_ERROR',
          'RESPONSE_RECORDS_INVALID',
        ].includes(q.verification.reason)
      );
      if (hasInvalidResponse) {
        covRows.push([ym, pkg, 'MISMATCH_UNRECONCILED', qCount, actualEvents.length, 'DETERMINISTIC_RULE']);
        continue;
      }

      const confirmedReceipts = matched.filter(q => isReceiptConfirmedComplete(q, { allowFixtures }));
      if (confirmedReceipts.length > 0 && confirmedReceipts.length === matched.length) {
        const receiptParsedTotal = confirmedReceipts.reduce((sum, q) => sum + Number(q.verification.parsedRecordsCount), 0);
        const linkCheck = reconcileConfirmedReceiptsWithMonthEvents(confirmedReceipts, actualEvents);
        if (receiptParsedTotal !== actualEvents.length || !linkCheck.ok) {
          covRows.push([ym, pkg, 'MISMATCH_UNRECONCILED', qCount, actualEvents.length, 'DETERMINISTIC_RULE']);
        } else {
          covRows.push([ym, pkg, 'COMPLETE', qCount, actualEvents.length, 'DETERMINISTIC_RULE']);
        }
        continue;
      }

      covRows.push([ym, pkg, 'UNCONFIRMED_NO_SNAPSHOT', qCount, actualEvents.length, 'NOT_APPLICABLE']);
    }
  }

  return covRows;
}

/**
 * 全来源逐月对账强校验：
 * - 只要任一行声称 COMPLETE，必须具备真实回执、逐页磁盘响应文件、实算 SHA256 一致、分页连续且达终点、响应解析条数及 source_id+query_id 与 events.csv 严格一致；
 * - 零结果只有在真实响应文件解析 records 为空且分页完整、哈希一致时才能标 COMPLETE。
 */
export function reconcileCoverageWithEvents(covRows, evRows, qRows = [], targetDir = null, { allowFixtures = false } = {}) {
  const evList = normalizeEvents(evRows);
  const covList = covRows.map(c => Array.isArray(c)
    ? { ym: String(c[0]), pkg: String(c[1]), status: String(c[2]), qCount: Number(c[3]), evFound: Number(c[4]) }
    : { ym: String(c.year_month), pkg: String(c.data_package), status: String(c.status), qCount: Number(c.queries_count), evFound: Number(c.events_found) }
  );
  const qList = attachDiskVerifications(normalizeQueryReceipts(qRows), targetDir, { allowFixtures });

  const hasAnyComplete = covList.some(c => c.status === 'COMPLETE');
  if (hasAnyComplete && qList.length === 0) {
    throw new Error('[P1 覆盖对账阻断] 缺失真实查询回执: 查询日志为空，无法证实 COMPLETE 覆盖真实性');
  }

  for (const c of covList) {
    const matchedReceipts = findMatchedReceipts(qList, c.pkg, c.ym);
    const actualEvents = evList.filter(e => e.sourceId === c.pkg && e.time && e.time.startsWith(c.ym));

    if (!allowFixtures && c.status === 'COMPLETE') {
      const hasFixture = matchedReceipts.some(q => q.isTestFixture || q.fixtureMode || q.verification?.reason === 'SYNTHETIC_FIXTURE_REJECTED');
      if (hasFixture) {
        throw new Error(`[P1 覆盖对账阻断] 正式入口拒绝合成测试夹具冒充正式覆盖: ${c.ym} ${c.pkg}`);
      }
    }

    if (c.status !== 'SAMPLE_ONLY' && c.evFound !== actualEvents.length) {
      throw new Error(`[P1 覆盖对账阻断] ${c.ym} ${c.pkg} 声明发现 ${c.evFound} 条，但 events.csv 实际包含 ${actualEvents.length} 条`);
    }

    if (matchedReceipts.length === 0) {
      if (c.status === 'COMPLETE' || c.qCount > 0) {
        throw new Error(`[P1 覆盖对账阻断] 缺失真实查询回执: ${c.ym} ${c.pkg} 无任何匹配查询回执，不可标 ${c.status}`);
      }
      continue;
    }

    const isUnavailable = matchedReceipts.some(q =>
      q.status === 'UNAVAILABLE' ||
      q.status === 'UNAVAILABLE_MISSING_ARCHIVE' ||
      q.paginationStatus === 'UNAVAILABLE'
    );
    if (isUnavailable) {
      if (c.status === 'COMPLETE') {
        throw new Error(`[P1 覆盖对账阻断] 来源不可达/历史缺失，不可标记 COMPLETE: ${c.ym} ${c.pkg}`);
      }
      if (c.evFound > 0) {
        throw new Error(`[P1 覆盖对账阻断] ${c.ym} ${c.pkg} 标记 MISSING_ARCHIVE 但 events_found 非 0`);
      }
      continue;
    }

    const hasFailed = matchedReceipts.some(q => q.status === 'FAILED' || q.paginationStatus === 'FAILED');
    if (hasFailed && c.status === 'COMPLETE') {
      throw new Error(`[P1 覆盖对账阻断] 接口采集失败，严禁标记 COMPLETE: ${c.ym} ${c.pkg}`);
    }

    const hasIncompletePages = matchedReceipts.some(q =>
      q.paginationStatus === 'PAGINATION_INCOMPLETE' ||
      q.paginationStatus === 'PARTIAL_PAGES' ||
      q.coverageScope === 'PARTIAL_PAGES' ||
      q.status === 'PAGINATION_INCOMPLETE' ||
      (q.pagesPlanned > 0 && q.pagesCompleted < q.pagesPlanned) ||
      q.verification?.reason === 'PAGINATION_INCOMPLETE' ||
      q.verification?.reason === 'PAGINATION_GAP' ||
      q.verification?.reason === 'PAGINATION_CURSOR_MISMATCH' ||
      q.verification?.reason === 'PAGINATION_END_MISSING'
    );
    if (hasIncompletePages && c.status === 'COMPLETE') {
      throw new Error(`[P1 覆盖对账阻断] 查询回执存在缺页/分页未完成，不可标记 COMPLETE: ${c.ym} ${c.pkg}`);
    }

    const hasPartialWeek = matchedReceipts.some(q => q.coverageScope === 'PARTIAL_WEEK' || q.paginationStatus === 'PARTIAL_WEEK' || q.isFullMonth === false);
    if (hasPartialWeek && c.status === 'COMPLETE') {
      throw new Error(`[P1 覆盖对账阻断] 仅局部周覆盖，严禁冒称整月 COMPLETE: ${c.ym} ${c.pkg}`);
    }

    if (c.status === 'COMPLETE') {
      if (c.qCount < 1) {
        throw new Error(`[P1 覆盖对账阻断] ${c.ym} ${c.pkg} 标记 COMPLETE 但查询次数为 0`);
      }
      for (const q of matchedReceipts) {
        if (!q.verification || !q.verification.verified) {
          throw new Error(`[P1 覆盖对账阻断] ${c.ym} ${c.pkg} 回执 ${q.queryId} 响应内容校验未通过 (${q.verification?.reason || 'UNVERIFIED'}: ${q.verification?.detail || '缺少真实响应快照'})，不可标记 COMPLETE`);
        }
      }
      const confirmedReceipts = matchedReceipts.filter(q => isReceiptConfirmedComplete(q, { allowFixtures }));
      if (confirmedReceipts.length !== matchedReceipts.length) {
        throw new Error(`[P1 覆盖对账阻断] ${c.ym} ${c.pkg} 缺少完整真实响应快照哈希或分页终点，不可标记 COMPLETE`);
      }
      const parsedTotal = confirmedReceipts.reduce((sum, q) => sum + Number(q.verification.parsedRecordsCount), 0);
      if (parsedTotal !== actualEvents.length || parsedTotal !== c.evFound) {
        throw new Error(`[P1 覆盖对账阻断] ${c.ym} ${c.pkg} 响应解析返回 ${parsedTotal} 条，但事件明细为 ${actualEvents.length} 条（声明 ${c.evFound} 条），不可标记 COMPLETE`);
      }
      const linkCheck = reconcileConfirmedReceiptsWithMonthEvents(confirmedReceipts, actualEvents);
      if (!linkCheck.ok) {
        throw new Error(`[P1 覆盖对账阻断] ${c.ym} ${c.pkg} 响应与事件查询键关联校验失败: ${linkCheck.reason}`);
      }
      if (c.evFound === 0 && !confirmedReceipts.some(q => q.verification.parsedRecordsCount === 0 && (q.status === 'SUCCESS_ZERO_RESULT' || q.status === 'SUCCESS'))) {
        throw new Error(`[P1 覆盖对账阻断] ${c.ym} ${c.pkg} 零结果未经真实响应确认，不可标记 COMPLETE`);
      }
    }
  }

  return true;
}
