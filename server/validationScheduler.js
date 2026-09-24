/**
 * 收盘次日复盘量化验证调度器（设计方案 v1.1 第二十一节）
 * 于交易日 15:05 收盘后自动执行：
 * 1. 读取上一交易日 15:00 收盘快照的强势板块与核心股
 * 2. 对比今日收盘真实数据，执行四大硬性量化判据（continuation/divergence/retreat/repair）
 * 3. 结果持久化至 data/validation/YYYY-MM-DD.json，供 API 及 TraderProfiler 消费
 */
const fs = require('fs');
const path = require('path');
const { evaluateValidationOutcome } = require('./shared/validationLogic');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'market_snapshots');
const VALIDATION_DIR = path.join(DATA_DIR, 'validation');
const HOLIDAYS_FILE = path.join(DATA_DIR, 'holidays.json');

/** 确保目录存在 */
function ensureDir() {
  if (!fs.existsSync(VALIDATION_DIR)) {
    fs.mkdirSync(VALIDATION_DIR, { recursive: true });
  }
}

/** 格式化日期 YYYY-MM-DD（固定 UTC+8） */
function getLocalDateStr(d = new Date()) {
  const utc8 = new Date(d.getTime() + 8 * 3600_000);
  return `${utc8.getUTCFullYear()}-${String(utc8.getUTCMonth() + 1).padStart(2, '0')}-${String(utc8.getUTCDate()).padStart(2, '0')}`;
}

/** 判定是否节假日 */
function isHoliday(d) {
  try {
    if (!fs.existsSync(HOLIDAYS_FILE)) return false;
    const holidays = JSON.parse(fs.readFileSync(HOLIDAYS_FILE, 'utf8'));
    return Array.isArray(holidays) && holidays.includes(getLocalDateStr(d));
  } catch {
    return true; // 解析失败保守降级为假日，避免非交易日错误计算
  }
}

/** 判定交易日（固定 UTC+8） */
function isTradingDay(d = new Date()) {
  const utc8 = new Date(d.getTime() + 8 * 3600_000);
  const day = utc8.getUTCDay();
  if (day === 0 || day === 6) return false;
  return !isHoliday(d);
}

/** 拉取行业板块收盘全景 */
async function fetchTodaySectors() {
  const EM_HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];
  for (const host of EM_HOSTS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const resp = await fetch(
        `${host}/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m:90+t:2+f:!50&fields=f3,f6,f12,f14,f104,f105,f128,f136,f140`,
        { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } }
      );
      if (!resp.ok) continue;
      const data = await resp.json();
      return (data?.data?.diff ?? []).filter((r) => r.f12 && r.f14 && typeof r.f3 === 'number');
    } catch {
      // 重试
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}



/**
 * 运行次日复盘验证结算并落盘
 */
async function runDailyValidationJob(forceToday = null) {
  ensureDir();
  const todayStr = forceToday || getLocalDateStr();

  // 1. 获取所有已存储的快照日期
  if (!fs.existsSync(SNAPSHOTS_DIR)) return { ok: false, reason: '未找到快照目录' };
  const snapshotFiles = fs.readdirSync(SNAPSHOTS_DIR).filter((f) => f.endsWith('.json')).sort();
  if (snapshotFiles.length === 0) return { ok: false, reason: '快照库为空' };

  // 找到上一有效交易日
  const pastFiles = snapshotFiles.filter((f) => f.replace('.json', '') < todayStr);
  if (pastFiles.length === 0) return { ok: false, reason: '无历史基准快照' };

  const prevFile = pastFiles[pastFiles.length - 1];
  const prevDate = prevFile.replace('.json', '');

  const prevSnapshotPath = path.join(SNAPSHOTS_DIR, prevFile);
  let prevData = null;
  try {
    prevData = JSON.parse(fs.readFileSync(prevSnapshotPath, 'utf8'));
  } catch (err) {
    return { ok: false, reason: `读取前日快照失败: ${err.message}` };
  }

  // 提取前日收盘时点的 TOP 板块（优先 snapshots，兜底 stocks）
  const snapshots = prevData.snapshots || {};
  const pointTimes = Object.keys(snapshots).sort().reverse();
  let prevTargets = [];

  if (pointTimes.length > 0) {
    const lastPointData = snapshots['15:00'] || snapshots[pointTimes[0]];
    const prevTopSectorsRaw = lastPointData?.topSectors || [];
    prevTargets = prevTopSectorsRaw.slice(0, 5).map((r, idx) => {
      // 尝试从快照的 stocks 数组中查找匹配板块的真实 lifecycle
      const matchedStock = (prevData.stocks || []).find((s) => s.sectorCode === r[0]);
      const realLifecycle = matchedStock?.lifecycle || null;
      // 若无真实 lifecycle，根据涨跌幅与排名动态推断
      const inferredLifecycle = r[2] >= 5 ? 'surging' : r[2] >= 2 ? 'accelerating' : r[2] >= 0 ? 'spreading' : r[2] >= -2 ? 'diverging' : 'retreating';
      return {
        boardCode: r[0],
        boardName: r[1],
        changePct: r[2],
        amount: r[3],
        rank: idx + 1,
        score: 90 - idx * 3,
        lifecycle: realLifecycle || inferredLifecycle,
        isMainline: idx <= 2,
      };
    });
  } else if (Array.isArray(prevData.stocks) && prevData.stocks.length > 0) {
    // 兼容早期单体快照格式
    const seen = new Set();
    for (const s of prevData.stocks) {
      if (s.sectorCode && !seen.has(s.sectorCode)) {
        seen.add(s.sectorCode);
        prevTargets.push({
          boardCode: s.sectorCode,
          boardName: s.sectorName || '未知板块',
          changePct: 0,
          amount: 0,
          rank: prevTargets.length + 1,
          score: 85 - prevTargets.length * 5,
          lifecycle: s.lifecycle || 'spreading',
          isMainline: prevTargets.length <= 1,
        });
      }
    }
  }

  if (prevTargets.length === 0) return { ok: false, reason: '前日快照无板块数据' };

  // 2. 拉取今日真实板块行情
  const todaySectors = await fetchTodaySectors();
  if (todaySectors.length === 0) return { ok: false, reason: '今日板块行情拉取失败' };

  // 建立今日代码映射与排名
  const todayMap = new Map();
  todaySectors.forEach((s, i) => {
    todayMap.set(s.f12, { ...s, rankIndex: i + 1 });
  });

  // 3. 逐一量化对拍
  const validationRecords = [];
  for (const prev of prevTargets) {
    const todayQuote = todayMap.get(prev.boardCode);
    if (!todayQuote) continue;

    const leaderStocks = todayQuote.f140 ? [{
      code: todayQuote.f140,
      name: todayQuote.f128 || '',
      changePct: todayQuote.f136 ?? 0,
      highPct: todayQuote.f136 ?? 0,
      isLimitDown: (todayQuote.f136 ?? 0) <= -9.5,
      isLimitUp: (todayQuote.f136 ?? 0) >= 9.5,
    }] : [];

    const evalRes = evaluateValidationOutcome(
      prev,
      {
        changePct: todayQuote.f3 ?? 0,
        rankPct: todaySectors.length > 0 ? +(todayQuote.rankIndex / todaySectors.length).toFixed(2) : 0.5,
        upCount: todayQuote.f104 ?? 0,
        downCount: todayQuote.f105 ?? 0,
        limitDownCount: 0,  // 东财板块接口暂无跌停家数，安全降级
        brokenBoardRate: null,
        coreStocks: leaderStocks,
      }
    );

    validationRecords.push({
      date: prevDate,
      targetCode: prev.boardCode,
      targetName: prev.boardName,
      prevLifecycle: prev.lifecycle,
      prevStrengthScore: prev.score,
      validationDate: todayStr,
      t1ChangePct: evalRes.changePct,
      t1RankPct: evalRes.rankPct,
      outcome: evalRes.outcome,
      reasons: evalRes.reasons,
    });
  }

  // 4. 落盘至 data/validation/prevDate.json 与 data/validation/todayStr.json（方便双向查询）
  const resultPayload = {
    meta: {
      baseDate: prevDate,
      validationDate: todayStr,
      totalEvaluated: validationRecords.length,
      updatedAt: new Date().toISOString(),
    },
    records: validationRecords,
  };

  const savePath1 = path.join(VALIDATION_DIR, `${prevDate}.json`);
  const savePath2 = path.join(VALIDATION_DIR, `${todayStr}.json`);
  fs.writeFileSync(savePath1, JSON.stringify(resultPayload, null, 2), 'utf8');
  fs.writeFileSync(savePath2, JSON.stringify(resultPayload, null, 2), 'utf8');

  console.log(`[validationScheduler] 次日量化复盘验证完成：基准日 ${prevDate} → 验证日 ${todayStr} (${validationRecords.length} 项标的)`);
  return { ok: true, baseDate: prevDate, validationDate: todayStr, count: validationRecords.length };
}

module.exports = {
  runDailyValidationJob,
  isTradingDay,
};
