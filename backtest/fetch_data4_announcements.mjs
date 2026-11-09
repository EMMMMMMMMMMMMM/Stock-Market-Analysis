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

function computeSha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

async function fetchAnnouncementSamples() {
  console.log('1. 正在获取工商银行 (601398) 与平安银行 (000001) 官方公告样本...');
  const codes = ['601398', '000001'];
  const allEvents = [];
  const coverageByCode = {};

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
      // 修复 R08: 明确这是元数据哈希，非全文哈希
      const metadataHash = computeSha256(`${item.id}_${item.title}_${item.time}`);
      const isRevision = /更正|补充|修订|澄清|调整/.test(item.title);
      
      let timePrecision = 'unknown';
      if (item.publishedAt) {
        timePrecision = 'minute';
      } else if (item.noticeDate) {
        timePrecision = 'day';
      }

      allEvents.push({
        eventId: item.id,
        version: 1,
        stockCode: code,
        title: item.title,
        publishedAt: item.publishedAt,
        noticeDate: item.noticeDate,
        firstSeenAt: res.fetchedAt, // 修复 R03: 记录本机首次接收时间戳
        timePrecision,
        isRevision,
        topics: item.topics,
        url: item.url,
        metadataHash,               // 修复 R08: 明确命名
        bodyAvailable: false,       // 真实披露：列表接口未抓取正文全文
        bodyHash: null,
      });
    }
  }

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

  const outPath = path.join(OUTPUT_DIR, 'announcements_sample.json');
  fs.writeFileSync(outPath, JSON.stringify(sampleData, null, 2), 'utf8');
  console.log(`   公告样本已落盘: ${outPath} (共 ${allEvents.length} 条)`);

  const covPath = path.join(OUTPUT_DIR, 'announcement_coverage_table.json');
  fs.writeFileSync(covPath, JSON.stringify(coverageByCode, null, 2), 'utf8');
  console.log(`   公告源覆盖表已落盘: ${covPath}`);

  return sampleData;
}

fetchAnnouncementSamples().catch(err => {
  console.error('公告抓取失败:', err);
  process.exit(1);
});
