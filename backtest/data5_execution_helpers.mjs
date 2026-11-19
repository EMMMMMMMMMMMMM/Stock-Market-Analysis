/**
 * data5_execution_helpers.mjs · DATA-5 交易费用核算与时间契约纯逻辑共享模块
 * 
 * 职责：
 * 1. 股票交易规费与佣金规则配置 (TRADING_FEE_RULES)
 * 2. 买入/卖出费用精准分拆核算 (calculateTradingFees, calculateBuyOrder, calculateSellOrder)
 * 3. 动态交易日历 T+1 推算 (getNextTradingDay)
 * 4. 时间戳规范化解析与格式化 (parseTimestampMs, formatTimestamp)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 交易规费标准配置 (散户标准口径，保留原公共契约键名与默认滑点0.001)
export const TRADING_FEE_RULES = {
  commissionRate: 0.00025,      // 券商佣金万2.5
  commissionMinFee: 5.0,        // 单笔佣金最低5元 (原公共契约键名)
  minCommission: 5.0,           // 兼容新键名
  stampDutyBuy: 0.0,            // 买入免征印花税 (原公共契约键名)
  stampDutySell: 0.0005,        // 卖出征收千分之0.5 (原公共契约键名)
  stampDutyRate: 0.0005,        // 兼容新键名
  transferFeeRate: 0.00001,     // 过户费万分之0.1 (沪深全市场)
  regulatoryFeeRate: 0.0000541, // 规费(证管费+经手费，约万0.541)
  lotSize: 100,                 // 买入每手100股整手
  defaultSlippageRate: 0.001,   // 默认基准预估滑点0.1% (恢复原0.001)
  stressSlippageRate: 0.002,    // 压力测试滑点0.2%
};

/**
 * 计算单笔交易规费明细
 * @param {'BUY'|'SELL'} direction 交易方向
 * @param {number} grossAmount 成交金额 (元)
 */
export function calculateTradingFees(direction, grossAmount) {
  if (grossAmount <= 0) {
    return { commission: 0, transferFee: 0, regulatoryFee: 0, stampDuty: 0, totalFee: 0, effectiveFeeRate: 0 };
  }

  const rawCommission = grossAmount * TRADING_FEE_RULES.commissionRate;
  const commission = Math.max(TRADING_FEE_RULES.commissionMinFee, Number(rawCommission.toFixed(2)));
  const transferFee = Math.max(0.01, Number((grossAmount * TRADING_FEE_RULES.transferFeeRate).toFixed(2)));
  const regulatoryFee = Number((grossAmount * TRADING_FEE_RULES.regulatoryFeeRate).toFixed(2));
  const stampDuty = direction === 'SELL' ? Number((grossAmount * TRADING_FEE_RULES.stampDutyRate).toFixed(2)) : 0.00;
  const totalFee = Number((commission + transferFee + regulatoryFee + stampDuty).toFixed(2));
  const effectiveFeeRate = Number((totalFee / grossAmount).toFixed(6));

  return { commission, transferFee, regulatoryFee, stampDuty, totalFee, effectiveFeeRate };
}

/**
 * 计算买入订单执行结果 (资金守恒与无负现金保证，修复 I07 非法滑点与执行价防线)
 * @param {number} capital 分配资金 (元)
 * @param {number} price 预期成交价 (元)
 * @param {number} slippageRate 滑点率
 */
export function calculateBuyOrder(capital, price, slippageRate = TRADING_FEE_RULES.defaultSlippageRate) {
  // 1. 严格参数校验：滑点必须有限且非负，资金与市价必须有限正数
  if (!Number.isFinite(slippageRate) || slippageRate < 0) {
    return { success: false, reason: 'invalid_slippage_rate', shares: 0, lots: 0, executionPrice: null, minRequiredCapital: null, cashRemaining: capital };
  }
  if (!Number.isFinite(capital) || capital <= 0 || !Number.isFinite(price) || price <= 0) {
    return { success: false, reason: 'invalid_input_parameters', shares: 0, lots: 0, executionPrice: null, minRequiredCapital: null, cashRemaining: capital };
  }

  // 2. 执行价格有限正数校验 (极小正价格四舍五入为0时也快速拒绝)
  const executionPrice = Number((price * (1 + slippageRate)).toFixed(2));
  if (!Number.isFinite(executionPrice) || executionPrice <= 0) {
    return { success: false, reason: 'invalid_execution_price', shares: 0, lots: 0, executionPrice: null, minRequiredCapital: null, cashRemaining: capital };
  }

  // 3. 初始买入手数计算并确保为有限安全整数
  let lots = Math.floor(capital / (executionPrice * 100));
  if (!Number.isFinite(lots) || lots <= 0) {
    lots = 0;
  }

  // 逐手向下调整，确保 (买入本金 + 交易规费) <= capital，lots 严格递减杜绝死循环
  while (lots > 0) {
    const candidateShares = lots * 100;
    const candidatePrincipal = Number((candidateShares * executionPrice).toFixed(2));
    const fees = calculateTradingFees('BUY', candidatePrincipal);
    const candidateTotalCost = Number((candidatePrincipal + fees.totalFee).toFixed(2));

    if (candidateTotalCost <= capital) {
      const cashRemaining = Number((capital - candidateTotalCost).toFixed(2));
      return {
        success: true,
        shares: candidateShares,
        lots,
        executionPrice,
        principal: candidatePrincipal,
        fees,
        totalCost: candidateTotalCost,
        cashRemaining,
        realizedSlippage: `${(slippageRate * 100).toFixed(3)}%`,
      };
    }
    lots--;
  }

  // 无法足额购买至少一手
  const oneLotPrincipal = Number((100 * executionPrice).toFixed(2));
  const minFees = calculateTradingFees('BUY', oneLotPrincipal);
  const minRequired = Number((oneLotPrincipal + minFees.totalFee).toFixed(2));

  return { success: false, reason: 'insufficient_capital_for_one_lot', shares: 0, lots: 0, executionPrice, minRequiredCapital: minRequired, cashRemaining: capital };
}

/**
 * 计算卖出订单执行结果 (修复 I07 卖出滑点与执行价格防线)
 * @param {number} shares 持仓股数 (整手)
 * @param {number} price 预期成交价 (元)
 * @param {boolean} isTradableToday 今日是否可卖出 (T+1校验)
 * @param {number} slippageRate 滑点率
 */
export function calculateSellOrder(shares, price, isTradableToday = true, slippageRate = TRADING_FEE_RULES.defaultSlippageRate) {
  if (!isTradableToday) {
    return { success: false, reason: 'T_PLUS_ONE_LOCKED (买入当日不可卖出)', shares: 0, netProceeds: 0 };
  }
  if (!Number.isFinite(slippageRate) || slippageRate < 0) {
    return { success: false, reason: 'invalid_slippage_rate', shares: 0, netProceeds: 0 };
  }
  if (!Number.isFinite(shares) || shares <= 0 || shares % 100 !== 0) {
    return { success: false, reason: 'shares_must_be_positive_multiple_of_100', shares: 0, netProceeds: 0 };
  }
  if (!Number.isFinite(price) || price <= 0) {
    return { success: false, reason: 'price_must_be_positive_finite', shares: 0, netProceeds: 0 };
  }

  const executionPrice = Number((price * (1 - slippageRate)).toFixed(2));
  if (!Number.isFinite(executionPrice) || executionPrice <= 0) {
    return { success: false, reason: 'invalid_execution_price', shares: 0, netProceeds: 0 };
  }

  const principal = Number((shares * executionPrice).toFixed(2));
  const fees = calculateTradingFees('SELL', principal);
  const netProceeds = Number((principal - fees.totalFee).toFixed(2));

  return { success: true, shares, lots: shares / 100, executionPrice, principal, fees, netProceeds, realizedSlippage: `-${(slippageRate * 100).toFixed(3)}%` };
}

/**
 * 校验真实 YYYY-MM-DD 日期有效性 (UTC 往返核验)
 */
export function isValidTradingDateStr(ymd) {
  if (typeof ymd !== 'string') return false;
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const d = parseInt(m[3], 10);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === mo && dt.getUTCDate() === d;
}

/**
 * 验证官方交易日历元数据真实性凭据 (修复 I20: 来源、覆盖与完整性证明，拒绝 source:'official' 模糊匹配与 invalid verifiedAt)
 */
export function isVerifiedOfficialCalendar(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  // 1. 官方来源必须为交易所官方公告 URL 数组，严格解析域名，拒绝单纯包含 'official' 的字符串或伪造域名 (修复 I20)
  if (!Array.isArray(meta.source) || meta.source.length === 0) return false;
  const hasOfficialUrls = meta.source.every(s => {
    if (typeof s !== 'string') return false;
    try {
      const u = new URL(s);
      const host = u.hostname.toLowerCase();
      return host === 'www.sse.com.cn' || host === 'sse.com.cn' || host === 'www.szse.cn' || host === 'szse.cn';
    } catch {
      return false;
    }
  });
  if (!hasOfficialUrls) return false;

  // 2. 验证时点必须为合法严格公历日期，拒绝 'invalid' 或非日期字符串
  if (!meta.verifiedAt || typeof meta.verifiedAt !== 'string' || !isValidTradingDateStr(meta.verifiedAt)) {
    return false;
  }

  // 3. 市场与方法凭据
  if (meta.market !== '沪深A股' || typeof meta.method !== 'string' || meta.method.trim() === '') {
    return false;
  }
  if (!Array.isArray(meta.officialClosedWeekdays) || meta.officialClosedWeekdays.length === 0) {
    return false;
  }

  return true;
}

// 经独立审计的 2026 年官方交易日历 SHA-256 与覆盖范围 (修复 I20: 防伪造元数据与删行放行)
export const AUDITED_OFFICIAL_CALENDAR_2026_SHA256 = '606c053382628104ae0d51f25ef5014afe0b0c3d723319e34f582f8c497e1bc9';
export const AUDITED_OFFICIAL_CALENDAR_2026_RANGE = { start: '2026-01-05', end: '2026-12-31' };

/**
 * 单一回放时延模型解析器 (修复 I02: 逐一核验别名冲突、未知单位、标签语义白名单与非负延迟)
 */
export function parseReplayModelConfig(replayModel) {
  if (!replayModel || typeof replayModel !== 'object') {
    return { isValid: false, reason: 'missing_replay_model_object' };
  }
  const modelId = replayModel.modelId || replayModel.id || replayModel.name;
  if (!modelId || typeof modelId !== 'string' || modelId.trim() === '') {
    return { isValid: false, reason: 'missing_model_id' };
  }

  const INTERVAL_MS_MAP = {
    '1m': 60000, '1min': 60000, '60s': 60000, '5m': 300000, '5min': 300000, '300s': 300000,
    '15m': 900000, '15min': 900000, '30m': 1800000, '30min': 1800000,
    '60m': 3600000, '1h': 3600000, '1d': 86400000, 'day': 86400000,
  };

  // 严格核验 intervalDefinition 可选参数格式 (修复 I02)
  const nested = replayModel.intervalDefinition;
  if (nested !== undefined) {
    if (nested === null || Array.isArray(nested) || (typeof nested !== 'string' && typeof nested !== 'object')) {
      return { isValid: false, reason: 'invalid_interval_definition_type' };
    }
    if (typeof nested === 'object' && Object.keys(nested).length === 0) {
      return { isValid: false, reason: 'empty_interval_definition_object' };
    }
  }

  // 1. 校验 interval
  const intervalItems = [
    { name: 'interval', val: replayModel.interval, exp: replayModel.interval !== undefined },
    { name: 'intervalDefinition', val: typeof nested === 'string' ? nested : undefined, exp: typeof nested === 'string' },
    { name: 'intervalDefinition.interval', val: typeof nested === 'object' && nested !== null ? nested.interval : undefined, exp: typeof nested === 'object' && nested !== null && nested.interval !== undefined },
  ];
  const providedIntervalMs = [];
  for (const item of intervalItems) {
    if (item.exp) {
      if (item.val === null || typeof item.val !== 'string' || item.val.trim() === '') return { isValid: false, reason: `invalid_interval_type (${item.name})` };
      const norm = item.val.trim().toLowerCase();
      if (!INTERVAL_MS_MAP[norm]) return { isValid: false, reason: `unknown_interval_unit (${item.val})` };
      providedIntervalMs.push({ name: item.name, ms: INTERVAL_MS_MAP[norm], raw: item.val });
    }
  }
  if (providedIntervalMs.length > 1) {
    const firstMs = providedIntervalMs[0].ms;
    for (let i = 1; i < providedIntervalMs.length; i++) {
      if (providedIntervalMs[i].ms !== firstMs) return { isValid: false, reason: 'conflicting_interval_values' };
    }
  }
  const resolvedIntervalMs = providedIntervalMs.length > 0 ? providedIntervalMs[0].ms : null;

  // 2. 校验显式持续时间 (barDurationMs, intervalMs, durationMs)
  const durationItems = [
    { name: 'barDurationMs', val: replayModel.barDurationMs, exp: replayModel.barDurationMs !== undefined },
    { name: 'intervalMs', val: replayModel.intervalMs, exp: replayModel.intervalMs !== undefined },
    { name: 'durationMs', val: replayModel.durationMs, exp: replayModel.durationMs !== undefined },
    { name: 'intervalDefinition.barDurationMs', val: typeof nested === 'object' && nested !== null ? nested.barDurationMs : undefined, exp: typeof nested === 'object' && nested !== null && nested.barDurationMs !== undefined },
    { name: 'intervalDefinition.intervalMs', val: typeof nested === 'object' && nested !== null ? nested.intervalMs : undefined, exp: typeof nested === 'object' && nested !== null && nested.intervalMs !== undefined },
    { name: 'intervalDefinition.durationMs', val: typeof nested === 'object' && nested !== null ? nested.durationMs : undefined, exp: typeof nested === 'object' && nested !== null && nested.durationMs !== undefined },
  ];
  const providedDurations = [];
  for (const item of durationItems) {
    if (item.exp) {
      if (item.val === null || typeof item.val !== 'number' || !Number.isFinite(item.val) || item.val <= 0) return { isValid: false, reason: `invalid_explicit_duration (${item.name})` };
      providedDurations.push({ name: item.name, ms: item.val });
    }
  }
  if (providedDurations.length > 1) {
    const firstDur = providedDurations[0].ms;
    for (let i = 1; i < providedDurations.length; i++) {
      if (providedDurations[i].ms !== firstDur) return { isValid: false, reason: 'conflicting_duration_values' };
    }
  }
  const resolvedExplicitDurationMs = providedDurations.length > 0 ? providedDurations[0].ms : null;
  if (resolvedIntervalMs !== null && resolvedExplicitDurationMs !== null && resolvedIntervalMs !== resolvedExplicitDurationMs) {
    return { isValid: false, reason: 'conflicting_interval_and_duration' };
  }
  const finalDurationMs = resolvedIntervalMs ?? resolvedExplicitDurationMs;
  if (finalDurationMs === null) return { isValid: false, reason: 'missing_interval_or_duration' };

  // 3. 校验 labelSemantics
  const semanticsItems = [
    { name: 'labelSemantics', val: replayModel.labelSemantics, exp: replayModel.labelSemantics !== undefined },
    { name: 'intervalDefinition.labelSemantics', val: typeof nested === 'object' && nested !== null ? nested.labelSemantics : undefined, exp: typeof nested === 'object' && nested !== null && nested.labelSemantics !== undefined },
  ];
  const providedSemantics = [];
  for (const item of semanticsItems) {
    if (item.exp) {
      if (item.val === null || typeof item.val !== 'string') return { isValid: false, reason: `invalid_label_semantics_type (${item.name})` };
      const norm = item.val.trim().toLowerCase();
      if (!['start', 'end'].includes(norm)) return { isValid: false, reason: `invalid_label_semantics (${item.val})` };
      providedSemantics.push({ name: item.name, val: norm });
    }
  }
  if (providedSemantics.length > 1 && providedSemantics.some(s => s.val !== providedSemantics[0].val)) {
    return { isValid: false, reason: 'conflicting_label_semantics' };
  }
  const labelSemantics = providedSemantics.length > 0 ? providedSemantics[0].val : 'start';

  // 4. 校验 delayMs / latencyMs (修复 I02: null 或非法类型即刻拒绝)
  const delayItems = [
    { name: 'delayMs', val: replayModel.delayMs, exp: replayModel.delayMs !== undefined },
    { name: 'latencyMs', val: replayModel.latencyMs, exp: replayModel.latencyMs !== undefined },
    { name: 'intervalDefinition.delayMs', val: typeof nested === 'object' && nested !== null ? nested.delayMs : undefined, exp: typeof nested === 'object' && nested !== null && nested.delayMs !== undefined },
    { name: 'intervalDefinition.latencyMs', val: typeof nested === 'object' && nested !== null ? nested.latencyMs : undefined, exp: typeof nested === 'object' && nested !== null && nested.latencyMs !== undefined },
  ];
  const providedDelays = [];
  for (const item of delayItems) {
    if (item.exp) {
      if (item.val === null || typeof item.val !== 'number' || !Number.isFinite(item.val) || item.val < 0) return { isValid: false, reason: `invalid_or_missing_delay_ms (${item.name})` };
      providedDelays.push({ name: item.name, ms: item.val });
    }
  }
  if (providedDelays.length === 0) return { isValid: false, reason: 'invalid_or_missing_delay_ms' };
  if (providedDelays.length > 1 && providedDelays.some(d => d.ms !== providedDelays[0].ms)) {
    return { isValid: false, reason: 'conflicting_delay_and_latency' };
  }
  const finalDelayMs = providedDelays[0].ms;

  return {
    isValid: true,
    barDurationMs: finalDurationMs,
    labelSemantics,
    delayMs: finalDelayMs,
    modelId,
  };
}

/**
 * 获取下一交易日 (修复 I20: 校验真实日期、消费交易状态跳过休市日、连续覆盖与缺口断档防御)
 * @param {string} currentDateStr 当前日期 YYYY-MM-DD
 * @param {Array|Object} calendarRows 交易日历数据
 */
export function getNextTradingDay(currentDateStr, calendarRows = null) {
  if (!currentDateStr || typeof currentDateStr !== 'string') return null;
  const normalized = currentDateStr.replace(/\//g, '-').slice(0, 10);
  if (!isValidTradingDateStr(normalized)) return null;

  let rows = null;
  let isOfficialCalendar = false;
  const closedDates = new Set();

  if (calendarRows === null || calendarRows === undefined) {
    const candidatePaths = [
      path.resolve(process.cwd(), 'backtest/output_data0/trading_calendar_2026.json'),
      path.resolve(__dirname, 'output_data0/trading_calendar_2026.json'),
    ];
    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        try {
          const rawBuf = fs.readFileSync(p);
          const contentSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
          const calData = JSON.parse(rawBuf.toString('utf8'));
          // 独立内容核验：实际原始字节 SHA-256 一致且元数据合规才升级官方，跳过工作日缺口 (修复 I20)
          if (contentSha256 === AUDITED_OFFICIAL_CALENDAR_2026_SHA256 && isVerifiedOfficialCalendar(calData?.meta)) {
            rows = calData.rows || calData.days || [];
            if (Array.isArray(calData.meta.officialClosedWeekdays)) {
              for (const d of calData.meta.officialClosedWeekdays) {
                if (typeof d === 'string' && isValidTradingDateStr(d)) closedDates.add(d);
              }
            }
            if (rows.length > 0) {
              isOfficialCalendar = true;
              break; // 成功匹配已审计官方档案，防止未验证 cwd 抢占
            }
          }
        } catch {}
      }
    }
  } else if (calendarRows && typeof calendarRows === 'object') {
    // 任意调用者传入的日历对象均视为自定义日历，绝不能自动继承 isOfficialCalendar (修复 I20)
    // 待验对象自带元数据/自报休市不能充证据，防伪造元数据绕过工作日缺口
    isOfficialCalendar = false;
    if (Array.isArray(calendarRows)) {
      rows = calendarRows;
    } else if (Array.isArray(calendarRows.rows)) {
      rows = calendarRows.rows;
    } else if (Array.isArray(calendarRows.days)) {
      rows = calendarRows.days;
    }
  }

  if (!Array.isArray(rows) || rows.length === 0) return null;

  const validTradeDates = [];
  const explicitTradeDates = new Set();

  for (const r of rows) {
    const rawDate = Array.isArray(r) ? r[0] : (r?.tradeDate || r?.calendarDate || r?.date);
    if (typeof rawDate !== 'string') return null;
    const dStr = rawDate.replace(/\//g, '-').slice(0, 10);
    if (!isValidTradingDateStr(dStr)) {
      return null;
    }

    const isClosed = !Array.isArray(r) && (
      r?.isTradingDay === false ||
      r?.isTradeDay === false ||
      r?.isClosed === true ||
      r?.tradestatus === '0' ||
      r?.status === '0'
    );

    const isTrade = !Array.isArray(r) && (
      r?.isTradingDay === true ||
      r?.isTradeDay === true ||
      r?.tradestatus === '1' ||
      r?.status === '1'
    );

    if (isClosed && isTrade) {
      return null;
    }

    if (isClosed) {
      if (explicitTradeDates.has(dStr)) return null; // 冲突标识安全拒绝
      closedDates.add(dStr);
    } else {
      if (closedDates.has(dStr)) return null; // 冲突标识安全拒绝
      validTradeDates.push(dStr);
      explicitTradeDates.add(dStr);
    }
  }

  if (closedDates.has(normalized)) return null;

  const uniqueTradeDates = Array.from(new Set(validTradeDates)).sort();
  const currentIndex = uniqueTradeDates.indexOf(normalized);
  if (currentIndex === -1) {
    return null;
  }

  if (currentIndex + 1 >= uniqueTradeDates.length) {
    return null;
  }

  const nextTradingDate = uniqueTradeDates[currentIndex + 1];

  const msCurrent = Date.parse(normalized + 'T00:00:00Z');
  const msNext = Date.parse(nextTradingDate + 'T00:00:00Z');
  const dayDiff = (msNext - msCurrent) / 86400000;
  if (!Number.isFinite(dayDiff) || dayDiff <= 0 || dayDiff > 15) {
    return null;
  }

  // 连续覆盖证明核验 (修复 I20: 自定义表始终逐日核验工作日缺口，调用者传入不升级信任)
  if (!isOfficialCalendar && dayDiff > 1) {
    let checkMs = msCurrent + 86400000;
    while (checkMs < msNext) {
      const intermediateDateStr = new Date(checkMs).toISOString().slice(0, 10);
      const intermediateDt = new Date(Date.parse(intermediateDateStr + 'T00:00:00Z'));
      const dayOfWeek = intermediateDt.getUTCDay();
      const isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);
      if (!isWeekend && !closedDates.has(intermediateDateStr)) {
        return null;
      }
      checkMs += 86400000;
    }
  }

  return nextTradingDate;
}

/**
 * 时区偏移解析辅助函数
 */
function parseTimezoneOffset(tzStr) {
  if (tzStr === 'Z' || tzStr === '+00:00' || tzStr === '-00:00') return 0;
  const m = String(tzStr).match(/^([+-])(\d{2}):?(\d{2})?$/);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const h = parseInt(m[2], 10);
  const mi = parseInt(m[3] || '00', 10);
  if (h < 0 || h > 14 || mi < 0 || mi > 59) return null;
  return sign * (h * 3600 + mi * 60) * 1000;
}

/**
 * 严格公历时间戳解析器 (修复 I01/I03: 严格校验公历与时间分量，拒绝 2月30日、非闰年2月29日、24:00、无时区ISO及坏偏移)
 */
export function parseStrictTimestampMs(rawTime, defaultTimezone = '+08:00') {
  if (!rawTime) return null;
  const str = String(rawTime).trim();
  if (!str || str === 'invalid') return null;

  // 1. 14位紧凑纯数字格式 YYYYMMDDHHmmss
  const compactMatch = str.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (compactMatch) {
    const [, ys, ms, ds, hs, mis, ss] = compactMatch;
    const y = parseInt(ys, 10), mo = parseInt(ms, 10), d = parseInt(ds, 10);
    const h = parseInt(hs, 10), mi = parseInt(mis, 10), s = parseInt(ss, 10);
    if (!isValidTradingDateStr(`${ys}-${ms}-${ds}`)) return null;
    if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return null;
    const offsetMs = parseTimezoneOffset(defaultTimezone);
    if (offsetMs === null) return null;
    return Date.UTC(y, mo - 1, d, h, mi, s, 0) - offsetMs;
  }

  // 2. 本地时间格式 YYYY-MM-DD HH:mm:ss 或 YYYY-MM-DD HH:mm (缺秒补00，缺时分严禁假设直接拒绝)
  const localMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (localMatch) {
    const [, ys, ms, ds, hs, mis, ss = '00'] = localMatch;
    const y = parseInt(ys, 10), mo = parseInt(ms, 10), d = parseInt(ds, 10);
    const h = parseInt(hs, 10), mi = parseInt(mis, 10), s = parseInt(ss, 10);
    if (!isValidTradingDateStr(`${ys}-${ms}-${ds}`)) return null;
    if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return null;
    const offsetMs = parseTimezoneOffset(defaultTimezone);
    if (offsetMs === null) return null;
    return Date.UTC(y, mo - 1, d, h, mi, s, 0) - offsetMs;
  }

  // 3. ISO 8601 格式：必须包含时区偏移 (Z 或 [+-]HH:mm / [+-]HHmm / [+-]HH)，无时区 ISO 严格按契约拒绝
  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|([+-])(\d{2}):?(\d{2})?)$/);
  if (isoMatch) {
    const [, ys, ms, ds, hs, mis, ss = '00', frac, tzPart, tzSign, tzHours, tzMins = '00'] = isoMatch;
    const y = parseInt(ys, 10), mo = parseInt(ms, 10), d = parseInt(ds, 10);
    const h = parseInt(hs, 10), mi = parseInt(mis, 10), s = parseInt(ss, 10);
    if (!isValidTradingDateStr(`${ys}-${ms}-${ds}`)) return null;
    if (h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return null;

    let offsetMs = 0;
    if (tzSign) {
      const oh = parseInt(tzHours, 10);
      const om = parseInt(tzMins, 10);
      if (oh < 0 || oh > 14 || om < 0 || om > 59) return null;
      offsetMs = (oh * 3600 + om * 60) * 1000 * (tzSign === '-' ? -1 : 1);
    }
    const msFraction = frac ? parseInt(frac.slice(0, 3).padEnd(3, '0'), 10) : 0;
    return Date.UTC(y, mo - 1, d, h, mi, s, msFraction) - offsetMs;
  }

  return null;
}

/**
 * 解析时间戳为 UTC 毫秒数 (复用严格公历解析器，支持纯时间 HH:mm:ss 结合基准日)
 * @param {string} timeStr 时间字符串
 * @param {string} baseDateStr 默认基准日期 YYYY-MM-DD
 */
export function parseTimestampMs(timeStr, baseDateStr = null) {
  if (!timeStr) return null;
  const s = String(timeStr).trim();
  if (/^(\d{2}):(\d{2})(?::(\d{2}))?$/.test(s)) {
    const datePart = (baseDateStr && isValidTradingDateStr(baseDateStr.slice(0, 10)))
      ? baseDateStr.slice(0, 10)
      : '1970-01-01';
    return parseStrictTimestampMs(`${datePart} ${s}`, '+08:00');
  }
  return parseStrictTimestampMs(s, '+08:00');
}

/**
 * 格式化时间戳为北京时间 YYYY-MM-DD HH:mm:ss
 */
export function formatTimestamp(ms) {
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const find = (t) => parts.find(p => p.type === t)?.value || '';
  return `${find('year')}-${find('month')}-${find('day')} ${find('hour')}:${find('minute')}:${find('second')}`;
}
