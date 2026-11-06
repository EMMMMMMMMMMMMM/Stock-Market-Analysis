import { useCallback, useEffect, useRef } from 'react';
import { saveSnapshotApi } from '../api/quant';
import { analysisSnapshotContentKey, type AnalysisSnapshot } from '../core/quant';

/** 收盘内容去重并返回真实已存ID；并发保存共享任务，旧标的响应不能污染当前记录。 */
export function useSnapshotPersistence(targetId?: string) {
  const committed = useRef(new Map<string, string>());
  const saving = useRef(new Map<string, Promise<string | null>>());
  const attempts = useRef(new Map<string, AnalysisSnapshot>());
  const pendingByContent = useRef(new Map<string, AnalysisSnapshot>());
  const target = useRef(targetId);
  target.current = targetId;

  useEffect(() => {
    committed.current = new Map();
    saving.current = new Map();
    attempts.current = new Map();
    pendingByContent.current = new Map();
    return () => {
      committed.current = new Map();
      saving.current = new Map();
      attempts.current = new Map();
      pendingByContent.current = new Map();
    };
  }, [targetId]);

  return useCallback((snapshot: AnalysisSnapshot, dailyFingerprint: string, scanDate: string | null | undefined,
    onSaved: (snapshotId: string) => void) => {
    const scanKey = snapshot.session === 'close' ? (scanDate || 'none') : 'none';
    const contentKey = `scan:${scanKey}_${analysisSnapshotContentKey(snapshot)}`;
    const key = `${dailyFingerprint}_${contentKey}`;
    const scope = committed.current;
    const jobs = saving.current;
    const pending = pendingByContent.current;
    const knownId = scope.get(key);
    if (knownId) { onSaved(knownId); return; }
    let job = jobs.get(key);
    if (!job) {
      // 失败或超时也复用未提交成功的同内容原提交ID，避免首次已落库但响应丢失时重试产生新ID
      const payload = attempts.current.get(key) ?? pending.get(contentKey) ?? snapshot;
      attempts.current.set(key, payload);
      pending.set(contentKey, payload);
      job = saveSnapshotApi(payload).then((result) => {
        if (!result.ok) return null;
        const id = result.snapshotId || payload.snapshotId;
        if (scope === committed.current && snapshot.targetId === target.current) {
          scope.set(key, id);
          pending.delete(contentKey);
        }
        return id;
      }).catch(() => null).finally(() => { jobs.delete(key); });
      jobs.set(key, job);
    }
    void job.then((id) => {
      if (id && scope === committed.current && snapshot.targetId === target.current) onSaved(id);
    });
  }, []);
}
