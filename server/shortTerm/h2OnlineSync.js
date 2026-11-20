/**
 * H2 行业池东财在线增量日线同步与复权平滑合并模块（CommonJS）
 * 严格职责：
 * 1. 同步科技（40只）、银行（42只）、零售（87只）三池从 2026-09-01 起至最新交易日的增量日线；
 * 2. 增量数据仅写入隔离缓存目录 backtest/output_tech_research/online_daily_cache/，严禁篡改原始三池文件；
 * 3. 基于交界重叠交易日（2026-09-01 起）比率中位数进行 TR 复权口径平滑衔接，并做单日跳变异常保护；
 * 4. 提供只读工具函数 loadMergedSectorBars(sector, code) 供回测脚本与 K 线复盘复用；
 * 5. 纯中文注释，单文件代码行数严格控制在 300 行以内。
 */

const fs = require('fs');
const path = require('path');

const CACHE_ROOT = path.resolve(__dirname, '../../backtest/output_tech_research/online_daily_cache');
const DATA_DIRS = {
  tech: path.resolve(__dirname, '../../backtest/data15tech'),
  bank: path.resolve(__dirname, '../../backtest/data15bank'),
  retail: path.resolve(__dirname, '../../backtest/data15retail'),
};

/**
 * 根据股票代码获取东财 secid (沪市 1.xxxxxx，深市 0.xxxxxx)
 */
function getSecid(code) {
  const isSh = code.startsWith('6') || code.startsWith('9');
  return `${isSh ? '1' : '0'}.${code}`;
}

/**
 * 带有超时与重试的东财公开日线 K 线拉取（fqt=2 后复权，与历史 TR 口径保持连续避免除权断层）
 */
async function fetchEastmoneyKlineWithRetry(secid, begDate = '20260901', endDate = '20500101', maxRetries = 3) {
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=2&beg=${begDate}&end=${endDate}`;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' },
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      return json?.data?.klines || [];
    } catch (err) {
      if (attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
  return [];
}

/**
 * 受控并发执行异步任务
 */
async function runWithConcurrency(tasks, limit = 5) {
  const results = [];
  const running = new Set();
  for (const task of tasks) {
    const p = Promise.resolve().then(task);
    results.push(p);
    running.add(p);
    const clean = () => running.delete(p);
    p.then(clean).catch(clean);
    if (running.size >= limit) {
      await Promise.race(running);
    }
  }
  return Promise.allSettled(results);
}

/**
 * 同步三大行业池的东财增量日线至隔离缓存目录
 */
async function syncH2OnlineDailyBars({ sectors = ['tech', 'bank', 'retail'], concurrency = 5, begDate = '20260901' } = {}) {
  let syncedCount = 0;
  let failedCount = 0;
  let latestTradeDate = '';
  const failedCodes = [];

  for (const sector of sectors) {
    const dir = DATA_DIRS[sector];
    if (!dir || !fs.existsSync(dir)) continue;
    const poolPath = path.join(dir, 'pool.json');
    if (!fs.existsSync(poolPath)) continue;

    const pool = JSON.parse(fs.readFileSync(poolPath, 'utf-8'));
    const stocks = pool.stocks || [];
    const sectorCacheDir = path.join(CACHE_ROOT, sector);
    fs.mkdirSync(sectorCacheDir, { recursive: true });

    const tasks = stocks.map((s) => async () => {
      const secid = getSecid(s.code);
      try {
        const klines = await fetchEastmoneyKlineWithRetry(secid, begDate, '20500101', 3);
        if (!klines || klines.length === 0) {
          failedCount++;
          failedCodes.push(s.code);
          return;
        }

        const bars = klines.map((line) => {
          const parts = line.split(',');
          const [d, open, close, high, low, volLots, amtYuan] = parts;
          return {
            date: d,
            open: Number(open),
            close: Number(close),
            high: Number(high),
            low: Number(low),
            volume: Math.round(Number(volLots) * 100),
            amount: Number(amtYuan),
          };
        }).sort((a, b) => a.date.localeCompare(b.date));

        if (bars.length > 0) {
          const lastDate = bars[bars.length - 1].date;
          if (!latestTradeDate || lastDate > latestTradeDate) {
            latestTradeDate = lastDate;
          }
        }

        const payload = {
          code: s.code,
          name: s.name,
          sector,
          secid,
          updatedAt: new Date().toISOString(),
          barsCount: bars.length,
          bars,
        };

        const targetFile = path.join(sectorCacheDir, `${s.code}.json`);
        fs.writeFileSync(targetFile, JSON.stringify(payload, null, 2), 'utf-8');
        syncedCount++;
      } catch (err) {
        failedCount++;
        failedCodes.push(s.code);
      }
    });

    await runWithConcurrency(tasks, concurrency);
  }

  return {
    success: true,
    syncedCount,
    failedCount,
    latestTradeDate,
    failedCodes,
  };
}

/**
 * 加载合并后的行业个股日线（原始 TR 历史 + 隔离增量日线）
 * 保持复权口径平滑衔接，带单日跳变异常保护
 */
function loadMergedSectorBars(sector, code) {
  if (!code) return [];

  // 1. 读取原始历史文件
  let histDir = DATA_DIRS[sector];
  let histPath = histDir ? path.join(histDir, `${code}.json`) : null;
  if (!histPath || !fs.existsSync(histPath)) {
    for (const d of Object.values(DATA_DIRS)) {
      const candidate = path.join(d, `${code}.json`);
      if (fs.existsSync(candidate)) {
        histPath = candidate;
        break;
      }
    }
  }

  if (!histPath || !fs.existsSync(histPath)) {
    return [];
  }

  const raw = JSON.parse(fs.readFileSync(histPath, 'utf-8'));
  if (!Array.isArray(raw.rows)) return [];
  const cols = raw.cols || ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'];
  const dIdx = cols.indexOf('date');
  const oIdx = cols.indexOf('open');
  const cIdx = cols.indexOf('close');
  const hIdx = cols.indexOf('high');
  const lIdx = cols.indexOf('low');
  const vIdx = cols.indexOf('volume');
  const aIdx = cols.indexOf('amount');

  const histBars = raw.rows.map((r) => ({
    date: String(r[dIdx]).slice(0, 10),
    open: Number(r[oIdx]),
    close: Number(r[cIdx]),
    high: Number(r[hIdx]),
    low: Number(r[lIdx]),
    volume: Number(r[vIdx]),
    amount: Number(r[aIdx]),
  })).sort((a, b) => a.date.localeCompare(b.date));

  if (histBars.length === 0) return [];

  // 2. 读取隔离缓存日线
  let cacheFile = path.join(CACHE_ROOT, sector, `${code}.json`);
  if (!fs.existsSync(cacheFile)) {
    for (const sec of ['tech', 'bank', 'retail']) {
      const cand = path.join(CACHE_ROOT, sec, `${code}.json`);
      if (fs.existsSync(cand)) {
        cacheFile = cand;
        break;
      }
    }
  }

  if (!fs.existsSync(cacheFile)) {
    return histBars; // 无隔离增量缓存时降级返回历史数据
  }

  const cacheJson = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
  const onlineBars = cacheJson.bars || [];
  if (onlineBars.length === 0) return histBars;

  // 3. 计算重叠日复权比率（以中位数平滑衔接）
  const histMap = new Map(histBars.map((b) => [b.date, b]));
  const overlapRatios = [];

  // 排除历史最后一天（因常为盘中快照未收盘），优先选用稳定重叠日
  const histLastDate = histBars[histBars.length - 1].date;
  for (const ob of onlineBars) {
    if (ob.date !== histLastDate && histMap.has(ob.date) && ob.close > 0) {
      const hb = histMap.get(ob.date);
      overlapRatios.push(hb.close / ob.close);
    }
  }

  let scaleRatio = 1.0;
  if (overlapRatios.length > 0) {
    overlapRatios.sort((a, b) => a - b);
    scaleRatio = overlapRatios[Math.floor(overlapRatios.length / 2)];
  } else if (histMap.has(histLastDate) && onlineBars[0]?.close > 0) {
    scaleRatio = histMap.get(histLastDate).close / onlineBars[0].close;
  }

  // 确定有效衔接分割点：如果重叠日包含完整历史，则从倒数第2天之后的新日期开始追加
  const cutOffDate = overlapRatios.length >= 2 ? histBars[histBars.length - 2].date : histLastDate;

  // 4. 转换增量日线并执行单日跳变异常保护
  const lastBaseBar = histMap.get(cutOffDate) || histBars[histBars.length - 1];
  const newBars = [];

  for (const ob of onlineBars) {
    if (ob.date <= cutOffDate) continue; // 历史已覆盖日期不覆盖
    const convertedBar = {
      date: ob.date,
      open: Number((ob.open * scaleRatio).toFixed(4)),
      close: Number((ob.close * scaleRatio).toFixed(4)),
      high: Number((ob.high * scaleRatio).toFixed(4)),
      low: Number((ob.low * scaleRatio).toFixed(4)),
      volume: ob.volume,
      amount: ob.amount,
    };
    newBars.push(convertedBar);
  }

  if (newBars.length > 0) {
    // 检查衔接首日价格跳变幅度
    const firstNew = newBars[0];
    const jumpPct = Math.abs(firstNew.close - lastBaseBar.close) / (lastBaseBar.close || 1);
    if (jumpPct > 0.35) {
      // 跳变超过 35% 判定为口径异常断层，降级放弃增量拼接
      return histBars;
    }
  }

  // 5. 按日期拼接去重并升序返回
  const mergedMap = new Map();
  for (const b of histBars) {
    if (b.date <= cutOffDate) {
      mergedMap.set(b.date, b);
    }
  }
  for (const b of newBars) {
    mergedMap.set(b.date, b);
  }

  return [...mergedMap.values()].sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = {
  syncH2OnlineDailyBars,
  loadMergedSectorBars,
  CACHE_ROOT,
};
