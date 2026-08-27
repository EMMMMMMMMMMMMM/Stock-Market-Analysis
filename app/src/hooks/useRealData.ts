import { useEffect, useRef, useState } from 'react';

/**
 * 按需拉取真实数据：成功返回 data，失败置 fail 由调用方展示空态；
 * intervalMs > 0 时定时轮询，refresh 支持手动触发
 * 约定：fetcher 须为模块级稳定函数（或 useMemo 缓存），否则 effect 每次渲染重复拉取
 */
export function useRealData<T>(fetcher: () => Promise<T>, intervalMs = 0): {
  data: T | null; status: 'loading' | 'ok' | 'fail'; updatedAt: Date | null; refresh: () => void;
} {
  const [state, setState] = useState<{ data: T | null; status: 'loading' | 'ok' | 'fail'; updatedAt: Date | null }>(
    { data: null, status: 'loading', updatedAt: null },
  );
  const runRef = useRef<() => void>(() => {});
  useEffect(() => {
    let alive = true;
    const run = () => {
      fetcher()
        .then((data) => { if (alive) setState({ data, status: 'ok', updatedAt: new Date() }); })
        .catch(() => { if (alive) setState((s) => ({ data: null, status: 'fail', updatedAt: s.updatedAt })); });
    };
    runRef.current = run;
    run();
    const timer = intervalMs > 0 ? setInterval(run, intervalMs) : null;
    return () => {
      alive = false;
      runRef.current = () => {};
      if (timer) clearInterval(timer);
    };
  }, [fetcher, intervalMs]);
  return { ...state, refresh: () => runRef.current() };
}
