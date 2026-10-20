/**
 * T005 浏览器受控环境固定数据 Fixtures
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 提供确定性的股票、板块、快照与时序数据，禁止任何外部真实数据写入
 */

export const TRADE_DATES = [
  '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-14',
  '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18', '2026-09-21',
  '2026-09-22', '2026-09-23', '2026-09-24', '2026-09-25', '2026-09-28',
  '2026-09-29', '2026-09-30', '2026-10-08', '2026-10-09', '2026-10-10',
  '2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15', '2026-10-16',
];

export function getMockWatchlist() {
  return {
    stocks: [
      { code: '601398', name: '工商银行', price: 6.20, changePct: 1.50, volumeRatio: 1.20, turnover: 0.15, group: '默认', signal: null },
      { code: '515050', name: '5G通信ETF', price: 1.20, changePct: 1.20, volumeRatio: 1.00, turnover: 0.20, group: '默认', signal: null },
    ],
    groups: ['默认'],
  };
}

export function getMockSnapshots(shDateStr) {
  const baseMetrics = {
    turnoverContributionPct: 15.6,
    marketCapPercentile: 3.8,
    sectorReturn5d: 5.2,
    sectorRs5d: 2.1,
    sectorSync: 82,
    sectorSyncAlignedDays: 5,
    resonanceState: 'stock_leads_sector',
    return5d: 4.5,
    rs5d: 2.3,
  };

  const center78 = {
    snapshotId: 'snp_t005_hist_center78',
    stockCode: '601398',
    targetId: '601398',
    targetType: 'stock',
    sectorCode: 'BK0475',
    tradeDate: '2026-09-30',
    session: 'close',
    dataAsOf: '2026-09-30T15:00:00Z',
    trigger: 'stock',
    triggerPrice: 6.20,
    metrics: {
      ...baseMetrics,
      centerScore: 78,
      leaderScore: null,
      roleType: 'center',
      sectorResolveStatus: 'success',
      sectorConstituentsStatus: 'success',
    },
    stage: 'strengthening',
    stageResult: { stage: 'strengthening', stageLabel: '强化期' },
    resonanceResult: { state: 'stock_leads_sector', stateLabel: '个股领跑板块' },
    dataQuality: { status: 'complete', score: 100, missingFields: [] },
    signals: ['超额收益稳步放大'],
  };

  const center42 = {
    ...center78,
    snapshotId: 'snp_t005_hist_center42',
    metrics: {
      ...baseMetrics,
      centerScore: 42,
      leaderScore: null,
      roleType: 'follower',
      sectorResolveStatus: 'success',
      sectorConstituentsStatus: 'success',
    },
    dataQuality: { status: 'complete', score: 90, missingFields: [] },
  };

  const legacyLoading = {
    snapshotId: 'snp_t005_hist_legacy_loading',
    stockCode: '601398',
    targetId: '601398',
    targetType: 'stock',
    sectorCode: 'BK0475',
    tradeDate: '2026-09-30',
    session: 'close',
    dataAsOf: '2026-09-30T15:00:00Z',
    trigger: 'stock',
    triggerPrice: 6.20,
    stage: 'strengthening',
    stageResult: { stage: 'strengthening', stageLabel: '强化期' },
    dataQuality: { status: 'partial', score: 60, missingFields: ['行业板块与成分数据加载中...'] },
    metrics: {
      centerScore: null,
      leaderScore: null,
      roleType: 'unknown',
      sectorResolveStatus: 'loading',
      sectorConstituentsStatus: 'loading',
      roleScoreMissingFields: ['行业板块与成分数据加载中...'],
      return5d: 2.1,
      rs5d: 0.5,
    },
    signals: [],
  };

  const noDataQuality = {
    ...center78,
    snapshotId: 'snp_t005_hist_no_dataquality',
    dataQuality: undefined,
  };

  return {
    list: [
      {
        id: 'snp_t005_hist_center78',
        targetId: '601398',
        targetType: 'stock',
        targetName: '工商银行',
        stockCode: '601398',
        tradeDate: '2026-09-30',
        session: 'close',
        trigger: 'stock',
        dataAsOf: '2026-09-30T15:00:00Z',
        createdAt: '2026-09-30T15:01:00Z',
        score: 78,
        metrics: center78.metrics,
        stage: 'strengthening',
        stageResult: { stage: 'strengthening', stageLabel: '强化期' },
        dataQuality: { status: 'complete', score: 100, missingFields: [] },
      },
    ],
    items: {
      snp_t005_hist_center78: center78,
      snp_t005_hist_center42: center42,
      snp_t005_hist_legacy_loading: legacyLoading,
      snp_t005_hist_no_dataquality: noDataQuality,
    },
  };
}

export function getMockTencentKlines(symbol) {
  const nameMap = { sh601398: '工商银行', sh515050: '5G通信ETF', sh000300: '沪深300' };
  const sName = nameMap[symbol] || '测试标的';

  const dayList = symbol === 'sh000300'
    ? TRADE_DATES.map((d, i) => [d, (3800 + i * 8).toFixed(2), (3806 + i * 8).toFixed(2), (3812 + i * 8).toFixed(2), (3795 + i * 8).toFixed(2), '50000000'])
    : TRADE_DATES.map((d, i) => [d, (5.8 + i * 0.02).toFixed(2), (5.82 + i * 0.02).toFixed(2), (5.85 + i * 0.02).toFixed(2), (5.78 + i * 0.02).toFixed(2), '1200000']);

  return {
    code: 0,
    msg: '',
    data: {
      [symbol]: {
        day: dayList,
        qfqday: dayList,
        qt: { [symbol]: ['', sName, symbol.replace(/^[a-z]+/, ''), '6.35', '6.30', '6.30', '1400000'] },
      },
    },
  };
}

export function getMockEastmoneyKlines() {
  return {
    data: {
      klines: TRADE_DATES.map((d, i) => `${d},${(95 + i * 0.4).toFixed(1)},${(95.4 + i * 0.4).toFixed(1)},${(95.8 + i * 0.4).toFixed(1)},${(94.8 + i * 0.4).toFixed(1)},6000000,600000000,1.5`),
    },
  };
}

export function getMockIndustryConstituents(isIncomplete = false) {
  if (isIncomplete) {
    return {
      data: {
        total: 10,
        diff: [
          { f12: '601398', f14: '工商银行', f2: 6.20, f3: 1.50, f6: 2500000000, f20: 2200000000000 },
          { f12: '601939', f14: '建设银行', f2: 8.10, f3: 1.10, f6: 1800000000, f20: 1900000000000 },
        ],
      },
    };
  }

  const bankMembers = [
    { f12: '601398', f14: '工商银行', f2: 6.20, f3: 1.50, f6: 2500000000, f20: 2200000000000 },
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
