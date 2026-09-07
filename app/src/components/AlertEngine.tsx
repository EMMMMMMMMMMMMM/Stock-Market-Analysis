import { useEffect, useRef } from 'react';
import { useAlerts, type AlertRule, type AlertEvent } from '../stores/alerts';
import { useAccount, computePositions } from '../stores/account';
import { useWatchlist } from '../stores/watchlist';
import { useFeeConfig } from '../stores/fees';
import { fetchQuotes, fetchDailyKLine, fetchKLine, isMarketOpen, isGlobalCode, type LiveQuote } from '../api/market';
import { fetchSellProtocol } from '../api/engine';
import { startFreshPoll } from '../utils/poll';
import { MACD, KDJ, RSI, injectLiveWeek, engineWeeklySignals, type StopWatchState } from '../core/indicators';
import { evaluateStopAlerts } from '../core/stopAlerts';
import { evaluateSurgeAlerts, type WatchWindow } from '../core/surgeAlerts';
import type { KLineItem } from '../core/types';
import { antd } from '../antd-static';

/** 条件分类：行情类（只需现价）vs 指标类（需日 K 计算） */
const QUOTE_CONDITIONS = ['价格上穿', '价格跌破', '涨跌幅超', '量比异常'];
const KLINE_CONDITIONS = ['MACD 金叉', 'MACD 死叉', 'KDJ 金叉', 'KDJ 死叉', 'RSI 超买', 'RSI 超卖'];

/** 涨停开板需要盘中高低价追踪，暂不支持 */
const UNSUPPORTED = ['涨停开板'];

/** 上证指数路由代码：加入批量行情做异动系统性抑制（仅用涨跌幅） */
const IDX_ROUTE = 'sh000001';

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function nowTimeStr() {
  const d = new Date();
  return `${todayStr()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 评估单条规则是否触发
 * 返回触发消息，未触发返回 null
 */
function evaluateRule(
  rule: AlertRule,
  quote: LiveQuote | undefined,
  kline: KLineItem[] | null,
): string | null {
  const { condition, threshold } = rule;

  // 行情类条件
  if (QUOTE_CONDITIONS.includes(condition)) {
    if (!quote) return null;
    switch (condition) {
      case '价格上穿':
        if (threshold != null && quote.price >= threshold)
          return `${rule.name} 现价 ${quote.price.toFixed(2)} 上穿 ${threshold}`;
        return null;
      case '价格跌破':
        if (threshold != null && quote.price <= threshold)
          return `${rule.name} 现价 ${quote.price.toFixed(2)} 跌破 ${threshold}`;
        return null;
      case '涨跌幅超': {
        const pct = Math.abs(quote.changePct);
        if (threshold != null && pct >= threshold)
          return `${rule.name} 涨跌幅 ${quote.changePct.toFixed(2)}% 超过 ${threshold}%`;
        return null;
      }
      case '量比异常':
        if (threshold != null && quote.volumeRatio >= threshold)
          return `${rule.name} 量比 ${quote.volumeRatio.toFixed(2)} 超过 ${threshold}`;
        return null;
    }
  }

  // 指标类条件
  if (KLINE_CONDITIONS.includes(condition)) {
    if (!kline || kline.length < 35) return null;
    const closes = kline.map((k) => k.close);
    switch (condition) {
      case 'MACD 金叉': {
        const macd = MACD(closes);
        if (macd.goldenCross)
          return `${rule.name} MACD 金叉（DIF ${macd.dif} 上穿 DEA ${macd.dea}）`;
        return null;
      }
      case 'MACD 死叉': {
        const macd = MACD(closes);
        if (macd.deadCross)
          return `${rule.name} MACD 死叉（DIF ${macd.dif} 下穿 DEA ${macd.dea}）`;
        return null;
      }
      case 'KDJ 金叉': {
        const cur = KDJ(kline);
        const prev = KDJ(kline.slice(0, -1));
        if (cur.k > cur.d && prev.k <= prev.d)
          return `${rule.name} KDJ 金叉（K ${cur.k} 上穿 D ${cur.d}）`;
        return null;
      }
      case 'KDJ 死叉': {
        const cur = KDJ(kline);
        const prev = KDJ(kline.slice(0, -1));
        if (cur.k < cur.d && prev.k >= prev.d)
          return `${rule.name} KDJ 死叉（K ${cur.k} 下穿 D ${cur.d}）`;
        return null;
      }
      case 'RSI 超买': {
        const rsi = RSI(closes);
        if (rsi >= (threshold ?? 70))
          return `${rule.name} RSI ${rsi} 超买（≥${threshold ?? 70}）`;
        return null;
      }
      case 'RSI 超卖': {
        const rsi = RSI(closes);
        if (rsi <= (threshold ?? 30))
          return `${rule.name} RSI ${rsi} 超卖（≤${threshold ?? 30}）`;
        return null;
      }
    }
  }

  return null;
}

function levelOf(condition: string): AlertEvent['level'] {
  if (condition.includes('死叉') || condition.includes('跌破') || condition.includes('超卖'))
    return 'warn';
  if (condition.includes('金叉') || condition.includes('上穿') || condition.includes('超买'))
    return 'info';
  return 'info';
}

/**
 * 预警引擎：全局轮询，逐条判断启用规则 + 持仓止损盯守（页面内即时评估）
 * 与服务端常驻引擎并存：事件走同 key 的服务端统一入口，当日同触发只创建/推送一次
 * - 预警规则：与用户自建规则共用既有评估逻辑
 * - 止损盯守（P2-① 设计方案 4.6）：持仓股 5s 级引擎线/静态线判定（快于服务端 60s 扫描），
 *   应用关闭时由服务端推送兜底；不占用用户规则
 * 挂在 MainLayout 内
 */
export default function AlertEngine() {
  const rules = useAlerts((s) => s.rules);
  const addEvent = useAlerts((s) => s.addEvent);
  const trades = useAccount((s) => s.trades);
  const stocks = useWatchlist((s) => s.stocks);
  const { fee } = useFeeConfig();
  const firedToday = useRef<Map<string, string>>(new Map());
  const klineCache = useRef<Map<string, { date: string; data: KLineItem[] }>>(new Map());
  // 止损盯守：周K 日缓存 + 棘轮状态（进程内存，刷新后由事件 key 服务端去重兜底）
  // + 浏览器/应用内通知当日守卫（事件层 key 已去重，通知层本地去重防重复弹窗）
  const weekCache = useRef<Map<string, { date: string; data: KLineItem[] | null }>>(new Map());
  const stopStates = useRef<Map<string, StopWatchState>>(new Map());
  const stopNotified = useRef<Map<string, string>>(new Map());
  // 异动监测：观察窗注记日缓存（懒加载 /api/sell-protocol，单向读不回流）+ 通知层当日守卫
  const watchWinCache = useRef<{ date: string; map: Record<string, WatchWindow> } | null>(null);
  const surgeNotified = useRef<Map<string, string>>(new Map());

  // 请求浏览器通知权限
  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }, []);

  // 持仓数据兜底加载（幂等）：止损盯守依赖持仓，账户/详情等页面未访问时 trades 为空会静默失效
  useEffect(() => {
    useAccount.getState().loadAll().catch(() => {/* 服务未启动时静默，账户页会给出提示 */});
  }, []);

  useEffect(() => {
    return startFreshPoll(async (signal) => {
      const activeRules = rules.filter((r) => r.enabled && !UNSUPPORTED.includes(r.condition));
      const positions = computePositions(trades, stocks, {}, fee);
      if (activeRules.length === 0 && positions.length === 0 && stocks.length === 0) return;

      const today = todayStr();
      // 清理昨日冷却记录
      for (const [ruleId, date] of firedToday.current) {
        if (date !== today) firedToday.current.delete(ruleId);
      }
      for (const [guard, date] of stopNotified.current) {
        if (date !== today) stopNotified.current.delete(guard);
      }
      for (const [guard, date] of surgeNotified.current) {
        if (date !== today) surgeNotified.current.delete(guard);
      }

      // 收集所有股票代码（规则 + 持仓 + 自选 + 指数：异动系统性抑制用）
      const codes = [...new Set([
        ...activeRules.map((r) => r.code),
        ...positions.map((p) => p.code),
        ...stocks.map((s) => s.code),
        IDX_ROUTE,
      ])];

      // 批量拉取行情
      let quotes: Record<string, LiveQuote> = {};
      try {
        quotes = await fetchQuotes(codes, signal);
      } catch {
        return;
      }
      if (signal.aborted) return; // 已被取消重发：不用过期报价触发预警

      // 对需要 K 线的代码，懒加载日 K（每天只拉一次）
      const klineCodes = codes.filter((code) =>
        activeRules.some((r) => r.code === code && KLINE_CONDITIONS.includes(r.condition)),
      );
      for (const code of klineCodes) {
        if (signal.aborted) return;
        const cached = klineCache.current.get(code);
        if (cached && cached.date === today) continue;
        try {
          const data = await fetchDailyKLine(code, 120, signal);
          klineCache.current.set(code, { date: today, data });
        } catch {
          // K 线拉取失败，该代码的指标类条件跳过
        }
      }

      // 止损盯守的周K 懒加载（持仓股每天一次；失败当日不再重试，避免轮询风暴）
      for (const p of positions) {
        if (signal.aborted) return;
        const cached = weekCache.current.get(p.code);
        if (cached && cached.date === today) continue;
        try {
          const data = await fetchKLine(p.code, 'week', 320, signal);
          weekCache.current.set(p.code, { date: today, data });
        } catch {
          weekCache.current.set(p.code, { date: today, data: null });
        }
      }
      if (signal.aborted) return;

      // 1) 预警规则评估
      for (const rule of activeRules) {
        if (firedToday.current.get(rule.id) === today) continue;

        const quote = quotes[rule.code];
        const kline = klineCache.current.get(rule.code)?.data ?? null;

        const msg = evaluateRule(rule, quote, kline);
        if (!msg) continue;

        // 触发：写事件（key 同源去重，服务端创建成功即顺带推送）+ 通知 + 冷却
        firedToday.current.set(rule.id, today);
        const ev: AlertEvent = {
          id: `e${Date.now()}_${rule.id}`,
          time: nowTimeStr(),
          code: rule.code,
          name: rule.name,
          level: levelOf(rule.condition),
          message: msg,
          read: false,
        };
        addEvent(ev, `rule|${rule.id}|${today}`);

        // 浏览器通知
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification(`预警触发 · ${rule.name}`, { body: msg });
        }

        // 应用内通知
        antd.notification.open({
          message: `预警触发 · ${rule.name}`,
          description: msg,
          duration: 5,
        });
      }

      // 2) 持仓止损盯守（P2-①）：5s 级判定，事件 key 与服务端同源，双引擎当日只推一次
      for (const p of positions) {
        if (signal.aborted) return;
        const quote = quotes[p.code];
        const week = weekCache.current.get(p.code)?.data;
        if (!quote || !week?.length) continue;

        const weekLive = injectLiveWeek(week, quote.price, today);
        const { state, alerts } = evaluateStopAlerts({
          code: p.code, name: p.name, avgCost: p.avgCost,
          price: quote.price, open: quote.open ?? null, changePct: quote.changePct,
          eng: engineWeeklySignals(weekLive), weekLive,
          prev: stopStates.current.get(p.code) ?? null, today,
        });
        if (state) stopStates.current.set(p.code, state);
        else stopStates.current.delete(p.code);

        for (const a of alerts) {
          const guard = `${p.code}|${a.kind}`;
          if (stopNotified.current.get(guard) === today) continue; // 事件层由服务端 key 去重，本地拦通知层重复
          stopNotified.current.set(guard, today);
          addEvent({
            id: `e${Date.now()}_stop_${p.code}_${a.kind}`,
            time: nowTimeStr(),
            code: p.code,
            name: p.name,
            level: a.level,
            message: a.message,
            read: false,
          }, a.key);

          if ('Notification' in window && Notification.permission === 'granted') {
            new Notification(`止损预警 · ${p.name}`, { body: a.message });
          }
          // 触及/跳空为纪律级事件驻留显示（duration 0 手动关闭），接近提醒 5s 自动关闭
          antd.notification.open({
            message: `止损预警 · ${p.name}`,
            description: a.message,
            duration: a.kind === 'near' ? 5 : 0,
          });
        }
      }
      // 3) 盘中量价异动监测（观察层，设计方案 §2.3）：自选 ∪ 持仓的 A 股
      //    （全球品种无 A 股量比口径、指数只做系统性抑制源，均不入检测范围）
      if (signal.aborted) return;
      if (watchWinCache.current?.date !== today) {
        try {
          const view = await fetchSellProtocol();
          const map: Record<string, WatchWindow> = {};
          for (const s of view.stocks ?? []) {
            if (s.daysSince >= 1 && s.daysSince <= s.windowDays) map[s.code] = { day: s.daysSince, win: s.windowDays };
          }
          watchWinCache.current = { date: today, map };
        } catch {
          watchWinCache.current = { date: today, map: {} }; // 服务未启动/未生成：当日不重试
        }
      }
      const surgeQuotes: Record<string, LiveQuote> = {};
      for (const c of codes) {
        if (c === IDX_ROUTE || isGlobalCode(c)) continue;
        const q = quotes[c];
        if (q) surgeQuotes[c] = q;
      }
      const surges = evaluateSurgeAlerts(
        surgeQuotes,
        quotes[IDX_ROUTE]?.changePct ?? null,
        new Set(positions.map((p) => p.code)),
        watchWinCache.current?.map ?? {},
        new Date(),
        today,
      );
      for (const s of surges) {
        const guard = `${s.code}|${s.dir}`;
        if (surgeNotified.current.get(guard) === today) continue; // 事件层由服务端 key 去重，本地拦通知层重复
        surgeNotified.current.set(guard, today);
        addEvent({
          id: `e${Date.now()}_surge_${s.code}_${s.dir}`,
          time: nowTimeStr(),
          code: s.code,
          name: s.name,
          level: s.level,
          message: s.message,
          read: false,
        }, s.key);

        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification(`异动提醒 · ${s.name}`, { body: s.message });
        }
        antd.notification.open({
          message: `异动提醒 · ${s.name}`,
          description: s.message,
          duration: 5,
        });
      }
    }, 5_000, { active: isMarketOpen });
  }, [rules, addEvent, trades, stocks, fee]);

  return null;
}
