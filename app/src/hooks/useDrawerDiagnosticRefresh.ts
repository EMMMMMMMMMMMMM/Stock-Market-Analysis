/**
 * 抽屉量化诊断手动刷新生命周期与请求序号保护 Hook
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 严格保护手动刷新回调：换股、关闭抽屉、重开、连续点击等边界场景下，
 * 绝不允许旧在途异步结果覆盖当前标的的新诊断或冲掉 loading 状态。
 */

import { useEffect, useRef, useCallback } from 'react';
import { resolveRefreshDiagnosticStatus, type RefreshDiagnosticResult } from './useCloseScanSync';

export interface UseDrawerDiagnosticRefreshOptions {
  open: boolean;
  targetId: string | undefined | null;
  onRefreshDiagnostic?: () => Promise<RefreshDiagnosticResult | boolean | void> | RefreshDiagnosticResult | boolean | void;
  onFallbackRefresh?: () => void;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
}

export interface UseDrawerDiagnosticRefreshReturn {
  handleRefresh: () => Promise<void>;
}

export function useDrawerDiagnosticRefresh({
  open,
  targetId,
  onRefreshDiagnostic,
  onFallbackRefresh,
  setLoading,
  setError,
}: UseDrawerDiagnosticRefreshOptions): UseDrawerDiagnosticRefreshReturn {
  // 1. 全局生命周期作用域序号（换股、抽屉开关时自增，彻底废弃旧作用域的在途回调）
  const scopeIdRef = useRef(0);

  // 2. 独立的手动点击刷新序号（连续点击只采纳最后一次）
  const manualSeqRef = useRef(0);

  // 3. 当前最新 targetId 与 open 状态持久引用
  const currentTargetIdRef = useRef(targetId);
  currentTargetIdRef.current = targetId;
  const isOpenRef = useRef(open);
  isOpenRef.current = open;

  // 换股隔离：标的变更时推高 scopeId 废弃旧标的在途刷新回调
  useEffect(() => {
    scopeIdRef.current++;
    manualSeqRef.current = 0;
  }, [targetId]);

  // 抽屉开关生命周期：关闭或重开均推高 scopeId 废弃在途旧回调
  useEffect(() => {
    scopeIdRef.current++;
    manualSeqRef.current = 0;
  }, [open]);

  const handleRefresh = useCallback(async () => {
    if (!isOpenRef.current || !currentTargetIdRef.current) return;

    if (!onRefreshDiagnostic) {
      onFallbackRefresh?.();
      return;
    }

    const thisScopeId = scopeIdRef.current;
    const thisSeq = ++manualSeqRef.current;
    const thisTargetId = currentTargetIdRef.current;

    setLoading(true);

    try {
      const rawRes = await onRefreshDiagnostic();

      // 四位一体严格门控校验：
      // 1. 抽屉仍处于打开态
      // 2. 生命周期 scopeId 未发生变化（无换股、无开关）
      // 3. 当前标的 ID 与发起时严格一致（无换股、无 A->B->A 假复用）
      // 4. 请求序号为最后一次手动刷新（无后续连续点击抢占）
      if (
        !isOpenRef.current ||
        thisScopeId !== scopeIdRef.current ||
        thisTargetId !== currentTargetIdRef.current ||
        thisSeq !== manualSeqRef.current
      ) {
        // 旧请求已被废弃，静默丢弃，绝不允许写错误或结束新请求的 loading 状态
        return;
      }

      const res = resolveRefreshDiagnosticStatus(rawRes);
      if (res.status === 'failed') {
        setError(res.message || '刷新诊断失败');
        setLoading(false);
      } else if (res.status === 'unchanged') {
        setLoading(false);
      }
      // status === 'updated' 时，由数据版本变更驱动快照重新生成，由快照生成流程结束 loading
    } catch (err: any) {
      if (
        !isOpenRef.current ||
        thisScopeId !== scopeIdRef.current ||
        thisTargetId !== currentTargetIdRef.current ||
        thisSeq !== manualSeqRef.current
      ) {
        return;
      }
      setError(err?.message || '刷新诊断失败');
      setLoading(false);
    }
  }, [onRefreshDiagnostic, onFallbackRefresh, setLoading, setError]);

  return {
    handleRefresh,
  };
}
