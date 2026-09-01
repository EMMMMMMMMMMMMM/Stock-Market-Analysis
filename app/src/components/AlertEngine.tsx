import { useEffect, useRef } from 'react';
import { useAlerts, type AlertRule, type AlertEvent } from '../stores/alerts';
import { fetchQuotes, fetchDailyKLine, isMarketOpen, type LiveQuote } from '../api/market';
import { startFreshPoll } from '../utils/poll';
import { MACD, KDJ, RSI } from '../core/indicators';
import type { KLineItem } from '../core/types';
import { antd } from '../antd-static';

/** 条件分类：行情类（只需现价）vs 指标类（需日 K 计算） */
const QUOTE_CONDITIONS = ['价格上穿', '价格跌破', '涨跌幅超', '量比异常'];
const KLINE_CONDITIONS = ['MACD 金叉', 'MACD 死叉', 'KDJ 金叉', 'KDJ 死叉', 'RSI 超买', 'RSI 超卖'];

/** 涨停开板需要盘中高低价追踪，暂不支持 */
const UNSUPPORTED = ['涨停开板'];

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
 * 预警引擎：全局轮询，逐条判断启用规则（页面内即时评估）
 * 与服务端常驻引擎并存：事件走同 key 的服务端统一入口，当日同触发只创建/推送一次
 * 挂在 MainLayout 内
 */
export default function AlertEngine() {
  const rules = useAlerts((s) => s.rules);
  const addEvent = useAlerts((s) => s.addEvent);
  const firedToday = useRef<Map<string, string>>(new Map());
  const klineCache = useRef<Map<string, { date: string; data: KLineItem[] }>>(new Map());

  // 请求浏览器通知权限
  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }, []);

  useEffect(() => {
    return startFreshPoll(async (signal) => {
      const activeRules = rules.filter((r) => r.enabled && !UNSUPPORTED.includes(r.condition));
      if (activeRules.length === 0) return;

      const today = todayStr();
      // 清理昨日冷却记录
      for (const [ruleId, date] of firedToday.current) {
        if (date !== today) firedToday.current.delete(ruleId);
      }

      // 收集所有股票代码
      const codes = [...new Set(activeRules.map((r) => r.code))];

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
      if (signal.aborted) return;

      // 逐条评估规则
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
    }, 5_000, { active: isMarketOpen });
  }, [rules, addEvent]);

  return null;
}
