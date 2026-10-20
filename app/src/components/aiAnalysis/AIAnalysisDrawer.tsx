/**
 * 轻量量化 + AI 分析闭环 v2.2 - 核心抽屉组件 (AIAnalysisDrawer)
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 统一调度 8 个 Tab，严格三态渲染，固定诊断快照防高频重算重存
 */

import React, { useEffect, useState, useCallback, useRef } from 'react';
import { Drawer, Tabs, Tag, Button, Space } from 'antd';
import { ExperimentOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  buildAnalysisSnapshot, determineQuantStage, determineQuantResonance, resolveBenchmarkForTarget,
  computeAlignedReturnsAndRS, computeAlignedSectorRS, getShanghaiMarketSession, toShanghaiDate,
  checkDailyKCompletion, evaluateVolumeRatios, computeSectorCloseVolumeRatio, resolveSessionVolumeRatio,
  evaluateStockRoleScores, computeTurnoverContribution, computeMarketCapPercentileFromMembers,
  computeContinuity10dFromBars, computeTrendStabilityFromBars, computeSectorSyncDetailsFromBars,
  isEtfCode, dailyBarFingerprint, type AIAnalysisRequest, type AnalysisSnapshot, type DailyBar, type QuantMetrics,
} from '../../core/quant';
import type { IntradayItem } from '../../core/types';
import { saveSnapshotApi } from '../../api/quant';
import { fetchBoardOverview, fetchSectorDailyKLine, fetchKLine } from '../../api/market';
import { fetchFullSectorConstituents } from '../../api/marketPanels';
import { useSnapshotPersistence } from '../../hooks/useSnapshotPersistence';
import { withRequestDeadline } from '../../api/requestDeadline';

import { AnalysisSkeleton } from './AnalysisSkeleton'; import { AnalysisErrorState } from './AnalysisErrorState';
import { SummaryTab } from './SummaryTab'; import { MetricsTab } from './MetricsTab';
import { SectorTab } from './SectorTab'; import { HistoryTab } from './HistoryTab';
import { IndustryChainTab } from './IndustryChainTab'; import { NewsTab } from './NewsTab';
import { QuestionsTab } from './QuestionsTab'; import { RawDataTab } from './RawDataTab';

export interface AIAnalysisDrawerProps {
  open: boolean;
  onClose: () => void;
  request: AIAnalysisRequest | null;
  targetName?: string;
  currentPrice?: number;
  dailyBars?: DailyBar[];
  dailyState?: 'loading' | 'ok' | 'fail' | 'empty';
  sectorState?: 'loading' | 'ok' | 'fail';
  intradayBars?: IntradayItem[] | null;
  serverCloseScanDate?: string | null;
  preloadedSnapshot?: AnalysisSnapshot | null;
  refreshKey?: number;
  onRefreshDiagnostic?: () => void | boolean | Promise<void | boolean>;
  industryName?: string | null;
  sectorResolveStatus?: 'success' | 'source_failed' | 'no_sector' | 'loading';
  sectorResolveError?: string | null;
  onRetrySectorResolve?: () => void;
}

export const AIAnalysisDrawer: React.FC<AIAnalysisDrawerProps> = ({
  open, onClose, request, targetName, currentPrice,
  dailyBars = [], dailyState = 'ok', sectorState = 'ok',
  intradayBars = null, serverCloseScanDate = null,
  preloadedSnapshot = null, refreshKey = 0, onRefreshDiagnostic,
  industryName = null, sectorResolveStatus = 'loading',
  sectorResolveError = null, onRetrySectorResolve,
}) => {
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<AnalysisSnapshot | null>(null);
  const [activeTab, setActiveTab] = useState<string>('summary');

  // 用于防抖与阻断行情轮询高频重建
  const currentTargetKeyRef = useRef<string | null>(null);
  const lastPreloadedSnapshotRef = useRef<AnalysisSnapshot | null>(null);
  const reqIdRef = useRef<number>(0);
  const dailyBarsRef = useRef<DailyBar[]>(dailyBars);
  dailyBarsRef.current = dailyBars;
  const intradayBarsRef = useRef(intradayBars);
  intradayBarsRef.current = intradayBars;
  const currentPriceRef = useRef<number | undefined>(currentPrice);
  currentPriceRef.current = currentPrice;
  const persistCloseSnapshot = useSnapshotPersistence(request?.targetId);

  const generateOrLoadSnapshot = useCallback(async () => {
    if (!open || preloadedSnapshot) return;
    if (!request) return;

    const thisReqId = ++reqIdRef.current;
    setLoading(true);
    setError(null);

    try {
      const bars = dailyBarsRef.current;
      const n = bars.length;
      if (n === 0) {
        if (dailyState === 'loading') {
          setLoading(true);
          return;
        }
        throw new Error('未获取到有效历史日K线数据，无法构建量化诊断');
      }

      const latestBar = bars[n - 1];

      // 1. 独立上海市场时段与目标交易日判定（排除周末与节假日，杜绝日K自循环）
      const sessionInfo = getShanghaiMarketSession();
      const session = sessionInfo.session;
      const targetTradeDate = sessionInfo.tradeDate;

      const latestBarDate = (latestBar.tradeDate || (latestBar as any)?.date || '').slice(0, 10);

      // 核验收盘日K是否真实完结落盘（杜绝仅凭 latestBarDate === tradeDate 的自循环判定）
      const completionResult = checkDailyKCompletion({
        session,
        isTradingDay: sessionInfo.isTradingDay,
        targetTradeDate,
        latestBarDate,
        latestBarVolume: latestBar.volume,
        serverCloseScanDate,
        minuteOfDay: sessionInfo.minuteOfDay,
      });
      const isFullDayArrived = completionResult.isDailyKComplete;

      // 触发价格判定：收盘态且确认完结时使用收盘价，否则严格使用当前实时价且类型标为 realtime
      let triggerPrice: number | undefined;
      let triggerPriceType: 'realtime' | 'close';
      if (session === 'close' && isFullDayArrived && typeof latestBar.close === 'number' && latestBar.close > 0) {
        triggerPrice = latestBar.close;
        triggerPriceType = 'close';
      } else {
        triggerPrice = currentPriceRef.current;
        triggerPriceType = 'realtime';
      }
      if (typeof triggerPrice !== 'number' || !Number.isFinite(triggerPrice) || triggerPrice <= 0) {
        throw new Error('行情价格数据尚未就绪，请等待实时数据加载完成后重试');
      }

      // 盘中有效分时点过滤：
      // 1. 若分时点带 date，必须匹配当前交易日 targetTradeDate，严禁跨日旧数据混入盘中；
      // 2. 时间不晚于上海当前实际时分，严禁 09:15-09:29 早盘将未来的 09:30 点当作实际数据
      const shNow = toShanghaiDate(new Date());
      const shCurHHmm = `${String(shNow.getHours()).padStart(2, '0')}:${String(shNow.getMinutes()).padStart(2, '0')}`;
      const validIntradayBars = (intradayBarsRef.current || []).filter((bar) => {
        if (bar.date && bar.date !== targetTradeDate) return false;
        if (bar.time > shCurHHmm) return false;
        return true;
      });

      // 行情实际截止时间（未确认收盘完结时严禁伪造 15:00:00，严禁使用本机时钟虚构当前时刻）
      let dataAsOf: string;
      if (session === 'close' && isFullDayArrived) {
        dataAsOf = `${completionResult.cutoffDate || targetTradeDate} 15:00:00`;
      } else if (session === 'intraday' && validIntradayBars.length > 0) {
        const lastMin = validIntradayBars[validIntradayBars.length - 1];
        const minTime = lastMin.time.length === 5 ? `${lastMin.time}:00` : lastMin.time;
        dataAsOf = `${targetTradeDate} ${minTime}`;
      } else if (session === 'intraday' || session === 'preopen') {
        // 盘中或盘前，尚未开盘或有效分钟数据尚未产出（如 09:15~09:29 或行情仅返回昨日分钟线）
        dataAsOf = `${targetTradeDate} (分钟数据待更新)`;
      } else {
        // 优先使用实际有效日K日期；无分钟数据时只显示该日期并明确标明时间未知，杜绝本机时钟虚构当前时刻
        const effectiveKDate = completionResult.cutoffDate || latestBarDate;
        dataAsOf = `${effectiveKDate} (时间未知)`;
      }

      // 2. 确定该标的适用的真实基准（创业板指/科创50/北证50/沪深300）
      const secCode = request.parentContext?.sectorCode;
      const benchInfo = resolveBenchmarkForTarget(request.targetId, request.targetType, secCode);

      // 拉取真实基准日线（同交易日严格对齐）
      const benchBars = await withRequestDeadline((signal) =>
        fetchKLine(benchInfo.benchmarkCode, 'day', Math.max(35, n + 10), signal), '基准日K请求超时').catch(() => []);

      // 未确认收盘日K完结时，将未完结的末根当日K从收盘指标的输入中排除，按截至前一日完结线计算
      const barsForMetrics = (session === 'close' && !isFullDayArrived && latestBarDate === targetTradeDate && bars.length > 1)
        ? bars.slice(0, -1)
        : bars;

      const metricCount = barsForMetrics.length;
      const metricLatestBar = metricCount > 0 ? barsForMetrics[metricCount - 1] : null;
      const metricLatestBarDate = metricLatestBar
        ? (metricLatestBar.tradeDate || (metricLatestBar as any)?.date || '').slice(0, 10)
        : '';

      const aligned = computeAlignedReturnsAndRS(barsForMetrics, benchBars, benchInfo, [1, 3, 5, 10, 20]);

      const { 1: ret1d, 3: ret3d, 5: ret5d, 10: ret10d, 20: ret20d } = aligned.stockReturns;
      const { 1: rs1d, 3: rs3d, 5: rs5d, 10: rs10d, 20: rs20d } = aligned.rs;

      // 3. 严格按交易时段隔离量比（盘中 volumeRatio5dClose 为 null，收盘 volumeRatioIntraday 为 null）
      let currentIntradayVolume: number | null = null;
      if (session === 'intraday' && validIntradayBars.length > 0) {
        // 仅对当前交易日且已发生的有效分时数据逐分钟累加得到盘中真实累计成交量（手）
        currentIntradayVolume = validIntradayBars.reduce((sum, item) => sum + (item.volume || 0), 0);
      }

      const vrEval = evaluateVolumeRatios({
        session, timeStr: sessionInfo.timeStr, dailyBars: bars,
        currentIntradayVolume, currentTradeDate: targetTradeDate, isFullDayArrived,
      });

      // 4. 板块真实日K超额与全量成分股身位打分数据源接入
      let realUpRatio: number | null = null, realSectorReturn5d: number | null = null, realSectorRs5d: number | null = null;
      let realSectorVolumeRatio: number | null = null, realHasLeader = false, roleScoreMissingFields: string[] = [];
      let turnoverContributionPct: number | null = null, marketCapPercentile: number | null = null;
      let leaderScore: number | null = null, centerScore: number | null = null;
      let suggestedRole: 'leader' | 'center' | 'follower' | 'independent' | 'unknown' = 'unknown';
      let sectorSyncAlignedDays: number | null = null, sectorSyncVal: number | null = null;
      let sectorConstituentsStatus: 'success' | 'source_failed' | 'incomplete' | 'empty' | 'loading' | null = null;

      const isTargetEtf = isEtfCode(request.targetId);

      if (isTargetEtf) {
        roleScoreMissingFields = ['ETF指数基金标的不适用个股身位评分'];
        suggestedRole = 'unknown';
      } else if (secCode) {
        try {
          // 4.1 全量板块总览接口（覆盖全板块真实上涨/下跌家数，无分页偏斜）
          const boardOverview = await withRequestDeadline((signal) => fetchBoardOverview(secCode, signal),
            '板块总览请求超时').catch(() => null);
          if (boardOverview) {
            const totalMembers = boardOverview.upCount + boardOverview.downCount;
            realUpRatio = totalMembers > 0 ? Math.round((boardOverview.upCount / totalMembers) * 100) : null;
          }

          // 4.2 所属板块真实 5 日日K（以个股 T0 与 T-5 为准严格同交易日窗口对齐）
          const sectorBars = await withRequestDeadline((signal) => fetchSectorDailyKLine(secCode, 15, signal),
            '板块日K请求超时').catch(() => []);
          const stockT0Date = metricLatestBarDate;
          const stockT5Date = metricCount >= 6 ? ((barsForMetrics[metricCount - 6]?.tradeDate || (barsForMetrics[metricCount - 6] as any)?.date || '').slice(0, 10)) : '';

          const alignedSector = computeAlignedSectorRS(sectorBars, benchBars, 5, {
            stockT0Date,
            stockTkDate: stockT5Date,
          });
          realSectorReturn5d = alignedSector.sectorReturn;
          realSectorRs5d = alignedSector.sectorRs;
          realSectorVolumeRatio = computeSectorCloseVolumeRatio({
            session,
            sectorBars,
            targetTradeDate,
            isFullDayArrived,
          });

          // 4.3 全量板块成分股（依据 total 自动分页拉取，校验完整性）
          sectorConstituentsStatus = 'success';
          const fullSec = await withRequestDeadline((signal) => fetchFullSectorConstituents(secCode, signal),
            '板块成分请求超时').catch(() => null);
          if (!fullSec || fullSec.completenessStatus === 'error') {
            sectorConstituentsStatus = 'source_failed';
            roleScoreMissingFields = ['板块成分数据接口异常'];
          } else if (fullSec.completenessStatus === 'empty') {
            sectorConstituentsStatus = 'empty';
            roleScoreMissingFields = ['所属板块无成分股数据'];
          } else if (!fullSec.isComplete) {
            sectorConstituentsStatus = 'incomplete';
            roleScoreMissingFields = [fullSec.incompleteReason || '板块成分股数据不完整'];
          } else if (fullSec.members.length > 0) {
            const stockClean = request.targetId.replace(/^(sh|sz|bj)/i, '');
            const member = fullSec.members.find((m) => m.code === stockClean);
            const stockAmt = member?.amount ?? 0;
            turnoverContributionPct = computeTurnoverContribution(stockAmt, fullSec.totalSectorAmount);
            const caps = fullSec.members.map((m) => m.marketCap);
            marketCapPercentile = member ? computeMarketCapPercentileFromMembers(member.marketCap, caps) : null;
            const continuity10d = computeContinuity10dFromBars(barsForMetrics);
            const trendStability = computeTrendStabilityFromBars(barsForMetrics);

            const syncDetails = computeSectorSyncDetailsFromBars(barsForMetrics, sectorBars, 5);
            sectorSyncVal = syncDetails.syncPct;
            sectorSyncAlignedDays = syncDetails.alignedDays;

            const isNewHigh20d = metricCount >= 20 ? barsForMetrics.slice(-20).every((b) => (metricLatestBar?.close ?? 0) >= b.close) : null;
            const isLimitUp = member ? member.changePct >= (stockClean.startsWith('30') || stockClean.startsWith('68') ? 19.5 : 9.5) : false;

            realHasLeader = fullSec.members.some((m) => m.changePct >= 9.5);

            // 调用严谨身位打分评估函数（已解耦龙头与中军分独立性）
            const vsSectorRs5d = (ret5d !== null && realSectorReturn5d !== null) ? +(ret5d - realSectorReturn5d).toFixed(2) : null;
            const evaluated = evaluateStockRoleScores({
              vsSectorRs5d,
              continuity10d,
              turnoverContributionPct,
              rankStability: null, // 东财直连未提供跨日横截面历史排名时序序列，严格标明缺项
              isNewHigh20d,
              isLimitUp,
              marketCapPercentile,
              trendStability,
              sectorSync: sectorSyncVal,
            });

            leaderScore = evaluated.leaderScore;
            centerScore = evaluated.centerScore;
            suggestedRole = evaluated.suggestedRole;
            roleScoreMissingFields = evaluated.missingFields;
          }
        } catch {
          sectorConstituentsStatus = 'source_failed';
          roleScoreMissingFields = ['板块数据接口异常'];
        }
      } else if (sectorResolveStatus === 'loading') {
        sectorConstituentsStatus = 'loading';
        roleScoreMissingFields = ['行业板块与成分数据加载中...'];
      } else {
        const hasKnownIndustry = !!(industryName || request.parentContext?.sectorName);
        const isSourceFailed = sectorResolveStatus === 'source_failed' || (hasKnownIndustry && !secCode && sectorResolveStatus !== 'no_sector');
        sectorConstituentsStatus = isSourceFailed ? 'source_failed' : 'empty';
        if (isSourceFailed) {
          roleScoreMissingFields = [sectorResolveError || '板块数据接口异常，未获取到所属行业板块代码'];
        } else if (sectorResolveStatus === 'no_sector' || !hasKnownIndustry) {
          roleScoreMissingFields = ['当前标的未关联确定行业板块'];
        } else {
          roleScoreMissingFields = ['板块数据接口异常'];
        }
      }

      // 5. 量化共振判定
      const stockVolumeRatio = resolveSessionVolumeRatio(vrEval, session);
      const resonanceRes = determineQuantResonance({
        stockReturn5d: ret5d,
        sectorReturn5d: realSectorReturn5d,
        stockRs5d: rs5d,
        sectorRs5d: realSectorRs5d,
        stockVolumeRatio,
        sectorVolumeRatio: realSectorVolumeRatio,
      });

      // 6. 生命周期阶段判定
      const stageRes = determineQuantStage({
        session,
        volumeRatio: stockVolumeRatio,
        volumeRatioSource: vrEval.volumeRatioSource,
        rs5d,
        rankPercentile: null, // 个股诊断模式无全市场板块强弱分位，严格传 null
        upRatio: realUpRatio,
        hasLeader: realHasLeader,
        return5d: ret5d,
      });

      const metrics: QuantMetrics = {
        return1d: ret1d, return3d: ret3d, return5d: ret5d, return10d: ret10d, return20d: ret20d,
        rs1d, rs3d, rs5d, rs10d, rs20d,
        volumeRatio5dClose: vrEval.volumeRatio5dClose,
        volumeRatioIntraday: vrEval.volumeRatioIntraday,
        volumeRatioSource: vrEval.volumeRatioSource,
        upRatio: realUpRatio,
        rank: null,
        leaderScore,
        centerScore,
        roleType: suggestedRole,
        roleScoreMissingFields,
        turnoverContributionPct,
        marketCapPercentile,
        sectorResolveStatus,
        sectorConstituentsStatus,
        benchmarkCode: benchInfo.benchmarkCode,
        benchmarkName: benchInfo.benchmarkName,
        isBenchmarkAligned: aligned.isBenchmarkAligned,
        resonanceState: resonanceRes.state,
        sectorReturn5d: realSectorReturn5d,
        sectorRs5d: realSectorRs5d,
        sectorSync: sectorSyncVal,
        sectorSyncAlignedDays,
        dataCutoffDate: completionResult.cutoffDate, dailyKCompletionStatus: completionResult.reason,
      };

      // 若日K停留在昨日且盘中无今日分钟数据，快照实际基准交易日应以实际行情数据截止日为准
      const effectiveTradeDate = (session === 'close' && !isFullDayArrived && completionResult.cutoffDate)
        ? completionResult.cutoffDate
        : (completionResult.reason === 'source_delayed' && completionResult.cutoffDate)
          ? completionResult.cutoffDate
          : targetTradeDate;

      const built = buildAnalysisSnapshot({
        targetId: request.targetId,
        targetType: request.targetType,
        sectorCode: secCode,
        tradeDate: effectiveTradeDate,
        session,
        dataAsOf,
        trigger: request.trigger,
        triggerPrice,
        triggerPriceType,
        metrics,
        stageResult: stageRes,
        resonanceResult: resonanceRes,
        signals: stageRes.reasons,
      });

      // 丢弃网络延迟导致的过期请求
      if (thisReqId !== reqIdRef.current) return;

      setSnapshot(built);

      // 异步持久化到服务端 SQLite：仅在盘中快照或已确认收盘完结时落库，严禁未完结收盘数据伪装保存
      const shouldPersist = session === 'intraday' || (session === 'close' && isFullDayArrived);
      if (shouldPersist && thisReqId === reqIdRef.current && built.targetId === request?.targetId) {
        if (session === 'close') {
          persistCloseSnapshot(built, dailyBarFingerprint(latestBar), serverCloseScanDate, (savedId) => {
            if (thisReqId !== reqIdRef.current) return;
            // 重用真实已存ID供历史查询，保留本次上下文ID隔离刷新前的答案
            setSnapshot((current) => current?.contextId === built.contextId
              ? Object.freeze({ ...current, snapshotId: savedId }) : current);
          });
        } else {
          saveSnapshotApi(built).catch(() => {});
        }
      }
    } catch (err: any) {
      if (thisReqId === reqIdRef.current) {
        setError(err.message || '量化上下文生成失败');
      }
    } finally {
      if (thisReqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, [request, open, preloadedSnapshot, dailyState, serverCloseScanDate, persistCloseSnapshot]);

  // 数据版本键：记录标的代码、日K状态与长度、末根OHLCV指纹、收盘扫描确认标志、板块状态及刷新序号
  // 盘中有效分钟数据就绪状态：严格区分“无有效分钟点(0)”与“已有首个及以上有效分钟点(1)”；
  // 仅在从 0 变 1 时改变版本键驱动一次快照重新生成，后续每分钟分时追加时不改变版本，杜绝反复抖动重建
  const sessionInfo = getShanghaiMarketSession();
  const targetTradeDate = sessionInfo.tradeDate;
  const shNow = toShanghaiDate(new Date());
  const shCurHHmm = `${String(shNow.getHours()).padStart(2, '0')}:${String(shNow.getMinutes()).padStart(2, '0')}`;
  const hasValidIntraday = (sessionInfo.session === 'intraday') && (intradayBars || []).some((bar) => {
    if (bar.date && bar.date !== targetTradeDate) return false;
    if (bar.time > shCurHHmm) return false;
    return true;
  });

  const targetKey = request ? `${request.targetType}_${request.targetId}` : null;
  const secCode = request?.parentContext?.sectorCode || null;
  const dailyLen = dailyBars.length;
  const latestBar = dailyLen > 0 ? dailyBars[dailyLen - 1] : null;
  const barFingerprint = latestBar
    ? dailyBarFingerprint(latestBar)
    : 'none';
  const priceReady = typeof currentPrice === 'number' && Number.isFinite(currentPrice) && currentPrice > 0;
  const dataVersionKey = targetKey
    ? `${targetKey}_daily:${dailyState}:${dailyLen}:${barFingerprint}_scan:${serverCloseScanDate || 'none'}_sec:${secCode || 'none'}:${sectorState}:${sectorResolveStatus}_intra:${hasValidIntraday ? 1 : 0}_price:${priceReady ? 1 : 0}_rk:${refreshKey}`
    : null;

  useEffect(() => {
    if (!open) {
      currentTargetKeyRef.current = null;
      lastPreloadedSnapshotRef.current = null;
      reqIdRef.current++; // 关闭抽屉时立即使在途请求失效
      return;
    }

    // 1. 历史快照独立只读加载分支：优先响应 preloadedSnapshot 对象或 ID 变化
    if (preloadedSnapshot) {
      const prevId = (snapshot as any)?.id || snapshot?.snapshotId;
      const nextId = (preloadedSnapshot as any)?.id || preloadedSnapshot?.snapshotId;
      if (lastPreloadedSnapshotRef.current !== preloadedSnapshot || prevId !== nextId) {
        lastPreloadedSnapshotRef.current = preloadedSnapshot;
        currentTargetKeyRef.current = null;
        reqIdRef.current++; // 递增请求作用域，隔离在途实时响应
        setLoading(false);
        setError(null);
        setSnapshot(preloadedSnapshot);
      }
      return;
    }

    // 2. 从历史切换回实时（preloadedSnapshot 变为 null）
    if (lastPreloadedSnapshotRef.current) {
      lastPreloadedSnapshotRef.current = null;
      currentTargetKeyRef.current = null;
      setSnapshot(null);
      reqIdRef.current++;
    }

    // 3. 换股隔离：若当前打开的代码与已有快照不一致，立即清空旧快照并使在途请求失效
    if (snapshot && targetKey && snapshot.targetId !== request?.targetId) {
      setSnapshot(null);
      reqIdRef.current++;
    }

    // 4. 实时快照生成分支
    if (dataVersionKey && dataVersionKey !== currentTargetKeyRef.current) {
      if (dailyState === 'loading') {
        setLoading(true);
        setSnapshot(null);
        reqIdRef.current++; // 标的数据进入加载态时，废弃在途旧快照生成请求
        return;
      }
      if (dailyState === 'fail') {
        setLoading(false);
        setSnapshot(null);
        reqIdRef.current++;
        setError('日K行情数据拉取失败，请检查网络后重试');
        return;
      }
      currentTargetKeyRef.current = dataVersionKey;
      generateOrLoadSnapshot();
    }
  }, [open, preloadedSnapshot, dataVersionKey, dailyState, generateOrLoadSnapshot, targetKey, request?.targetId, (snapshot as any)?.id, snapshot?.snapshotId, snapshot?.targetId]);

  const isHistorical = request?.analysisMode === 'historical_review' || (!request && Boolean(preloadedSnapshot));
  const histM = snapshot?.metrics;
  const histHasScore = histM?.centerScore != null || histM?.leaderScore != null;
  const derivedSectorResolveStatus = isHistorical
    ? (histM?.sectorResolveStatus && histM.sectorResolveStatus !== 'loading'
        ? histM.sectorResolveStatus : (histHasScore ? 'success' : (snapshot?.sectorCode ? 'source_failed' : 'no_sector')))
    : sectorResolveStatus;
  const derivedSectorLoading = isHistorical ? false : (loading || sectorResolveStatus === 'loading');
  const derivedConstituentsStatus = isHistorical
    ? (histM?.sectorConstituentsStatus === 'loading' ? (histHasScore ? 'success' : 'incomplete') : (histM?.sectorConstituentsStatus as any))
    : (snapshot?.metrics?.sectorConstituentsStatus as any);

  const items = snapshot ? [
    { key: 'summary', label: '摘要', children: <SummaryTab snapshot={snapshot} /> },
    { key: 'metrics', label: '量价指标', children: <MetricsTab snapshot={snapshot} /> },
    {
      key: 'sector', label: '板块身位',
      children: (
        <SectorTab
          snapshot={snapshot}
          onRetrySector={isHistorical ? undefined : onRetrySectorResolve}
          sectorResolveStatus={derivedSectorResolveStatus}
          sectorResolveError={isHistorical ? null : sectorResolveError}
          sectorConstituentsStatus={derivedConstituentsStatus}
          sectorLoading={derivedSectorLoading}
        />
      ),
    },
    { key: 'history', label: '历史后验', children: <HistoryTab snapshot={snapshot} /> },
    { key: 'chain', label: '产业链', children: <IndustryChainTab snapshot={snapshot} stockName={targetName} industryName={industryName || request?.parentContext?.sectorName} /> },
    { key: 'news', label: '关联资讯', children: <NewsTab snapshot={snapshot} /> },
    { key: 'questions', label: '诊断提问', children: <QuestionsTab snapshot={snapshot} /> },
    { key: 'raw', label: '原始数据', children: <RawDataTab snapshot={snapshot} /> },
  ] : [];

  return (
    <Drawer
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <ExperimentOutlined style={{ color: '#63b3ed', fontSize: 18 }} />
          <div>
            <span style={{ color: '#f7fafc', fontWeight: 600, fontSize: 16 }}>
              {targetName || request?.targetId || '标的'} · 多维量化诊断
            </span>
            <Tag color="blue" style={{ marginLeft: 8, fontSize: 11 }}>
              {request?.targetId || snapshot?.targetId}
            </Tag>
          </div>
        </div>
      }
      placement="right"
      size={720 as any}
      style={{ maxWidth: '100vw' }}
      open={open}
      onClose={onClose}
      styles={{
        header: { background: '#141824', borderBottom: '1px solid #2d3748' },
        body: { background: '#0b0e17', padding: '16px 20px', color: '#e2e8f0' },
      }}
      extra={
        !isHistorical ? (
          <Space>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={async () => {
                if (onRefreshDiagnostic) {
                  try {
                    setLoading(true);
                    const ok = await onRefreshDiagnostic();
                    if (!ok) setLoading(false);
                  } catch (err: any) {
                    setError(err?.message || '刷新诊断失败');
                    setLoading(false);
                  }
                } else {
                  generateOrLoadSnapshot();
                }
              }}
              style={{ background: '#2d3748', borderColor: '#4a5568', color: '#e2e8f0' }}
            >
              刷新诊断
            </Button>
          </Space>
        ) : null
      }
    >
      {loading && !snapshot ? (
        <AnalysisSkeleton />
      ) : error ? (
        <AnalysisErrorState errorMessage={error} onRetry={() => generateOrLoadSnapshot()} />
      ) : snapshot ? (
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={items}
          tabBarStyle={{ marginBottom: 16, borderColor: '#2d3748' }}
        />
      ) : null}
    </Drawer>
  );
};
