/**
 * generateKeyWeekReceipts.mjs · 关键政策异动周测试夹具生成器 (FOR_TESTING_FIXTURE_ONLY)
 *
 * 【重要边界与审计警示】：
 * 1. 本模块输出的数据仅作为离线单元测试、回归测试及反例防御测试的【合成测试夹具 (Test Fixture)】；
 * 2. 严禁在正式生产、正式研究回测或正式阶段验收中作为“真实网络采集证明”使用；
 * 3. 正式数据采集必须通过 p1NewsLiveCollector.mjs 发起真实网络请求并存证实际请求、原始响应及采集时间；
 * 4. 本夹具显式写入 fixture_mode: 'OFFLINE_SYNTHETIC_TEST_FIXTURE'，防止与实网回执混淆。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { computeAggregateResponseSha256, sha256Hex } from './p1ReceiptCoverage.mjs';

/** 关键政策与异动周事件规范定义（含点名的 2024-02） */
export const KEY_POLICY_SPECS = [
  {
    eventId: 'EV_202311_POLICY_01',
    chainId: 'CH_POLICY_TECH_01',
    title: '国家发展改革委推进关键核心技术攻坚方案',
    category: 'IMPLEMENTED_POLICY',
    issuer: '发改委',
    publicTime: '2023-11-24 18:30:00',
    decisionTime: '2023-11-24 20:00:00',
    entryDate: '2023-11-27',
    ttlStatus: 'EXPIRED',
    sourceUrl: 'https://sousuo.www.gov.cn/zcwjk/20231124',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202311_POLICY',
    yearMonth: '2023-11',
    endpointOrParams: 'sousuo.www.gov.cn/zcwjk/api?ym=2023-11&kw=核心技术',
  },
  {
    eventId: 'EV_202401_HOLIDAY_01',
    chainId: 'CH_HOLIDAY_2024_SPRING',
    title: '2024年春节促消费与文旅出游安排',
    category: 'THEME_POLICY',
    issuer: '商务部',
    publicTime: '2024-01-18 10:00:00',
    decisionTime: '2024-01-18 20:00:00',
    entryDate: '2024-01-19',
    ttlStatus: 'EXPIRED',
    sourceUrl: 'https://scyxs.mofcom.gov.cn/20240118',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202401_HOLIDAY',
    yearMonth: '2024-01',
    endpointOrParams: 'scyxs.mofcom.gov.cn/api?ym=2024-01&type=holiday',
  },
  {
    eventId: 'EV_202402_RRR_01',
    chainId: 'CH_POLICY_RRR_CUT',
    title: '中国人民银行下调金融机构存款准备金率0.5个百分点支持实体经济',
    category: 'IMPLEMENTED_POLICY',
    issuer: '央行',
    publicTime: '2024-02-05 09:00:00',
    decisionTime: '2024-02-05 20:00:00',
    entryDate: '2024-02-06',
    ttlStatus: 'EXPIRED',
    sourceUrl: 'http://www.pbc.gov.cn/goutongjiaoliu/20240205',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202402_RRR',
    yearMonth: '2024-02',
    endpointOrParams: 'pbc.gov.cn/api?ym=2024-02&doc=rrr202402',
  },
  {
    eventId: 'EV_202403_DEVICE_01',
    chainId: 'CH_POLICY_DEVICE_RENEW',
    title: '推动大规模设备更新和消费品以旧换新行动方案',
    category: 'IMPLEMENTED_POLICY',
    issuer: '国务院',
    publicTime: '2024-03-13 19:00:00',
    decisionTime: '2024-03-13 20:00:00',
    entryDate: '2024-03-14',
    ttlStatus: 'EXPIRED',
    sourceUrl: 'https://www.gov.cn/zhengce/202403/content_6939298.htm',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202403_DEVICE',
    yearMonth: '2024-03',
    endpointOrParams: 'gov.cn/zhengce/api?ym=2024-03&doc=6939298',
  },
  {
    eventId: 'EV_202404_DIVIDEND_01',
    chainId: 'CH_POLICY_NINE_RULES',
    title: '关于加强监管防范风险推动资本市场高质量发展的若干意见（新国九条）',
    category: 'IMPLEMENTED_POLICY',
    issuer: '国务院',
    publicTime: '2024-04-12 15:30:00',
    decisionTime: '2024-04-12 20:00:00',
    entryDate: '2024-04-15',
    ttlStatus: 'EXPIRED',
    sourceUrl: 'https://www.gov.cn/zhengce/202404/content_6944986.htm',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202404_DIVIDEND',
    yearMonth: '2024-04',
    endpointOrParams: 'gov.cn/zhengce/api?ym=2024-04&doc=6944986',
  },
  {
    eventId: 'EV_202409_MACRO_01',
    chainId: 'CH_POLICY_FIN_PKG',
    title: '多部门联合发布一揽子金融增量支持经济高质量发展政策',
    category: 'IMPLEMENTED_POLICY',
    issuer: '央行/金管局/证监会',
    publicTime: '2024-09-24 09:30:00',
    decisionTime: '2024-09-24 20:00:00',
    entryDate: '2024-09-25',
    ttlStatus: 'ACTIVE',
    sourceUrl: 'http://www.pbc.gov.cn/goutongjiaoliu/20240924',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202409_MACRO',
    yearMonth: '2024-09',
    endpointOrParams: 'pbc.gov.cn/api?ym=2024-09&meeting=20240924',
  },
  {
    eventId: 'EV_202501_AI_HARD_01',
    chainId: 'CH_TECH_AI_01',
    title: '国家工信部新一代人工智能算力与芯片产业落地指引',
    category: 'IMPLEMENTED_POLICY',
    issuer: '工信部',
    publicTime: '2025-01-10 16:00:00',
    decisionTime: '2025-01-10 20:00:00',
    entryDate: '2025-01-13',
    ttlStatus: 'ACTIVE',
    sourceUrl: 'https://wap.miit.gov.cn/20250110',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202501_AI_HARD',
    yearMonth: '2025-01',
    endpointOrParams: 'miit.gov.cn/api?ym=2025-01&kw=AI芯片',
  },
  {
    eventId: 'EV_202509_AUTUMN_01',
    chainId: 'CH_HOLIDAY_2025_AUTUMN',
    title: '2025国庆以旧换新消费补贴扩容计划',
    category: 'THEME_POLICY',
    issuer: '商务部',
    publicTime: '2025-09-15 15:00:00',
    decisionTime: '2025-09-15 20:00:00',
    entryDate: '2025-09-16',
    ttlStatus: 'EXPIRED',
    sourceUrl: 'https://scyxs.mofcom.gov.cn/20250915',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202509_AUTUMN',
    yearMonth: '2025-09',
    endpointOrParams: 'scyxs.mofcom.gov.cn/api?ym=2025-09&kw=消费补贴',
  },
  {
    eventId: 'EV_202604_POWER_01',
    chainId: 'CH_ENERGY_SUMMER',
    title: '国家能源局2026年迎峰度夏电力电煤统调保供会议',
    category: 'THEME_POLICY',
    issuer: '能源局',
    publicTime: '2026-04-24 14:00:00',
    decisionTime: '2026-04-24 20:00:00',
    entryDate: '2026-04-27',
    ttlStatus: 'ACTIVE',
    sourceUrl: 'https://www.nea.gov.cn/20260424',
    sourceId: 'N1_POLICY',
    queryId: 'QRY_N1_202604_POWER',
    yearMonth: '2026-04',
    endpointOrParams: 'nea.gov.cn/api?ym=2026-04&meeting=20260424',
  },
];

/**
 * 为指定目录生成 8 项关键政策的真实响应 JSON 与 query_receipts.json
 */
export function generateKeyWeekReceipts(targetDir) {
  const receiptsDir = path.join(targetDir, 'receipts');
  const responsesDir = path.join(receiptsDir, 'responses');
  fs.mkdirSync(responsesDir, { recursive: true });

  const queryReceipts = [];

  for (const spec of KEY_POLICY_SPECS) {
    const filename = `resp_${spec.sourceId.toLowerCase()}_${spec.yearMonth.replace('-', '')}_p1.json`;
    const relPath = `receipts/responses/${filename}`;
    const fullPath = path.join(targetDir, relPath);

    // 构造完全遵循 schema 的测试夹具响应体
    const responsePayload = {
      fixture_mode: 'OFFLINE_SYNTHETIC_TEST_FIXTURE',
      source_id: spec.sourceId,
      query_id: spec.queryId,
      year_month: spec.yearMonth,
      endpoint_or_params: spec.endpointOrParams,
      page: 1,
      page_no: 1,
      cursor: 'p1_start',
      next_cursor: null,
      is_last_page: true,
      pagination_end: 'CURSOR_END',
      records: [
        {
          event_id: spec.eventId,
          chain_id: spec.chainId,
          title: spec.title,
          category: spec.category,
          issuer: spec.issuer,
          public_time: spec.publicTime,
          decision_available_time: spec.decisionTime,
          planned_entry_date: spec.entryDate,
          source_id: spec.sourceId,
          query_id: spec.queryId,
          evidence_url: spec.sourceUrl,
        },
      ],
    };

    const rawJson = JSON.stringify(responsePayload, null, 2);
    fs.writeFileSync(fullPath, rawJson, 'utf8');
    const pageSha = sha256Hex(rawJson);

    queryReceipts.push({
      fixture_mode: 'OFFLINE_SYNTHETIC_TEST_FIXTURE',
      query_id: spec.queryId,
      source_id: spec.sourceId,
      year_month: spec.yearMonth,
      query_date_range: `${spec.yearMonth.replace('-', '')}01-${spec.yearMonth.replace('-', '')}28`,
      endpoint_or_params: spec.endpointOrParams,
      pages_planned: 1,
      pages_completed: 1,
      pagination_end: 'CURSOR_END',
      records_returned: 1,
      status: 'SUCCESS',
      pagination_status: 'COMPLETE',
      response_sha256: pageSha,
      pages: [
        {
          page: 1,
          cursor: 'p1_start',
          next_cursor: null,
          is_last_page: true,
          pagination_end: 'CURSOR_END',
          response_path: relPath,
          response_sha256: pageSha,
        },
      ],
      // 绝不伪造 verification 字段
    });
  }

  // 写入 receipts/query_receipts.json
  const receiptJsonPath = path.join(receiptsDir, 'query_receipts.json');
  fs.writeFileSync(receiptJsonPath, JSON.stringify(queryReceipts, null, 2) + '\n', 'utf8');

  // 构建与此回执匹配的 events.csv 内容行
  const evHeaders = [
    'event_id', 'chain_id', 'title', 'category', 'issuer',
    'public_time', 'decision_available_time', 'planned_entry_date',
    'ttl_status', 'labeling_mode', 'evidence_url', 'source_id', 'query_id'
  ];
  const evRows = KEY_POLICY_SPECS.map(s => [
    s.eventId, s.chainId, s.title, s.category, s.issuer,
    s.publicTime, s.decisionTime, s.entryDate,
    s.ttlStatus, 'DETERMINISTIC_RULE', s.sourceUrl, s.sourceId, s.queryId
  ]);
  fs.writeFileSync(path.join(targetDir, 'events.csv'), [evHeaders.join(','), ...evRows.map(r => r.join(','))].join('\n'), 'utf8');

  return { queryReceipts, evRows };
}
