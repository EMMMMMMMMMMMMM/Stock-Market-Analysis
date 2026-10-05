import { useEffect, useRef, useState } from 'react';
import { fetchAnnouncements, type AnnouncementPage } from '../api/companyAnnouncements';

/** 首轮和追加失败独立，切换证券立即隔离旧数据并取消在途请求。 */
export function useCompanyAnnouncements(code?: string) {
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<{ code: string; data: AnnouncementPage | null; failed: boolean } | null>(null);
  const [more, setMore] = useState<{ code: string; state: 'loading' | 'ok' | 'fail' } | null>(null);
  const controller = useRef<AbortController | null>(null);
  const loadingMore = useRef(false);
  const currentCode = useRef(code);
  currentCode.current = code;
  const current = result?.code === code ? result : null;
  const data = current?.data ?? null;
  const moreState = more && more.code === code ? more.state : 'ok';
  const state = current?.failed ? 'fail' : data ? 'ok' : 'loading';
  useEffect(() => {
    controller.current?.abort();
    loadingMore.current = false;
    setResult(null); setMore(null);
    if (!code) return;
    const ctrl = new AbortController(); controller.current = ctrl;
    fetchAnnouncements(code, 1, ctrl.signal)
      .then(data => { if (!ctrl.signal.aborted) setResult({ code, data, failed: false }); })
      .catch(() => { if (!ctrl.signal.aborted) setResult({ code, data: null, failed: true }); });
    return () => { controller.current?.abort(); };
  }, [code, reload]);
  const loadMore = async () => {
    if (!code || !data || loadingMore.current || data.page >= 100 || data.page * data.pageSize >= data.total) return;
    loadingMore.current = true;
    controller.current?.abort();
    const ctrl = new AbortController(); controller.current = ctrl;
    setMore({ code, state: 'loading' });
    try {
      const next = await fetchAnnouncements(code, data.page + 1, ctrl.signal);
      if (ctrl.signal.aborted || currentCode.current !== code) return;
      setResult(prev => {
        if (prev?.code !== code || !prev.data) return prev;
        const items = [...new Map([...prev.data.items, ...next.items].map(item => [item.id, item])).values()];
        return { code, data: { ...next, items }, failed: false };
      });
      setMore({ code, state: 'ok' });
    } catch { if (!ctrl.signal.aborted && currentCode.current === code) setMore({ code, state: 'fail' }); }
    finally { if (controller.current === ctrl) loadingMore.current = false; }
  };
  return { data, state, moreState, hasMore: !!data && data.page < 100 && data.page * data.pageSize < data.total, loadMore, retry: () => { controller.current?.abort(); setResult(null); setReload(n => n + 1); } };
}
