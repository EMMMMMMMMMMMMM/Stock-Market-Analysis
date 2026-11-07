/**
 * 盘中历史快照定时抓取与落盘调度器（设计方案 v1.1 第二十节）
 * 仅在交易日 09:35~15:00 的 8 个预设时点自动触发抓取
 * 紧凑两段式存储于 data/market_snapshots/YYYY-MM-DD.json（单日 ≤ 50KB）
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'market_snapshots');
const HOLIDAYS_FILE = path.join(DATA_DIR, 'holidays.json');

// 8 个标准盘中快照时点（HH:mm）
const TARGET_POINTS = ['09:35', '10:00', '10:30', '11:00', '13:30', '14:00', '14:30', '15:00'];

// 东财免鉴权主机
const EM_HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];

/** 确保目录存在 */
function ensureDir() {
  if (!fs.existsSync(SNAPSHOTS_DIR)) {
    fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });
  }
}

/** 格式化日期 YYYY-MM-DD（固定 UTC+8） */
function getLocalDateStr(d = new Date()) {
  const utc8 = new Date(d.getTime() + 8 * 3600_000);
  return `${utc8.getUTCFullYear()}-${String(utc8.getUTCMonth() + 1).padStart(2, '0')}-${String(utc8.getUTCDate()).padStart(2, '0')}`;
}

/** 格式化时间 HH:mm（固定 UTC+8） */
function getLocalTimeStr(d = new Date()) {
  const utc8 = new Date(d.getTime() + 8 * 3600_000);
  return `${String(utc8.getUTCHours()).padStart(2, '0')}:${String(utc8.getUTCMinutes()).padStart(2, '0')}`;
}

/** 判断是否为节假日 */
function isHoliday(d) {
  try {
    if (!fs.existsSync(HOLIDAYS_FILE)) return false;
    const holidays = JSON.parse(fs.readFileSync(HOLIDAYS_FILE, 'utf8'));
    return Array.isArray(holidays) && holidays.includes(getLocalDateStr(d));
  } catch {
    return true;  // 解析失败保守降级为假日，避免非交易日错误拉取
  }
}

/** 判断是否为 A 股交易日（固定 UTC+8） */
function isTradingDay(d = new Date()) {
  const utc8 = new Date(d.getTime() + 8 * 3600_000);
  const day = utc8.getUTCDay();
  if (day === 0 || day === 6) return false;
  return !isHoliday(d);
}

/** 带超时的 fetchJson，支持备用域名回退 */
async function fetchEmJson(pathWithQuery, timeoutMs = 6000) {
  for (const host of EM_HOSTS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(`${host}${pathWithQuery}`, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.json();
    } catch {
      // 尝试下一个域名
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/** 拉取两市成交额（亿元） */
async function fetchTurnover() {
  const data = await fetchEmJson('/api/qt/ulist.np/get?secids=1.000001,0.399001&fltt=2&fields=f2,f6,f12');
  let turnover = 0;
  for (const d of data?.data?.diff ?? []) {
    if (typeof d.f6 === 'number') turnover += d.f6;
  }
  return +(turnover / 1e8).toFixed(1);
}

/** 拉取涨跌分布与强势/弱势家数 */
async function fetchBreadth() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const resp = await fetch('https://push2ex.eastmoney.com/getTopicZDFenBu?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt', {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const j = await resp.json();
    const fenbuMap = {};
    for (const item of j?.data?.fenbu ?? []) {
      for (const [k, v] of Object.entries(item)) fenbuMap[k] = v;
    }

    let upCount = 0;
    let downCount = 0;
    let flatCount = fenbuMap['0'] ?? 0;
    let strongCount = 0;
    let weakCount = 0;

    for (const [k, v] of Object.entries(fenbuMap)) {
      const n = +k;
      if (n > 0) {
        upCount += v;
        if (n >= 5) strongCount += v;
      } else if (n < 0) {
        downCount += v;
        if (n <= -5) weakCount += v;
      }
    }

    const limitUpCount = fenbuMap['11'] ?? 0;
    const limitDownCount = fenbuMap['-11'] ?? 0;

    return { upCount, downCount, flatCount, strongCount, weakCount, limitUpCount, limitDownCount };
  } catch {
    return { upCount: 0, downCount: 0, flatCount: 0, strongCount: 0, weakCount: 0, limitUpCount: 0, limitDownCount: 0 };
  } finally {
    clearTimeout(timer);
  }
}

/** 拉取梯队连板最高高度 */
async function fetchMaxLadder() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const resp = await fetch(
      'https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=50&sort=fcall:desc',
      { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } }
    );
    const j = await resp.json();
    let maxLadder = 1;
    for (const row of j?.data?.pool ?? []) {
      if (typeof row.lbc === 'number' && row.lbc > maxLadder) {
        maxLadder = row.lbc;
      }
    }
    return maxLadder;
  } catch {
    return 1;
  } finally {
    clearTimeout(timer);
  }
}

/** 拉取行业板块 TOP20 */
async function fetchTopSectors(limit = 20) {
  const data = await fetchEmJson(
    `/api/qt/clist/get?pn=1&pz=${limit}&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m:90+t:2+f:!50&fields=f3,f6,f8,f12,f14,f104,f105,f128,f136,f140`
  );
  const rows = data?.data?.diff ?? [];
  return rows
    .filter((r) => r.f12 && r.f14 && typeof r.f3 === 'number')
    .map((r) => [
      r.f12,                                      // 板块代码
      r.f14,                                      // 板块名称
      r.f3,                                       // 涨跌幅 %
      +(Number(r.f6 ?? 0) / 1e8).toFixed(1),     // 成交额（亿元）
      r.f104 ?? 0,                                // 上涨家数
      r.f105 ?? 0,                                // 下跌家数
      r.f128 ?? '—',                              // 领涨股
      r.f140 ?? '',                               // 领涨股代码
      r.f136 ?? 0,                                // 领涨股涨幅
    ]);
}

/** 抓取前 3 大板块核心成分股简要信息（用于 TraderProfiler） */
async function fetchCoreStocksForSectors(topSectors, maxSectors = 3) {
  const stocks = [];
  for (let i = 0; i < Math.min(topSectors.length, maxSectors); i++) {
    const [sectorCode, sectorName] = topSectors[i];
    const data = await fetchEmJson(
      `/api/qt/clist/get?pn=1&pz=4&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b:${sectorCode}&fields=f2,f3,f6,f12,f14,f20`
    );
    for (const r of data?.data?.diff ?? []) {
      if (!r.f12 || !r.f14 || typeof r.f2 !== 'number') continue;
      stocks.push({
        code: r.f12,
        name: r.f14,
        price: r.f2,
        changePct: r.f3 ?? 0,
        amount: +(Number(r.f6 ?? 0) / 1e8).toFixed(1),
        sectorCode,
        sectorName,
        themes: [sectorName],
        sectorRank: i + 1,
        sectorAmountGrowthPct: 0,
        sectorUpRatio: 0.7,
        marketSentiment: '活跃',
        maxMarketLadder: 3,
        stockRole: i === 0 ? 'emotion_core' : 'capacity_core',
        priceLocation: 'mid_trend',
        capitalDirection: '主线延续',
        lifecycle: 'diffusion',
      });
    }
  }
  return stocks;
}

/** 抓取并写入当前时点快照 */
async function captureAndSaveSnapshot(pointTime = null, force = false) {
  const now = new Date();
  const date = getLocalDateStr(now);
  const time = pointTime || getLocalTimeStr(now);

  if (!force && !isTradingDay(now)) {
    return { ok: false, reason: '非交易日，跳过快照' };
  }

  ensureDir();
  const filePath = path.join(SNAPSHOTS_DIR, `${date}.json`);

  let dayRecord = {
    meta: {
      date,
      version: '1.0',
      points: TARGET_POINTS,
      updatedAt: time,
    },
    snapshots: {},
    stocks: [],
  };

  if (fs.existsSync(filePath)) {
    try {
      dayRecord = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      // 损坏时使用新结构
    }
  }

  // 并行拉取全景基础数据
  const [turnover, breadth, maxLadder, topSectors] = await Promise.all([
    fetchTurnover(),
    fetchBreadth(),
    fetchMaxLadder(),
    fetchTopSectors(20),
  ]);

  // 组装紧凑时点数据
  const pointData = {
    turnover,
    breadth: [breadth.upCount, breadth.downCount, breadth.flatCount, breadth.strongCount, breadth.weakCount],
    sentiment: [breadth.limitUpCount, breadth.limitDownCount, null, maxLadder, null], // [涨停数, 跌停数, 3+板数, 最高连板高度, 炸板率]
    topSectors,
  };

  dayRecord.snapshots[time] = pointData;
  dayRecord.meta.updatedAt = time;

  // 若快照包含有效板块，更新成分股画像（供 TraderProfiler 查询）
  if (topSectors.length > 0 && (!dayRecord.stocks || dayRecord.stocks.length === 0 || time === '15:00')) {
    const coreStocks = await fetchCoreStocksForSectors(topSectors);
    if (coreStocks.length > 0) dayRecord.stocks = coreStocks;
  }

  fs.writeFileSync(filePath, JSON.stringify(dayRecord, null, 2), 'utf8');

  // 若为收盘 15:00，触发更新历史均量基准表与次日复盘对拍
  if (time === '15:00') {
    try {
      const { generateTurnoverBaseline } = require('./generateTurnoverBaseline');
      generateTurnoverBaseline();
    } catch (e) {
      console.error('[snapshotScheduler] 触发基准表更新失败:', e.message);
    }
    const { runDailyValidationJob } = require('./validationScheduler');
    runDailyValidationJob().catch((e) => {
      console.error('[snapshotScheduler] 触发收盘复盘验证失败:', e.message);
    });
  }

  return { ok: true, date, time, turnover, sectorsCount: topSectors.length };
}

/** 调度器状态管理 */
let schedulerTimer = null;
const recordedPointsToday = new Set();
let lastTradingDate = '';

/** 轮询检查时点 */
function checkSchedule() {
  const now = new Date();
  const today = getLocalDateStr(now);

  if (today !== lastTradingDate) {
    recordedPointsToday.clear();
    lastTradingDate = today;
  }

  if (!isTradingDay(now)) return;

  const currentMinute = getLocalTimeStr(now);
  if (TARGET_POINTS.includes(currentMinute) && !recordedPointsToday.has(currentMinute)) {
    recordedPointsToday.add(currentMinute);
    console.log(`[snapshotScheduler] 触发 ${today} ${currentMinute} 快照抓取...`);
    captureAndSaveSnapshot(currentMinute, false)
      .then((res) => {
        if (res.ok) console.log(`[snapshotScheduler] ${today} ${currentMinute} 快照保存成功 (成交额 ${res.turnover}亿)`);
      })
      .catch((err) => {
        console.error(`[snapshotScheduler] ${today} ${currentMinute} 快照保存失败:`, err.message);
      });
  }
}

/** 启动后台轮询定时器（每 20 秒检查一次） */
function startSnapshotScheduler() {
  if (process.env.DISABLE_SNAPSHOT_SCHEDULER === 'true') {
    return;
  }
  if (schedulerTimer) return;
  ensureDir();
  schedulerTimer = setInterval(checkSchedule, 20_000);
  console.log('[snapshotScheduler] 盘中历史快照定时服务已启动 (8时点监控)');
}

/** 停止定时器 */
function stopSnapshotScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

module.exports = {
  startSnapshotScheduler,
  stopSnapshotScheduler,
  captureAndSaveSnapshot,
  TARGET_POINTS,
  isTradingDay,
};
