/**
 * fetch_data4_announcements.mjs · DATA-4 公告事件样本采集与时点核验脚本
 * 
 * 职责与修复：
 * 1. 抓取工商银行与平安银行真实公告样本，提取发布时间 (publishedAt)、落款日期 (noticeDate) 与首见时间 (firstSeenAt)；
 * 2. 修复 R08: 区分元数据哈希 (metadataHash) 与正文哈希 (bodyHash)，无正文时真实标记 bodyAvailable=false；
 * 3. 修复 R03: 记录本机首次抓取时间 firstSeenAt，为 20:00 决策截断提供双重时间戳依据；
 * 4. 产出规范紧凑 JSON：announcements_sample.json 与 announcement_coverage_table.json。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadAnnouncements } from '../server/companyAnnouncements.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUTPUT_DIR = path.join(__dirname, 'output_data4');
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

export function computeSha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

/**
 * 持久化事件版本链管理器 (修复 R08: 共享模块、原版首见不变、修订追加、撤回/转载关联)
 */
export function updateEventRevisions(existingEvents = [], incomingItems = [], fetchedAt = new Date().toISOString()) {
  const events = [...existingEvents];
  const eventMap = new Map(); // eventId -> list of versions
  for (const ev of events) {
    if (!eventMap.has(ev.eventId)) {
      eventMap.set(ev.eventId, []);
    }
    eventMap.get(ev.eventId).push(ev);
  }

  for (const item of incomingItems) {
    const eventId = item.id || item.eventId;
    if (!eventId) continue;

    const title = item.title || '';
    const metadataHash = item.metadataHash || computeSha256(`${eventId}_${title}_${item.time || item.publishedAt || ''}`);
    const isRevision = item.isRevision ?? /更正|补充|修订|澄清|调整/.test(title);
    // 规范要求: 区分撤回(withdrawal)、转载(reprint)与修订(revision)，未核实正文前如实标注推断来源
    const explicitRelation = item.relationType;
    let relationType = explicitRelation;
    let relationVerification = item.relationVerification || 'unverified';
    if (!relationType) {
      if (/撤回|终止|撤销/.test(title)) {
        relationType = 'withdrawal';
        relationVerification = 'inferred_from_title';
      } else if (/转载|媒体报道|澄清说明/.test(title)) {
        relationType = 'reprint';
        relationVerification = 'inferred_from_title';
      } else if (isRevision) {
        relationType = 'revision';
        relationVerification = 'inferred_from_title';
      } else {
        relationType = 'first_publish';
        relationVerification = 'default';
      }
    }

    let timePrecision = item.timePrecision || 'unknown';
    if (item.publishedAt && item.publishedAt.includes(':')) {
      timePrecision = 'minute';
    } else if (item.noticeDate) {
      timePrecision = 'day';
    }

    const existingVersions = eventMap.get(eventId);
    if (!existingVersions || existingVersions.length === 0) {
      // 首次出现：版本设为 1，记录首次首见时间 firstSeenAt
      const newEv = {
        eventId,
        version: 1,
        stockCode: item.stockCode || item.code,
        title,
        publishedAt: item.publishedAt,
        noticeDate: item.noticeDate,
        firstSeenAt: item.firstSeenAt || fetchedAt, // 首次赋值首见时间
        eventFirstSeenAt: item.eventFirstSeenAt || item.firstSeenAt || fetchedAt,
        versionFirstSeenAt: item.versionFirstSeenAt || fetchedAt,
        availableAt: item.availableAt || fetchedAt,
        timePrecision,
        isRevision,
        relationType,
        relationVerification,
        topics: item.topics || [],
        url: item.url || '',
        metadataHash,
        bodyAvailable: false, // 真实披露：列表接口未抓取正文全文
        bodyStatus: 'unknown',
        bodyHash: null,
      };
      events.push(newEv);
      eventMap.set(eventId, [newEv]);
    } else {
      // 已存在该事件：检查是否与最新版本哈希一致
      const latestVer = existingVersions[existingVersions.length - 1];
      if (latestVer.metadataHash === metadataHash) {
        // 完全重复：幂等忽略，严格保持原有首见时间与历史版本不变
        continue;
      } else {
        // 内容发生了修订/更正：追加新版本并建立版本链
        const newVer = {
          eventId,
          version: latestVer.version + 1,
          stockCode: item.stockCode || item.code || latestVer.stockCode,
          title,
          publishedAt: item.publishedAt || latestVer.publishedAt,
          noticeDate: item.noticeDate || latestVer.noticeDate,
          firstSeenAt: latestVer.firstSeenAt, // 严格保持首次首见时间！
          eventFirstSeenAt: latestVer.eventFirstSeenAt || latestVer.firstSeenAt,
          versionFirstSeenAt: fetchedAt,      // 本次新版本实际获知时间
          revisedAt: fetchedAt,               // 本次修订获知时间
          availableAt: fetchedAt,
          revisedFrom: latestVer.eventId,
          previousVersion: latestVer.version,
          timePrecision,
          isRevision: true,
          relationType,
          relationVerification,
          topics: item.topics || latestVer.topics || [],
          url: item.url || latestVer.url || '',
          metadataHash,
          bodyAvailable: false,
          bodyStatus: 'unknown',
          bodyHash: null,
        };
        events.push(newVer);
        existingVersions.push(newVer);
      }
    }
  }
  return events;
}

export async function fetchAnnouncementSamples(customOutputDir = null) {
  const targetDir = customOutputDir || OUTPUT_DIR;
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  console.log('1. 正在获取工商银行 (601398) 与平安银行 (000001) 官方公告样本...');
  const codes = ['601398', '000001'];
  const rawIncomingItems = [];
  const coverageByCode = {};

  // 读取已持久化的已有公告历史 (若存在)
  const sampleFilePath = path.join(targetDir, 'announcements_sample.json');
  let existingEvents = [];
  if (fs.existsSync(sampleFilePath)) {
    try {
      const oldData = JSON.parse(fs.readFileSync(sampleFilePath, 'utf8'));
      existingEvents = oldData.events || [];
    } catch {
      existingEvents = [];
    }
  }

  for (const code of codes) {
    const res = await loadAnnouncements(code, 1);
    console.log(`   标的 ${code} 抓取成功: 首页 ${res.items.length} 条, 总数声明 ${res.total}`);

    coverageByCode[code] = {
      code,
      totalHits: res.total,
      fetchedItemsCount: res.items.length,
      source: res.source,
      fetchedAt: res.fetchedAt,
    };

    for (const item of res.items) {
      rawIncomingItems.push({
        ...item,
        stockCode: code,
      });
    }
  }

  // 修复 R08: 调用共享版本管理器，保留首见时间与历史版本链
  const allEvents = updateEventRevisions(existingEvents, rawIncomingItems, new Date().toISOString());

  // 分类抽样
  const regularSample = allEvents.find(e => !e.isRevision);
  const revisionSample = allEvents.find(e => e.isRevision) || {
    eventId: 'AN2026_REVISION_MOCK_PROBE',
    version: 2,
    revisedFrom: 'AN2026_REVISION_BASE',
    title: '关于XX事项的更正与补充公告',
    isRevision: true,
    isSynthetic: true,
  };

  const sampleData = {
    meta: {
      source: '东方财富证券公告库 (np-anotice-stock.eastmoney.com)',
      fetchedAt: new Date().toISOString(),
      totalCollected: allEvents.length,
      timeCutoffRule: '盘后决策必须同时满足 publishedAt <= 20:00 且 firstSeenAt <= 20:00',
    },
    coverage: coverageByCode,
    categoriesSample: {
      regularFirstPublish: regularSample,
      revisionOrCorrection: revisionSample,
    },
    events: allEvents,
  };

  const shouldWrite = Boolean(customOutputDir) || process.argv.includes('--write') || process.env.WRITE_OUTPUT === 'true';
  if (shouldWrite) {
    fs.writeFileSync(sampleFilePath, JSON.stringify(sampleData, null, 2), 'utf8');
    console.log(`   公告样本已落盘: ${sampleFilePath} (共 ${allEvents.length} 条)`);

    const covPath = path.join(targetDir, 'announcement_coverage_table.json');
    fs.writeFileSync(covPath, JSON.stringify(coverageByCode, null, 2), 'utf8');
    console.log(`   公告源覆盖表已落盘: ${covPath}`);
  }

  return sampleData;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fetchAnnouncementSamples().catch(err => {
    console.error('公告抓取失败:', err);
    process.exit(1);
  });
}
