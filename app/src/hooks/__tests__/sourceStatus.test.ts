// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSourceStatus } from '../useSourceStatus';
import { fetchSourceStatus, type SourceStatus } from '../../api/dataSources';
vi.mock('../../api/dataSources',()=>({fetchSourceStatus:vi.fn()}));
beforeEach(()=>vi.resetAllMocks());afterEach(cleanup);
const state={startedAt:'2026-10-05T00:00:00Z',threshold:3,version:0,channels:{quotes:{active:'tencent',providers:[]},funds:{active:'sina',providers:[]}}} as SourceStatus;
it('状态失败可重试，来源变化取消旧请求且忽略迟到状态',async()=>{
  let done!:(data:SourceStatus)=>void;
  vi.mocked(fetchSourceStatus).mockRejectedValueOnce(Error('失败')).mockResolvedValueOnce(state).mockImplementationOnce(()=>new Promise(resolve=>{done=resolve;})).mockResolvedValueOnce({...state,version:2});
  const{result,rerender}=renderHook(({quote})=>useSourceStatus(quote,'新浪'),{initialProps:{quote:'腾讯'}});
  await waitFor(()=>expect(result.current.state).toBe('fail'));act(()=>result.current.retry());await waitFor(()=>expect(result.current.state).toBe('ok'));
  rerender({quote:'东财'});rerender({quote:'腾讯恢复'});await waitFor(()=>expect(result.current.data?.version).toBe(2));await act(async()=>done({...state,version:1}));expect(result.current.data?.version).toBe(2);
});
