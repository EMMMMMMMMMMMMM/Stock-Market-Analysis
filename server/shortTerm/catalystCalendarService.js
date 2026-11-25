/**
 * H2 轻量化催化日历与板块生命周期身位服务（CommonJS）
 * 严格职责：
 * 1. 纯只读消费市场试点库 (market_local_pilot.db) 的日线与公告事件；
 * 2. 契合「趋势 + 埋伏」风格，聚焦科技、零售、银行三大主线；
 * 3. 实时量化计算板块生命周期身位（潜伏期 / 启动期 / 主升期 / 震荡期）；
 * 4. 动态推导业绩预告窗口、高股息分红窗口与预期差催化；
 * 5. 纯中文注释，单文件代码严格控制在 400 行以内。
 */

const fs = require('fs');
const path = require('path');
const { pgQuery, isNeonAvailable } = require('./migrations');
const { mergeHistWithOnlineCache, prefetchSectorFromNeon } = require('./h2OnlineSync');

const SECTOR_CONFIG = {
  tech: {
    name: '科技芯片',
    boardCode: 'BK_TECH',
    catalystType: 'forecast',
    defaultFocus: '重点关注三季报延续高增或 Q4 迎来半导体周期反转的自主可控标的',
    dividendSupport: false,
  },
  bank: {
    name: '银行',
    boardCode: 'BK_BANK',
    catalystType: 'dividend',
    defaultFocus: '重点关注资本充足率高、净息差企稳、股息率超 5.5% 的高分红标的',
    dividendSupport: true,
  },
  retail: {
    name: '消费零售',
    boardCode: 'BK_RETAIL',
    catalystType: 'forecast',
    defaultFocus: '重点关注年末促消费旺季、客单价回暖及单店模型改善预期的龙头',
    dividendSupport: false,
  },
};

/**
 * 计算距离当前日期最近的 A 股财报预告/披露窗口
 * @param {Date} curDate 当前日期对象
 */
function computeFinancialReportWindow(curDate) {
  const year = curDate.getFullYear();
  const month = curDate.getMonth() + 1;
  const day = curDate.getDate();

  // 定义四大窗口目标开始日期 (MM-DD)
  // 1: 01-01 年报业绩预告窗口
  // 2: 04-01 年报与一季报集中披露窗口
  // 3: 07-01 半年报业绩预告窗口
  // 4: 10-01 三季报预告与披露窗口
  let targetYear = year;
  let targetMonth = 1;
  let targetDay = 1;
  let windowType = 'annual_forecast';
  let windowName = '年报业绩预告窗口';

  if (month < 1 || (month === 1 && day <= 31)) {
    targetYear = year;
    targetMonth = 1;
    targetDay = 31;
    windowType = 'annual_forecast';
    windowName = '年报业绩预告密集披露期';
  } else if (month < 4 || (month === 4 && day <= 30)) {
    targetYear = year;
    targetMonth = 4;
    targetDay = 1;
    windowType = 'q1_and_annual_report';
    windowName = '年报与一季报集中披露期';
  } else if (month < 7 || (month === 7 && day <= 15)) {
    targetYear = year;
    targetMonth = 7;
    targetDay = 1;
    windowType = 'semi_forecast';
    windowName = '半年报业绩预告窗口';
  } else if (month < 10 || (month === 10 && day <= 31)) {
    targetYear = year;
    targetMonth = 10;
    targetDay = 1;
    windowType = 'q3_report';
    windowName = '三季报预告与披露窗口';
  } else {
    // 11~12 月，下一次重大窗口为次年 1 月年报预告
    targetYear = year + 1;
    targetMonth = 1;
    targetDay = 1;
    windowType = 'annual_forecast';
    windowName = '次年年报预告窗口';
  }

  const targetDateObj = new Date(targetYear, targetMonth - 1, targetDay);
  const diffMs = targetDateObj.getTime() - curDate.getTime();
  const daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
  const targetDateStr = `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;

  let stage = 'WINDOW_AMBUSH';
  let stageName = '预告前潜伏黄金期';
  let description = `距离 ${windowName} 尚有 ${daysRemaining} 天，处于低位缩量潜伏窗口`;

  if (daysRemaining <= 0) {
    stage = 'WINDOW_INTENSIVE';
    stageName = '窗口密集兑现期';
    description = `正处于 ${windowName}，注意预告兑现后的冲高回落风险`;
  } else if (daysRemaining <= 15) {
    stage = 'WINDOW_NEAR';
    stageName = '临近爆发冲刺期';
    description = `距离窗口仅剩 ${daysRemaining} 天，市场资金正在加速抢跑业绩预期`;
  } else if (daysRemaining <= 45) {
    stage = 'WINDOW_AMBUSH';
    stageName = '预告前潜伏黄金期';
    description = `距离窗口 ${daysRemaining} 天，均线收敛缩量，为埋伏优质预期差标的的最佳窗口`;
  } else {
    stage = 'WINDOW_REGULAR';
    stageName = '常规运行整理期';
    description = `距离下一重大预告披露尚有 ${daysRemaining} 天，关注个股自身趋势催化`;
  }

  return {
    windowType,
    windowName,
    stage,
    stageName,
    targetDate: targetDateStr,
    daysRemaining,
    progressPct: Math.min(100, Math.max(10, Math.round(100 - (daysRemaining / 90) * 100))),
    description,
  };
}

/**
 * 计算银行板块高股息红利实施与预案阶段
 * @param {Date} curDate
 */
function computeBankDividendWindow(curDate) {
  const month = curDate.getMonth() + 1;
  let stage = 'DIVIDEND_AMBUSH';
  let stageName = '分红预案前蓄势期';
  let nextMilestone = '次年 3~4 月年报分红预案密集披露';
  let description = '国有大行与优质城农商行股息率普遍在 5.0%~6.5%，当前正值年报预案前低波动蓄势期';

  if (month >= 3 && month <= 4) {
    stage = 'DIVIDEND_PROPOSAL';
    stageName = '年报分红预案公布期';
    nextMilestone = '5~7 月股东大会审批与股权登记除息';
    description = '各大行相继公布高额分红预案，关注分红比例超预期标的';
  } else if (month >= 5 && month <= 7) {
    stage = 'DIVIDEND_IMPL';
    stageName = '除权除息密集实施期';
    nextMilestone = '除息后填权行情观察';
    description = '分红集中派发落地，重点观察除息后量能承接与填权力度';
  } else if (month >= 8 && month <= 10) {
    stage = 'DIVIDEND_INTERIM';
    stageName = '中期分红方案推进期';
    nextMilestone = '部分银行三季末至年末中期分红派息';
    description = '多家大行推进年中分红机制，红利复利价值持续凸显';
  }

  return {
    supported: true,
    summary: '高股息红利收益与除息催化窗口',
    stage,
    stageName,
    nextMilestone,
    estimatedDividendYield: '5.2% ~ 6.8%',
    description,
  };
}

/**
 * 获取 H2 轻量化催化日历与板块生命周期身位
 * @param {object} options
 */
async function getH2CatalystCalendar(options = {}) {
  const sector = ['tech', 'bank', 'retail'].includes(options.sector) ? options.sector : 'tech';
  const cfg = SECTOR_CONFIG[sector];
  if (!isNeonAvailable()) {
    return {
      available: false,
      message: 'Neon 主库未配置，请检查 DATABASE_URL',
      sector,
      sectorName: cfg.name,
    };
  }

  // 1. 从 Neon 主库读取该板块近半年成分股日线，计算量化身位
  const rawBars = await pgQuery(
    `SELECT b.instrument_id, b.trade_date::text AS trade_date, b.close_u, b.open_u, b.high_u, b.low_u,
            CASE WHEN b.volume_unit = 'lot_100shares' THEN b.volume_raw * 100 ELSE b.volume_raw END AS volume_shares
     FROM md_daily_bar b
     JOIN md_membership m ON m.instrument_id = b.instrument_id
     JOIN md_board bd ON bd.board_id = m.board_id
     WHERE bd.board_code = $1 AND b.trade_date >= '2026-06-01'
     ORDER BY b.instrument_id ASC, b.trade_date ASC;`,
    [cfg.boardCode]
  );

  const stockBars = new Map();
  let latestDate = '2026-11-19';
  for (const bar of rawBars) {
    if (!stockBars.has(bar.instrument_id)) stockBars.set(bar.instrument_id, []);
    stockBars.get(bar.instrument_id).push(bar);
    if (bar.trade_date > latestDate) latestDate = bar.trade_date;
  }

  // 若试点库中成分股关联尚未就绪，通过 pool.json + Neon 云端主库（含本地热缓存）回退加载行业池日线
  const sectorDir = path.resolve(__dirname, '../../backtest', `data15${sector}`);
  if (stockBars.size === 0 && fs.existsSync(sectorDir)) {
    let codes = [];
    const poolFp = path.join(sectorDir, 'pool.json');
    if (fs.existsSync(poolFp)) {
      try {
        const poolObj = JSON.parse(fs.readFileSync(poolFp, 'utf8'));
        const list = Array.isArray(poolObj) ? poolObj : (poolObj.stocks || poolObj.pool || []);
        codes = list.map((x) => (typeof x === 'string' ? x : x.code)).filter((c) => /^\d{6}$/.test(String(c || '')));
      } catch { codes = []; }
    }
    if (codes.length === 0) {
      codes = fs.readdirSync(sectorDir).filter((f) => /^\d{6}\.json$/.test(f)).map((f) => f.replace('.json', ''));
    }
    const recentByCode = await prefetchSectorFromNeon(codes, { sinceDate: '2026-06-01', sector });
    for (const code of codes) {
      const merged = mergeHistWithOnlineCache(sector, code, recentByCode.get(code) || []);
      if (merged && merged.length > 0) {
        const mapped = merged.slice(-25).map((b) => ({
          instrument_id: code,
          trade_date: b.date,
          open_u: b.open,
          close_u: b.close,
          high_u: b.high,
          low_u: b.low,
          volume_shares: b.volume,
        }));
        stockBars.set(code, mapped);
        const last = mapped[mapped.length - 1];
        if (last && last.trade_date > latestDate) latestDate = last.trade_date;
      }
    }
  }

  let totalValidStocks = 0;
  let ma20FlatOrUpCount = 0;
  let lowVolRatioCount = 0;
  let breakoutCount = 0;
  let totalAmplitude = 0;

  for (const [, bars] of stockBars.entries()) {
    if (bars.length < 21) continue;
    const cur = bars[bars.length - 1];
    // 仅计算最新交易日的成分股
    if (cur.trade_date !== latestDate) continue;

    totalValidStocks++;
    const prev5 = bars.slice(bars.length - 6, bars.length - 1);
    const avgVol5 = prev5.reduce((acc, b) => acc + Number(b.volume_shares || 0), 0) / 5;
    const curVol = Number(cur.volume_shares || 0);
    const volRatio = avgVol5 > 0 ? curVol / avgVol5 : 1;

    const ma20 = bars.slice(bars.length - 20).reduce((acc, b) => acc + Number(b.close_u || 0), 0) / 20;
    const prevMa20 = bars.slice(bars.length - 21, bars.length - 1).reduce((acc, b) => acc + Number(b.close_u || 0), 0) / 20;
    const ma20Slope = prevMa20 > 0 ? (ma20 - prevMa20) / prevMa20 : 0;
    const close = Number(cur.close_u || 0);

    // 均线走平或微升 (|slope| <= 0.003 或 slope > 0)
    if (ma20Slope >= -0.003) ma20FlatOrUpCount++;
    // 成交量低位收敛 (量比 < 0.95)
    if (volRatio < 0.95) lowVolRatioCount++;
    // 放量突破 (收盘价超 MA20 1% 且量比 >= 1.15)
    if (close > ma20 * 1.01 && volRatio >= 1.15 && ma20Slope > 0) breakoutCount++;

    const high = Number(cur.high_u || 0);
    const low = Number(cur.low_u || 0);
    if (low > 0) totalAmplitude += ((high - low) / low) * 100;
  }

  const stockBase = Math.max(1, totalValidStocks);
  const ma20FlatOrUpPct = Number(((ma20FlatOrUpCount / stockBase) * 100).toFixed(1));
  const lowVolRatioPct = Number(((lowVolRatioCount / stockBase) * 100).toFixed(1));
  const breakoutPct = Number(((breakoutCount / stockBase) * 100).toFixed(1));
  const avgAmplitudePct = Number((totalAmplitude / stockBase).toFixed(2));

  // 2. 身位判定状态机（优先匹配启动与主升，否则判定为潜伏期或震荡期）
  let phase = 'ambush';
  let phaseName = '潜伏期（缩量蓄势）';
  let description = '板块成分股均线趋于收敛走平，成交量处于低位缩量状态，适合精选个股打埋伏买点（B）';
  let actionGuidance = '寻找在 MA20 支撑线附近 1%~2% 窄幅震荡、换手率缩减的行业优质标的提前分批建仓';

  if (breakoutPct >= 20 || (ma20FlatOrUpPct >= 65 && breakoutPct >= 15)) {
    phase = 'launch';
    phaseName = '启动期（放量突破）';
    description = '板块内放量突破 MA20 压力的标的显著增加，均线拐头向上，趋势动能正在快速激活';
    actionGuidance = '顺应趋势追强入场，优先选择率先涨停或放量跳空突破压力的领头羊标的';
  } else if (ma20FlatOrUpPct >= 75 && breakoutPct >= 10 && avgAmplitudePct >= 3.5) {
    phase = 'trending';
    phaseName = '主升期（多头加速）';
    description = '板块多头排列明显，量价配合良好，处于顺畅的趋势主升浪中';
    actionGuidance = '持股待涨或在分时回踩均线支撑时加仓，博取波段最大弹性';
  } else if (ma20FlatOrUpPct < 40 && lowVolRatioPct < 40) {
    phase = 'consolidation';
    phaseName = '震荡休整期';
    description = '均线方向分化，个股多空博弈剧烈，板块处于箱体洗盘或休整节奏中';
    actionGuidance = '降低仓位，严格遵守买入协议过滤，避免在箱体上沿追高被套';
  }

  // 3. 财报催化日历计算
  const curDate = new Date(`${latestDate}T00:00:00+08:00`);
  const reportWindow = computeFinancialReportWindow(curDate);
  const dividendWindow = cfg.dividendSupport ? computeBankDividendWindow(curDate) : null;

  // 4. 从 Neon 主库查询该板块近期关键公告事件 (前 5 条)
  let rawEvents = await pgQuery(
    `SELECT e.event_id, e.instrument_id, i.name, e.title, e.notice_date
     FROM md_event e
     JOIN md_instrument i ON i.instrument_id = e.instrument_id
     JOIN md_membership m ON m.instrument_id = e.instrument_id
     JOIN md_board b ON b.board_id = m.board_id
     WHERE b.board_code = $1
     ORDER BY e.notice_date DESC
     LIMIT 5;`,
    [cfg.boardCode]
  );

  if (rawEvents.length === 0) {
    const stockCodes = Array.from(stockBars.keys()).map((k) => k.replace(/^(SH|SZ)\./, ''));
    if (stockCodes.length > 0) {
      const instIds = stockCodes.slice(0, 50).flatMap((c) => [`SH.${c}`, `SZ.${c}`]);
      rawEvents = await pgQuery(
        `SELECT e.event_id, e.instrument_id, COALESCE(i.name, e.instrument_id) AS name, e.title, e.notice_date
         FROM md_event e
         LEFT JOIN md_instrument i ON i.instrument_id = e.instrument_id
         WHERE e.instrument_id = ANY($1::text[])
         ORDER BY e.notice_date DESC
         LIMIT 5;`,
        [instIds]
      );
    }
  }

  const recentEvents = rawEvents.map((ev) => ({
    id: ev.event_id,
    code: ev.instrument_id.split('.')[1] || ev.instrument_id,
    name: ev.name,
    title: ev.title,
    date: ev.notice_date,
    type: ev.title.includes('分红') || ev.title.includes('利润分配')
      ? 'dividend'
      : ev.title.includes('业绩') || ev.title.includes('预告') || ev.title.includes('快报')
      ? 'performance'
      : 'general',
  }));

  return {
    available: true,
    sector,
    sectorName: cfg.name,
    asOfDate: latestDate,
    lifecycle: {
      phase,
      phaseName,
      description,
      actionGuidance,
      metrics: {
        totalStocks: totalValidStocks,
        ma20FlatOrUpPct,
        lowVolRatioPct,
        breakoutPct,
        avgAmplitudePct,
      },
    },
    catalystWindow: {
      ...reportWindow,
      focusKey: cfg.defaultFocus,
    },
    dividendWindow,
    recentEvents,
  };
}

module.exports = {
  getH2CatalystCalendar,
  computeFinancialReportWindow,
  computeBankDividendWindow,
};
