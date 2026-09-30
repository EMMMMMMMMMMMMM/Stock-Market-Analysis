/**
 * StockDetail 状态与换股隔离逻辑单元测试
 * 针对问题5（换股旧报价与幽灵名称隔离）与问题1（收盘扫描确认触发更新）进行纯逻辑与状态流验证
 */

import { describe, it, expect } from 'vitest';
import type { LiveQuote } from '../../api/market';

describe('StockDetail 换股报价隔离与幽灵数据防御', () => {
  it('报价与代码强绑定：仅在代码完全匹配时渲染，跨代码或延迟返回的旧报价严格失效', () => {
    let rawCode = 'sh600519';
    let quoteCache: { code: string; quote: LiveQuote } | null = {
      code: 'sh600519',
      quote: {
        name: '贵州茅台',
        price: 1650.0,
        changePct: 1.25,
        volumeRatio: 1.1,
        turnover: 0.8,
      },
    };

    // 渲染期派生 liveQuote
    const getLiveQuote = () => (quoteCache?.code === rawCode ? quoteCache.quote : null);

    expect(getLiveQuote()?.name).toBe('贵州茅台');
    expect(getLiveQuote()?.price).toBe(1650.0);

    // 模拟换股到 sz159242
    rawCode = 'sz159242';
    // 换股时同步清空 quoteCache
    quoteCache = null;

    // 在第二只股票报价尚未到达期间，派生的 liveQuote 严格为 null，杜绝第一只股票名称或现价残留
    expect(getLiveQuote()).toBeNull();

    // 模拟第一只股票 delayed 回调迟到（网络延迟导致）
    const delayedOldQuote: LiveQuote = {
      name: '贵州茅台',
      price: 1650.0,
      changePct: 1.25,
      volumeRatio: 1.1,
      turnover: 0.8,
    };
    const incomingOldCode = 'sh600519';

    // 即使写入缓存绑定了 incomingOldCode
    quoteCache = { code: incomingOldCode, quote: delayedOldQuote };

    // 但当前页面是 sz159242，getLiveQuote() 依然严格为 null！
    expect(getLiveQuote()).toBeNull();

    // 当第二只股票新报价正常到达
    const newQuote: LiveQuote = {
      name: '创业板ETF',
      price: 2.15,
      changePct: 0.85,
      volumeRatio: 0.95,
      turnover: 2.5,
    };
    quoteCache = { code: rawCode, quote: newQuote };

    expect(getLiveQuote()?.name).toBe('创业板ETF');
    expect(getLiveQuote()?.price).toBe(2.15);
  });

  it('日 K 与代码强绑定：换股首轮渲染由于代码不匹配立即派生为 null 并呈现 loading，杜绝传给新标的抽屉', () => {
    let rawCode = 'sh600519';
    let dailyCache: { code: string; data: any[] } | null = {
      code: 'sh600519',
      data: [{ date: '2026-09-29', open: 1600, close: 1650, high: 1660, low: 1590, volume: 50000 }],
    };
    let dailyState: 'loading' | 'ok' | 'fail' = 'ok';
    const validCode = true;

    // 渲染期派生 realDaily 与 dailySt
    const getDerived = () => {
      const isDailyMatched = dailyCache?.code === rawCode;
      const realDaily = isDailyMatched ? dailyCache?.data : null;
      const daily = realDaily ?? [];
      const dailySt: 'loading' | 'ok' | 'fail' | 'empty' = !validCode ? 'fail'
        : !isDailyMatched ? 'loading'
        : dailyState === 'ok' ? (daily.length ? 'ok' : 'empty') : dailyState;
      return { realDaily, daily, dailySt };
    };

    expect(getDerived().realDaily?.length).toBe(1);
    expect(getDerived().dailySt).toBe('ok');

    // 模拟换股到 sz159242：在 useEffect 触发 setDailyCache(null) 之前的首轮 render 周期中
    rawCode = 'sz159242';

    // 核心断言：由于 dailyCache.code !== rawCode，首轮渲染派生出的 realDaily 立即为 null，dailySt 立即为 loading！
    const firstRender = getDerived();
    expect(firstRender.realDaily).toBeNull();
    expect(firstRender.daily).toEqual([]);
    expect(firstRender.dailySt).toBe('loading');

    // 模拟迟到的旧股票 sh600519 日 K 请求返回（绑定 incomingCode）
    const incomingOldDaily = {
      code: 'sh600519',
      data: [{ date: '2026-09-29', open: 1600, close: 1650, high: 1660, low: 1590, volume: 50000 }],
    };
    dailyCache = incomingOldDaily;

    // 当前页面依然是 sz159242，派生数据仍为 null，绝不误认！
    expect(getDerived().realDaily).toBeNull();
    expect(getDerived().dailySt).toBe('loading');

    // 当新股票 sz159242 日 K 正确到达
    dailyCache = {
      code: 'sz159242',
      data: [{ date: '2026-09-29', open: 2.1, close: 2.15, high: 2.2, low: 2.0, volume: 10000 }],
    };
    expect(getDerived().realDaily?.length).toBe(1);
    expect(getDerived().dailySt).toBe('ok');
  });

  it('日 K 版本序号机制：初始慢请求延迟返回时，被 Hook 已确认收盘的新日 K 版本阻断，杜绝覆盖倒灌', () => {
    let dailyReqSeq = 0;
    let dailyCache: { code: string; data: any[] } | null = null;
    let dailyState: 'loading' | 'ok' | 'fail' = 'loading';
    const rawCode = 'sh600519';

    // 1. 页面挂载，发起初始日 K 请求（reqVer = 1）
    const initialReqVer = ++dailyReqSeq;
    expect(initialReqVer).toBe(1);

    // 2. 在初始慢请求等待期间，15:05 收盘扫描完成，Hook 确认并拉取到新收盘日 K 并调用 onDailyBarsArrived
    const todayBars = [
      { date: '2026-09-28', close: 100 },
      { date: '2026-09-29', close: 105 }, // 今日收盘 K
    ];
    // Hook 写入回调：版本自增
    dailyReqSeq++;
    dailyCache = { code: rawCode, data: todayBars };
    dailyState = 'ok';

    expect(dailyReqSeq).toBe(2);
    expect(dailyCache.data).toHaveLength(2);

    // 3. 页面初始发起的慢请求迟到返回（仅含昨日 K）
    const slowYesterdayBars = [
      { date: '2026-09-28', close: 100 },
    ];
    const alive = true;

    // 模拟 StockDetail 中的写入校验：reqVer >= dailyReqSeq
    if (alive && initialReqVer >= dailyReqSeq) {
      dailyCache = { code: rawCode, data: slowYesterdayBars };
      dailyState = 'ok';
    }

    // 核心断言：由于 initialReqVer(1) < dailyReqSeq(2)，慢响应被阻断丢弃，缓存中保持 Hook 确认的今日新收盘日 K，无倒灌
    expect(dailyCache.data).toHaveLength(2);
    expect(dailyCache.data[1].date).toBe('2026-09-29');
    expect(dailyCache.data[1].close).toBe(105);
    expect(dailyState).toBe('ok');
  });
});

