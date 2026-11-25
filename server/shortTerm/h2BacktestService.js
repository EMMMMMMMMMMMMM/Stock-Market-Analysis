/**
 * H2 三行业短线回测与复盘数据服务（CommonJS）
 * 严格职责：
 * 1. getH2Overview: 读取 h2_trend_ambush_report.json，返回组合效果、净值曲线、个股买点清单、最新交易日研究买点与个股排行（纯只读）；
 * 2. getH2StockChart: 读取指定股票日线（自动无缝拼接隔离增量日线），计算 MA20 并定位截取前后 35/15 天窗口，标明 B/S 点位（纯只读）；
 * 3. refreshH2WithOnlineData: 内存并发锁保护（409），异步非阻塞执行东财在线增量同步与回测重算，返回最新买点状态；
 * 4. 纯中文注释，单文件代码行数严格控制在 400 行以内。
 */

const fs = require('fs');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');
const { syncH2OnlineDailyBars, loadMergedSectorBarsAsync } = require('./h2OnlineSync');

const execFileAsync = util.promisify(execFile);
const REPORT_PATH = path.resolve(__dirname, '../../backtest/output_tech_research/h2_trend_ambush_report.json');
const DATA_DIRS = {
  tech: path.resolve(__dirname, '../../backtest/data15tech'),
  bank: path.resolve(__dirname, '../../backtest/data15bank'),
  retail: path.resolve(__dirname, '../../backtest/data15retail'),
};

let isRefreshing = false;

/**
 * 移动平均计算
 */
function computeSma(values, period) {
  const result = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) result[i] = Number((sum / period).toFixed(3));
  }
  return result;
}

/**
 * 获取 H2 概览与组合回测数据
 */
function getH2Overview({ sector = 'tech', variantKey = null } = {}) {
  const targetSector = ['tech', 'bank', 'retail'].includes(sector) ? sector : 'tech';

  if (!fs.existsSync(REPORT_PATH)) {
    return {
      available: false,
      message: '回测报告尚未生成，请点击「同步数据并重跑回测」或运行生成脚本。',
      meta: null,
      dataEndDate: '',
      sector: targetSector,
      currentVariantKey: null,
      summary: null,
      summaryTable: [],
      equityCurves: { selectedVariant: [], benchmark: [] },
      trades: [],
      stockRankings: [],
      latestSignals: [],
      verdict: null,
    };
  }

  const report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf-8'));
  const sectorData = report.sectors?.[targetSector];
  if (!sectorData) {
    throw new Error(`未找到行业 [${targetSector}] 的回测数据`);
  }

  // 默认策略优先级：若指定了且存在则使用；否则科技优先选追强BASE_BREAKOUT_T10，其他优先选最优埋伏
  const availableVariants = sectorData.summaryTable.map((s) => s.variantKey);
  let activeKey = variantKey && availableVariants.includes(variantKey) ? variantKey : null;
  if (!activeKey) {
    if (targetSector === 'tech' && availableVariants.includes('BASE_BREAKOUT_T10')) {
      activeKey = 'BASE_BREAKOUT_T10';
    } else {
      activeKey = sectorData.bestAmbushKey || availableVariants[0];
    }
  }

  const summary = sectorData.summaryTable.find((s) => s.variantKey === activeKey) || sectorData.summaryTable[0];
  const trades = sectorData.tradesByVariant?.[activeKey] || [];
  const selectedCurve = sectorData.equityCurvesByVariant?.[activeKey] || [];
  const benchmarkKey = sectorData.baseBreakoutKey || 'BASE_BREAKOUT_T10';
  const benchmarkCurve = sectorData.equityCurvesByVariant?.[benchmarkKey] || [];
  const latestSignals = sectorData.latestSignalsByVariant?.[activeKey] || sectorData.latestSignals || [];

  // 按个股统计胜率与盈亏贡献排行
  const stockMap = new Map();
  for (const t of trades) {
    if (!stockMap.has(t.code)) {
      stockMap.set(t.code, { code: t.code, name: t.name, tradeCount: 0, winCount: 0, totalPnlYuan: 0 });
    }
    const item = stockMap.get(t.code);
    item.tradeCount++;
    if (t.pnlYuan > 0) item.winCount++;
    item.totalPnlYuan = Number((item.totalPnlYuan + t.pnlYuan).toFixed(2));
  }
  const stockRankings = [...stockMap.values()].map((s) => ({
    ...s,
    winRatePct: s.tradeCount > 0 ? Number(((s.winCount / s.tradeCount) * 100).toFixed(2)) : 0,
  })).sort((a, b) => b.totalPnlYuan - a.totalPnlYuan);

  return {
    available: true,
    meta: report.meta,
    dataEndDate: sectorData.coverage?.endDate || report.meta?.dataEndDate || '',
    sector: targetSector,
    sectorName: sectorData.sectorName,
    coverage: sectorData.coverage,
    verdict: sectorData.verdict,
    currentVariantKey: activeKey,
    benchmarkKey,
    summary,
    summaryTable: sectorData.summaryTable,
    equityCurves: {
      selectedVariantKey: activeKey,
      selectedVariant: selectedCurve,
      benchmarkKey,
      benchmark: benchmarkCurve,
    },
    trades,
    stockRankings,
    latestSignals,
  };
}

/**
 * 获取个股买卖点 K 线复盘数据（纯只读，云端 Neon 优先并自动合并增量日线）
 */
async function getH2StockChart({ sector = 'tech', code, entryDate, exitDate } = {}) {
  if (!code) throw new Error('缺少股票代码 code 参数');

  // 1. 读取云端/热缓存与增量合并后的日线数据
  const allBars = await loadMergedSectorBarsAsync(sector, code);
  if (!allBars || allBars.length === 0) {
    throw new Error(`未找到标的 [${code}] 的日线数据`);
  }

  // 2. 计算 MA20
  const ma20List = computeSma(allBars.map((b) => b.close), 20);
  for (let i = 0; i < allBars.length; i++) {
    allBars[i].ma20 = ma20List[i];
  }

  // 3. 截取前后复盘窗口（支持未退出/exitDate 为空的最新买点）
  let eIdx = entryDate ? allBars.findIndex((b) => b.date >= entryDate) : -1;
  let xIdx = exitDate ? allBars.findIndex((b) => b.date >= exitDate) : -1;

  if (eIdx === -1) eIdx = Math.max(0, allBars.length - 20);
  if (xIdx === -1) {
    xIdx = exitDate ? Math.min(allBars.length - 1, eIdx + 10) : allBars.length - 1;
  }

  const startIdx = Math.max(0, eIdx - 35);
  const endIdx = Math.min(allBars.length - 1, xIdx + 15);

  const slicedBars = allBars.slice(startIdx, endIdx + 1).map((b) => ({
    ...b,
    isEntry: Boolean(entryDate && b.date === entryDate),
    isExit: Boolean(exitDate && b.date === exitDate),
  }));

  // 查询股票名称
  let stockName = code;
  const poolPath = path.join(DATA_DIRS[sector] || '', 'pool.json');
  if (fs.existsSync(poolPath)) {
    try {
      const pool = JSON.parse(fs.readFileSync(poolPath, 'utf-8'));
      const found = pool.stocks?.find((s) => s.code === code);
      if (found) stockName = found.name;
    } catch (_e) {}
  }

  return {
    code,
    name: stockName,
    sector,
    entryDate,
    exitDate,
    barsCount: slicedBars.length,
    bars: slicedBars,
  };
}

/**
 * 刷新回测与在线数据（内存并发锁防重 + 异步非阻塞执行）
 */
async function refreshH2WithOnlineData() {
  if (isRefreshing) {
    const err = new Error('已有回测重算或同步任务正在执行中，请稍候');
    err.code = 'BUSY';
    err.statusCode = 409;
    throw err;
  }

  isRefreshing = true;
  try {
    // 1. 在线拉取东财增量日线（带单股失败降级与重试）
    const syncRes = await syncH2OnlineDailyBars({
      sectors: ['tech', 'bank', 'retail'],
      concurrency: 6,
    });

    // 2. 异步非阻塞执行三行业回测重算脚本
    const rootDir = path.resolve(__dirname, '../../');
    const scriptPath = path.resolve(rootDir, 'backtest/research_h2_trend_ambush.mjs');
    await execFileAsync(process.execPath, [scriptPath], {
      cwd: rootDir,
      encoding: 'utf-8',
      timeout: 45000,
    });

    // 3. 读取更新后的报告统计最新买点
    const report = fs.existsSync(REPORT_PATH) ? JSON.parse(fs.readFileSync(REPORT_PATH, 'utf-8')) : null;
    const dataEndDate = report?.meta?.dataEndDate || syncRes.latestTradeDate;
    let totalLatestSignals = 0;
    if (report?.sectors) {
      for (const s of Object.values(report.sectors)) {
        totalLatestSignals += (s.latestSignals || []).length;
      }
    }

    return {
      success: true,
      updatedTime: new Date().toISOString(),
      reportId: report?.meta?.reportId || 'H2_REFRESHED',
      dataEndDate,
      syncedCount: syncRes.syncedCount,
      failedCount: syncRes.failedCount,
      latestTradeDate: syncRes.latestTradeDate,
      totalLatestSignals,
      summary: `东财增量日线同步完成 (${syncRes.syncedCount} 标的成功 / ${syncRes.failedCount} 失败)，最新交易日推进至 ${dataEndDate}，共发现 ${totalLatestSignals} 只个股最新研究买点。`,
    };
  } finally {
    isRefreshing = false;
  }
}

module.exports = {
  getH2Overview,
  getH2StockChart,
  refreshH2WithOnlineData,
};
