/**
 * 收益兑现总控面板数据流 Hook (useExecutionDisciplineData.ts)
 * 职责：
 * 1. 汇聚引擎状态、工作台计划、账户交易及交易日历数据；
 * 2. 60 秒常驻轮询并支持一键重试；
 * 3. 显式追踪 tradingDays 失败状态 (daysFailed)，杜绝日历拉取失败导致的虚假绿灯；
 * 4. 统计并持久化 Telemetry 观测指标 (panelLoadFails, redOvernightCount, pendingClosureCrossMonth)。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { fetchEngineStatus, type EngineStatus } from '../api/engine';
import { fetchKLine } from '../api/market';
import { useWorkbench } from '../stores/workbench';
import { useAccount } from '../stores/account';
import {
  computeExecLedger,
  isStructuredBsPlan,
  type ExecRow,
} from '../core/executionLedger';
import {
  buildDailyDisciplineSummary,
  buildMonthlyRealizationSummary,
  classifyControlSignal,
  type DailyDisciplineSummary,
  type MonthlyRealizationSummary,
} from '../core/profitRealization';
import { recordTelemetryMetric, setTelemetryMetric } from '../core/telemetry';

export function todayStr(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function execWindowBars(earliestExecDate?: string): number {
  if (!earliestExecDate) return 40;
  const ms = Date.now() - new Date(earliestExecDate).getTime();
  const naturalDays = Math.max(0, Math.ceil(ms / 86_400_000));
  return Math.min(320, Math.max(40, Math.ceil(naturalDays * 0.75) + 10));
}

export function useExecutionDisciplineData() {
  const plans = useWorkbench((s) => s.plans);
  const wbLoaded = useWorkbench((s) => s.loaded);
  const reloadWb = useWorkbench((s) => s.reload);

  const trades = useAccount((s) => s.trades);
  const accLoaded = useAccount((s) => s.loaded);
  const loadAcc = useAccount((s) => s.loadAll);

  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);
  const [engineLoading, setEngineLoading] = useState(true);
  const [engineFailed, setEngineFailed] = useState(false);
  const [wbFailed, setWbFailed] = useState(false);
  const [accFailed, setAccFailed] = useState(false);
  const [tradingDays, setTradingDays] = useState<string[]>([]);
  const [daysFailed, setDaysFailed] = useState(false);
  const [daysRetryKey, setDaysRetryKey] = useState(0);

  // 单轮加载失败去重标记，确保同一轮加载/重试中任一依赖失败仅记录 1 次 panelLoadFails
  const roundFailRecordedRef = useRef(false);
  const reportLoadFailOnce = () => {
    if (!roundFailRecordedRef.current) {
      roundFailRecordedRef.current = true;
      recordTelemetryMetric('panelLoadFails');
    }
  };

  /** 最早待执行计划 execDate：动态决定沪深300日K拉取根数 */
  const earliestExec = useMemo(
    () => plans.filter((p) => isStructuredBsPlan(p) && p.execDate).map((p) => p.execDate as string).sort()[0],
    [plans],
  );

  const loadAllData = async () => {
    roundFailRecordedRef.current = false;
    setEngineLoading(true);
    setEngineFailed(false);
    setWbFailed(false);
    setAccFailed(false);

    let hasErr = false;
    try {
      const s = await fetchEngineStatus();
      setEngineStatus(s);
    } catch {
      hasErr = true;
      setEngineFailed(true);
      setEngineStatus({ available: false });
    } finally {
      setEngineLoading(false);
    }

    try {
      await reloadWb();
    } catch {
      hasErr = true;
      setWbFailed(true);
    }

    try {
      await loadAcc();
    } catch {
      hasErr = true;
      setAccFailed(true);
    }

    if (hasErr) {
      reportLoadFailOnce();
    }
  };

  // 交易日序列专由 earliestExec 驱动，显式追踪加载失败
  useEffect(() => {
    let cancelled = false;
    setDaysFailed(false);
    fetchKLine('sh000300', 'day', execWindowBars(earliestExec))
      .then((k) => {
        if (!cancelled) {
          setTradingDays(k.map((x) => x.date));
          setDaysFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTradingDays([]);
          setDaysFailed(true);
          reportLoadFailOnce();
        }
      });
    return () => { cancelled = true; };
  }, [earliestExec, daysRetryKey]);

  useEffect(() => {
    loadAllData();
    const interval = setInterval(loadAllData, 60_000);
    return () => clearInterval(interval);
  }, []);

  const handleRetryAll = () => {
    roundFailRecordedRef.current = false;
    loadAllData();
    setDaysRetryKey((k) => k + 1);
  };

  const today = todayStr();
  const currentMonth = today.slice(0, 7);

  // 执行台账计算（透传 tradingDays 序列）
  const execRows: ExecRow[] = useMemo(() => {
    return computeExecLedger(plans, trades, { tradingDays });
  }, [plans, trades, tradingDays]);

  // 每日总控看板数据
  const dailySummary: DailyDisciplineSummary = useMemo(() => {
    return buildDailyDisciplineSummary({
      plans,
      trades,
      rows: execRows,
      engineStatus,
      today,
    });
  }, [plans, trades, execRows, engineStatus, today]);

  // 本月收益兑现质量数据
  const monthlySummary: MonthlyRealizationSummary = useMemo(() => {
    return buildMonthlyRealizationSummary({
      plans,
      trades,
      rows: execRows,
      month: currentMonth,
    });
  }, [plans, trades, execRows, currentMonth]);

  // 处置动作三组分桶（今日必须处理 / 待落定 / 已归档）
  const todayActions = useMemo(
    () => dailySummary.actions.filter((a) => a.bucket === 'today'),
    [dailySummary.actions],
  );
  const pendingActions = useMemo(
    () => dailySummary.actions.filter((a) => a.bucket === 'pending'),
    [dailySummary.actions],
  );
  const archivedActions = useMemo(
    () => dailySummary.actions.filter((a) => a.bucket === 'archived'),
    [dailySummary.actions],
  );

  // 生产观测指标联动写入（Gauge：当前点位值写入）
  useEffect(() => {
    if (engineLoading || !wbLoaded || !accLoaded || engineFailed || wbFailed || accFailed || daysFailed) return;

    // 1. 统计历史红色信号过夜未处理数 (Gauge)
    const overnightReds = plans.filter((p) => {
      if (!isStructuredBsPlan(p) || !p.date || p.date >= today) return false;
      const r = execRows.find((row) => row.planId === p.id);
      const relatedTrades = trades.filter((t) => t.planId === p.id);
      const hasConflict = p.riskReviewDecision === 'manual-skip' && relatedTrades.length > 0;
      const sig = classifyControlSignal({ plan: p, row: r, hasConflict });
      return sig.level === 'red';
    }).length;
    setTelemetryMetric('redOvernightCount', overnightReds);

    // 2. 统计待落定跨月数 (Gauge)
    const crossMonthPendings = plans.filter((p) => {
      if (!isStructuredBsPlan(p) || !p.date) return false;
      const planMonth = p.date.slice(0, 7);
      if (planMonth >= currentMonth) return false;
      const r = execRows.find((row) => row.planId === p.id);
      return !r || r.status === 'pending';
    }).length;
    setTelemetryMetric('pendingClosureCrossMonth', crossMonthPendings);
  }, [plans, trades, execRows, engineLoading, wbLoaded, accLoaded, engineFailed, wbFailed, accFailed, daysFailed, today, currentMonth]);

  // 失败态判定：任一关键依赖明确失败，或加载完毕后仍有数据未加载
  const isFailed = engineFailed || wbFailed || accFailed || daysFailed || (!engineLoading && (!wbLoaded || !accLoaded));
  const failedServices = [
    engineFailed ? '本地引擎(3210)' : null,
    wbFailed || !wbLoaded ? '工作台数据' : null,
    accFailed || !accLoaded ? '账户资产数据' : null,
    daysFailed ? '沪深300交易日序列' : null,
  ].filter(Boolean).join('、');

  return {
    plans,
    trades,
    engineStatus,
    engineLoading,
    wbLoaded,
    accLoaded,
    isFailed,
    failedServices,
    daysFailed,
    dailySummary,
    monthlySummary,
    todayActions,
    pendingActions,
    archivedActions,
    handleRetryAll,
  };
}
