import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createShortTermRun,
  fetchShortTermAccount,
  fetchShortTermCandidates,
  fetchShortTermCoverage,
  fetchShortTermLatestReport,
  fetchShortTermOrders,
  fetchShortTermOutcomes,
  fetchShortTermRuns,
  fetchShortTermStatus,
  type CandidatesResponseData,
  type CoverageData,
} from '../api/shortTerm';
import type {
  ShortTermAccountDetail,
  ShortTermHorizon,
  ShortTermOrderItem,
  ShortTermOutcomeItem,
  ShortTermReportLatest,
  ShortTermRunSummary,
  ShortTermStatusData,
  ShortTermVariant,
} from '../core/shortTerm/types';

export function useShortTerm() {
  const [tradeDate, setTradeDate] = useState<string>('2026-08-26');
  const [variantId, setVariantId] = useState<ShortTermVariant>('STRAT_C_REBOUND');
  const [horizon, setHorizon] = useState<ShortTermHorizon>(5);
  const [enableMa20Filter, setEnableMa20Filter] = useState<boolean>(true);
  const [stopLossPct, setStopLossPct] = useState<number | null>(3.5);
  const [selectedRunId, setSelectedRunId] = useState<string>('');

  const [loading, setLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const [status, setStatus] = useState<ShortTermStatusData | null>(null);
  const [coverage, setCoverage] = useState<CoverageData | null>(null);
  const [candidates, setCandidates] = useState<CandidatesResponseData | null>(null);
  const [runs, setRuns] = useState<ShortTermRunSummary[]>([]);
  const [account, setAccount] = useState<ShortTermAccountDetail | null>(null);
  const [orders, setOrders] = useState<ShortTermOrderItem[]>([]);
  const [outcomes, setOutcomes] = useState<ShortTermOutcomeItem[]>([]);
  const [report, setReport] = useState<ShortTermReportLatest | null>(null);

  const seqRef = useRef(0);
  const ctrlRef = useRef<AbortController | null>(null);

  const loadRunDetails = useCallback(async (runId: string, signal: AbortSignal, reqSeq: number) => {
    const [acct, ords, outs, rep] = await Promise.all([
      fetchShortTermAccount(runId, signal),
      fetchShortTermOrders(runId, signal),
      fetchShortTermOutcomes(runId, signal),
      fetchShortTermLatestReport(runId, signal),
    ]);
    if (reqSeq !== seqRef.current) return;
    setAccount(acct);
    setOrders(ords);
    setOutcomes(outs);
    setReport(rep);
  }, []);

  const refresh = useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const reqSeq = ++seqRef.current;

    setLoading(true);
    setError(null);
    try {
      const [st, cov, cand, runList] = await Promise.all([
        fetchShortTermStatus(ctrl.signal),
        fetchShortTermCoverage(tradeDate, ctrl.signal),
        fetchShortTermCandidates({ tradeDate, variantId, enableMa20Filter, limit: 30 }, ctrl.signal),
        fetchShortTermRuns(ctrl.signal),
      ]);
      if (reqSeq !== seqRef.current) return;
      setStatus(st);
      setCoverage(cov);
      setCandidates(cand);
      setRuns(runList);

      const activeId = selectedRunId && runList.some((r) => r.runId === selectedRunId)
        ? selectedRunId
        : (runList[0]?.runId || '');
      if (activeId && activeId !== selectedRunId) {
        setSelectedRunId(activeId);
      }
      if (activeId) {
        await loadRunDetails(activeId, ctrl.signal, reqSeq);
      } else {
        setAccount(null);
        setOrders([]);
        setOutcomes([]);
        setReport(null);
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError' || reqSeq !== seqRef.current) return;
      setError((err as Error).message || '短线工作台数据加载失败');
    } finally {
      if (reqSeq === seqRef.current) setLoading(false);
    }
  }, [tradeDate, variantId, enableMa20Filter, selectedRunId, loadRunDetails]);

  useEffect(() => {
    refresh();
    return () => ctrlRef.current?.abort();
  }, [refresh]);

  const runNewPaperSimulation = useCallback(async () => {
    setSubmitting(true);
    setError(null);
    try {
      const slTag = stopLossPct !== null ? `sl${stopLossPct}` : 'nosl';
      const maTag = enableMa20Filter ? 'ma20' : 'noma20';
      const idemKey = `paper_${variantId}_h${horizon}_${maTag}_${slTag}_${Date.now()}`;
      const res = await createShortTermRun(
        { variantId, horizon, tradeDate, enableMa20Filter, stopLossPct },
        idemKey,
      );
      const newRunId = String((res.result as { runId?: string })?.runId || '');
      if (newRunId) setSelectedRunId(newRunId);
      await refresh();
    } catch (err) {
      setError((err as Error).message || '模拟运行触发失败');
    } finally {
      setSubmitting(false);
    }
  }, [variantId, horizon, tradeDate, enableMa20Filter, stopLossPct, refresh]);

  return {
    tradeDate,
    setTradeDate,
    variantId,
    setVariantId,
    horizon,
    setHorizon,
    enableMa20Filter,
    setEnableMa20Filter,
    stopLossPct,
    setStopLossPct,
    selectedRunId,
    setSelectedRunId,
    loading,
    submitting,
    error,
    status,
    coverage,
    candidates,
    runs,
    account,
    orders,
    outcomes,
    report,
    refresh,
    runNewPaperSimulation,
  };
}
