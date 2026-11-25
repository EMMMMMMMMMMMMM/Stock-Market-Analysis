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
import { fileURLToPath } from 'node:url';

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

/** 国家统计局月度数据库（hgyd）常用宏观指标代码映射 */
export const NBS_MACRO_INDICATORS = Object.freeze({
  A0701: '社会消费品零售总额',
  A0101: '居民消费价格指数(CPI)',
  A0108: '工业生产者出厂价格指数(PPI)',
  A0201: '规模以上工业增加值',
  A0B01: '采购经理指数(PMI)',
});

/** 计算自然月起止公历日期 */
export function buildMonthStartEnd(yearMonth) {
  const m = String(yearMonth || '').trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) throw new Error(`非法月份格式（期望 YYYY-MM）: ${yearMonth}`);
  const y = Number(m[1]), mo = Number(m[2]);
  if (!Number.isInteger(y) || !Number.isInteger(mo) || mo < 1 || mo > 12) throw new Error(`非法月份数值: ${yearMonth}`);
  const lastDay = String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0');
  return { yearMonth: `${m[1]}-${m[2]}`, compactMonth: `${m[1]}${m[2]}`, startDate: `${m[1]}-${m[2]}-01`, endDate: `${m[1]}-${m[2]}-${lastDay}`, compactRange: `${m[1]}${m[2]}01-${m[1]}${m[2]}${lastDay}` };
}

function buildMonthDateRange(yearMonth) {
  try { return buildMonthStartEnd(yearMonth).compactRange; } catch { const c = String(yearMonth).replace('-', ''); return `${c}01-${c}28`; }
}

/** 构造国务院政策文件库按月检索 URL（显式携带 timetype=timezd，避免回退全历史 timeqb） */
export function buildGovPolicyMonthUrl({ yearMonth, page = 1, pageSize = 20, query = '', sort = 'pubtime', sortType = 1, searchfield = 'quanwen', baseUrl }) {
  const { startDate, endDate } = buildMonthStartEnd(yearMonth);
  const endpoint = baseUrl || ['https:/', 'sousuo.www.gov.cn', 'search-gov', 'data'].join('/');
  const params = new URLSearchParams({
    t: 'zhengcelibrary_gw', p: String(Math.max(1, Math.trunc(Number(page) || 1))), n: String(Math.min(50, Math.max(1, Math.trunc(Number(pageSize) || 20)))),
    timetype: 'timezd', mintime: startDate, maxtime: endDate, sort: String(sort || 'pubtime'), sortType: String(sortType ?? 1), searchfield: String(searchfield || 'quanwen'),
  });
  if (query && String(query).trim()) params.set('q', String(query).trim());
  return `${endpoint}?${params.toString()}`;
}

/** 校验国务院响应 paramsVO 是否真正按指定月份筛选（拦截回退 timeqb 或起止日不符） */
export function validateGovParamsTimeScope(parsedBody, expectedYearMonth) {
  const pv = parsedBody?.paramsVO;
  if (!pv || typeof pv !== 'object') return { ok: true, error: null };
  if (pv.timetype && String(pv.timetype).toLowerCase() === 'timeqb') {
    return { ok: false, error: `GOV_TIMETYPE_FALLBACK_ALL_TIME: 服务端 paramsVO.timetype=timeqb（未启用自定义日期筛选），无法用于 ${expectedYearMonth} 按月全覆盖` };
  }
  if (expectedYearMonth && pv.mintime && pv.maxtime) {
    const { startDate, endDate } = buildMonthStartEnd(expectedYearMonth);
    if (String(pv.mintime) !== startDate || String(pv.maxtime) !== endDate) {
      return { ok: false, error: `GOV_TIME_RANGE_MISMATCH: 期望 ${startDate}~${endDate}，但 paramsVO 返回 ${pv.mintime}~${pv.maxtime}` };
    }
  }
  return { ok: true, error: null };
}

/** 构造国家统计局官方月度 JSON 接口 URL */
export function buildNbsEasyQueryUrl({ yearMonth, indicatorCode = 'A0701', dbcode = 'hgyd', baseUrl }) {
  const { compactMonth } = buildMonthStartEnd(yearMonth);
  const endpoint = baseUrl || ['https:/', 'data.stats.gov.cn', 'easyquery.htm'].join('/');
  const dfwds = JSON.stringify([{ wdcode: 'zb', valuecode: String(indicatorCode).trim() }, { wdcode: 'sj', valuecode: compactMonth }]);
  const params = new URLSearchParams({ m: 'QueryData', dbcode: String(dbcode || 'hgyd'), rowcode: 'zb', colcode: 'sj', wds: '[]', dfwds });
  return `${endpoint}?${params.toString()}`;
}

/** 解析国家统计局 easyquery.htm JSON 响应体，提取有效月度宏观指标记录 */
export function parseNbsEasyQueryRecords(parsedBody, { sourceId = '', queryId = '', baseUrl } = {}) {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) return { ok: false, records: [], error: 'NBS_RESPONSE_NOT_OBJECT' };
  if (parsedBody.returncode !== 200 && parsedBody.returncode !== '200') return { ok: false, records: [], error: `NBS_RETURNCODE_ERROR: returncode=${parsedBody.returncode ?? 'MISSING'}` };
  const rd = parsedBody.returndata;
  if (!rd || typeof rd !== 'object' || !Array.isArray(rd.datanodes) || !Array.isArray(rd.wdnodes)) return { ok: false, records: [], error: 'NBS_RETURNDATA_SCHEMA_INVALID' };
  const zbMap = new Map(), sjMap = new Map();
  for (const wd of rd.wdnodes) {
    for (const node of (Array.isArray(wd?.nodes) ? wd.nodes : [])) {
      if (!node?.code) continue;
      if (wd.wdcode === 'zb') zbMap.set(String(node.code), { name: String(node.cname || node.name || node.code), unit: String(node.unit || '') });
      else if (wd.wdcode === 'sj') sjMap.set(String(node.code), String(node.cname || node.name || node.code));
    }
  }
  const refBase = baseUrl || ['https:/', 'data.stats.gov.cn', 'easyquery.htm'].join('/');
  const records = [];
  for (const dn of rd.datanodes) {
    const dataObj = dn?.data || {};
    if (!dn || dataObj.hasdata === false) continue;
    const wds = Array.isArray(dn.wds) ? dn.wds : [];
    const zbCode = String(wds.find(w => w.wdcode === 'zb')?.valuecode || '');
    const sjCode = String(wds.find(w => w.wdcode === 'sj')?.valuecode || '');
    const sm = sjCode.match(/^(\d{4})(\d{2})$/);
    if (!zbCode || !sm) continue;
    const { yearMonth: ym, endDate } = buildMonthStartEnd(`${sm[1]}-${sm[2]}`);
    const zbMeta = zbMap.get(zbCode) || { name: zbCode, unit: '' };
    const valStr = dataObj.strdata !== undefined && dataObj.strdata !== '' ? String(dataObj.strdata) : (dataObj.data != null ? String(dataObj.data) : '');
    const rec = {
      event_id: `EV_NBS_${zbCode}_${sjCode}`, title: `${sjMap.get(sjCode) || ym}${zbMeta.name}: ${valStr}${zbMeta.unit ? `(${zbMeta.unit})` : ''}`,
      public_time: endDate, indicator_code: zbCode, indicator_name: zbMeta.name, stat_period: ym,
      value: Number.isFinite(Number(dataObj.data)) ? Number(dataObj.data) : null, str_value: valStr, unit: zbMeta.unit,
      url: `${refBase}?cn=A01&zb=${encodeURIComponent(zbCode)}&sj=${encodeURIComponent(sjCode)}`,
    };
    if (sourceId) rec.source_id = sourceId;
    if (queryId) rec.query_id = queryId;
    records.push(rec);
  }
  return { ok: true, records, error: null };
}

/** 解析国家统计局“数据发布”栏目静态 HTML 列表页，替代已 404 的 index.json */
export function parseNbsZxfbHtmlPage(htmlText, { yearMonth = null, baseUrl, sourceId = 'N3_MACRO_STATS', queryId = '' } = {}) {
  if (!htmlText || typeof htmlText !== 'string') return { ok: false, records: [], totalPages: 0, error: 'NBS_ZXFB_EMPTY_HTML' };
  if (/404 Not Found|访问受限|拒绝访问/i.test(htmlText) && !/t\d{8}_\d+\.html/i.test(htmlText)) return { ok: false, records: [], totalPages: 0, error: 'NBS_ZXFB_BLOCKED_OR_404_HTML' };
  const pm = htmlText.match(/createPageHTML\s*\(\s*(\d+)/i) || htmlText.match(/countPage\s*=\s*(\d+)/i);
  const totalPages = pm ? Math.max(1, Number(pm[1])) : 1;
  const fallbackBase = baseUrl || ['https:/', 'www.stats.gov.cn', 'sj', 'zxfb', ''].join('/');
  const itemRe = /<a\b[^>]*href=["']([^"']*t\d{8}_\d+\.html)["'][^>]*>([\s\S]*?)<\/a>[\s\S]{0,240}?(\d{4}-\d{2}-\d{2})/gi;
  const seen = new Set(), records = [];
  let match;
  while ((match = itemRe.exec(htmlText)) !== null) {
    const rawHref = match[1].trim(), title = match[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(), pubDate = match[3].trim();
    if (!title || !pubDate || (yearMonth && !pubDate.startsWith(yearMonth))) continue;
    const idm = rawHref.match(/(t\d{8}_\d+)\.html/i);
    const eventId = `EV_NBS_ZXFB_${idm ? idm[1] : records.length + 1}`;
    if (seen.has(eventId)) continue;
    seen.add(eventId);
    let absUrl = rawHref; try { absUrl = new URL(rawHref, fallbackBase).href; } catch {}
    const rec = { event_id: eventId, title, public_time: pubDate, url: absUrl };
    if (sourceId) rec.source_id = sourceId;
    if (queryId) rec.query_id = queryId;
    records.push(rec);
  }
  return { ok: true, records, totalPages, error: null };
}

const OK_BUSINESS_CODES = new Set([0, 200, '0', '200', 'OK', 'SUCCESS', 'ok', 'success']);
const FAIL_STATUS_RE = /^(error|fail|failed|denied|forbidden|unauthorized|rejected)$/i;

/** 检查响应 JSON 是否包含业务错误码或错误标志 */
function detectBusinessError(parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) return 'RESPONSE_NOT_JSON_OBJECT';
  if (parsedBody.success === false || parsedBody.ok === false) return `BUSINESS_ERROR_FLAG: ${parsedBody.message || parsedBody.msg || parsedBody.error || 'success=false'}`;
  if (parsedBody.error !== undefined && parsedBody.error !== null && parsedBody.error !== false && parsedBody.error !== '') {
    return `BUSINESS_ERROR_FIELD: ${typeof parsedBody.error === 'string' ? parsedBody.error : JSON.stringify(parsedBody.error)}`;
  }
  if (parsedBody.errcode != null && parsedBody.errcode !== 0 && parsedBody.errcode !== '0') return `BUSINESS_ERRCODE_${parsedBody.errcode}: ${parsedBody.errmsg || parsedBody.message || ''}`.trim();
  if (parsedBody.errno != null && parsedBody.errno !== 0 && parsedBody.errno !== '0') return `BUSINESS_ERRNO_${parsedBody.errno}: ${parsedBody.errmsg || parsedBody.message || ''}`.trim();
  if (parsedBody.code != null && !OK_BUSINESS_CODES.has(parsedBody.code)) return `BUSINESS_ERROR_CODE_${parsedBody.code}: ${parsedBody.message || parsedBody.msg || ''}`.trim();
  if (typeof parsedBody.status === 'string' && FAIL_STATUS_RE.test(parsedBody.status.trim())) return `BUSINESS_ERROR_STATUS_${parsedBody.status.trim()}`;
  return null;
}

/** 明确提取记录数组，异常、业务错误码、未知结构或非数组返回值一律返回 { ok: false } */
export function extractRecordsFromBody(parsedBody, recordParser = null) {
  const bizErr = detectBusinessError(parsedBody);
  if (bizErr) return { ok: false, records: [], error: bizErr };
  if (recordParser != null) {
    if (typeof recordParser !== 'function') return { ok: false, records: [], error: 'RECORD_PARSER_NOT_FUNCTION' };
    try {
      const parsed = recordParser(parsedBody);
      if (Array.isArray(parsed)) return { ok: true, records: parsed, error: null };
      if (parsed && typeof parsed === 'object') {
        if (parsed.ok === false) return { ok: false, records: [], error: parsed.error || 'RECORD_PARSER_RETURNED_FAILURE' };
        if (parsed.ok === true && Array.isArray(parsed.records)) return { ok: true, records: parsed.records, error: null };
      }
      return { ok: false, records: [], error: 'RECORD_PARSER_INVALID_RETURN_TYPE' };
    } catch (e) { return { ok: false, records: [], error: `RECORD_PARSER_ERROR: ${e.message}` }; }
  }
  for (const k of ['records', 'items', 'data', 'list']) {
    if (Array.isArray(parsedBody[k])) return { ok: true, records: parsedBody[k], error: null };
  }
  if (parsedBody.data && typeof parsedBody.data === 'object' && !Array.isArray(parsedBody.data)) {
    const nestedBizErr = detectBusinessError(parsedBody.data);
    if (nestedBizErr) return { ok: false, records: [], error: nestedBizErr };
    for (const k of ['records', 'items', 'list']) {
      if (Array.isArray(parsedBody.data[k])) return { ok: true, records: parsedBody.data[k], error: null };
    }
  }
  if (parsedBody.searchVO && typeof parsedBody.searchVO === 'object') return parseGovPolicySearchRecords(parsedBody);
  if (parsedBody.returncode !== undefined && parsedBody.returndata !== undefined) return parseNbsEasyQueryRecords(parsedBody);
  return { ok: false, records: [], error: 'UNKNOWN_RESPONSE_SCHEMA_NO_RECORDS_ARRAY' };
}

/** 解析日期字符串或毫秒时间戳为 YYYY-MM（上海时区） */
export function extractYearMonthFromValue(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val) && val > 1e11) {
    const d = new Date(val + 8 * 3600 * 1000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4})[-./](\d{1,2})(?:[-./]\d{1,2})?/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  if (/^\d{13}$/.test(s)) return extractYearMonthFromValue(Number(s));
  return null;
}

/** 国务院政策文件库 searchVO 专用记录提取器（保留原始发布日期以便月份核验） */
export function parseGovPolicySearchRecords(parsedBody) {
  const sv = parsedBody?.searchVO;
  if (!sv || typeof sv !== 'object') return { ok: false, records: [], error: 'GOV_SEARCHVO_MISSING' };
  const list = Array.isArray(sv.listVO) ? sv.listVO : (Array.isArray(sv.catMap?.gongwen?.listVO) ? sv.catMap.gongwen.listVO : null);
  if (!Array.isArray(list)) return { ok: false, records: [], error: 'GOV_SEARCHVO_LISTVO_MISSING' };
  const records = list.map((x, idx) => ({
    event_id: `EV_GOV_${x.pcode || idx + 1}`,
    title: String(x.title || '').replace(/<[^>]+>/g, ''),
    public_time: x.pubtimeStr || (x.ptime != null ? new Date(Number(x.ptime) + 8 * 3600 * 1000).toISOString().slice(0, 10) : ''),
    ptime: x.ptime ?? null,
    url: x.url || '',
  }));
  return { ok: true, records, error: null };
}

/** 校验提取记录日期是否落在目标查询月份 yearMonth 内 */
export function validateRecordDatesAgainstMonth(records, yearMonth) {
  if (!yearMonth || !Array.isArray(records) || records.length === 0) return { ok: true, outOfRange: [], missingDateCount: 0 };
  const outOfRange = [];
  let missingDateCount = 0;
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const rawDate = r.public_time ?? r.pubtimeStr ?? r.ptime ?? r.notice_date ?? r.publish_date ?? r.display_time ?? r.date;
    if (rawDate === undefined || rawDate === null || rawDate === '') { missingDateCount++; continue; }
    const ym = extractYearMonthFromValue(rawDate);
    if (!ym) { missingDateCount++; continue; }
    if (ym !== yearMonth) outOfRange.push({ eventId: r.event_id || r.title || '', ym, rawDate: String(rawDate) });
  }
  if (outOfRange.length > 0) {
    return { ok: false, outOfRange, missingDateCount, error: `RECORD_DATE_OUT_OF_MONTH_RANGE: 期望 ${yearMonth}，但 ${outOfRange.length}/${records.length} 条记录跨月 (如 ${outOfRange[0].ym})` };
  }
  return { ok: true, outOfRange: [], missingDateCount };
}

/** 严格规范化分页布尔/正整数/游标字段，非法类型返回失败，严禁静默当成结束 */
function parseStrictBooleanField(value, fieldName) {
  if (typeof value === 'boolean') return { ok: true, value };
  if (typeof value === 'number') return value === 1 ? { ok: true, value: true } : (value === 0 ? { ok: true, value: false } : { ok: false, error: `INVALID_PAGINATION_BOOLEAN_${fieldName}: ${value}` });
  if (typeof value === 'string') {
    const n = value.trim().toLowerCase();
    if (n === 'true' || n === '1' || n === 'yes') return { ok: true, value: true };
    if (n === 'false' || n === '0' || n === 'no') return { ok: true, value: false };
    return { ok: false, error: `INVALID_PAGINATION_BOOLEAN_${fieldName}: ${JSON.stringify(value)}` };
  }
  return { ok: false, error: `INVALID_PAGINATION_BOOLEAN_${fieldName}: unexpected type ${typeof value}` };
}

function parseStrictPositiveIntField(value, fieldName) {
  if (typeof value === 'boolean' || value === null || typeof value === 'object') return { ok: false, error: `INVALID_PAGINATION_INT_${fieldName}: unexpected type ${typeof value}` };
  const str = typeof value === 'string' ? value.trim() : String(value);
  if (!/^\d+$/.test(str)) return { ok: false, error: `INVALID_PAGINATION_INT_${fieldName}: ${JSON.stringify(value)}` };
  const num = Number(str);
  return Number.isSafeInteger(num) && num >= 1 ? { ok: true, value: num } : { ok: false, error: `INVALID_PAGINATION_INT_${fieldName}: ${value}` };
}

function parseStrictCursorField(value, fieldName) {
  if (value === null || value === undefined || value === '' || value === false) return { ok: true, value: null };
  if (typeof value === 'string') { const t = value.trim(); return { ok: true, value: t.length > 0 ? t : null }; }
  if (typeof value === 'number') return Number.isFinite(value) ? { ok: true, value: value === 0 ? null : String(value) } : { ok: false, error: `INVALID_PAGINATION_CURSOR_${fieldName}: non-finite number` };
  return { ok: false, error: `INVALID_PAGINATION_CURSOR_${fieldName}: unexpected type ${typeof value}` };
}

/**
 * 递归/分层提取顶层及常见嵌套容器（data/result/pagination/meta/pageInfo）的分页信号
 * 任意分页字段出现非法类型时返回 { ok: false, error }，绝不默认按分页结束放行
 */
export function extractPaginationInfo(parsedBody) {
  const candidates = [];
  const pushIfObj = (obj) => { if (obj && typeof obj === 'object' && !Array.isArray(obj)) candidates.push(obj); };
  pushIfObj(parsedBody);
  for (const key of ['data', 'result', 'searchVO', 'pagination', 'meta', 'page_info', 'pageInfo', 'pager']) {
    const child = parsedBody?.[key];
    pushIfObj(child);
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      for (const subKey of ['pagination', 'meta', 'page_info', 'pageInfo', 'pager']) pushIfObj(child[subKey]);
    }
  }

  let hasMore = false, nextCursor = null, totalPages = 1, currentPage = 1, declaredLast = null, cursor = 'live_start';
  const moreKeys = ['has_more', 'hasMore', 'has_next', 'hasNext', 'is_truncated', 'isTruncated'];
  const cursorKeys = ['next_cursor', 'nextCursor', 'cursor_next', 'next_page_token', 'nextPageToken', 'next_page', 'nextPage'];
  const totalPageKeys = ['total_pages', 'totalPages', 'totalpage', 'page_count', 'pageCount'];
  const curPageKeys = ['page', 'page_no', 'pageNo', 'current_page', 'currentPage'];
  const lastPageKeys = ['is_last_page', 'isLastPage'];

  // 国务院 searchVO 专用分页校验：必须存在可核验的 totalpage/totalCount，禁止未知结构默认结束
  if (parsedBody?.searchVO && typeof parsedBody.searchVO === 'object') {
    const sv = parsedBody.searchVO;
    if (sv.totalpage === undefined && sv.totalCount === undefined) {
      return { ok: false, error: 'UNKNOWN_GOV_PAGINATION_SCHEMA: searchVO 缺少 totalpage/totalCount' };
    }
  }

  for (const obj of candidates) {
    const isSearchVO = obj === parsedBody?.searchVO;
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
        if (isSearchVO && (obj[k] === 0 || obj[k] === '0')) continue;
        const res = parseStrictPositiveIntField(obj[k], k);
        if (!res.ok) return { ok: false, error: res.error };
        if (res.value > totalPages) totalPages = res.value;
      }
    }
    for (const k of curPageKeys) {
      if (obj[k] !== undefined && obj[k] !== null) {
        if (isSearchVO) {
          // 国务院 searchVO.currentPage 为 0 基页码，优先以 paramsVO.p（1基）为准，否则按 0 基 +1 转换
          const pvPage = parsedBody?.paramsVO?.p;
          if (pvPage !== undefined && pvPage !== null && pvPage !== '') {
            const pvRes = parseStrictPositiveIntField(pvPage, 'paramsVO.p');
            if (!pvRes.ok) return { ok: false, error: pvRes.error };
            currentPage = pvRes.value;
            continue;
          }
          const rawZeroBased = String(obj[k]).trim();
          if (!/^\d+$/.test(rawZeroBased)) return { ok: false, error: `INVALID_PAGINATION_INT_${k}: ${JSON.stringify(obj[k])}` };
          currentPage = Number(rawZeroBased) + 1;
          continue;
        }
        const res = parseStrictPositiveIntField(obj[k], k);
        if (!res.ok) return { ok: false, error: res.error };
        currentPage = res.value;
      }
    }
    if (obj.totalCount !== undefined && obj.pageSize !== undefined) {
      const tc = Number(obj.totalCount), ps = Number(obj.pageSize);
      if (Number.isFinite(tc) && Number.isFinite(ps) && ps > 0 && tc > 0) {
        totalPages = Math.max(totalPages, Math.ceil(tc / ps));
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
    if (obj.cursor != null && obj.cursor !== '' && cursor === 'live_start') cursor = String(obj.cursor);
  }

  const hasNextPage = hasMore || nextCursor !== null || (totalPages > 1 && currentPage < totalPages) || declaredLast === false;
  return { ok: true, error: null, hasMore, nextCursor, totalPages, currentPage, declaredLast, cursor, hasNextPage, isLastPage: !hasNextPage };
}

/** 单页实网请求、原始响应落盘与 JSON/分页/月份统一核验内部函数 */
async function fetchAndParseLivePage({ targetDir, relRawPath, url, headers, sharedParams, timeoutMs, yearMonth, fetchImpl, recordParser }) {
  const reqMeta = { url, method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) StockMarketResearch/1.0', ...headers }, endpoint_or_params: sharedParams, requested_at: new Date().toISOString() };
  const t0 = Date.now();
  let httpStatus = null, rawText = '', netErr = null;
  try {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetchImpl(url, { method: 'GET', headers: reqMeta.headers, signal: ctrl.signal });
    clearTimeout(timer);
    httpStatus = res.status;
    if (!res.ok) netErr = `HTTP_${httpStatus}_${res.statusText || 'ERROR'}`;
    rawText = await res.text();
  } catch (err) { netErr = err.name === 'AbortError' ? 'REQUEST_TIMEOUT' : `NETWORK_ERROR: ${err.message}`; }
  const durationMs = Date.now() - t0, collectedAt = new Date().toISOString();
  fs.writeFileSync(path.join(targetDir, relRawPath), rawText || '', 'utf8');
  const rawSha = sha256Hex(rawText || ''), isHtml = isHtmlResponse(rawText);
  let parsedBody = null, parseErr = null, records = [], pag = null;
  if (!netErr && rawText) {
    if (isHtml) parseErr = 'INVALID_HTML_RESPONSE_EXPECTED_JSON';
    else { try { parsedBody = JSON.parse(rawText); if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) parseErr = 'RESPONSE_NOT_JSON_OBJECT'; } catch (e) { parseErr = `JSON_PARSE_ERROR: ${e.message}`; } }
  }
  if (!netErr && !parseErr && parsedBody) {
    const ext = extractRecordsFromBody(parsedBody, recordParser);
    if (!ext.ok) parseErr = ext.error;
    else {
      records = ext.records;
      pag = extractPaginationInfo(parsedBody);
      if (!pag.ok) parseErr = pag.error;
      else {
        const scope = validateGovParamsTimeScope(parsedBody, yearMonth);
        if (!scope.ok) parseErr = scope.error;
        else { const dc = validateRecordDatesAgainstMonth(records, yearMonth); if (!dc.ok) parseErr = dc.error; }
      }
    }
  }
  return { reqMeta, httpStatus, rawText, durationMs, collectedAt, rawSha, isHtml, records, pag, error: netErr || parseErr || (!rawText ? 'EMPTY_RESPONSE' : null) };
}

/** 执行单页真实新闻采集并存证实际请求、原始响应和采集时间 */
export async function collectNewsQueryLive({ targetDir, sourceId, queryId, yearMonth, url, headers = {}, endpointOrParams = '', timeoutMs = 10000, isFullMonth = true, coveredWeeks = [], fetchImpl = globalThis.fetch, recordParser = null }) {
  fs.mkdirSync(path.join(targetDir, 'receipts', 'responses'), { recursive: true });
  const baseName = `resp_${sourceId.toLowerCase()}_${yearMonth.replace('-', '')}_${queryId.toLowerCase()}`;
  const relRawPath = `receipts/responses/${baseName}.raw`, relJsonPath = `receipts/responses/${baseName}.json`;
  const queryDateRange = buildMonthDateRange(yearMonth), sharedParams = endpointOrParams || url;
  const r = await fetchAndParseLivePage({ targetDir, relRawPath, url, headers, sharedParams, timeoutMs, yearMonth, fetchImpl, recordParser });
  if (r.error) {
    const failMeta = { http_status: r.httpStatus, duration_ms: r.durationMs, collected_at: r.collectedAt, raw_response_path: relRawPath, raw_response_sha256: r.rawSha, is_html: r.isHtml, error: r.error };
    const failJson = JSON.stringify({ is_live_capture: true, capture_mode: 'LIVE_COLLECTOR', source_id: sourceId, query_id: queryId, year_month: yearMonth, endpoint_or_params: sharedParams, request_meta: r.reqMeta, response_meta: failMeta, page: 1, is_last_page: true, pagination_end: 'FAILED_ABORT', records: [] }, null, 2);
    fs.writeFileSync(path.join(targetDir, relJsonPath), failJson, 'utf8');
    const failSha = sha256Hex(failJson);
    return { is_live_capture: true, capture_mode: 'LIVE_COLLECTOR', query_id: queryId, source_id: sourceId, year_month: yearMonth, query_date_range: queryDateRange, endpoint_or_params: sharedParams, pages_planned: 1, pages_completed: 0, pagination_end: 'FAILED_ABORT', records_returned: 0, status: 'FAILED', pagination_status: 'FAILED', coverage_scope: isFullMonth ? 'FULL_MONTH' : 'PARTIAL_WEEK', covered_weeks: coveredWeeks, is_full_month: false, raw_response_path: relRawPath, raw_response_sha256: r.rawSha, response_sha256: failSha, request_meta: r.reqMeta, response_meta: failMeta, pages: [{ page: 1, status: 'FAILED', response_path: relJsonPath, response_sha256: failSha, raw_response_path: relRawPath, raw_response_sha256: r.rawSha }] };
  }
  const { nextCursor, totalPages, currentPage, cursor, hasNextPage, isLastPage } = r.pag;
  const paginationEnd = hasNextPage ? 'HAS_MORE_UNFINISHED' : 'CURSOR_END', status = r.records.length === 0 ? 'SUCCESS_ZERO_RESULT' : 'SUCCESS';
  const paginationStatus = hasNextPage ? 'PAGINATION_INCOMPLETE' : (!isFullMonth ? 'PARTIAL_WEEK' : 'COMPLETE');
  const okMeta = { http_status: r.httpStatus, duration_ms: r.durationMs, collected_at: r.collectedAt, raw_bytes_length: Buffer.byteLength(r.rawText, 'utf8'), raw_response_path: relRawPath, raw_response_sha256: r.rawSha, has_next_page: hasNextPage, next_cursor: nextCursor, total_pages: totalPages };
  const responseJson = JSON.stringify({ is_live_capture: true, capture_mode: 'LIVE_COLLECTOR', source_id: sourceId, query_id: queryId, year_month: yearMonth, endpoint_or_params: sharedParams, request_meta: r.reqMeta, response_meta: okMeta, page: currentPage, page_no: currentPage, cursor, next_cursor: nextCursor, is_last_page: isLastPage, pagination_end: paginationEnd, records: r.records }, null, 2);
  fs.writeFileSync(path.join(targetDir, relJsonPath), responseJson, 'utf8');
  const actualSha = sha256Hex(responseJson);
  return { is_live_capture: true, capture_mode: 'LIVE_COLLECTOR', query_id: queryId, source_id: sourceId, year_month: yearMonth, query_date_range: queryDateRange, endpoint_or_params: sharedParams, pages_planned: Math.max(1, totalPages), pages_completed: currentPage, pagination_end: paginationEnd, records_returned: r.records.length, status, pagination_status: paginationStatus, coverage_scope: !isFullMonth ? 'PARTIAL_WEEK' : (hasNextPage ? 'PARTIAL_PAGES' : 'FULL_MONTH'), covered_weeks: coveredWeeks, is_full_month: isFullMonth && !hasNextPage, raw_response_path: relRawPath, raw_response_sha256: r.rawSha, response_sha256: actualSha, request_meta: r.reqMeta, response_meta: okMeta, pages: [{ page: currentPage, cursor, next_cursor: nextCursor, is_last_page: isLastPage, pagination_end: paginationEnd, response_path: relJsonPath, response_sha256: actualSha, raw_response_path: relRawPath, raw_response_sha256: r.rawSha, status }] };
}

/** 执行完整多页真实采集存证（逐页落盘 .raw/.json，衔接游标链并计算聚合哈希，支持 N1 按月全页与 N3 月度 JSON） */
export async function collectNewsQueryMultiPageLive({
  targetDir, sourceId, queryId, yearMonth, buildPageUrl, headers = {}, endpointOrParams = '',
  timeoutMs = 10000, maxPages = 10, isFullMonth = true, coveredWeeks = [], fetchImpl = globalThis.fetch, recordParser = null,
}) {
  if (typeof buildPageUrl !== 'function') throw new Error('collectNewsQueryMultiPageLive 必须提供 buildPageUrl(pageNo, cursor)');
  fs.mkdirSync(path.join(targetDir, 'receipts', 'responses'), { recursive: true });
  const sharedParams = endpointOrParams || buildPageUrl(1, null);
  const queryDateRange = buildMonthDateRange(yearMonth);
  const pages = [], pageHashes = [];
  let totalRecords = 0, maxDeclaredTotal = 1, curCursor = 'page_1', truncated = false, firstReqMeta = null, lastRespMeta = null;

  for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
    const url = buildPageUrl(pageNo, pageNo === 1 ? null : curCursor);
    const reqMeta = { url, method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) StockMarketResearch/1.0', ...headers }, endpoint_or_params: sharedParams, requested_at: new Date().toISOString() };
    if (!firstReqMeta) firstReqMeta = reqMeta;
    const baseName = `resp_${sourceId.toLowerCase()}_${yearMonth.replace('-', '')}_${queryId.toLowerCase()}_p${pageNo}`;
    const relRaw = `receipts/responses/${baseName}.raw`, relJson = `receipts/responses/${baseName}.json`;
    const t0 = Date.now();
    let httpStatus = null, rawText = '', netErr = null;
    try {
      const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetchImpl(url, { method: 'GET', headers: reqMeta.headers, signal: ctrl.signal });
      clearTimeout(timer);
      httpStatus = res.status;
      if (!res.ok) netErr = `HTTP_${httpStatus}_${res.statusText || 'ERROR'}`;
      rawText = await res.text();
    } catch (err) { netErr = err.name === 'AbortError' ? 'REQUEST_TIMEOUT' : `NETWORK_ERROR: ${err.message}`; }
    const durMs = Date.now() - t0, collectedAt = new Date().toISOString();
    fs.writeFileSync(path.join(targetDir, relRaw), rawText || '', 'utf8');
    const rawSha = sha256Hex(rawText || ''), isHtml = isHtmlResponse(rawText);
    let parsedBody = null, parseErr = null, records = [], pag = null;
    if (!netErr && rawText) {
      if (isHtml) parseErr = 'INVALID_HTML_RESPONSE_EXPECTED_JSON';
      else { try { parsedBody = JSON.parse(rawText); if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) parseErr = 'RESPONSE_NOT_JSON_OBJECT'; } catch (e) { parseErr = `JSON_PARSE_ERROR: ${e.message}`; } }
    }
    if (!netErr && !parseErr && parsedBody) {
      const ext = extractRecordsFromBody(parsedBody, recordParser);
      if (!ext.ok) parseErr = ext.error;
      else {
        records = ext.records.map(r => (r && typeof r === 'object' ? { ...r, source_id: r.source_id ?? sourceId, query_id: r.query_id ?? queryId } : r));
        pag = extractPaginationInfo(parsedBody);
        if (!pag.ok) parseErr = pag.error;
        else {
          const scope = validateGovParamsTimeScope(parsedBody, yearMonth);
          if (!scope.ok) parseErr = scope.error;
          else { const dc = validateRecordDatesAgainstMonth(records, yearMonth); if (!dc.ok) parseErr = dc.error; }
        }
      }
    }
    if (netErr || parseErr || !rawText) {
      const errMsg = netErr || parseErr || 'EMPTY_RESPONSE';
      const failMeta = { http_status: httpStatus, duration_ms: durMs, collected_at: collectedAt, raw_response_path: relRaw, raw_response_sha256: rawSha, is_html: isHtml, error: errMsg };
      const failJson = JSON.stringify({ is_live_capture: true, capture_mode: 'LIVE_COLLECTOR', source_id: sourceId, query_id: queryId, year_month: yearMonth, endpoint_or_params: sharedParams, request_meta: reqMeta, response_meta: failMeta, page: pageNo, is_last_page: true, pagination_end: 'FAILED_ABORT', records: [] }, null, 2);
      fs.writeFileSync(path.join(targetDir, relJson), failJson, 'utf8');
      const failSha = sha256Hex(failJson);
      pages.push({ page: pageNo, status: 'FAILED', response_path: relJson, response_sha256: failSha, raw_response_path: relRaw, raw_response_sha256: rawSha });
      return { is_live_capture: true, capture_mode: 'LIVE_COLLECTOR', query_id: queryId, source_id: sourceId, year_month: yearMonth, query_date_range: queryDateRange, endpoint_or_params: sharedParams, pages_planned: Math.max(maxDeclaredTotal, pageNo), pages_completed: pageNo - 1, pagination_end: 'FAILED_ABORT', records_returned: totalRecords, status: 'FAILED', pagination_status: 'FAILED', coverage_scope: isFullMonth ? 'FULL_MONTH' : 'PARTIAL_WEEK', covered_weeks: coveredWeeks, is_full_month: false, raw_response_path: relRaw, raw_response_sha256: rawSha, response_sha256: failSha, request_meta: firstReqMeta, response_meta: failMeta, pages };
    }
    maxDeclaredTotal = Math.max(maxDeclaredTotal, pag.totalPages || 1);
    const hasNext = Boolean(pag.hasNextPage), isLast = !hasNext;
    const nextCursor = hasNext ? (pag.nextCursor || `page_${pageNo + 1}`) : null;
    const pageEnd = isLast ? 'CURSOR_END' : '';
    const pageMeta = { http_status: httpStatus, duration_ms: durMs, collected_at: collectedAt, raw_bytes_length: Buffer.byteLength(rawText, 'utf8'), raw_response_path: relRaw, raw_response_sha256: rawSha, has_next_page: hasNext, next_cursor: nextCursor, total_pages: pag.totalPages };
    lastRespMeta = pageMeta;
    const pageJson = JSON.stringify({ is_live_capture: true, capture_mode: 'LIVE_COLLECTOR', source_id: sourceId, query_id: queryId, year_month: yearMonth, endpoint_or_params: sharedParams, request_meta: reqMeta, response_meta: pageMeta, page: pageNo, page_no: pageNo, cursor: curCursor, next_cursor: nextCursor, is_last_page: isLast, pagination_end: pageEnd, records }, null, 2);
    fs.writeFileSync(path.join(targetDir, relJson), pageJson, 'utf8');
    const pageSha = sha256Hex(pageJson);
    pageHashes.push(pageSha);
    totalRecords += records.length;
    pages.push({ page: pageNo, cursor: curCursor, next_cursor: nextCursor, is_last_page: isLast, pagination_end: pageEnd, response_path: relJson, response_sha256: pageSha, raw_response_path: relRaw, raw_response_sha256: rawSha, status: records.length === 0 ? 'SUCCESS_ZERO_RESULT' : 'SUCCESS' });
    if (isLast) break;
    if (pageNo >= maxPages) { truncated = true; break; }
    curCursor = nextCursor;
  }

  const aggSha = pageHashes.length === 1 ? pageHashes[0] : sha256Hex(pageHashes.join('\n'));
  const completedAll = !truncated && pages.length > 0 && pages[pages.length - 1].is_last_page === true && pages.length >= maxDeclaredTotal;
  const status = totalRecords === 0 ? 'SUCCESS_ZERO_RESULT' : 'SUCCESS';
  const paginationStatus = !completedAll ? 'PAGINATION_INCOMPLETE' : (!isFullMonth ? 'PARTIAL_WEEK' : 'COMPLETE');
  return {
    is_live_capture: true, capture_mode: 'LIVE_COLLECTOR', query_id: queryId, source_id: sourceId, year_month: yearMonth,
    query_date_range: queryDateRange, endpoint_or_params: sharedParams, pages_planned: Math.max(pages.length, maxDeclaredTotal),
    pages_completed: pages.length, pagination_end: completedAll ? 'CURSOR_END' : 'HAS_MORE_UNFINISHED', records_returned: totalRecords,
    status, pagination_status: paginationStatus, coverage_scope: !isFullMonth ? 'PARTIAL_WEEK' : (completedAll ? 'FULL_MONTH' : 'PARTIAL_PAGES'),
    covered_weeks: coveredWeeks, is_full_month: isFullMonth && completedAll, raw_response_path: pages[0]?.raw_response_path || '',
    raw_response_sha256: pages[0]?.raw_response_sha256 || '', response_sha256: aggSha, request_meta: firstReqMeta, response_meta: lastRespMeta, pages,
  };
}

/** 从已落盘回执响应页提取标准 events.csv 对账行（兼容原始回执与读盘规范化回执） */
export function buildEventsRowsFromReceipts(receipts, targetDir) {
  const rows = [];
  for (const q of receipts || []) {
    if (q.status !== 'SUCCESS') continue;
    const srcId = q.source_id ?? q.sourceId ?? '';
    const qId = q.query_id ?? q.queryId ?? '';
    for (const p of q.pages || []) {
      const relResp = p.response_path ?? p.responsePath ?? '';
      const full = relResp ? path.join(targetDir, relResp) : '';
      if (!full || !fs.existsSync(full)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        for (const r of (Array.isArray(parsed.records) ? parsed.records : [])) {
          const pubTime = String(r.public_time || '').replace(/\./g, '-');
          rows.push([r.event_id || '', '', r.title || '', srcId, srcId, pubTime, '', '', 'ACTIVE', 'DETERMINISTIC_RULE', r.url || '', srcId, qId]);
        }
      } catch {}
    }
  }
  return rows;
}

export function persistQueryReceipts(targetDir, receipts) {
  const receiptsDir = path.join(targetDir, 'receipts');
  fs.mkdirSync(receiptsDir, { recursive: true });
  const receiptJsonPath = path.join(receiptsDir, 'query_receipts.json');
  fs.writeFileSync(receiptJsonPath, JSON.stringify(receipts, null, 2) + '\n', 'utf8');
  return receiptJsonPath;
}

/** 命令行实网存证入口：node scripts/rotation_research/p1NewsLiveCollector.mjs --live-probe --out <独立目录> */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--live-probe')) {
  const getArg = (flag, fallback) => { const i = process.argv.indexOf(flag); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };
  const outDir = path.resolve(getArg('--out', 'backtest/output_rotation_research/p1_live_evidence_20261124_v2'));
  const n1Month = getArg('--n1-month', '2024-02'), n3Month = getArg('--n3-month', '2025-09'), n1Query = getArg('--n1-query', '金融');
  const n3Code = getArg('--n3-code', 'A0701'), maxPages = Math.max(1, Number(getArg('--max-pages', '10')) || 10);
  const govReferer = ['https:/', 'sousuo.www.gov.cn', 'zcwjk', 'policyDocumentLibrary'].join('/');
  const nbsReferer = ['https:/', 'data.stats.gov.cn', 'easyquery.htm?cn=A01'].join('/');
  Promise.all([
    collectNewsQueryMultiPageLive({ targetDir: outDir, sourceId: 'N1_POLICY', queryId: `QRY_N1_GOV_${n1Month.replace('-', '')}_LIVE`, yearMonth: n1Month, buildPageUrl: (p) => buildGovPolicyMonthUrl({ yearMonth: n1Month, page: p, pageSize: 20, query: n1Query }), headers: { Referer: govReferer }, maxPages, isFullMonth: true }),
    collectNewsQueryMultiPageLive({ targetDir: outDir, sourceId: 'N3_MACRO_STATS', queryId: `QRY_N3_NBS_${n3Code}_${n3Month.replace('-', '')}_LIVE`, yearMonth: n3Month, buildPageUrl: () => buildNbsEasyQueryUrl({ yearMonth: n3Month, indicatorCode: n3Code }), headers: { Referer: nbsReferer }, maxPages: 1, isFullMonth: true }),
  ]).then((receipts) => {
    persistQueryReceipts(outDir, receipts);
    const events = buildEventsRowsFromReceipts(receipts, outDir);
    const evHeader = 'event_id,chain_id,title,category,issuer,public_time,decision_available_time,planned_entry_date,ttl_status,labeling_mode,evidence_url,source_id,query_id';
    fs.writeFileSync(path.join(outDir, 'events_probe.csv'), [evHeader, ...events.map(r => r.map(x => `"${String(x).replace(/"/g, '""')}"`).join(','))].join('\n') + '\n', 'utf8');
    console.log(JSON.stringify({ outDir, receipts: receipts.map(r => ({ queryId: r.query_id, sourceId: r.source_id, yearMonth: r.year_month, status: r.status, paginationStatus: r.pagination_status, pagesCompleted: r.pages_completed, pagesPlanned: r.pages_planned, recordsReturned: r.records_returned, error: r.response_meta?.error || null })) }, null, 2));
  }).catch((e) => { console.error(e); process.exitCode = 1; });
}
