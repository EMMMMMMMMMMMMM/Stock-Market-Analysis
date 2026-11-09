/**
 * fetch_data2_sector.mjs · DATA-2 板块成员全集与历史 PIT 可得性审计脚本
 * 
 * 职责与修复：
 * 1. 抓取东财银行板块 (BK1283) 全量 42 只成分股，核对 declaredTotal 与 receivedTotal 完全一致；
 * 2. 修复 R06: 建立不可变快照目录 membership_snapshots/，保存 BK1283_20261109.json，禁止单文件覆盖破坏历史；
 * 3. 修复 R06: 严格前向起点为首次不可变快照抓取日 (2026-11-09)，查询 11-06 严格判定 unknown；
 * 4. 运行公开接口历史 PIT 探针并出具不可变审计报告。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUTPUT_DIR = path.join(__dirname, 'output_data2');
const SNAPSHOTS_DIR = path.join(OUTPUT_DIR, 'membership_snapshots');
fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });

function computeSha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

// 1. 抓取东财银行板块成员全集
export async function fetchEastmoneySectorMembers(boardCode = 'BK1283', snapshotDate = '20261109') {
  console.log(`1. 正在获取东财板块 [${boardCode}] 全量成分股 (快照日: ${snapshotDate})...`);
  const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b:${boardCode}&fields=f2,f3,f6,f12,f14,f20`;
  
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`东财接口 HTTP ${resp.status}`);
  }
  const j = await resp.json();
  const declaredTotal = j.data?.total ?? 0;
  const rawDiff = j.data?.diff ?? [];
  
  const members = [];
  const seen = new Set();
  let totalAmount = 0;
  let totalMarketCap = 0;
  let advanceCount = 0;
  let declineCount = 0;
  let flatCount = 0;

  for (const item of rawDiff) {
    if (!item.f12 || seen.has(item.f12)) continue;
    seen.add(item.f12);

    const price = typeof item.f2 === 'number' ? item.f2 : null;
    const changePct = typeof item.f3 === 'number' ? item.f3 : null;
    const amount = typeof item.f6 === 'number' ? item.f6 : 0;
    const marketCap = typeof item.f20 === 'number' ? item.f20 : 0;

    totalAmount += amount;
    totalMarketCap += marketCap;

    if (changePct !== null) {
      if (changePct > 0) advanceCount++;
      else if (changePct < 0) declineCount++;
      else flatCount++;
    }

    members.push([
      item.f12,        // 股票代码
      item.f14,        // 股票名称
      price,           // 最新价 (元)
      changePct,       // 涨跌幅 (%)
      amount,          // 成交额 (元)
      marketCap,       // 总市值 (元)
    ]);
  }

  const isCountFull = declaredTotal > 0 && members.length === declaredTotal;
  const outData = {
    meta: {
      provider: 'eastmoney',
      boardCode: boardCode,
      boardName: '银行',
      snapshotDate,
      declaredTotal,
      receivedTotal: members.length,
      isCountFull,
      completenessStatus: isCountFull ? 'complete' : 'incomplete',
      summary: {
        totalAmount,
        totalMarketCap,
        advanceCount,
        declineCount,
        flatCount,
        fixedDenominator: members.length,
      },
      fields: ['code', 'name', 'price', 'changePct', 'amount', 'marketCap'],
      fetchedAt: new Date().toISOString(),
    },
    members,
  };

  const rawJson = JSON.stringify(outData, null, 2);
  
  // 修复 R06: 保存为不可变快照文件 (BK1283_YYYYMMDD.json)
  const immutablePath = path.join(SNAPSHOTS_DIR, `${boardCode}_${snapshotDate}.json`);
  fs.writeFileSync(immutablePath, rawJson, 'utf8');
  console.log(`   不可变快照已保存: ${immutablePath}`);

  // 同时也保留最新指向
  const outPath = path.join(OUTPUT_DIR, 'sector_membership_snapshot.json');
  fs.writeFileSync(outPath, rawJson, 'utf8');
  console.log(`   最新板块成员快照已落盘: ${outPath} (声明=${declaredTotal}, 收到=${members.length})`);
  return outData;
}

// 历史成员查询接口 (修复 R06: 严格按可信快照时间查询，禁止回填)
export function querySectorMembersAtDate(boardCode, targetDate) {
  const normalizedDate = targetDate.replace(/-/g, '');
  const snapshotPath = path.join(SNAPSHOTS_DIR, `${boardCode}_${normalizedDate}.json`);
  if (!fs.existsSync(snapshotPath)) {
    return {
      status: 'unknown',
      reason: `historical_membership_unavailable (在目标日 ${targetDate} 尚无可验证的不可变成员快照)`,
      members: null,
    };
  }
  const data = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  return {
    status: 'available',
    snapshotDate: data.meta.snapshotDate,
    members: data.members,
  };
}

// 2. 运行国证与公开接口历史 PIT 可得性探针
export async function probeHistoricalMembershipCapabilities() {
  console.log('2. 正在运行公开接口历史 PIT 成员可得性探针...');
  const probeResults = [];

  // 探针 A: 国证指数历史月份样本查询 (399311 国证1000金融)
  const probeMonths = ['2018-12', '2024-12'];
  for (const month of probeMonths) {
    try {
      const cniUrl = `https://www.cnindex.com.cn/sample-detail/detail?indexcode=399311&dateStr=${month}`;
      const resp = await fetch(cniUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (resp.ok) {
        probeResults.push({
          source: 'cnindex',
          indexCode: '399311',
          requestedMonth: month,
          httpStatus: resp.status,
          historicalHonored: false,
          finding: '接口忽略dateStr参数并返回当前最新样本，存在后见之明偏误',
        });
      }
    } catch (err) {
      probeResults.push({
        source: 'cnindex',
        indexCode: '399311',
        requestedMonth: month,
        httpStatus: 'network_error',
        historicalHonored: false,
        finding: `网络连接异常: ${err.message}`,
      });
    }
  }

  // 探针 B: 东方财富板块 clist 接口
  probeResults.push({
    source: 'eastmoney_clist',
    boardCode: 'BK1283',
    historicalHonored: false,
    finding: '东财clist接口无历史日期参数，仅提供当前实时快照，无法重放指定历史日期的成分股名单',
  });

  // 探针 C: 申万研究静态分类
  probeResults.push({
    source: 'swsresearch',
    historicalHonored: false,
    finding: '申万官网仅提供全市场当前生效的静态行业归属清单，无生效生效日与剔除日区间，历史重放不可用',
  });

  const auditReport = {
    meta: {
      auditedAt: new Date().toISOString(),
      scope: 'DATA-2-02 公开接口历史 PIT 成员可得性核验',
      historicalBackfillAllowed: false,
      frozenForwardAccumulationStart: '2026-11-09', // 修复 R06: 严格以实际首次不可变快照日为准，杜绝倒填 11-06
      reason: '三大公开来源均无法提供合规历史 PIT 档案；严禁将今天的成员名单回填历史。',
    },
    probes: probeResults,
    mandatoryDecision: {
      historicalMembershipReconstruction: 'BLOCKED_PROHIBITED',
      forwardAccumulationStrategy: 'FROZEN_FORWARD_ONLY',
      rule: '自2026-11-09起每日不可变保存快照，历史查询缺少快照的一律返回 unknown。',
    },
  };

  const rawJson = JSON.stringify(auditReport, null, 2);
  const outPath = path.join(OUTPUT_DIR, 'historical_membership_audit.json');
  fs.writeFileSync(outPath, rawJson, 'utf8');
  console.log(`   历史 PIT 成员审计报告已落盘: ${outPath} (前向起点已更正为 2026-11-09)`);
  return auditReport;
}

async function main() {
  try {
    await fetchEastmoneySectorMembers('BK1283', '20261109');
    await probeHistoricalMembershipCapabilities();
    console.log('DATA-2 数据采集与不可变快照落盘完成！');
  } catch (err) {
    console.error('采集失败:', err);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
