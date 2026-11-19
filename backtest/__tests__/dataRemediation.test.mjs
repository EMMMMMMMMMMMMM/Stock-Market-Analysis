import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 导入被测试的核心纯逻辑模块
import { verifyMinuteGridContinuity, verifyQuoteFreshness } from '../verify_data3_intraday.mjs';
import { simulateShadowExecution, calculateBuyOrder, getNextTradingDay, TRADING_FEE_RULES } from '../calc_data5_execution_cost.mjs';
import { filterEventsFor2000Decision } from '../verify_data4_readiness.mjs';
import { updateEventRevisions } from '../fetch_data4_announcements.mjs';
import { computeRealSectorMetrics } from '../verify_data2_sector_features.mjs';
import { compute3dTotalReturn, compute20dMedianTurnover, adaptBaoStockDividendRecords, buildCorporateActionsCoverage } from '../verify_data1_features.mjs';
import { fetchEastmoneySectorMembers, querySectorMembersAtDate } from '../fetch_data2_sector.mjs';

describe('T001 数据整改与反例覆盖专项单测 (F01~F07, R01~R09)', () => {
  let tmpSandboxDir = null;

  beforeAll(() => {
    tmpSandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-remediation-test-'));
  });

  afterAll(() => {
    if (tmpSandboxDir && fs.existsSync(tmpSandboxDir)) {
      fs.rmSync(tmpSandboxDir, { recursive: true, force: true });
    }
  });

  describe('F01 / R01: 分钟网格时间契约与报价新鲜度校验', () => {
    it('正常场景: 完整当日 OHLCV 网格通过 (09:31~09:55)', () => {
      const samplePath = path.resolve(process.cwd(), 'backtest/output_data3/intraday_1m_bars_sample.json');
      const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
      const bars = sample.series['601398'].eastmoney.bars;
      const res = verifyMinuteGridContinuity(bars, '2026-11-09', '09:31', '09:55');
      expect(res.isContinuous).toBe(true);
      expect(res.invalidDateBars).toHaveLength(0);
      expect(res.incompleteBars).toHaveLength(0);
    });

    it('反例拦截: 真实 time 跨日修改 (2026-11-06 遇 2026-11-09) 必须拒绝', () => {
      const samplePath = path.resolve(process.cwd(), 'backtest/output_data3/intraday_1m_bars_sample.json');
      const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
      const bars = sample.series['601398'].eastmoney.bars;
      const modified = bars.map(b => ({ ...b, time: b.time.replace('2026-11-09', '2026-11-06') }));
      const res = verifyMinuteGridContinuity(modified, '2026-11-09');
      expect(res.isContinuous).toBe(false);
      expect(res.invalidDateBars.length).toBeGreaterThan(0);
    });

    it('异常场景: date 与 time 冲突、缺少日期字段必须拦截', () => {
      const badDateBar = [{ time: '2026-11-09 09:31', date: '2026-11-08', open: 8.4, high: 8.42, low: 8.4, close: 8.41, volumeLots: 100 }];
      const res = verifyMinuteGridContinuity(badDateBar, '2026-11-09');
      expect(res.isContinuous).toBe(false);
      expect(res.invalidDateBars.length).toBeGreaterThan(0);
    });

    it('边界场景: 法定午休 (11:35)、收盘后 (15:05)、重复分钟点与尚未结束的 bar 必须拦截', () => {
      const lunchBar = [{ time: '2026-11-09 11:35', open: 8.4, high: 8.4, low: 8.4, close: 8.4, volumeLots: 100 }];
      const lunchRes = verifyMinuteGridContinuity(lunchBar, '2026-11-09');
      expect(lunchRes.isContinuous).toBe(false);
      expect(lunchRes.incompleteBars.length).toBeGreaterThan(0);

      const afterCloseBar = [{ time: '2026-11-09 15:05', open: 8.4, high: 8.4, low: 8.4, close: 8.4, volumeLots: 100 }];
      const afterCloseRes = verifyMinuteGridContinuity(afterCloseBar, '2026-11-09');
      expect(afterCloseRes.isContinuous).toBe(false);
      expect(afterCloseRes.incompleteBars.length).toBeGreaterThan(0);

      const dupBars = [
        { time: '2026-11-09 09:31', open: 8.4, high: 8.42, low: 8.4, close: 8.41, volumeLots: 100 },
        { time: '2026-11-09 09:31', open: 8.4, high: 8.42, low: 8.4, close: 8.41, volumeLots: 100 },
      ];
      const dupRes = verifyMinuteGridContinuity(dupBars, '2026-11-09');
      expect(dupRes.isContinuous).toBe(false);
      expect(dupRes.duplicateMinutes.length).toBeGreaterThan(0);

      const uncompletedBar = [{
        time: '2026-11-09 09:35',
        open: 8.4, high: 8.42, low: 8.4, close: 8.4, volumeLots: 100,
        receivedAt: '2026-11-09 09:34:30', // 早于 09:35:00 结束
      }];
      const uncompletedRes = verifyMinuteGridContinuity(uncompletedBar, '2026-11-09');
      expect(uncompletedRes.isContinuous).toBe(false);
      expect(uncompletedRes.incompleteBars.length).toBeGreaterThan(0);
    });

    it('新鲜度校验: 正常当日报价通过，隔夜、同日超时、未来与坏时间拒绝', () => {
      expect(verifyQuoteFreshness({ sourceTime: '20261109095546', receivedAt: '20261109095547' }, '2026-11-09').isFresh).toBe(true);
      expect(verifyQuoteFreshness({ sourceTime: '20261106150000', receivedAt: '20261109095547' }, '2026-11-09').isFresh).toBe(false);
      expect(verifyQuoteFreshness({ sourceTime: '20261109093000', receivedAt: '20261109143000' }, '2026-11-09').isFresh).toBe(false);
      expect(verifyQuoteFreshness({ sourceTime: '20261109100000', receivedAt: '20261109095500' }, '2026-11-09').isFresh).toBe(false);
      expect(verifyQuoteFreshness({ sourceTime: 'bad_time', receivedAt: '20261109095500' }, '2026-11-09').isFresh).toBe(false);
      // I01: 2026-02-30 坏公历日期拒绝
      expect(verifyQuoteFreshness({ sourceTime: '20260230093000', receivedAt: '20260302093001' }, '2026-03-02').isFresh).toBe(false);
    });
  });

  describe('F02 / R02: 撮合状态机与时间契约', () => {
    const validBar = {
      date: '2026-11-09',
      time: '2026-11-09 09:35',
      open: 8.4,
      high: 8.42,
      low: 8.4,
      close: 8.41,
      volumeLots: 100,
      receivedAt: '2026-11-09T01:55:48Z',
    };

    it('反例拦截: 订单跨日提交 (11-10 提交订单遇 11-09 bar) 严禁时光倒流成交', () => {
      const nextDayOrder = {
        direction: 'BUY',
        orderType: 'LIMIT',
        targetPrice: 8.4,
        capitalAllocated: 30000,
        submittedAt: '2026-11-10 09:00:00',
      };
      const res = simulateShadowExecution(nextDayOrder, validBar);
      expect(res.status).not.toBe('FILLED');
      expect(res.status).toBe('REJECTED_ORDER_SUBMITTED_AFTER_BAR');
    });

    it('时间契约: 09:30 提交的订单，成交时间 executedAt 不得早于行情 bar 形成时间', () => {
      const earlyOrder = {
        direction: 'BUY',
        orderType: 'LIMIT',
        targetPrice: 8.4,
        capitalAllocated: 30000,
        submittedAt: '2026-11-09 09:30:00',
      };
      const res = simulateShadowExecution(earlyOrder, validBar);
      expect(res.status).toBe('FILLED');
      expect(res.executedAt >= '2026-11-09 09:35:00').toBe(true);
    });

    it('流动性防御: 缺量、零成交量或流动性未知时禁止保证成交', () => {
      const noVolumeBar = { ...validBar };
      delete noVolumeBar.volumeLots;
      const order = {
        direction: 'BUY',
        orderType: 'LIMIT',
        targetPrice: 8.4,
        capitalAllocated: 30000,
        submittedAt: '2026-11-09 09:35:00',
      };
      const res = simulateShadowExecution(order, noVolumeBar);
      expect(res.status).toBe('UNFILLED_NO_LIQUIDITY');
    });

    it('法定休市日防御: getNextTradingDay 遇到国庆节前夕 (2026-09-30) 绝不解锁 10-01', () => {
      const nextDay = getNextTradingDay('2026-09-30');
      expect(nextDay).not.toBe('2026-10-01');
      expect(nextDay).toBe('2026-10-08');
    });

    it('限价约束与资金守恒: 买入限价单成交价绝不突破 targetPrice，且总成本不超资金', () => {
      const order = {
        direction: 'BUY',
        orderType: 'LIMIT',
        targetPrice: 8.40,
        capitalAllocated: 30000,
        submittedAt: '2026-11-09 09:35:00',
        slippageRate: 0.005, // 即使指定上浮滑点
      };
      const res = simulateShadowExecution(order, validBar);
      expect(res.status).toBe('FILLED');
      expect(res.executedPrice).toBeLessThanOrEqual(8.40);
      expect(res.totalCost).toBeLessThanOrEqual(30000);
      expect(res.cashRemaining).toBeGreaterThanOrEqual(0);
    });

    it('边界场景: 订单过期撤销、部分成交与日历缺口安全阻断', () => {
      // 订单过期 (基于 expiresAt 晚于 bar 形成时刻)
      const expiredOrder = {
        direction: 'BUY',
        orderType: 'LIMIT',
        targetPrice: 8.40,
        capitalAllocated: 30000,
        submittedAt: '2026-11-09 09:30:00',
        expiresAt: '2026-11-09 09:34:00',
      };
      expect(simulateShadowExecution(expiredOrder, validBar).status).toBe('CANCELLED_EXPIRED');

      // G02 核心反证 1: 延迟收到行情 (receivedAt 09:55:48) 晚于订单过期 (expiresAt 09:36)，准确撤销
      const lateBar = { ...validBar, volumeLots: 1, receivedAt: '2026-11-09 09:55:48' };
      const orderExpire36 = {
        direction: 'BUY',
        orderType: 'LIMIT',
        targetPrice: 8.40,
        capitalAllocated: 30000,
        submittedAt: '2026-11-09 09:35:00',
        expiresAt: '2026-11-09 09:36:00',
      };
      expect(simulateShadowExecution(orderExpire36, lateBar).status).toBe('CANCELLED_EXPIRED');

      // H02 核心反证 2: 伪造早可用时点 (availableAt 09:00:00) 早于 bar 结束或接收必须安全拒绝
      const forgedAvailBar = { ...validBar, availableAt: '2026-11-09 09:00:00' };
      const forgedRes = simulateShadowExecution({
        direction: 'BUY',
        orderType: 'LIMIT',
        targetPrice: 8.40,
        capitalAllocated: 30000,
        submittedAt: '2026-11-09 09:35:00',
      }, forgedAvailBar);
      expect(forgedRes.status).toBe('REJECTED_UNVERIFIABLE');

      // G02 核心反证 3: 市场容量 1手 (100股) 对 3500股请求在 allowPartialFill 真假两模式分别处理
      const bar1Lot = { ...validBar, volumeLots: 1 };
      const order3500 = {
        direction: 'BUY',
        orderType: 'MARKET_ON_OPEN_WINDOW',
        capitalAllocated: 30000,
        submittedAt: '2026-11-09 09:35:00',
      };
      // 不允许部分成交: 严格拒绝，绝不全部 FILLED
      const resNoPartial = simulateShadowExecution(order3500, bar1Lot, { allowPartialFill: false });
      expect(resNoPartial.status).toBe('UNFILLED_INSUFFICIENT_VOLUME');
      expect(resNoPartial.executedShares).toBe(0);
      expect(resNoPartial.unfilledReason).toContain('insufficient_market_volume');

      // 允许部分成交: 按整数手成交 100股并核算费用
      const partialRes = simulateShadowExecution(order3500, bar1Lot, { allowPartialFill: true });
      expect(partialRes.status).toBe('PARTIALLY_FILLED');
      expect(partialRes.executedShares).toBe(100);
      expect(partialRes.totalCost).toBeLessThanOrEqual(30000);
      expect(partialRes.cashRemaining).toBeGreaterThanOrEqual(0);

      // 契约校验: 缺失 submittedAt 返回 execution_unverifiable
      const noTimeOrder = { ...order3500, submittedAt: null };
      expect(simulateShadowExecution(noTimeOrder, validBar).status).toBe('REJECTED_UNVERIFIABLE');

      // 日历缺口阻断与覆盖外防御 (修复 I20)
      const noCalRes = simulateShadowExecution(order3500, validBar, { tradingCalendar: [] });
      expect(noCalRes.status).toBe('REJECTED_CALENDAR_UNCOVERED');
      expect(getNextTradingDay('2025-12-31')).toBeNull();

      // 回放未冻结延迟模型安全拒绝 (修复 I02)
      const replayNoModel = simulateShadowExecution(order3500, { ...validBar, receivedAt: undefined }, { mode: 'REPLAY' });
      expect(replayNoModel.status).not.toContain('FILLED');

      // I02: 5M bar 09:35 形成于 09:40，09:37 过期订单绝不提前成交
      const out5M = simulateShadowExecution({ ...order3500, expiresAt: '2026-11-09 09:37:00' }, { ...validBar, time: '2026-11-09 09:35', volumeLots: 100 }, { mode: 'REPLAY', replayModel: { modelId: 'm5', delayMs: 0, interval: '5M' } });
      expect(out5M.status).toBe('CANCELLED_EXPIRED');

      // I02: 别名冲突/未知单位/非法语义安全拒绝
      expect(simulateShadowExecution(order3500, validBar, { mode: 'REPLAY', replayModel: { modelId: 'm1', delayMs: 0, interval: '1m', barDurationMs: 300000 } }).status).toBe('REJECTED_UNVERIFIABLE');
      expect(simulateShadowExecution(order3500, validBar, { mode: 'REPLAY', replayModel: { modelId: 'm2', delayMs: 0, interval: 'nonsense', barDurationMs: 60000 } }).status).toBe('REJECTED_UNVERIFIABLE');
      expect(simulateShadowExecution(order3500, validBar, { mode: 'REPLAY', replayModel: { modelId: 'm3', delayMs: 0, interval: '1m', labelSemantics: 'nonsense' } }).status).toBe('REJECTED_UNVERIFIABLE');
      expect(simulateShadowExecution(order3500, validBar, { mode: 'REPLAY', replayModel: { modelId: 'm4', delayMs: 0, intervalDefinition: {} } }).status).toBe('REJECTED_UNVERIFIABLE');

      // I20: 仅 11-09 与 11-11 缺少 11-10 周二工作日覆盖凭据返回 null (空 meta 无法绕过)
      expect(getNextTradingDay('2026-11-09', [{ date: '2026-11-09' }, { date: '2026-11-11' }])).toBeNull();
      expect(getNextTradingDay('2026-11-09', { meta: {}, rows: [{ date: '2026-11-09' }, { date: '2026-11-11' }] })).toBeNull();
    });
  });

  describe('F03 / R03 / R08: 公告事件 20:00 截断与修订版本链管理', () => {
    it('截断过滤: 原版 19:05 首见纳入，晚间 21:00 修订版在 20:00 截断前排除', () => {
      let evList = updateEventRevisions([], [{ id: 'EV1', title: '原版', publishedAt: '2026-11-09 19:00' }], '2026-11-09T11:05:00Z');
      evList = updateEventRevisions(evList, [{ id: 'EV1', title: '晚间修订', publishedAt: '2026-11-09 19:00' }], '2026-11-09T13:00:00Z');

      const filtered = filterEventsFor2000Decision(evList, '2026-11-09');
      expect(filtered).toHaveLength(1);
      expect(filtered[0].version).toBe(1);
      expect(filtered[0].title).toBe('原版');
    });

    it('秒级与时区边界: 11:59:59Z 纳入，12:00:01Z 排除', () => {
      const evEarly = [{ eventId: 'E1', version: 1, publishedAt: '2026-11-09 19:00', versionFirstSeenAt: '2026-11-09T11:59:59Z' }];
      const evLate = [{ eventId: 'E2', version: 1, publishedAt: '2026-11-09 19:00', versionFirstSeenAt: '2026-11-09T12:00:01Z' }];

      expect(filterEventsFor2000Decision(evEarly, '2026-11-09')).toHaveLength(1);
      expect(filterEventsFor2000Decision(evLate, '2026-11-09')).toHaveLength(0);

      // 等价时区偏移 (+08:00 与 Z 绝对时间完全一致)
      const evBeijing = [{ eventId: 'E3', version: 1, publishedAt: '2026-11-09 19:59', versionFirstSeenAt: '2026-11-09T19:59:59+08:00' }];
      expect(filterEventsFor2000Decision(evBeijing, '2026-11-09')).toHaveLength(1);

      // 跨日与损坏时间戳排除
      const evCrossDay = [{ eventId: 'E4', version: 1, publishedAt: '2026-11-08 19:00', versionFirstSeenAt: '2026-11-08T11:00:00Z' }];
      expect(filterEventsFor2000Decision(evCrossDay, '2026-11-09')).toHaveLength(0);

      const evBadTime = [{ eventId: 'E5', version: 1, publishedAt: '2026-11-09 19:00', versionFirstSeenAt: 'invalid_iso_time' }];
      expect(filterEventsFor2000Decision(evBadTime, '2026-11-09')).toHaveLength(0);

      // I03: 坏首见公历 2026-02-30 严格排除
      expect(filterEventsFor2000Decision([{ id: 'bad-cal', publishedAt: '2026-03-02 19:00', firstSeenAt: '2026-02-30T11:00:00Z' }], '2026-03-02')).toHaveLength(0);
    });

    it('版本链管理: 重复抓取幂等首见不变，修订更正追加版本并记录 revisedAt，正文 unknown', () => {
      let list = updateEventRevisions([], [{ id: 'EV_X', title: '初始版', publishedAt: '2026-11-09 10:00' }], '2026-11-09T02:00:00Z');
      const firstSeen = list[0].firstSeenAt;

      // 重复抓取相同内容
      list = updateEventRevisions(list, [{ id: 'EV_X', title: '初始版', publishedAt: '2026-11-09 10:00' }], '2026-11-09T03:00:00Z');
      expect(list).toHaveLength(1);
      expect(list[0].firstSeenAt).toBe(firstSeen);

      // 修订更正不同内容
      list = updateEventRevisions(list, [{ id: 'EV_X', title: '修改版', publishedAt: '2026-11-09 10:00' }], '2026-11-09T04:00:00Z');
      expect(list).toHaveLength(2);
      expect(list[1].version).toBe(2);
      expect(list[1].firstSeenAt).toBe(firstSeen);
      expect(list[1].revisedAt).toBe('2026-11-09T04:00:00Z');
      expect(list[1].bodyStatus).toBe('unknown');
    });
  });

  describe('F04 / R04: 板块真实指标未实现安全阻断', () => {
    it('禁止伪造 ready: 即使传入 42 只虚假序列，本批未实现真实指标一律返回 blocked', () => {
      const series = Array.from({ length: 21 }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, '0')}`, tradestatus: '1' }));
      const map = Object.fromEntries(Array.from({ length: 42 }, (_, i) => [String(i), series]));
      const res = computeRealSectorMetrics(map, '2026-10-21', {});
      expect(res.status).toBe('blocked');
      expect(res.sectorExcessReturn).toBeNull();
      expect(res.sectorTurnoverRatio).toBeNull();
    });

    it('不全覆盖阻断: 成分股少于 42 只、超额 43 只或空对象均返回 blocked', () => {
      const emptyRes = computeRealSectorMetrics({}, '2026-10-21', {});
      expect(emptyRes.status).toBe('blocked');
      expect(emptyRes.reason).toContain('sector_daily_series_missing');

      const map41 = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [String(i), []]));
      const res41 = computeRealSectorMetrics(map41, '2026-10-21', {});
      expect(res41.status).toBe('blocked');
      expect(res41.reason).toContain('incomplete_constituents_coverage');
      expect(res41.reason).toContain('41/42');

      const map1 = { '601398': [] };
      const res1 = computeRealSectorMetrics(map1, '2026-10-21', {});
      expect(res1.status).toBe('blocked');
      expect(res1.reason).toContain('incomplete_constituents_coverage');
      expect(res1.reason).toContain('1/42');

      const map43 = Object.fromEntries(Array.from({ length: 43 }, (_, i) => [String(i), []]));
      const res43 = computeRealSectorMetrics(map43, '2026-10-21', {});
      expect(res43.status).toBe('blocked');
      expect(res43.reason).toContain('incomplete_constituents_coverage');
      expect(res43.reason).toContain('43/42');
    });
  });

  describe('F05 / R05: 公司行为白名单校验与 TR 总回报模型', () => {
    const bars = [
      { date: '2026-11-02', close: 10, tradestatus: '1' },
      { date: '2026-11-03', close: 10, tradestatus: '1' },
      { date: '2026-11-04', close: 10, tradestatus: '1' },
      { date: '2026-11-05', close: 5, tradestatus: '1' },
    ];

    it('白名单防御: partial / missing / unknown / 空对象一律返回 null，不误作无事件', () => {
      expect(compute3dTotalReturn(bars, '2026-11-05', { status: 'partial', events: [] }).value).toBeNull();
      expect(compute3dTotalReturn(bars, '2026-11-05', { status: 'unknown' }).value).toBeNull();
      expect(compute3dTotalReturn(bars, '2026-11-05', {}).value).toBeNull();

      // I05: unknown 源及缺完整性证据空记录不能 covered
      const unknownSrc = { meta: { years: ['2024'], status: 'unknown' }, records: { 'sh.601398': [] } };
      expect(buildCorporateActionsCoverage('sh.601398', '2024-07-16', unknownSrc).status).not.toBe('covered');
      // I05: 缺真实核心 schema 字段或全空记录拒绝，直接伪造 covered 凭证拦截
      const dummySchema = { meta: { years: ['2024'], fields: Array(15).fill('x'), fetchedAt: '2026-11-09T01:00:00Z', status: 'complete' }, records: { 'sh.601398': [Array(15).fill(null)] } };
      expect(buildCorporateActionsCoverage('sh.601398', '2024-07-16', dummySchema).status).toBe('blocked');
      expect(compute3dTotalReturn(bars, '2024-07-16', { status: 'covered', sourceMeta: { fetchedAt: '2026-11-09T01:00:00Z' }, events: [] }).value).toBeNull();
    });

    it('真实源覆盖阻断与 2024 真实除权对拍 (修复 G05)', () => {
      const dividendJsonPath = path.resolve(process.cwd(), 'backtest/output_data1/dividend_sample.json');
      const dividendData = JSON.parse(fs.readFileSync(dividendJsonPath, 'utf8'));

      // 1. 2026 缺少真实覆盖证明严格阻断 (不伪造 ready)
      const cov2026 = buildCorporateActionsCoverage('sh.601398', '2026-11-06', dividendData);
      expect(cov2026.status).toBe('blocked');
      const tr2026Blocked = compute3dTotalReturn(bars, '2026-11-05', cov2026);
      expect(tr2026Blocked.value).toBeNull();

      // 2. 真实 2024 除权样本: 未来抓取源缺少历史当时 PIT 凭据安全阻断
      const dailyPath = path.resolve(process.cwd(), 'backtest/output_data1/daily_bars_sample.json');
      const dailyData = JSON.parse(fs.readFileSync(dailyPath, 'utf8'));
      const rawExRows = dailyData.historicalExDividendSample.rawRows;
      const exBars = rawExRows.map(r => ({
        date: r[0], code: r[1], open: parseFloat(r[2]), high: parseFloat(r[3]), low: parseFloat(r[4]), close: parseFloat(r[5]), volume: parseFloat(r[7]), amount: parseFloat(r[8]), tradestatus: r[11],
      }));

      const cov2024Ex = buildCorporateActionsCoverage('sh.601398', '2024-07-16', dividendData);
      expect(cov2024Ex.status).toBe('blocked');
      expect(compute3dTotalReturn(exBars, '2024-07-16', cov2024Ex).value).toBeNull();

      // 3. 真实除权事后显式算术对拍 (与 PIT 能力解耦): 工行 2024-07-16 派 0.3064 元/股
      const realEvents = adaptBaoStockDividendRecords(dividendData.records?.['sh.601398'] || [], dividendData.meta?.fields);
      const realTrRes = compute3dTotalReturn(exBars, '2024-07-16', realEvents);
      expect(realTrRes.value).not.toBeNull();
      expect(Math.abs(realTrRes.value - ((5.89 + 0.3064) / 5.93 - 1))).toBeLessThan(1e-6);

      // 4. 真实 2024 确认无分红区间 (2024-07-08 至 2024-07-11): 显式对拍价格收益率 (+0.6791%)
      const noDivRes = compute3dTotalReturn(exBars, '2024-07-11', []);
      expect(noDivRes.value).not.toBeNull();
      expect(Math.abs(noDivRes.value - (5.93 / 5.89 - 1))).toBeLessThan(1e-6);
    });

    it('[合成算术用例] 拆分送转正确演化: 10元拆2股现价5元 TR 为 0%', () => {
      const splitActions = {
        status: 'covered',
        isSynthetic: true,
        events: [{
          exDate: '2026-11-05',
          splitRatio: 2.0,
        }],
      };
      const res = compute3dTotalReturn(bars, '2026-11-05', splitActions);
      expect(res.value).not.toBeNull();
      expect(Math.abs(res.value - 0.0)).toBeLessThan(1e-6);
      expect(res.finalShares).toBe(2.0);

      // 确认无事件正常返回价格收益率 (5/10 - 1 = -50%)
      const noEventRes = compute3dTotalReturn(bars, '2026-11-05', { status: 'covered', isSynthetic: true, events: [] });
      expect(noEventRes.value).toBe(-0.5);

      // 非合成路径防直接伪造 {status: 'covered'} 绕过凭证校验 (修复 I05)
      const fakeCoveredRes = compute3dTotalReturn(bars, '2026-11-05', { status: 'covered', events: [] });
      expect(fakeCoveredRes.value).toBeNull();
      expect(fakeCoveredRes.reason).toContain('unverified_coverage_proof');

      // 送转后派现多事件演化: 10元基价，送0.5股后股数1.5，派息0.5元/股获0.75元现金，现价6元持仓9元，总权益9.75元 -> (9.75-10)/10 = -2.5%
      const multiActions = {
        status: 'covered',
        isSynthetic: true,
        events: [
          { exDate: '2026-11-04', splitRatio: 1.5 },
          { exDate: '2026-11-05', cashPerShare: 0.5 },
        ],
      };
      const multiBars = [
        { date: '2026-11-02', close: 10, tradestatus: '1' },
        { date: '2026-11-03', close: 10, tradestatus: '1' },
        { date: '2026-11-04', close: 6.67, tradestatus: '1' },
        { date: '2026-11-05', close: 6, tradestatus: '1' },
      ];
      const multiRes = compute3dTotalReturn(multiBars, '2026-11-05', multiActions);
      expect(multiRes.value).not.toBeNull();
      expect(Math.abs(multiRes.value - ((1.5 * 6 + 1.5 * 0.5) / 10 - 1))).toBeLessThan(1e-6);

      // 未来才知晓的公司行为拦截
      const futureActions = {
        status: 'covered',
        events: [{ exDate: '2026-11-05', cashPerShare: 1.0, knownAt: '2026-11-06T00:00:00Z' }],
      };
      expect(compute3dTotalReturn(bars, '2026-11-05', futureActions).value).toBeNull();
    });
  });

  describe('F06 / R06: 板块快照不可变性与 PIT 可知性查询', () => {
    it('防倒填与真实响应后捕获 knownAt (修复 G06)', async () => {
      // 延迟响应反例：模拟 fetch 耗时 50ms，knownAt 不得早于响应完成时刻
      const delayedFetch = async () => {
        await new Promise(r => setTimeout(r, 50));
        return {
          ok: true,
          json: async () => ({
            data: { total: 1, diff: [{ f12: '601398', f14: '工商银行', f2: 8.4, f3: 1, f6: 100, f20: 1000 }] },
          }),
        };
      };
      const res = await fetchEastmoneySectorMembers('BK1283', '20261109', delayedFetch, tmpSandboxDir);
      expect(res.meta.requestStartedAt).toBeDefined();
      expect(Date.parse(res.meta.knownAt)).toBeGreaterThanOrEqual(Date.parse(res.meta.requestStartedAt));

      // 防倒填: 请求旧日期派生归属日仍为当日
      const resBackdate = await fetchEastmoneySectorMembers('BK1283', '20261106', delayedFetch, tmpSandboxDir);
      expect(resBackdate.meta.snapshotDate).not.toBe('20261106');
      expect(resBackdate.meta.backdatedRejected).toBe(true);

      // 同版本重复采集幂等保留
      const resDup = await fetchEastmoneySectorMembers('BK1283', '20261109', delayedFetch, tmpSandboxDir);
      expect(resDup.meta.idempotentPreserved).toBe(true);

      // 异版本追加新快照 (_v2) 且原快照不被覆盖 (wx 独占)
      const fakeFetchV2 = async () => ({
        ok: true,
        json: async () => ({
          data: { total: 2, diff: [{ f12: '601398', f14: '工商银行', f2: 8.4, f3: 1, f6: 100, f20: 1000 }, { f12: '000001', f14: '平安银行', f2: 11.8, f3: 1, f6: 100, f20: 1000 }] },
        }),
      });
      const resV2 = await fetchEastmoneySectorMembers('BK1283', '20261109', fakeFetchV2, tmpSandboxDir);
      expect(resV2.meta.isRevision).toBe(true);
      expect(resV2.meta.version).toBe(2);
      expect(fs.existsSync(res.savedPath)).toBe(true); // 原快照完好无损
    });

    it('PIT 查询: 缺少 knownAt 必须返回 unknown，首见之前查询严格返回 unknown (修复 G06)', () => {
      // 1. 在首见之前查询返回 unknown
      const res = querySectorMembersAtDate('BK1283', '20261109', '2026-11-06T00:00:00Z', tmpSandboxDir);
      expect(res.status).toBe('unknown');

      // 2. 缺少 knownAt 的快照在查询时严格返回 unknown，禁止伪可用
      const noKnownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-test-noknown-'));
      try {
        fs.writeFileSync(path.join(noKnownDir, 'BK1283_20261109.json'), JSON.stringify({
          meta: { boardCode: 'BK1283', snapshotDate: '20261109' }, // 无 knownAt
          members: [['601398']],
        }));
        const qRes = querySectorMembersAtDate('BK1283', '20261109', '2020-01-01T00:00:00Z', noKnownDir);
        expect(qRes.status).toBe('unknown');

        // 即使用当前时点查询无 knownAt 快照仍返回 unknown
        const qResNow = querySectorMembersAtDate('BK1283', '20261109', null, noKnownDir);
        expect(qResNow.status).toBe('unknown');
      } finally {
        fs.rmSync(noKnownDir, { recursive: true, force: true });
      }

      // 3. I06: 仅含 meta 缺少 members 或完整性字段的快照必须返回 unknown
      const brokenMetaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-test-brokenmeta-'));
      try {
        fs.writeFileSync(path.join(brokenMetaDir, 'BKTEST_20261109.json'), JSON.stringify({
          meta: { boardCode: 'BKTEST', snapshotDate: '20261109', knownAt: '2026-11-09T01:00:00Z' }
        }));
        expect(querySectorMembersAtDate('BKTEST', '20261109', '2026-11-09T02:00:00Z', brokenMetaDir).status).toBe('unknown');
      } finally {
        fs.rmSync(brokenMetaDir, { recursive: true, force: true });
      }
    });
  });

  describe('F07 / R07: 资金守恒与无负现金回归', () => {
    it('1002 元拒单与 1005.06 元一手边界成功', () => {
      const rejectRes = calculateBuyOrder(1002, 10.0, 0);
      expect(rejectRes.success).toBe(false);
      expect(rejectRes.cashRemaining).toBe(1002);

      const succeedRes = calculateBuyOrder(1005.06, 10.0, 0);
      expect(succeedRes.success).toBe(true);
      expect(succeedRes.shares).toBe(100);
      expect(succeedRes.cashRemaining).toBe(0);
      expect(succeedRes.totalCost).toBe(1005.06);
    });

    it('非法入参防御: 负资金、零资金、非法价格安全拒绝 (修复 I07/I90 防死循环与契约一致)', () => {
      expect(calculateBuyOrder(-100, 10).success).toBe(false);
      expect(calculateBuyOrder(0, 10).success).toBe(false);
      expect(calculateBuyOrder(10000, -5).success).toBe(false);
      expect(calculateBuyOrder(10000, NaN).success).toBe(false);

      // 非法滑点防死循环与极小价格安全快速拒绝
      expect(calculateBuyOrder(10000, 10, -1).success).toBe(false);
      expect(calculateBuyOrder(10000, 10, NaN).success).toBe(false);
      expect(calculateBuyOrder(10000, 10, Infinity).success).toBe(false);
      expect(calculateBuyOrder(10000, 0.000001, 0).success).toBe(false);

      // 费用规则契约一致性保留
      expect(TRADING_FEE_RULES.defaultSlippageRate).toBe(0.001);
      expect(TRADING_FEE_RULES.commissionMinFee).toBe(5.0);
    });
  });

  describe('F09 / R09: 20日成交额中位数排序无关性与冲突防御', () => {
    it('顺序无关性: 正序、逆序与乱序输入计算结果完全一致 (34.63 亿元)', () => {
      const samplePath = path.resolve(process.cwd(), 'backtest/output_data1/daily_bars_sample.json');
      const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
      const bars = sample.series['sh.601398'].rawRows.map(r => Object.fromEntries(sample.meta.fields.map((f, i) => [f, r[i]])));

      const ascRes = compute20dMedianTurnover(bars, '2026-11-06');
      const descRes = compute20dMedianTurnover([...bars].reverse(), '2026-11-06');
      const shuffleRes = compute20dMedianTurnover([...bars].sort(() => Math.random() - 0.5), '2026-11-06');

      expect(ascRes.value).not.toBeNull();
      expect(ascRes.value).toBe(descRes.value);
      expect(ascRes.value).toBe(shuffleRes.value);
      expect(Math.abs(ascRes.value - 3462946367.835)).toBeLessThan(1e-3);
    });

    it('去重与冲突: 相同日期完全重复幂等去重，相同日期不同量额显式拒绝', () => {
      const samplePath = path.resolve(process.cwd(), 'backtest/output_data1/daily_bars_sample.json');
      const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
      const bars = sample.series['sh.601398'].rawRows.map(r => Object.fromEntries(sample.meta.fields.map((f, i) => [f, r[i]])));

      // 幂等重复项与冲突项
      expect(compute20dMedianTurnover([...bars, bars[5]], '2026-11-06').value).toBe(3462946367.835);
      const conflictRes = compute20dMedianTurnover([...bars, { ...bars[5], amount: '9999999999' }], '2026-11-06');
      expect(conflictRes.value).toBeNull();
      expect(conflictRes.reason).toBe('conflicting_duplicate_date_records');

      // I09: 畸形日期 (如 2026-11-10.01) 安全拦截，不以非法日期凑足样本
      const malformed = Array.from({ length: 20 }, (_, i) => ({ date: '2026-11-' + String(10 + i / 100), amount: 100, tradestatus: '1' }));
      expect(compute20dMedianTurnover(malformed, '2026-11-30').value).toBeNull();
    });
  });
});
