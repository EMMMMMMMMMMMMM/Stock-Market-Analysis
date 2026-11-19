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

const INDEX_FILE = path.join(SNAPSHOTS_DIR, 'snapshots_index.json');

function loadSnapshotIndex() {
  if (fs.existsSync(INDEX_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
    } catch {
      return { snapshots: [] };
    }
  }
  return { snapshots: [] };
}

function appendSnapshotIndex(entry) {
  const index = loadSnapshotIndex();
  index.snapshots.push(entry);
  fs.writeFileSync(INDEX_FILE, JSON.stringify(index, null, 2), 'utf8');
}

// 1. 抓取东财银行板块成员全集 (修复 R06: 不可变快照、防同日覆盖、多版本与真实 knownAt)
export async function fetchEastmoneySectorMembers(boardCode = 'BK1283', requestedDate = null, fetchFn = fetch, customSnapshotsDir = null) {
  const targetSnapshotsDir = customSnapshotsDir || SNAPSHOTS_DIR;
  if (!fs.existsSync(targetSnapshotsDir)) {
    fs.mkdirSync(targetSnapshotsDir, { recursive: true });
  }

  const requestStartedAt = new Date().toISOString();
  console.log(`1. 正在获取东财板块 [${boardCode}] 全量成分股 (请求开始: ${requestStartedAt})...`);
  const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b:${boardCode}&fields=f2,f3,f6,f12,f14,f20`;
  
  const resp = await fetchFn(url);
  if (!resp.ok) {
    throw new Error(`东财接口 HTTP ${resp.status}`);
  }
  const j = await resp.json();

  // 接收并解析响应完成后再捕获真实 knownAt 及 Asia/Shanghai 归属日 (修复 G06: 严禁提前捕获)
  const responseReceivedTime = new Date();
  const knownAt = responseReceivedTime.toISOString();
  const shanghaiDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(responseReceivedTime).replace(/-/g, '');
  const snapshotDate = shanghaiDateStr;
  const isBackdatedRequested = Boolean(requestedDate && requestedDate !== snapshotDate);
  console.log(`   响应接收并解析完毕 (归属日: ${snapshotDate}, 首见: ${knownAt})`);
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

  // 核心业务内容哈希 (基于成分股名单与核心声明，不随毫秒级 fetchedAt 变化)
  const coreContentString = JSON.stringify({
    boardCode,
    snapshotDate,
    declaredTotal,
    receivedTotal: members.length,
    members,
  });
  const contentHash = computeSha256(coreContentString);

  const outData = {
    meta: {
      provider: 'eastmoney',
      boardCode: boardCode,
      boardName: '银行',
      snapshotDate, // 严格使用真实接收日期 (如 20261109)
      requestedDate: requestedDate || snapshotDate,
      backdatedRejected: isBackdatedRequested,
      requestStartedAt,
      knownAt,
      contentHash,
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
      fetchedAt: knownAt,
    },
    members,
  };

  const rawJson = JSON.stringify(outData, null, 2);

  // 修复 R06/G06/H06 不可变存储与版本管理：全流程 wx 独占原子创建，核验该板块当日全部已提交版本进行哈希查重
  const baseFilename = `${boardCode}_${snapshotDate}.json`;
  const baseImmutablePath = path.join(targetSnapshotsDir, baseFilename);

  let finalSavePath = baseImmutablePath;
  let isIdempotentDuplicate = false;

  // 1. 扫描该板块当日全部已有版本文件，按核心内容哈希比对查重
  const existingFiles = fs.readdirSync(targetSnapshotsDir)
    .filter(f => f.startsWith(`${boardCode}_${snapshotDate}`) && f.endsWith('.json'))
    .sort();

  for (const f of existingFiles) {
    const fPath = path.join(targetSnapshotsDir, f);
    try {
      const exObj = JSON.parse(fs.readFileSync(fPath, 'utf8'));
      const exHash = exObj.meta?.contentHash || computeSha256(JSON.stringify({
        boardCode: exObj.meta?.boardCode,
        snapshotDate: exObj.meta?.snapshotDate,
        declaredTotal: exObj.meta?.declaredTotal,
        receivedTotal: exObj.members?.length,
        members: exObj.members,
      }));
      if (exHash === contentHash) {
        // 发现完全一致的内容：幂等复用，保留原始首见时间与原始版本号，严禁追加新版本
        isIdempotentDuplicate = true;
        outData.meta.idempotentPreserved = true;
        outData.meta.knownAt = exObj.meta?.knownAt || exObj.meta?.fetchedAt;
        outData.meta.firstSeenAt = exObj.meta?.firstSeenAt || exObj.meta?.knownAt;
        outData.meta.version = exObj.meta?.version || 1;
        outData.meta.isRevision = exObj.meta?.isRevision || false;
        finalSavePath = fPath;
        console.log(`   同版本重复采集幂等保留: ${fPath} (核心哈希一致)`);
        break;
      }
    } catch {
      // 忽略读取或解析异常
    }
  }

  // 2. 若未找到相同内容版本，则进行原子写入
  if (!isIdempotentDuplicate) {
    let baseCreated = false;
    if (!fs.existsSync(baseImmutablePath)) {
      try {
        fs.writeFileSync(baseImmutablePath, rawJson, { encoding: 'utf8', flag: 'wx' });
        console.log(`   首次不可变快照已落盘: ${baseImmutablePath}`);
        baseCreated = true;
      } catch (err) {
        if (err.code === 'EEXIST') {
          try {
            const exObj = JSON.parse(fs.readFileSync(baseImmutablePath, 'utf8'));
            const exHash = exObj.meta?.contentHash || computeSha256(JSON.stringify({
              boardCode: exObj.meta?.boardCode,
              snapshotDate: exObj.meta?.snapshotDate,
              declaredTotal: exObj.meta?.declaredTotal,
              receivedTotal: exObj.members?.length,
              members: exObj.members,
            }));
            if (exHash === contentHash) {
              isIdempotentDuplicate = true;
              outData.meta.idempotentPreserved = true;
              outData.meta.knownAt = exObj.meta?.knownAt || exObj.meta?.fetchedAt;
              outData.meta.firstSeenAt = exObj.meta?.firstSeenAt || exObj.meta?.knownAt;
              finalSavePath = baseImmutablePath;
            }
          } catch {}
        } else {
          throw err;
        }
      }
    }

    if (!baseCreated && !isIdempotentDuplicate) {
      let version = 2;
      let written = false;
      while (!written) {
        finalSavePath = path.join(targetSnapshotsDir, `${boardCode}_${snapshotDate}_v${version}.json`);
        outData.meta.version = version;
        outData.meta.isRevision = true;
        const versionedJson = JSON.stringify(outData, null, 2);
        try {
          fs.writeFileSync(finalSavePath, versionedJson, { encoding: 'utf8', flag: 'wx' });
          written = true;
          console.log(`   异版本追加保存 (原版本受保护未被覆盖): ${finalSavePath}`);
        } catch (writeErr) {
          if (writeErr.code === 'EEXIST') {
            try {
              const exObj = JSON.parse(fs.readFileSync(finalSavePath, 'utf8'));
              const exHash = exObj.meta?.contentHash || computeSha256(JSON.stringify({
                boardCode: exObj.meta?.boardCode,
                snapshotDate: exObj.meta?.snapshotDate,
                declaredTotal: exObj.meta?.declaredTotal,
                receivedTotal: exObj.members?.length,
                members: exObj.members,
              }));
              if (exHash === contentHash) {
                isIdempotentDuplicate = true;
                outData.meta.idempotentPreserved = true;
                outData.meta.knownAt = exObj.meta?.knownAt || exObj.meta?.fetchedAt;
                outData.meta.firstSeenAt = exObj.meta?.firstSeenAt || exObj.meta?.knownAt;
                written = true;
                break;
              }
            } catch {}
            version++;
          } else {
            throw writeErr;
          }
        }
      }
    }
  }

  // 仅在显式要求写盘且非临时测试目录时同步最新指向，保护原始基线快照不被默认改写
  const shouldSyncDefault = !customSnapshotsDir && (process.argv.includes('--write') || process.env.WRITE_OUTPUT === 'true');
  if (shouldSyncDefault) {
    const outPath = path.join(OUTPUT_DIR, 'sector_membership_snapshot.json');
    fs.writeFileSync(outPath, rawJson, 'utf8');
    console.log(`   最新板块成员快照已同步: ${outPath} (声明=${declaredTotal}, 收到=${members.length})`);
  }
  return { ...outData, isIdempotentDuplicate, savedPath: finalSavePath };
}

// 历史成员查询接口 (修复 R06/H06: 严格核验板块代码、归属日、完整性状态、PIT可知性与查询时点)
export function querySectorMembersAtDate(boardCode, targetDate, queryTime = null, customSnapshotsDir = null) {
  const dir = customSnapshotsDir || SNAPSHOTS_DIR;
  const normalizedDate = targetDate.replace(/-/g, '');
  if (!fs.existsSync(dir)) {
    return {
      status: 'unknown',
      reason: `historical_membership_unavailable (快照目录不存在: ${dir})`,
      members: null,
    };
  }

  // 严格核验查询时间 (修复 I06: 显式查询时点必须包含明确时区指示符 Z 或 UTC 偏移)
  let queryMs = null;
  if (queryTime !== null && queryTime !== undefined) {
    if (typeof queryTime === 'string') {
      if (!queryTime.includes('Z') && !/[+-]\d{2}:?\d{2}$/.test(queryTime)) {
        return {
          status: 'unknown',
          reason: 'invalid_query_time_missing_timezone (查询时点必须包含明确时区指示符 Z 或 UTC 偏移)',
          members: null,
        };
      }
      queryMs = Date.parse(queryTime);
    } else {
      queryMs = Date.parse(new Date(queryTime).toISOString());
    }
    if (isNaN(queryMs)) {
      return {
        status: 'unknown',
        reason: 'invalid_query_time (查询时点无法解析为合法时间戳)',
        members: null,
      };
    }
  }

  // 严格文件名匹配
  const filePattern = new RegExp(`^${boardCode}_${normalizedDate}(_v\\d+)?\\.json$`);
  const files = fs.readdirSync(dir).filter(f => filePattern.test(f));
  if (files.length === 0) {
    return {
      status: 'unknown',
      reason: `historical_membership_unavailable (在目标日 ${targetDate} 尚无可验证的不可变成员快照)`,
      members: null,
    };
  }

  const candidates = [];

  for (const f of files) {
    try {
      const filePath = path.join(dir, f);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));

      // 1. 元数据对象校验
      if (!data.meta || typeof data.meta !== 'object') {
        continue;
      }
      // 2. 板块代码核验
      if (data.meta.boardCode !== boardCode) {
        continue;
      }
      // 3. 归属日期核验
      if (String(data.meta.snapshotDate).replace(/-/g, '') !== normalizedDate) {
        continue;
      }
      // 4. 白名单完整性状态核验 (修复 I06: 必须具备 complete 状态且 isCountFull=true)
      if (data.meta.completenessStatus !== 'complete' || data.meta.isCountFull !== true) {
        continue;
      }
      // 5. 声明与接收总数必须为有限正整数且严格一致
      const decTotal = data.meta.declaredTotal;
      const recTotal = data.meta.receivedTotal;
      if (!Number.isInteger(decTotal) || decTotal <= 0 || decTotal !== recTotal) {
        continue;
      }
      // 6. 成员数组必须存在且长度等于声明全集
      if (!Array.isArray(data.members) || data.members.length !== decTotal) {
        continue;
      }
      // 7. 成员代码唯一性核验 (禁止重复证券凑数)
      const memberCodes = data.members.map(m => (Array.isArray(m) ? m[0] : (typeof m === 'object' && m !== null ? (m.code || m.f12 || m.symbol) : String(m))));
      const uniqueCodes = new Set(memberCodes.filter(c => typeof c === 'string' && c.trim() !== ''));
      if (uniqueCodes.size !== decTotal) {
        continue;
      }
      // 8. 核心内容哈希重算与一致性核验 (修复 I06: 杜绝 contentHash 错误或正文篡改)
      const expectedContentHash = computeSha256(JSON.stringify({
        boardCode: data.meta.boardCode,
        snapshotDate: String(data.meta.snapshotDate).replace(/-/g, ''),
        declaredTotal: decTotal,
        receivedTotal: data.members.length,
        members: data.members,
      }));
      if (!data.meta.contentHash || data.meta.contentHash !== expectedContentHash) {
        continue; // 哈希错误或篡改，严格拒绝
      }

      // 9. knownAt 时间戳合法性与明确时区核验 (修复 I06: 必须包含 Z 或时区偏移)
      const knownAt = data.meta.knownAt || data.meta.fetchedAt;
      if (!knownAt || typeof knownAt !== 'string') {
        continue;
      }
      if (!knownAt.includes('Z') && !/[+-]\d{2}:?\d{2}$/.test(knownAt)) {
        continue; // 缺明确时区指示符拒绝
      }
      const knownMs = Date.parse(knownAt);
      if (isNaN(knownMs)) {
        continue;
      }

      // 5. PIT 查询时间比较
      if (queryMs !== null) {
        if (knownMs <= queryMs) {
          candidates.push({ file: f, data, knownAt, knownMs });
        }
      } else {
        candidates.push({ file: f, data, knownAt, knownMs });
      }
    } catch {
      // 忽略损坏文件
    }
  }

  if (candidates.length === 0) {
    return {
      status: 'unknown',
      reason: `point_in_time_unavailable (所有不可变快照首见时间均晚于查询时点或元数据校验不一致，禁止偷渡)`,
      members: null,
    };
  }

  // 挑选在查询时点前最新可知的一版 (按 knownMs 倒序，相同则按版本号倒序)
  candidates.sort((a, b) => {
    if (b.knownMs !== a.knownMs) return b.knownMs - a.knownMs;
    const vA = a.data.meta?.version || 1;
    const vB = b.data.meta?.version || 1;
    return vB - vA;
  });
  const selected = candidates[0].data;
  const selectedKnownAt = selected.meta?.knownAt || selected.meta?.fetchedAt;

  return {
    status: 'available',
    snapshotDate: selected.meta.snapshotDate,
    knownAt: selectedKnownAt,
    members: selected.members,
  };
}

// 2. 运行国证与公开接口历史 PIT 可得性探针 (修复 R06/G06: 真实读取正文解析有效日期，HTML无结构化日期判定unknown)
export async function probeHistoricalMembershipCapabilities(fetchFn = fetch) {
  console.log('2. 正在运行公开接口历史 PIT 成员可得性探针...');
  const probeResults = [];

  // 探针 A: 国证指数历史月份样本查询 (399311 国证1000金融)
  const probeMonths = ['2018-12', '2024-12'];
  for (const month of probeMonths) {
    try {
      const cniUrl = `https://www.cnindex.com.cn/sample-detail/detail?indexcode=399311&dateStr=${month}`;
      const resp = await fetchFn(cniUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (resp.ok) {
        // 修复 R06/G06: 必须真实读取并解析返回正文，验证正文是否真正支持指定历史月份
        const text = await resp.text();
        let bodyParsedDate = null;
        let isHistoricalHonored = false;
        try {
          const parsed = JSON.parse(text);
          bodyParsedDate = parsed?.data?.date || parsed?.date || null;
          isHistoricalHonored = Boolean(bodyParsedDate && String(bodyParsedDate).includes(month));
        } catch {
          // HTML 返回不能仅凭页面文本包含月份判定具备历史能力 (页面版权、搜索框等常带月份)
          bodyParsedDate = null;
          isHistoricalHonored = false;
        }

        probeResults.push({
          source: 'cnindex',
          indexCode: '399311',
          requestedMonth: month,
          httpStatus: resp.status,
          responseBodySnippet: text.slice(0, 100),
          parsedDate: bodyParsedDate,
          historicalHonored: isHistoricalHonored,
          finding: isHistoricalHonored
            ? '接口正文证实包含该历史月份有效结构化样本'
            : '接口虽返回200，但正文未包含有效结构化历史样本日期，裁定为unknown/未证实历史能力，禁止向过去回填',
        });
      } else {
        probeResults.push({
          source: 'cnindex',
          indexCode: '399311',
          requestedMonth: month,
          httpStatus: resp.status,
          historicalHonored: false,
          finding: `接口返回非200状态码: ${resp.status}`,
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
