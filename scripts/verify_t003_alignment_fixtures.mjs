/**
 * T003 浏览器受控环境固定数据与多场景 Fixtures
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 支持动态控制基准端点缺失、板块端点缺失、同步率不足 3 天等受控边界
 */

function generateTradingDays(endDateStr, count = 25) {
  const days = [];
  const cur = new Date(endDateStr + 'T00:00:00Z');
  while (days.length < count) {
    const dayOfWeek = cur.getUTCDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      days.unshift(cur.toISOString().slice(0, 10));
    }
    cur.setUTCDate(cur.getUTCDate() - 1);
  }
  return days;
}

const now = new Date();
const shTime = new Date(now.getTime() + (8 * 60 + now.getTimezoneOffset()) * 60000);
export const CURRENT_SHANGHAI_DATE = shTime.toISOString().slice(0, 10);
export const TRADE_DATES = generateTradingDays(CURRENT_SHANGHAI_DATE, 25);

export function getMockWatchlist() {
  return {
    stocks: [
      { code: '601398', name: '工商银行', price: 7.20, changePct: 1.50, volumeRatio: 1.20, turnover: 0.15, group: '默认', signal: null },
    ],
    groups: ['默认'],
  };
}

export function getMockTencentKlines(symbol, controlState = {}) {
  const nameMap = { sh601398: '工商银行', sh000300: '沪深300' };
  const sName = nameMap[symbol] || '测试标的';

  let dates = [...TRADE_DATES];

  // 场景控制：若为基准且设置了 benchmarkMissingT0，剔除末根权威交易日 T0
  if (symbol === 'sh000300' && controlState.benchmarkMissingT0) {
    const latestDate = TRADE_DATES[TRADE_DATES.length - 1];
    dates = dates.filter((d) => d !== latestDate);
  }

  const dayList = symbol === 'sh000300'
    ? dates.map((d, i) => [d, (3800 + i * 5).toFixed(2), (3804 + i * 5).toFixed(2), (3810 + i * 5).toFixed(2), (3795 + i * 5).toFixed(2), '50000000'])
    : dates.map((d, i) => [d, (6.0 + i * 0.05).toFixed(2), (6.02 + i * 0.05).toFixed(2), (6.05 + i * 0.05).toFixed(2), (5.98 + i * 0.05).toFixed(2), '1200000']);

  const lastPrice = symbol === 'sh000300' ? (3804 + (dates.length - 1) * 5).toFixed(2) : (6.02 + (dates.length - 1) * 0.05).toFixed(2);

  return {
    code: 0,
    msg: '',
    data: {
      [symbol]: {
        day: dayList,
        qfqday: dayList,
        qt: { [symbol]: ['', sName, symbol.replace(/^[a-z]+/, ''), lastPrice, lastPrice, lastPrice, '1400000'] },
      },
    },
  };
}

export function getMockEastmoneyKlines(controlState = {}) {
  let dates = [...TRADE_DATES];

  // 场景控制 1：若设置了 sectorMissingT0，剔除末根权威交易日 T0
  if (controlState.sectorMissingT0) {
    const latestDate = TRADE_DATES[TRADE_DATES.length - 1];
    dates = dates.filter((d) => d !== latestDate);
  }

  // 场景控制 2：若设置了 sectorSyncFewDays，仅保留最近2个交易日，使5日内有效对齐天数少于3天
  if (controlState.sectorSyncFewDays) {
    dates = dates.slice(-2);
  }

  return {
    data: {
      klines: dates.map((d, i) => `${d},${(100 + i * 0.5).toFixed(1)},${(100.4 + i * 0.5).toFixed(1)},${(100.8 + i * 0.5).toFixed(1)},${(99.8 + i * 0.5).toFixed(1)},6000000,600000000,1.5`),
    },
  };
}

export function getMockIndustryConstituents() {
  const bankMembers = [
    { f12: '601398', f14: '工商银行', f2: 7.20, f3: 1.50, f6: 2500000000, f20: 2200000000000 },
    { f12: '601939', f14: '建设银行', f2: 8.10, f3: 1.10, f6: 1800000000, f20: 1900000000000 },
    { f12: '601288', f14: '农业银行', f2: 4.80, f3: 0.90, f6: 1600000000, f20: 1700000000000 },
    { f12: '601988', f14: '中国银行', f2: 5.10, f3: 0.80, f6: 1200000000, f20: 1500000000000 },
    { f12: '600036', f14: '招商银行', f2: 38.50, f3: 2.20, f6: 3200000000, f20: 980000000000 },
    { f12: '601166', f14: '兴业银行', f2: 18.90, f3: 1.30, f6: 1100000000, f20: 390000000000 },
  ];

  return {
    data: {
      total: bankMembers.length,
      diff: bankMembers,
    },
  };
}
