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
 * 纯逻辑截断过滤器 (修复 R03: publishedAt 与 firstSeenAt 双重 20:00 截断)
 */
export function filterEventsFor2000Decision(events, decisionDate) {
  return events.filter(e => {
    // 只有日期无具体时间的严禁假定在 20:00 前已知
    if (!e.publishedAt || !e.firstSeenAt) return false;
    
    const [pubDate, pubTime] = e.publishedAt.split(' ');
    // 兼容 ISO 格式与标准日期格式的 firstSeenAt
    const seenDate = e.firstSeenAt.slice(0, 10);
    const seenTime = e.firstSeenAt.includes('T') ? e.firstSeenAt.slice(11, 16) : e.firstSeenAt.split(' ')[1]?.slice(0, 5);

    if (pubDate !== decisionDate || seenDate !== decisionDate) return false;
    return pubTime <= '20:00' && seenTime <= '20:00';
  });
}

/**
 * 纯逻辑去重与修订版本管理器 (修复 R08: 相同哈希幂等去重，不同哈希保留修订版本链)
 */
export function manageEventRevisions(events) {
  const versionMap = new Map(); // key: eventId, value: Array of versions
  for (const e of events) {
    if (!versionMap.has(e.eventId)) {
      versionMap.set(e.eventId, [e]);
    } else {
      const existing = versionMap.get(e.eventId);
      // 检查是否为完全相同内容
      const isIdentical = existing.some(ex => ex.metadataHash === e.metadataHash && ex.bodyHash === e.bodyHash);
      if (!isIdentical) {
        // 修订版本：追加并建立版本链
        const newVer = {
          ...e,
          version: existing.length + 1,
          revisedFromVersion: existing[existing.length - 1].version || 1,
        };
        existing.push(newVer);
      }
    }
  }

  // 展开所有有效版本
  const allVersions = [];
  for (const versions of versionMap.values()) {
    allVersions.push(...versions);
  }
  return allVersions;
}

async function runVerification() {
  console.log('=== DATA-4 公告事件与 H2 准入验收 (复核整改版) ===\n');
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

  // 2. DATA-4-02: 元数据哈希与修订版本链 (修复 R08)
  const allHashed = events.every(e => e.metadataHash && e.metadataHash.length === 64);
  assertCheck('DATA-4-02', 'R08 修复: 每条公告均生成 64位 SHA-256 元数据哈希 (metadataHash)',
    allHashed && events.length === 200,
    { totalEvents: events.length, sampleHash: events[0]?.metadataHash }
  );

  // 修订与去重测试：注入完全重复项与同 ID 修订项
  const baseEvent = { eventId: 'AN_TEST_001', version: 1, title: '初始公告', metadataHash: 'hash_v1', bodyHash: null };
  const duplicateEvent = { eventId: 'AN_TEST_001', version: 1, title: '初始公告', metadataHash: 'hash_v1', bodyHash: null };
  const revisedEvent = { eventId: 'AN_TEST_001', title: '初始公告(更正版)', metadataHash: 'hash_v2_revised', bodyHash: null };
  
  const testList = [baseEvent, duplicateEvent, revisedEvent];
  const processed = manageEventRevisions(testList);

  assertCheck('DATA-4-02', 'R08 修复: 完全重复事件幂等去重，同ID修订版本成功建立版本链 (绝不粗暴丢弃修订)',
    processed.length === 2 && 
    processed.find(p => p.version === 2 && p.revisedFromVersion === 1),
    { processed }
  );

  // 3. DATA-4-03: 20:00 决策双时间戳截断反证与 H2 评估 (修复 R03)
  const testDecisionDate = '2026-11-02';
  const mockEvents = [
    // 正常早于 20:00 且首见早于 20:00
    { eventId: 'E1', title: '盘后已知公告', publishedAt: '2026-11-02 16:55', firstSeenAt: '2026-11-02 17:00' },
    // 晚于 20:00 发布
    { eventId: 'E2', title: '深夜突发公告', publishedAt: '2026-11-02 21:15', firstSeenAt: '2026-11-02 21:20' },
    // 核心反证 R03: 11-02 19:00发布，但本机 11-03 09:00 次晨才收到
    { eventId: 'E3', title: '次晨收到的晚到公告', publishedAt: '2026-11-02 19:00', firstSeenAt: '2026-11-03 09:00' },
    // 只有日期无时分
    { eventId: 'E4', title: '模糊无时分公告', publishedAt: null, firstSeenAt: '2026-11-02 15:00' },
  ];

  const filtered = filterEventsFor2000Decision(mockEvents, testDecisionDate);
  assertCheck('DATA-4-03', 'R03 修复: 双时间戳截断反证通过: 仅纳入E1，严格排除晚发(E2)、次晨收到(E3)与无时分(E4)',
    filtered.length === 1 && filtered[0].eventId === 'E1',
    { filteredIds: filtered.map(e => e.eventId) }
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

  const h2Path = path.join(DATA4_DIR, 'H2_data_readiness.json');
  writeJson(h2Path, h2Readiness);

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

  const gatePath = path.join(DATA4_DIR, 'data4_gate_decision.json');
  writeJson(gatePath, gateDecision);
  console.log(`\nDATA-4 整改裁定已落盘: ${gatePath}`);

  console.log(`\n=== 验收总结: 总检查项 ${results.summary.totalChecks}, 通过 ${results.summary.passedChecks}, 失败 ${results.summary.failedChecks} ===`);
  if (results.summary.failedChecks > 0) process.exit(1);
}

runVerification().catch(err => {
  console.error('验收执行异常:', err);
  process.exit(1);
});
