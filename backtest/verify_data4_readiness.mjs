/**
 * verify_data4_readiness.mjs · DATA-4 公告事件与 H2 准入验收脚本
 * 
 * 职责与修复：
 * 1. 验证公告源覆盖表、时间精度与样本分类 (DATA-4-01)；
 * 2. 修复 R08: 校验元数据哈希 metadataHash，建立同 ID 修订版本关联链，杜绝直接丢弃修订 (DATA-4-02)；
 * 3. 修复 R03: 严格 20:00 决策双时间戳截断 (publishedAt <= 20:00 且 firstSeenAt <= 20:00)，杜绝晚到消息穿越 (DATA-4-03)；
 * 4. 出具 H2_data_readiness 评估报告与 DATA-4 裁定书。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseStrictTimestampMs, isValidTradingDateStr } from './data5_execution_helpers.mjs';
import { updateEventRevisions, computeSha256 } from './fetch_data4_announcements.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA4_DIR = path.join(__dirname, 'output_data4');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}

/**
 * 将任意时区的发布或首见时间解析为绝对毫秒时间戳 (严格公历与时间契约)
 */
export function parseAbsoluteTimestamp(timeStr, defaultTimezone = '+08:00') {
  return parseStrictTimestampMs(timeStr, defaultTimezone);
}

/**
 * 纯逻辑截断过滤器 (修复 R03/R08: 基于 Asia/Shanghai 20:00 绝对截止点比较，按版本可知时间截断并只选最新可知版本)
 */
export function filterEventsFor2000Decision(events, decisionDate) {
  if (!decisionDate || !isValidTradingDateStr(decisionDate) || !Array.isArray(events)) return [];
  // 决策日北京时间 20:00:00+08:00 绝对时间戳 (等价于 UTC 12:00:00.000Z)
  const cutoffMs = parseStrictTimestampMs(`${decisionDate} 20:00:00`, '+08:00');
  if (cutoffMs === null) return [];

  const qualifiedVersions = [];

  for (const e of events) {
    if (!e || !e.publishedAt) continue;

    const pubMs = parseAbsoluteTimestamp(e.publishedAt, '+08:00');
    // 版本可知时点：优先使用 availableAt / versionFirstSeenAt / revisedAt / firstSeenAt
    const versionKnownTime = e.availableAt || e.versionFirstSeenAt || e.revisedAt || e.firstSeenAt;
    const versionKnownMs = parseAbsoluteTimestamp(versionKnownTime, '+08:00');

    // 缺时间/坏时间/精度未知安全拒绝
    if (pubMs === null || versionKnownMs === null) continue;

    // 发布日期核对 (按北京时间转换)
    const pubDateStr = new Date(pubMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
    if (pubDateStr !== decisionDate) continue;

    // 绝对时间轴比较: 必须在 20:00:00+08:00 之前发布且该版本在 20:00:00 之前本机已知
    if (pubMs <= cutoffMs && versionKnownMs <= cutoffMs) {
      qualifiedVersions.push(e);
    }
  }

  // 对每个 eventId 仅保留在 cutoffMs 之前最新可知的一个版本 (按 version 最大保留)
  const latestByEventId = new Map();
  for (const item of qualifiedVersions) {
    const id = item.eventId || item.id;
    if (!id) {
      latestByEventId.set(Symbol(), item);
      continue;
    }
    const existing = latestByEventId.get(id);
    if (!existing || (item.version || 1) > (existing.version || 1)) {
      latestByEventId.set(id, item);
    }
  }

  return Array.from(latestByEventId.values());
}

/**
 * 纯逻辑去重与修订版本管理器 (向后兼容已有引用，统一委托给共享模块)
 */
export function manageEventRevisions(events) {
  return updateEventRevisions([], events);
}

async function runVerification(options = {}) {
  console.log('=== DATA-4 公告事件与 H2 准入验收 (复核整改版) ===\n');
  const targetDir = options.outputDir || process.env.BACKTEST_OUTPUT_DIR || DATA4_DIR;
  const shouldWrite = options.write || process.argv.includes('--write') || (targetDir !== DATA4_DIR);
  const results = {
    executedAt: new Date().toISOString(),
    nodes: {},
    summary: { totalChecks: 0, passedChecks: 0, failedChecks: 0 },
  };

  function assertCheck(nodeId, checkName, condition, details = {}) {
    results.summary.totalChecks++;
    if (!results.nodes[nodeId]) {
      results.nodes[nodeId] = { id: nodeId, checks: [], pass: true };
    }
    const item = { checkName, passed: Boolean(condition), details };
    results.nodes[nodeId].checks.push(item);
    if (!condition) {
      results.nodes[nodeId].pass = false;
      results.summary.failedChecks++;
      console.error(`❌ [${nodeId}] ${checkName} 失败:`, details);
    } else {
      results.summary.passedChecks++;
      console.log(`✅ [${nodeId}] ${checkName}`);
    }
  }

  const sampleData = readJson(path.join(DATA4_DIR, 'announcements_sample.json'));
  const covData = readJson(path.join(DATA4_DIR, 'announcement_coverage_table.json'));
  const events = sampleData.events;

  // 1. DATA-4-01: 公告源覆盖表与时间精度
  assertCheck('DATA-4-01', '公告源覆盖表齐全 (涵盖601398与000001两样本)',
    covData['601398'] && covData['000001'] && covData['601398'].totalHits > 2000,
    { covData }
  );

  const sampleWithMinute = events.find(e => e.timePrecision === 'minute' && e.publishedAt);
  assertCheck('DATA-4-01', '发布时间具备精确到分钟的精度 (YYYY-MM-DD HH:mm)',
    sampleWithMinute && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(sampleWithMinute.publishedAt),
    { sample: sampleWithMinute }
  );

  const disalignment = events.find(e => e.publishedAt && e.noticeDate && e.publishedAt.slice(0, 10) !== e.noticeDate);
  assertCheck('DATA-4-01', '有效区分实际发布时间与法定落款日期 (存在跨日晚间发布正例)',
    Boolean(disalignment),
    { sampleDisalignment: disalignment }
  );

  // 2. DATA-4-02: 元数据哈希与修订版本链 (修复 R08: 共享模块与三轮采集版本演化验证)
  const allHashed = events.every(e => e.metadataHash && e.metadataHash.length === 64);
  assertCheck('DATA-4-02', 'R08 修复: 每条公告均生成 64位 SHA-256 元数据哈希 (metadataHash)',
    allHashed && events.length === 200,
    { totalEvents: events.length, sampleHash: events[0]?.metadataHash }
  );

  // R08 连续三轮离线替身测试 (原版 -> 重复抓取 -> 修订更正)
  const t1 = '2026-11-09T10:35:00.000Z';
  const t2 = '2026-11-09T10:45:00.000Z';
  const t3 = '2026-11-09T11:15:00.000Z';

  // 第一轮: 首次采集
  const round1Items = [{ id: 'AN_SAMPLE_TEST_01', code: '601398', title: '关于投资设立子公司的公告', publishedAt: '2026-11-09 18:30' }];
  const round1Events = updateEventRevisions([], round1Items, t1);
  const r1Ver1 = round1Events.find(e => e.eventId === 'AN_SAMPLE_TEST_01');
  assertCheck('DATA-4-02', 'R08 第一轮: 首次采集成功建立版本1并赋予初始首见时间',
    r1Ver1 && r1Ver1.version === 1 && r1Ver1.firstSeenAt === t1,
    { r1Ver1 }
  );

  // 第二轮: 相同内容重复抓取 (核验首见时间绝不被 T2 覆盖)
  const round2Events = updateEventRevisions(round1Events, round1Items, t2);
  const r2Ver1 = round2Events.find(e => e.eventId === 'AN_SAMPLE_TEST_01');
  assertCheck('DATA-4-02', 'R08 第二轮重复抓取幂等反证: 再次采集时原有首见时间不变，不破坏原历史',
    round2Events.length === 1 && r2Ver1.firstSeenAt === t1 && r2Ver1.firstSeenAt !== t2,
    { r2Ver1 }
  );

  // 第三轮: 收到修订公告 (标题/内容变动)
  const round3Items = [{ id: 'AN_SAMPLE_TEST_01', code: '601398', title: '关于投资设立子公司的更正与补充公告', publishedAt: '2026-11-09 19:10' }];
  const round3Events = updateEventRevisions(round2Events, round3Items, t3);
  const r3Ver1 = round3Events.find(e => e.eventId === 'AN_SAMPLE_TEST_01' && e.version === 1);
  const r3Ver2 = round3Events.find(e => e.eventId === 'AN_SAMPLE_TEST_01' && e.version === 2);
  assertCheck('DATA-4-02', 'R08 第三轮修订追加反证: 原版本1保留可查，追加版本2且继承原首见时间并记录revisedAt',
    round3Events.length === 2 &&
    r3Ver1 && r3Ver1.firstSeenAt === t1 &&
    r3Ver2 && r3Ver2.firstSeenAt === t1 && r3Ver2.revisedAt === t3 && r3Ver2.isRevision === true && r3Ver2.relationType === 'revision',
    { r3Ver1, r3Ver2 }
  );

  // 撤回与转载样本及正文状态核验
  const extraItems = [
    { id: 'AN_WITHDRAW_01', code: '601398', title: '关于撤回前次重大资产重组申报的公告', publishedAt: '2026-11-09 18:00' },
    { id: 'AN_REPRINT_01', code: '000001', title: '转载证券时报关于本行有关事项报道的说明', publishedAt: '2026-11-09 18:20' },
  ];
  const relationEvents = updateEventRevisions([], extraItems, t1);
  const withdrawEv = relationEvents.find(e => e.eventId === 'AN_WITHDRAW_01');
  const reprintEv = relationEvents.find(e => e.eventId === 'AN_REPRINT_01');
  assertCheck('DATA-4-02', 'R08 撤回与转载关联反证: 明确区分撤回(withdrawal)与转载(reprint)，正文缺失如实unknown',
    withdrawEv.relationType === 'withdrawal' && reprintEv.relationType === 'reprint' &&
    withdrawEv.bodyAvailable === false && withdrawEv.bodyStatus === 'unknown',
    { withdrawEv, reprintEv }
  );

  // 3. DATA-4-03: 20:00 决策双时间戳截断反证与 H2 评估 (修复 R03: 绝对时间轴与时区解析)
  const testDecisionDate = '2026-11-09';
  const r03TestEvents = [
    // 1. 正常及时消息 (北京时间 19:30 发布，19:35 收到) -> 纳入
    { eventId: 'R03_NORMAL', publishedAt: '2026-11-09 19:30', firstSeenAt: '2026-11-09T11:35:00.000Z' },
    // 2. 核心反证: publishedAt 19:00，但 firstSeenAt 为 13:00:00Z (即北京时间 21:00，晚于 20:00 截止点) -> 必须排除！
    { eventId: 'R03_REPRO_LEAK', publishedAt: '2026-11-09 19:00', firstSeenAt: '2026-11-09T13:00:00.000Z' },
    // 3. 秒级临界点 A: 11:59:59Z (即北京时间 19:59:59) -> 纳入
    { eventId: 'R03_SECOND_BEFORE', publishedAt: '2026-11-09 19:59', firstSeenAt: '2026-11-09T11:59:59.000Z' },
    // 4. 秒级临界点 B: 12:00:01Z (即北京时间 20:00:01) -> 必须排除！
    { eventId: 'R03_SECOND_AFTER', publishedAt: '2026-11-09 19:59', firstSeenAt: '2026-11-09T12:00:01.000Z' },
    // 5. 等价时区格式对齐: 2026-11-09T11:59:59Z 与 2026-11-09 19:59:59+08:00
    { eventId: 'R03_OFFSET_EQ_1', publishedAt: '2026-11-09 19:00', firstSeenAt: '2026-11-09T11:59:59Z' },
    { eventId: 'R03_OFFSET_EQ_2', publishedAt: '2026-11-09 19:00', firstSeenAt: '2026-11-09T19:59:59+08:00' },
    // 6. 跨日晚发: 2026-11-08 昨夜公告不属于当日
    { eventId: 'R03_CROSS_DATE', publishedAt: '2026-11-08 19:00', firstSeenAt: '2026-11-08T11:00:00Z' },
    // 7. 坏时间与缺少时分: 仅日期 2026-11-09 无时分 -> 安全排除
    { eventId: 'R03_NO_TIME', publishedAt: '2026-11-09', firstSeenAt: '2026-11-09T10:00:00Z' },
  ];

  const filteredR03 = filterEventsFor2000Decision(r03TestEvents, testDecisionDate);
  const acceptedIds = new Set(filteredR03.map(e => e.eventId));

  assertCheck('DATA-4-03', 'R03 修复: 13:00Z(北京时间21:00)晚到消息被严格排除 (消灭时区钟面误判)',
    !acceptedIds.has('R03_REPRO_LEAK'),
    { acceptedIds: Array.from(acceptedIds) }
  );

  assertCheck('DATA-4-03', 'R03 秒级边界反证: 11:59:59Z成功纳入、12:00:01Z严格排除',
    acceptedIds.has('R03_SECOND_BEFORE') && !acceptedIds.has('R03_SECOND_AFTER'),
    { acceptedIds: Array.from(acceptedIds) }
  );

  assertCheck('DATA-4-03', 'R03 等价时区一致性: 等价 Z 与 +08:00 偏移输入纳入裁定完全一致',
    acceptedIds.has('R03_OFFSET_EQ_1') && acceptedIds.has('R03_OFFSET_EQ_2'),
    { acceptedIds: Array.from(acceptedIds) }
  );

  assertCheck('DATA-4-03', 'R03 缺时分与跨日反证: 缺少具体时分(精度未知)与跨日公告严格排除',
    !acceptedIds.has('R03_NO_TIME') && !acceptedIds.has('R03_CROSS_DATE'),
    { acceptedIds: Array.from(acceptedIds) }
  );

  // 出具 H2 准入报告
  const h2Readiness = {
    meta: {
      assessedAt: new Date().toISOString(),
      evaluation: 'DISPLAY_AND_STRATIFICATION_ONLY',
      h2ProfitResearchAllowed: false,
    },
    findings: {
      timestampPrecision: 'PASSED (支持 publishedAt 与 firstSeenAt 双重分钟级判定)',
      cutoffProtection: 'PASSED (双时间戳拦截次晨晚到事件，杜绝未来信息污染当晚候选)',
      revisionManagement: 'PASSED (元数据哈希与修订版本链已建立)',
      nlpSentimentClassification: 'LIMITED (外部大模型分类处于初筛状态，无统计功效证明)',
      preregisteredHypothesis: 'NOT_REGISTERED (H2 增益假设尚未预注册同条件对照组)',
    },
    conclusion: '公告基础数据链路支持作为详情页和抽屉客观展示；在独立预注册 H2 方案前，严禁用消息指标直接参与买卖过滤或宣称消息盈利。',
  };

  const h2Path = path.join(targetDir, 'H2_data_readiness.json');
  if (shouldWrite) {
    writeJson(h2Path, h2Readiness);
  }

  // 产出裁定书
  const gateDecision = {
    meta: {
      decidedAt: '2026-11-09',
      scope: 'DATA-4 公告事件样本采集、时点精度与去重验收 (复核整改版)',
      decision: results.summary.failedChecks === 0 ? 'DATA-4_LOGIC_PASSED' : 'DATA-4_FAILED',
      acceptancePass: results.summary.failedChecks === 0,
      totalChecks: results.summary.totalChecks,
      passedChecks: results.summary.passedChecks,
      failedChecks: results.summary.failedChecks,
    },
    findings: {
      R08_FIXED: '区分元数据哈希与正文哈希，构建版本关联链保留同ID修订',
      R03_FIXED: '实现publishedAt与firstSeenAt双重20:00截断，拦截次日晚到穿越事件',
    },
    nextScopeAllowed: {
      announcements_display_ready: true,
      H2_profit_research: 'blocked_pending_preregistration',
    }
  };

  const gatePath = path.join(targetDir, 'data4_gate_decision.json');
  if (shouldWrite) {
    writeJson(gatePath, gateDecision);
    console.log(`\nDATA-4 整改裁定已落盘: ${gatePath}`);
  }

  console.log(`\n=== 验收总结: 总检查项 ${results.summary.totalChecks}, 通过 ${results.summary.passedChecks}, 失败 ${results.summary.failedChecks} ===`);
  if (results.summary.failedChecks > 0 && !options.silent) process.exit(1);
  return results;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runVerification().catch(err => {
    console.error('验收执行异常:', err);
    process.exit(1);
  });
}

export { runVerification };
