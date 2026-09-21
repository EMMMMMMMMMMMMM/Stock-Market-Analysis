/**
 * 服务端常驻盯盘引擎（P3-1）
 * - 同构加载前端 app/src/core/indicators.ts（Node ≥23.6 原生 TS 类型剥离），信号/分级/做T 与前端单一实现源
 * - 盘中 60s 轮询：预警规则评估 + 止损线盯守（引擎持仓线 live 注入重算 + 静态初始线兜底，设计方案 4.1~4.5）
 *   + 做T 触发线监控（实际持仓 + 引擎持仓中的自选股；当日已触发止损的股票跳过 T 买入提示）
 * - 收盘扫描（交易日 15:05）：周K B/S 信号 + V4.1 分级变动
 *   信号检测用滚动窗口（最近 16 天内、已完成周K 的信号点，跨日持久去重 sigKeys）：
 *   engineWeeklySignals 对"最后一根上的信号"不生成点（需次周K 确认入场），信号点在其入场周
 *   周一首次可计算，滚动窗口保证任意交易日扫描均可捕获（含服务停机补扫）；
 *   分级变动仅在本周最后一个交易日判定（周中 ATR 未定型会抖动）；
 *   B 计划按 3AA 最终生产口径加三道门控：沪深300周线收盘 > MA40、同股不重叠、当前持仓 + 本轮 B 计划 ≤ 8
 * - 盘后日报（15:10）：持仓盯市 + 信号异动 + 自选异动 + 当日交易汇总 → 存档 + 自动日记 + 推送
 * - 分钟数据落盘（15:10 随日报，P2-②）：自选+持仓股当日分时存 data/minutes/{code}/{yyyy-mm-dd}.json，
 *   为 3O ④ 分时级盘中确认价值验证攒数据地基（历史分钟K 仅存 6 周，只能向前积累）
 *   + 历史回补（东财 klt=5 全窗口 ≈31 交易日；东财限流时逐股回退腾讯 mkline ≈6.7 交易日窗口，manualScan('backfill')，
 *     只补缺失/残缺文件——完整文件与 1 分钟精度恒不覆盖，腾讯窗口边缘的残缺 5 分钟日待东财恢复后重抓升级）
 *   + 完整性巡检（15:15，落盘重试窗口之后）：点数 ≥241 且末点 ≥14:55，缺陷自动补写一轮仍缺才发 warn
 * - 事件统一走 deps.emitEvent（key 当日去重 + 推送）；B/S 信号与做T 触发自动生成交易计划（来源标记「引擎」）
 * - 本模块由 index.js 以 createEngine(deps) 注入存储与推送能力，与 HTTP 路由同进程（无跨进程写竞争）
 */
import fs from 'node:fs';
import path from 'node:path';
import * as ind from '../app/src/core/indicators.ts';
import * as ex from '../app/src/core/executionLedger.ts';
import { createSellProtocol } from './sellProtocol.mjs';
import { fetchTencentMinuteK, mkline5ToDayItems } from './tencentMinute.mjs';
import { createRequire } from 'node:module';

const engineRequire = createRequire(import.meta.url);
const { runBatchAnalysis } = engineRequire('./quant/batchAnalyzer.js');

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data');
const MINUTES_DIR = path.join(DATA_DIR, 'minutes');
const HOLIDAYS_FILE = path.join(DATA_DIR, 'holidays.json');

/* ==================== 时间与交易日 ==================== */

/** YYYY-MM-DD（本地时区） */
function dateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** YYYY-MM-DD HH:mm（本地时区） */
function timeStr(d = new Date()) {
  return `${dateStr(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 是否为节假日（holidays.json 缺失/损坏按非节假日处理，误扫描代价低） */
function isHoliday(d) {
  try {
    return JSON.parse(fs.readFileSync(HOLIDAYS_FILE, 'utf8')).includes(dateStr(d));
  } catch {
    return false;
  }
}

/** 是否为 A 股交易日（周一至五且非节假日） */
function isTradingDay(d = new Date()) {
  const day = d.getDay();
  if (day === 0 || day === 6) return false;
  return !isHoliday(d);
}

/** 自 d 起的下一个交易日（不含当日；节假日顺延，交易日历口径） */
function nextTradingDay(d = new Date()) {
  const nd = new Date(d);
  do { nd.setDate(nd.getDate() + 1); } while (!isTradingDay(nd));
  return dateStr(nd);
}

/** 是否处于交易时段（与前端 isMarketOpen 同口径：工作日 9:15~11:30 / 13:00~15:00） */
function isMarketOpen(now = new Date()) {
  const m = now.getHours() * 60 + now.getMinutes();
  return (m >= 555 && m <= 690) || (m >= 780 && m <= 900);
}

/** 今天是否为本周最后一个交易日（明天起到下周一之间无交易日；周K 信号扫描仅在此时生效） */
function isLastTradingDayOfWeek(d = new Date()) {
  for (let i = 1; i <= 4; i++) {
    const nd = new Date(d);
    nd.setDate(nd.getDate() + i);
    const wd = nd.getDay();
    if (wd === 0 || wd === 6) continue;          // 周末无交易
    if (wd <= d.getDay()) break;                 // 已进入下一周
    if (!isHoliday(nd)) return false;            // 本周还有后续交易日
  }
  return true;
}

/** 本周周一的日期串（周K 信号按“信号日期 ≥ 本周一”判定属于本周） */
function mondayOf(ds) {
  const d = new Date(`${ds}T00:00:00`);
  const day = d.getDay();
  d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day));
  return dateStr(d);
}

/** 交易时间字符串 → 时间戳（"YYYY-MM-DD HH:mm" 或 ISO） */
function tsOf(time) {
  return new Date(String(time).replace(' ', 'T')).getTime();
}

/* ==================== 行情与 K 线拉取（服务端直连，无 CORS） ==================== */

/** 路由代码去市场前缀（支持 sh000300 这类指数路由，避免与同码股票混淆） */
function bareCode(code) {
  return String(code).replace(/^(sh|sz|bj)(?=\d{6}$)/, '');
}

/** 6 位代码转市场前缀（与前端 market.ts 同口径；显式路由前缀优先） */
function mktOf(code) {
  const raw = String(code);
  if (/^(sh|sz|bj)\d{6}$/.test(raw)) return raw.slice(0, 2);
  const c = bareCode(raw);
  if (/^92/.test(c)) return 'bj';
  if (/^[569]/.test(c)) return 'sh';
  if (/^[023]/.test(c)) return 'sz';
  if (/^1[568]/.test(c)) return 'sz';
  return 'bj';
}

/** 东财 secid 与腾讯 sym，均保留显式市场前缀消歧能力 */
const secidOf = (code) => `${mktOf(code) === 'sh' ? 1 : 0}.${bareCode(code)}`;
const txSymOf = (code) => `${mktOf(code)}${bareCode(code)}`;

/** 基金代码（ETF/LOF）：东财对其 f2 用三位小数定点 */
const isFundCode = (code) => /^5/.test(code) || /^1[568]/.test(code);

/** 东财行情主机：push2 失败自动回退 push2delay（与前端 emGet 同口径） */
const EM_HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];

/** 带超时的 fetch 文本 */
async function fetchText(url, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 批量实时行情（东财 ulist；停牌/无效条目跳过，全部无效抛错） */
async function fetchQuotes(codes) {
  if (!codes.length) return {};
  const secids = codes.map(secidOf).join(',');
  const pathQ = `/api/qt/ulist.np/get?secids=${secids}&fields=f2,f3,f8,f10,f12,f13,f14,f17`;
  const inputOf = new Map(codes.map((c) => [secidOf(c), c]));
  let firstErr;
  for (const host of EM_HOSTS) {
    try {
      const j = await fetchText(host + pathQ);
      const out = {};
      for (const d of j?.data?.diff ?? []) {
        const input = inputOf.get(`${d.f13}.${d.f12}`);
        if (!input || typeof d.f2 !== 'number' || d.f2 <= 0) continue;
        const code = bareCode(input);
        out[input] = {
          name: String(d.f14 ?? input),
          price: isFundCode(code) ? d.f2 / 1000 : d.f2 / 100,
          changePct: (d.f3 ?? 0) / 100,
          volumeRatio: (d.f10 ?? 0) / 100,
          turnover: (d.f8 ?? 0) / 100,
          open: typeof d.f17 === 'number' && d.f17 > 0 ? (isFundCode(code) ? d.f17 / 1000 : d.f17 / 100) : null,
        };
      }
      if (Object.keys(out).length === 0) throw new Error('行情数据为空');
      return out;
    } catch (e) {
      firstErr ??= e;
    }
  }
  throw firstErr ?? new Error('行情接口不可达');
}

/**
 * 东财 push2his K 线（周K/月K 备源，与前端 market.ts emKLineBySecid 同口径：
 * klt 101日/102周/103月、fqt=1 前复权、日期升序、volume 单位手）
 */
async function emKLine(code, period, count) {
  const klt = { day: 101, week: 102, month: 103 }[period];
  const secid = secidOf(code);
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=${klt}&fqt=1&lmt=${count}&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`;
  const j = await fetchText(url);
  const rows = j?.data?.klines ?? [];
  if (rows.length === 0) throw new Error(`${period}K 数据为空`);
  return rows.map((r) => {
    const [date, open, close, high, low, volume] = r.split(',');
    return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume };
  });
}

/**
 * K 线拉取（腾讯，元素为 [date, open, close, high, low, volume(手)]；导出供验证脚本对拍）。
 * adjust：'qfq' 前复权（引擎周K信号默认，与前端 getK 同口径）；'' 不复权（回补 prevClose 用，
 * 与分钟落盘真实价基准一致——fqkline 复权参数留空即返回不复权）。
 * 周K/月K 腾讯失败时回退东财（与前端同口径）：日线聚合降级不足 V4.1 引擎 64 根暖机 + MACD 收敛，周K 信号会整体消失
 */
export async function fetchKLine(code, period = 'week', count = 320, adjust = 'qfq') {
  const sym = txSymOf(code);
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},${period},,,${count}${adjust === 'qfq' ? ',qfq' : ','}`;
  try {
    const j = await fetchText(url);
    const node = j?.data?.[sym] ?? {};
    const rows = adjust === 'qfq' ? (node[`qfq${period}`] ?? node[period]) : node[period];
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`${period}K 数据为空`);
    return rows.map((r) => ({ date: r[0], open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5] }));
  } catch (err) {
    if (period !== 'day' && adjust === 'qfq') return emKLine(code, period, count);
    throw err;
  }
}

/**
 * 单股当日分时（腾讯 minute 接口，与前端 fetchIntraday 同源同解析——分钟落盘口径零漂移）：
 * - 仅保留 ≤15:00 分钟（腾讯收盘后追加 15:06~15:30 盘后点，混入会堆出尾盘假拉升）
 * - 个股均价 = 累计额/累计量×100（量是手）；科创板（688/689）累计量单位是股不乘 100；
 *   北交所行缺累计额列走分钟价×量 VWAP 兜底（引擎口径仅个股无指数，指数 VWAP 分支不涉及）
 * - volume 为该分钟增量（累计量差分）
 */
export async function fetchMinute(code) {
  const sym = txSymOf(code);
  const j = await fetchText(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${sym}`);
  const node = j?.data?.[sym];
  const rows = node?.data?.data;
  const qt = node?.qt?.[sym];
  if (!Array.isArray(rows) || rows.length === 0 || !qt) throw new Error('分时数据为空');
  const prevClose = +qt[4];
  const liveRows = rows.filter((row) => row.slice(0, 4) <= '1500');
  const isSTAR = /^68[89]/.test(bareCode(code));
  let prevCumVol = 0;
  let cumPV = 0;
  const items = liveRows.map((row) => {
    const [t, p, cumVol, cumAmount] = row.split(' ');
    const price = +p;
    const volume = Math.max(0, +cumVol - prevCumVol);
    prevCumVol = +cumVol;
    const amount = +cumAmount;
    let avg;
    if (+cumVol > 0 && isFinite(amount) && amount > 0) {
      avg = amount / (+cumVol * (isSTAR ? 1 : 100));
    } else {
      cumPV += price * volume;
      avg = +cumVol > 0 ? cumPV / +cumVol : price;
    }
    return { time: `${t.slice(0, 2)}:${t.slice(2)}`, price, avg: +avg.toFixed(3), volume };
  });
  return { prevClose, items };
}

/**
 * 东财历史分钟K（klt=5）拉取：单次请求返回全部保留窗口（约 31 个交易日，每日 48 根；
 * klt=1 仅当日无法回补，5 分钟为最长可用粒度）。行格式："YYYY-MM-DD HH:mm,open,close,high,low,volume(手),amount(元)"
 * 单位对拍（2026-09-02 实测 600519/688981 vs 腾讯分时）：volume 主板/科创板均为手，amount 为元。
 * fqt=0 不复权：与当日腾讯分时落盘（真实成交价）同基准——前复权在窗口内含除权事件时（实测
 * 300750 8-08、601899 8-20），除权日前 price 被调低而 amount/volume 是真实值，VWAP 均价线会与 price 基准错位
 */
export async function fetchMinuteKLine(code) {
  const secid = secidOf(code);
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57&klt=5&fqt=0&end=20500101&lmt=100000`;
  const j = await fetchText(url, 15000);
  const klines = j?.data?.klines;
  if (!Array.isArray(klines) || klines.length === 0) throw new Error('分钟K数据为空');
  return klines;
}

/**
 * klt=5 分钟K → 按天分组 items（与 fetchMinute 同构转换；纯函数导出供验证脚本对拍）：
 * - time 保留东财标签（09:35 首根代表 09:30~09:35 区间，granularity:5 文件按"区间末"语义理解）
 * - price = close；volume = 该根量（手→股：科创板×100 对齐 fetchMinute 口径，主板保持手）
 * - avg = 当日累计额 / (累计量×100)（主板/科创板实测同式成立；北交所无股票不涉及）
 */
export function klt5ToDayItems(code, klines) {
  const isSTAR = /^68[89]/.test(code);
  const days = new Map();
  for (const line of klines) {
    const parts = String(line).split(',');
    const [day, hm] = parts[0].split(' ');
    if (!day || !hm) continue;
    const close = +parts[2];
    const vol = +parts[5];
    const amount = +parts[6];
    let d = days.get(day);
    if (!d) { d = { items: [], cumVol: 0, cumAmt: 0, close }; days.set(day, d); }
    d.cumVol += vol;
    d.cumAmt += amount;
    d.close = close;
    d.items.push({
      time: hm,
      price: close,
      avg: +(d.cumAmt / (d.cumVol * 100)).toFixed(3),
      volume: Math.round(vol * (isSTAR ? 100 : 1)),
    });
  }
  return days;
}

/* ==================== 预警规则评估（与前端 AlertEngine.evaluateRule 逐条同构） ==================== */

const QUOTE_CONDITIONS = ['价格上穿', '价格跌破', '涨跌幅超', '量比异常'];
const KLINE_CONDITIONS = ['MACD 金叉', 'MACD 死叉', 'KDJ 金叉', 'KDJ 死叉', 'RSI 超买', 'RSI 超卖'];
const UNSUPPORTED = ['涨停开板'];

function evaluateRule(rule, quote, kline) {
  const { condition, threshold } = rule;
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
  if (KLINE_CONDITIONS.includes(condition)) {
    if (!kline || kline.length < 35) return null;
    const closes = kline.map((k) => k.close);
    switch (condition) {
      case 'MACD 金叉': {
        const macd = ind.MACD(closes);
        if (macd.goldenCross) return `${rule.name} MACD 金叉（DIF ${macd.dif} 上穿 DEA ${macd.dea}）`;
        return null;
      }
      case 'MACD 死叉': {
        const macd = ind.MACD(closes);
        if (macd.deadCross) return `${rule.name} MACD 死叉（DIF ${macd.dif} 下穿 DEA ${macd.dea}）`;
        return null;
      }
      case 'KDJ 金叉': {
        const cur = ind.KDJ(kline);
        const prev = ind.KDJ(kline.slice(0, -1));
        if (cur.k > cur.d && prev.k <= prev.d) return `${rule.name} KDJ 金叉（K ${cur.k} 上穿 D ${cur.d}）`;
        return null;
      }
      case 'KDJ 死叉': {
        const cur = ind.KDJ(kline);
        const prev = ind.KDJ(kline.slice(0, -1));
        if (cur.k < cur.d && prev.k >= prev.d) return `${rule.name} KDJ 死叉（K ${cur.k} 下穿 D ${cur.d}）`;
        return null;
      }
      case 'RSI 超买': {
        const rsi = ind.RSI(closes);
        if (rsi >= (threshold ?? 70)) return `${rule.name} RSI ${rsi} 超买（≥${threshold ?? 70}）`;
        return null;
      }
      case 'RSI 超卖': {
        const rsi = ind.RSI(closes);
        if (rsi <= (threshold ?? 30)) return `${rule.name} RSI ${rsi} 超卖（≤${threshold ?? 30}）`;
        return null;
      }
    }
  }
  return null;
}

function levelOf(condition) {
  if (condition.includes('死叉') || condition.includes('跌破') || condition.includes('超卖')) return 'warn';
  return 'info';
}

/* ==================== 持仓回放（account.json → 持仓行，口径对齐前端 computePositions） ==================== */

/** 一笔交易税费合计（已存明细锁定，缺失按现行标准估算） */
function feesOfTrade(t) {
  if (t.commission != null) return t.commission + (t.stampTax ?? 0) + (t.transferFee ?? 0);
  const amount = t.price * t.qty;
  const commission = Math.max(amount * 0.00025, 5);
  const stampTax = t.direction === 'sell' ? amount * 0.0005 : 0;
  return commission + stampTax + amount * 0.00001;
}

/** 持仓回放：按时间正序重放买卖，输出净持仓（含移动平均成本与本期首次买入日） */
function replayPositions(trades) {
  const map = new Map();
  const sorted = [...trades].sort((a, b) => tsOf(a.time) - tsOf(b.time));
  for (const t of sorted) {
    const cur = map.get(t.code) ?? { code: t.code, name: t.name, qty: 0, cost: 0, firstBuy: null };
    const fees = feesOfTrade(t);
    if (t.direction === 'buy') {
      if (cur.qty === 0) cur.firstBuy = String(t.time).slice(0, 10);
      cur.cost += t.price * t.qty + fees;
      cur.qty += t.qty;
    } else if (cur.qty > 0) {
      cur.cost -= (cur.cost / cur.qty) * t.qty;
      cur.qty -= t.qty;
    }
    map.set(t.code, cur);
  }
  return [...map.values()].filter((p) => p.qty > 0);
}

/* ==================== 引擎工厂 ==================== */

/**
 * 创建常驻引擎实例
 * deps：loadWatchlist / loadAlerts / emitEvent / sendPushText / loadEngineState / saveEngineState /
 *       loadReports / saveReports / loadAccount / loadWb / saveWb（均由 index.js 注入，同进程单例）
 */
export function createEngine(deps) {
  const {
    loadWatchlist, loadAlerts, emitEvent, sendPushText,
    loadEngineState, saveEngineState, loadReports, saveReports,
    loadAccount, loadWb, saveWb,
  } = deps;

  const status = {
    started: false,
    lastScan: { intraday: null, close: null, report: null, minutes: null },
    stats: { intradayScans: 0, closeScans: 0, reports: 0, events: 0, quoteFails: 0, klineFails: 0, minutesFiles: 0 },
    lastError: null,
    lastCloseResults: null, // 当日收盘扫描结果（信号/分级变动），供盘后日报引用
    lastMinutesResults: null, // 当日分钟落盘结果（成功数/失败清单/轮次），getStatus 透出
  };

  // 分钟落盘当日重试轮次（进程内存即可：重启重置只会多试几轮，文件幂等覆写无副作用）
  let minutesAttempts = { date: '', count: 0 };

  // 周K/日K 按日缓存（当日一次拉取；失败 10 分钟后重试）
  const kCache = new Map();

  async function getK(code, period, count = 320) {
    const today = dateStr();
    let slot = kCache.get(code);
    if (!slot || slot.date !== today) { slot = { date: today }; kCache.set(code, slot); }
    const cached = slot[period];
    if (Array.isArray(cached)) return cached;
    if (cached && cached.err && Date.now() - cached.at < 600_000) return null;
    try {
      const data = await fetchKLine(code, period, count);
      slot[period] = data;
      return data;
    } catch (err) {
      slot[period] = { err: err.message, at: Date.now() };
      status.stats.klineFails++;
      return null;
    }
  }

  /**
   * 引擎生成交易计划（P3-3：写入 workbench.json plans，来源标记「引擎」）
   * exec（P2 执行偏差台账）：{ sigClose, execDate, signalDate, signalScope } 结构化字段，
   * 供前端台账计算滑点（sigClose 必须传信号K线真实收盘价，禁止误用 SignalPoint.price 绘图标注价；
   * signalDate 为信号K线归属日，tick 补跑等场景计划创建日可晚于信号日，不得用 date 冒充）
   */
  function addEnginePlan(code, name, signalType, text, exec = {}) {
    const db = loadWb();
    db.plans.unshift({
      id: `eng-${Date.now()}-${code}`,
      text, code, codeName: name,
      done: false, date: dateStr(),
      createdAt: new Date().toISOString(),
      source: 'engine', signalType,
      ...(exec.sigClose != null ? { sigClose: +exec.sigClose.toFixed(3) } : {}),
      ...(exec.execDate ? { execDate: exec.execDate } : {}),
      ...(exec.signalDate ? { signalDate: exec.signalDate } : {}),
      ...(exec.signalScope ? { signalScope: exec.signalScope } : {}),
    });
    saveWb(db);
  }

  /**
   * 待锁开盘价的计划代码（P2 execOpen 覆盖边界修复）：
   * execDate=今日且尚无 execOpen 的引擎计划代码——可能既不在自选也无持仓（如协议 S 新计划），
   * 盘中扫描与盘后日报拉行情前并入 codes，保证 server 侧自洽，不依赖前端 Account 页补锁
   */
  function pendingExecOpenCodes(today = dateStr()) {
    const db = loadWb();
    const codes = new Set();
    for (const p of db.plans) {
      if (p.source !== 'engine' || p.execDate !== today || p.execOpen != null || !p.code) continue;
      codes.add(p.code);
    }
    return [...codes];
  }

  /**
   * 执行日开盘价快照（P2 开盘价闭环约束）：
   * execDate=今日且尚无 execOpen 的引擎计划，行情首次可见 open 即锁定（幂等，不回算历史）
   * 盘中 60s 轮询与 15:10 日报双落点兜底；当日 quote.open 全天恒定，晚开机也能锁到
   */
  function lockExecOpens(quotes) {
    const today = dateStr();
    const db = loadWb();
    let n = 0;
    for (const p of db.plans) {
      if (p.source !== 'engine' || p.execDate !== today || p.execOpen != null) continue;
      const open = quotes?.[p.code]?.open;
      if (open != null && open > 0) { p.execOpen = +open.toFixed(3); n++; }
    }
    if (n > 0) saveWb(db);
    return n;
  }

  /** 代码 → 名称（自选股优先，持仓兜底） */
  function nameOf(code, watch, positions) {
    return watch.find((s) => s.code === code)?.name
      ?? positions.find((p) => p.code === code)?.name
      ?? code;
  }

  /** 卖出协议引擎（15:12：轮动状态 + 资金流档案落盘 + S 信号协议扫描，实现见 sellProtocol.mjs） */
  const sellProto = createSellProtocol({
    fetchKLine,
    loadWatchlist,
    getPositions: () => replayPositions(loadAccount().trades),
    emitEvent,
    addEnginePlan,
    loadEngineState,
    saveEngineState,
    nextTradingDay,   // P2 台账：协议 S 计划的预期执行日按交易日历推算
  });

  /* ---------------- 止损线盯守（设计方案 4.1~4.3）：引擎持仓线 + 静态初始线兜底 ---------------- */

  const STOP_NEAR_PCT = 2;  // 接近预警阈值 %（设计方案 4.3 可调参数，默认 2）
  const STATIC_ATR = 2.5;   // ③静态初始线：入场均价 − 2.5×周ATR14（与 P3 仓位计算器缺省口径一致）

  /** 当日止损触发股（跨周期保留至当日结束：当日后续做T 买入提示一律跳过，止损纪律优先） */
  const stopHitByDay = new Map();

  /**
   * 止损盯守单轮（设计方案 4.5）：三源合并——①②引擎持仓线（live 注入重算，棘轮只升不降）
   * + ③用户实际持仓但无引擎线的静态初始线；复用本轮已拉取的 quotes 与周K（kCache 命中，零新增请求）
   * 返回 { watched, fired, hitSet }；hitSet 供做T 块跳过当日已止损股的买入提示
   */
  async function scanStops(today, quotes, positions, watch) {
    for (const d of stopHitByDay.keys()) if (d !== today) stopHitByDay.delete(d);
    const hitSet = stopHitByDay.get(today) ?? new Set();
    stopHitByDay.set(today, hitSet);

    const es = loadEngineState();
    if (!es.stopWatch || typeof es.stopWatch !== 'object') es.stopWatch = {};
    const posByCode = new Map(positions.map((p) => [p.code, p]));
    const stopCodes = [...new Set([...watch.map((s) => s.code), ...positions.map((p) => p.code)])];
    let fired = 0;
    let watched = 0;

    /** 跌停附注（limitDownPctOf 与前端 AlertEngine 共用 core/indicators.ts，单一实现源） */
    const limitNote = (code, name, quote) => {
      const ld = ind.limitDownPctOf(code, name);
      return ld != null && quote.changePct <= -ld + 0.02 ? '｜已跌停，止损单或无法成交，需排队卖出' : '';
    };

    for (const code of stopCodes) {
      const quote = quotes[code];
      if (!quote) continue;
      const week = await getK(code, 'week', 320);
      if (!week) continue;
      const name = nameOf(code, watch, positions);
      const pos = posByCode.get(code) ?? null;
      const weekLive = ind.injectLiveWeek(week, quote.price, today);
      const eng = ind.engineWeeklySignals(weekLive);
      const prev = es.stopWatch[code] ?? null;

      // ③静态初始线盯守（每轮重算，无棘轮无跨周期状态；仅在引擎线缺失时启用，key 与引擎线同模式当日去重）
      const watchStatic = async () => {
        const ratio = ind.atrRatioOf(weekLive);
        const avgCost = pos && pos.qty > 0 ? pos.cost / pos.qty : 0;
        if (ratio == null || !(avgCost > 0)) return;
        const stop = +(avgCost - STATIC_ATR * ratio * quote.price).toFixed(2);
        if (!(stop > 0)) return;
        const distPct = +(((quote.price - stop) / quote.price) * 100).toFixed(2);
        const kind = quote.open != null && quote.open <= stop ? 'gap'
          : quote.price <= stop ? 'hit'
          : distPct <= STOP_NEAR_PCT ? 'near' : null;
        if (!kind) return;
        if (kind !== 'near') hitSet.add(code);
        const tag = '静态初始线，未含保本/追踪上移';
        const msg = kind === 'gap'
          ? `【止损·跳空】${name} 开盘 ${quote.open.toFixed(2)} 跳空跌破静态止损线 ${stop}（入场均价 − 2.5×周ATR14，${tag}），请开盘离场${limitNote(code, name, quote)}`
          : kind === 'hit'
            ? `【止损】${name} 现价 ${quote.price.toFixed(2)} 跌破静态止损线 ${stop}（入场均价 − 2.5×周ATR14，${tag}），请按纪律离场${limitNote(code, name, quote)}`
            : `【止损·接近】${name} 现价 ${quote.price.toFixed(2)} 距静态止损线 ${stop} 仅 ${distPct}%，请预备离场挂单（${tag}）`;
        const r = await emitEvent({
          key: `stop|${code}|${kind}|${today}`,
          event: {
            id: `e${Date.now()}_stops_${code}_${kind}`, time: timeStr(),
            code, name, level: kind === 'near' ? 'warn' : 'critical',
            message: msg, read: false,
          },
        });
        if (r.created) {
            fired++; status.stats.events++;
            if (kind !== 'near') {
              addEnginePlan(code, name, 'S',
                `【引擎·止损】${name}(${code}) 现价跌破静态止损线 ${stop}（入场均价 − 2.5×周ATR14），按纪律离场评估`,
                { sigClose: quote.price, execDate: nextTradingDay(), signalScope: 'stop' });
            }
          }
      };

      // ①②引擎持仓线：openTrade live 注入重算（含 1R 保本、2R 追踪上移）；触及瞬间回放平仓、state 棘轮保留触线前值
      if (eng.openTrade || prev) {
        watched++;
        const { state, action } = ind.stopWatchStep(prev, {
          open: eng.openTrade, trades: eng.trades, price: quote.price, today,
          nearPct: STOP_NEAR_PCT, todayOpen: quote.open,
        });
        if (state) es.stopWatch[code] = state;
        else delete es.stopWatch[code];

        const held = !!pos;
        const note = held ? '' : '（引擎口径持仓，你未持有此股）';
        if (action.kind === 'gap' || action.kind === 'hit') {
          hitSet.add(code);
          const gap = action.kind === 'gap';
          const msg = gap
            ? `【止损·跳空】${name} 开盘 ${action.open.toFixed(2)} 跳空跌破止损线 ${action.stop}（2.5ATR 追踪止损），引擎口径按开盘价执行，请开盘离场${limitNote(code, name, quote)}${note}`
            : action.replay
              ? `【止损·补记】${name} 本周已触发止损离场（${eng.trades[eng.trades.length - 1]?.exitReason ?? '止损'}），停机期间发生，仅入库补记`
              : `【止损】${name} 现价 ${quote.price.toFixed(2)} 跌破止损线 ${action.stop}（2.5ATR 追踪止损${eng.openTrade && action.stop >= eng.openTrade.entryPrice ? '，已上移至保本/追踪线' : ''}），请按纪律离场${limitNote(code, name, quote)}${note}`;
          const r = await emitEvent({
            key: action.replay ? undefined : `stop|${code}|${gap ? 'gap' : 'hit'}|${today}`,
            event: {
              id: `e${Date.now()}_stop_${code}_${gap ? 'gap' : action.replay ? 'replay' : 'hit'}`, time: timeStr(),
              code, name, level: action.replay ? 'info' : held ? 'critical' : 'info',
              message: msg, read: false,
            },
          });
          if (r.created) {
            fired++; status.stats.events++;
            if (held && !action.replay) {
              addEnginePlan(code, name, 'S',
                `【引擎·止损】${name}(${code}) 现价跌破引擎止损线 ${action.stop}（2.5ATR 追踪止损${eng.openTrade && action.stop >= eng.openTrade.entryPrice ? '，已上移至保本/追踪线' : ''}），按纪律离场评估`,
                { sigClose: quote.price, execDate: nextTradingDay(), signalScope: 'stop' });
            }
          }
        } else if (action.kind === 'near') {
          const r = await emitEvent({
            key: `stop|${code}|near|${today}`,
            event: {
              id: `e${Date.now()}_stop_${code}_near`, time: timeStr(),
              code, name, level: held ? 'warn' : 'info',
              message: `【止损·接近】${name} 现价 ${quote.price.toFixed(2)} 距止损线 ${action.stop} 仅 ${action.distPct}%，请预备离场挂单${note}`,
              read: false,
            },
          });
          if (r.created) { fired++; status.stats.events++; }
        }

        // 引擎线缺失（止损已平仓/无引擎持仓）且用户实际持有 → ③静态线兜底；本周期已判触及的不再叠加
        if (!eng.openTrade && pos && action.kind !== 'hit') await watchStatic();
      } else if (pos) {
        watched++;
        await watchStatic();
      }
    }

    saveEngineState(es);
    return { watched, fired, hitSet };
  }

  /* ---------------- 盘中扫描：预警规则 + 做T 触发线 ---------------- */
  async function scanIntraday() {
    const today = dateStr();
    const rules = loadAlerts().rules.filter((r) => r.enabled && !UNSUPPORTED.includes(r.condition));
    const positions = replayPositions(loadAccount().trades);
    const watch = loadWatchlist().stocks;

    const codes = [...new Set([
      ...watch.map((s) => s.code),
      ...positions.map((p) => p.code),
      ...rules.map((r) => r.code),
      ...pendingExecOpenCodes(today),   // P2：待锁开盘价计划可能不在自选/持仓，拉行情前并入保 server 自洽
    ])];
    if (codes.length === 0) {
      status.lastScan.intraday = new Date().toISOString();
      return { skipped: '无自选/持仓/规则/待执行计划' };
    }

    let quotes = {};
    try {
      quotes = await fetchQuotes(codes);
    } catch (err) {
      status.stats.quoteFails++;
      status.lastError = `行情拉取失败：${err.message}`;
      status.lastScan.intraday = new Date().toISOString();
      return { error: status.lastError };
    }

    // P2 执行偏差台账：执行日开盘价快照（execDate=今日的引擎计划首次见到 open 即锁定）
    lockExecOpens(quotes);

    let fired = 0;

    // 1) 预警规则评估（与前端 AlertEngine 同构；key 同源，双引擎当日只触发一次）
    for (const rule of rules) {
      const quote = quotes[rule.code];
      const kline = KLINE_CONDITIONS.includes(rule.condition) ? await getK(rule.code, 'day', 120) : null;
      const msg = evaluateRule(rule, quote, kline);
      if (!msg) continue;
      const r = await emitEvent({
        key: `rule|${rule.id}|${today}`,
        event: {
          id: `e${Date.now()}_${rule.id}`, time: timeStr(),
          code: rule.code, name: rule.name,
          level: levelOf(rule.condition), message: msg, read: false,
        },
      });
      if (r.created) { fired++; status.stats.events++; }
    }

    // 2) 止损线盯守（设计方案 4.1~4.5）：先于做T 执行——止损纪律优先，当日触发止损的股票跳过 T 买入提示
    const stops = await scanStops(today, quotes, positions, watch);

    // 3) 做T 触发线监控：实际持仓 + 引擎持仓中的自选股（周K openTrade 提供锚定起点）
    const tEntries = [];
    for (const p of positions) tEntries.push({ code: p.code, entryDate: p.firstBuy });
    for (const s of watch) {
      const week = await getK(s.code, 'week', 320);
      if (!week) continue;
      const open = ind.engineWeeklySignals(week).openTrade;
      if (open) tEntries.push({ code: s.code, entryDate: open.entryDate });
    }

    let tFired = 0;
    for (const { code, entryDate } of tEntries) {
      const quote = quotes[code];
      if (!quote || !entryDate) continue;
      const week = await getK(code, 'week', 320);
      if (!week) continue;
      const tier = ind.tier41(ind.atrRatioOf(week), ind.isEtfCode(code));
      if (!tier.tOn) continue; // C 级免T
      const day = await getK(code, 'day', 320);
      if (!day) continue;
      const t = ind.tOverlay(day, entryDate);
      if (!t) continue;
      const name = nameOf(code, watch, positions);

      // T 买入触发：盘中现价触及触发线（锚 × 97%，k3/j5 为 2026-09-01 起 V4.1 正式方案）；
      // 当日已触发止损的股票跳过买入提示（设计方案 4.3：止损纪律优先，跌到锚×97% 场景两者易同时满足）
      if (quote.price <= t.triggerPrice && !stops.hitSet.has(code)) {
        const r = await emitEvent({
          key: `t|${code}|buy|${today}`,
          event: {
            id: `e${Date.now()}_t_${code}`, time: timeStr(),
            code, name, level: 'info',
            message: `【做T】${name} 现价 ${quote.price.toFixed(2)} 触及 T 买入触发线 ${t.triggerPrice}（锚 ${t.anchor} × 97%，正式 T 单位 w=${ind.PRODUCTION_T_WEIGHT}）`,
            read: false,
          },
        });
        if (r.created) {
          tFired++; status.stats.events++;
          addEnginePlan(code, name, 'T-buy',
            `【引擎·做T】${name}(${code}) 现价触及 T 买入触发线 ${t.triggerPrice}，可挂 w=${ind.PRODUCTION_T_WEIGHT} 的 T 买单（锚定 ${t.anchor}，回落 3% 接刀）`);
        }
      }
      // T 卖出触发：持有 T 单位且现价达到目标卖价（买价 × 105%）
      else if (t.buyPrice != null && t.targetPrice != null && quote.price >= t.targetPrice) {
        const r = await emitEvent({
          key: `t|${code}|sell|${today}`,
          event: {
            id: `e${Date.now()}_ts_${code}`, time: timeStr(),
            code, name, level: 'info',
            message: `【做T】${name} 现价 ${quote.price.toFixed(2)} 达到 T 目标卖价 ${t.targetPrice}（买价 ${t.buyPrice} +5%），可卖出 T 单位`,
            read: false,
          },
        });
        if (r.created) {
          tFired++; status.stats.events++;
          addEnginePlan(code, name, 'T-sell',
            `【引擎·做T】${name}(${code}) 现价达 T 目标卖价 ${t.targetPrice}，可卖出 T 单位（买价 ${t.buyPrice}）`);
        }
      }
    }

    status.stats.intradayScans++;
    status.lastScan.intraday = new Date().toISOString();
    return {
      codes: codes.length, rules: rules.length, fired,
      stopWatched: stops.watched, stopFired: stops.fired,
      tWatched: tEntries.length, tFired,
    };
  }

  /* ---------------- 收盘扫描：周K 信号 + 分级变动 ---------------- */
  async function scanClose(force = false) {
    const today = dateStr();
    const positions = replayPositions(loadAccount().trades);
    const watch = loadWatchlist().stocks;
    const codes = [...new Set([...watch.map((s) => s.code), ...positions.map((p) => p.code)])];
    const es = loadEngineState();
    if (!Array.isArray(es.sigKeys)) es.sigKeys = [];
    const results = { signals: [], rejectedSignals: [], tierChanges: [] };
    // 分级变动仅在“本周最后一个交易日”判定（周中 ATR 未定型会抖动）
    const weekFinal = force || isLastTradingDayOfWeek();
    // 信号检测滚动窗口：仅已完成周K 的信号点（p.date < 本周一；形成中周K 按当天滚动标记日期，
    // 且最后一根上的信号本就不生成点），16 天回看覆盖“上周信号 + 停机整周后的补扫”
    const weekStart = mondayOf(today);
    const since = new Date();
    since.setDate(since.getDate() - 16);
    const sinceStr = dateStr(since);
    const indexWeek = await getK(ind.PRODUCTION_MARKET_INDEX_CODE, 'week', 320);
    const holdingCodes = new Set(positions.map((p) => p.code));
    let approvedB = 0;

    for (const code of codes) {
      const week = await getK(code, 'week', 320);
      if (!week) continue;
      const name = nameOf(code, watch, positions);

      {
        const sig = ind.engineWeeklySignals(week);
        for (const p of sig.points) {
          if (p.date < sinceStr || p.date >= weekStart) continue; // 回看窗口内且属已完成周K
          const sigKey = `sig|${code}|${p.type}|${p.date}`;
          if (es.sigKeys.includes(sigKey)) continue; // 跨日持久去重：同一信号终身只推一次
          const isB = p.type === 'B';
          let rejectNote = '';
          if (isB) {
            if (!indexWeek) {
              const r = await emitEvent({
                key: `${sigKey}|ma40-missing|${today}`,
                event: {
                  id: `e${Date.now()}_sig_${code}_B_ma40_missing`, time: timeStr(),
                  code, name, level: 'warn',
                  message: `【周K信号·暂缓】${name} ${p.date} 出现 B 信号（${p.reason}），但沪深300周线 MA40 数据暂不可用，本轮不生成入场计划`,
                  read: false,
                },
              });
              if (r.created) {
                status.stats.events++;
                results.rejectedSignals.push({ code, name, type: p.type, date: p.date, reason: p.reason, reject: '沪深300 MA40 数据缺失，暂缓 B 计划' });
              }
              continue;
            }
            const gate = ind.marketMa40Gate(indexWeek, p.date);
            if (!gate.ok) rejectNote = gate.reason;
            else if (holdingCodes.has(code)) rejectNote = `当前账户已持有 ${name}，同股不重叠，生产口径不重复开仓`;
            else if (positions.length + approvedB >= ind.PRODUCTION_MAX_POSITIONS) {
              rejectNote = `组合容量已满（当前持仓 ${positions.length} 只 + 本轮已通过 ${approvedB} 只，生产上限 ${ind.PRODUCTION_MAX_POSITIONS} 只）`;
            }
          }
          const r = await emitEvent({
            key: `${sigKey}|${today}`, // 当日 key 供 emitEvent 双引擎去重；跨日由 sigKeys 把关
            event: {
              id: `e${Date.now()}_sig_${code}_${p.type}`, time: timeStr(),
              code, name, level: isB && rejectNote ? 'warn' : isB ? 'info' : 'warn',
              message: isB
                ? rejectNote
                  ? `【周K信号·放弃】${name} ${p.date} 出现 B 候选（${p.reason}），生产口径不入场：${rejectNote}`
                  : `【周K信号】${name} ${p.date} 出现 B 信号（${p.reason}），生产口径：次周开盘入场；当前/预排仓位 ${positions.length + approvedB + 1}/${ind.PRODUCTION_MAX_POSITIONS}`
                : `【周K信号】${name} ${p.date} 引擎退出：${p.reason}`,
              read: false,
            },
          });
          if (r.created) {
            es.sigKeys.push(sigKey);
            if (es.sigKeys.length > 500) es.sigKeys.splice(0, es.sigKeys.length - 500);
            status.stats.events++;
            if (isB && rejectNote) {
              results.rejectedSignals.push({ code, name, type: p.type, date: p.date, reason: p.reason, reject: rejectNote });
            } else {
              results.signals.push({ code, name, type: p.type, date: p.date, reason: p.reason });
              if (isB) {
                approvedB++;
                holdingCodes.add(code);
              }
              // P2 执行偏差台账：sigClose 取信号根周K真实收盘（SignalPoint.price 是绘图标注价，禁用）
              const sigClose = week.find((k) => k.date === p.date)?.close;
              addEnginePlan(code, name, p.type,
                isB
                  ? `【引擎·B信号】${name}(${code}) ${p.date} 周K ${p.reason}，生产口径已通过沪深300 MA40 与 N=${ind.PRODUCTION_MAX_POSITIONS} 容量门控，次周开盘入场评估`
                  : `【引擎·S信号】${name}(${code}) ${p.date} 引擎退出（${p.reason}），评估减仓`,
                { sigClose, execDate: nextTradingDay(), signalDate: p.date, signalScope: 'weekly' });
            }
          }
        }
      }

      // 分级变动（以上次收盘扫描为基准；首见不报）
      const tier = ind.tier41(ind.atrRatioOf(week), ind.isEtfCode(code));
      if (weekFinal) {
        const prev = es.lastGrades[code];
        if (prev && prev !== tier.level) {
          const upgrade = tier.level < prev; // A < B < C，字母序即质量序
          const r = await emitEvent({
            key: `tier|${code}|${today}`,
            event: {
              id: `e${Date.now()}_tier_${code}`, time: timeStr(),
              code, name, level: upgrade ? 'info' : 'warn',
              message: `【分级变动】${name} ${prev}级 → ${tier.level}级（atrRatio ${tier.atrRatio ?? '—'}），${upgrade ? '波动收敛' : '波动放大'}`,
              read: false,
            },
          });
          if (r.created) {
            status.stats.events++;
            results.tierChanges.push({ code, name, from: prev, to: tier.level });
          }
        }
        es.lastGrades[code] = tier.level;
      }
    }

    es.closeScanDate = today;
    saveEngineState(es);
    status.lastCloseResults = { date: today, ...results };
    status.stats.closeScans++;
    status.lastScan.close = new Date().toISOString();

    // 观察层：异步触发 AI 批量分析流水线（不可变快照建档与排雷诊断，零介入交易规则）
    try {
      const candidatePlans = loadWb().plans.filter((p) => p.date === today && p.source === 'engine' && !p.aiSnapshotId);
      if (candidatePlans.length > 0) {
        runBatchAnalysis(candidatePlans, { tradeDate: today }).catch((err) => {
          console.error('[engine] 收盘 AI 批量分析异步降级:', err.message);
        });
      }
    } catch (err) {
      console.error('[engine] 触发 AI 批量分析失败（观察层异常不阻塞主流程）:', err.message);
    }

    return { codes: codes.length, weekFinal, signals: results.signals.length, rejectedSignals: results.rejectedSignals.length, tierChanges: results.tierChanges.length };
  }

  /* ---------------- 盘后日报 ---------------- */

  const fmtMoney = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;

  /** 上月月份串（'YYYY-MM' → 前一月） */
  const prevMonthOf = (ym) => {
    const [y, m] = ym.split('-').map(Number);
    return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  };

  /**
   * P2 执行偏差月度摘要（纯文本 5~8 行，每月首交易日盘后日报附上月）：
   * 复用前端 core/executionLedger.ts 单一口径（Node 原生 TS 剥离同构加载，禁止复制 JS 口径）
   */
  function execMonthlySummaryText(month) {
    const m = ex.summarizeExecMonthly(ex.computeExecLedger(loadWb().plans, loadAccount().trades))
      .find((x) => x.month === month);
    if (!m || m.total === 0) return `**执行偏差（${month}）**：无入账计划（台账 2026-09 起前向积累）`;
    const sign = (v) => `${v >= 0 ? '+' : ''}${v}`;
    const slipLine = (s, label) => s && s.n > 0
      ? `- ${label}滑点：均值 ${sign(s.slipMean)}bp · 中位 ${sign(s.slipMedian)}bp · P90 ${sign(s.slipP90)}bp（n=${s.n}）`
      : null;
    return [
      `**执行偏差（${month}）**：入账 ${m.total} 笔（待执行 ${m.byStatus.pending} · 已成交 ${m.byStatus.filled} · 部分 ${m.byStatus.partial} · 未成交 ${m.byStatus.missed + m.byStatus.blocked}）`,
      slipLine(m.buy, '买入'),
      slipLine(m.sell, '卖出'),
      `- 未成交率 ${m.missRate != null ? `${m.missRate}%` : '—'} · 延迟均值 ${m.delayMean != null ? `${m.delayMean} 天` : '—'} · 滑点成本 ${m.merged.costYuan != null ? `${m.merged.costYuan.toFixed(2)} 元` : '—'}`
        + (m.topSlip ? `（Top1：${m.topSlip.code} ${sign(m.topSlip.slipBp)}bp / ${m.topSlip.costYuan.toFixed(2)} 元）` : ''),
    ].filter(Boolean).join('\n');
  }

  /** 日报正文（markdown，推送与自动日记共用） */
  function reportText(r) {
    const L = [];
    L.push(`**持仓盯市**：当日盈亏 ${fmtMoney(r.dayPnl)} 元 · 持仓累计 ${fmtMoney(r.totalPnl)} 元（${r.positions.length} 只）`);
    for (const p of r.positions) {
      L.push(`- ${p.name}(${p.code}) 现价 ${p.price.toFixed(2)} · 当日 ${p.dayPnl != null ? fmtMoney(p.dayPnl) : '—'} · 累计 ${p.totalPnl != null ? fmtMoney(p.totalPnl) : '—'}`
        + `${p.tier ? ` · ${p.tier}级` : ''}${p.stopDistPct != null ? ` · 距止损 ${p.stopDistPct}%` : ''}`);
    }
    if (r.signals.length > 0) {
      L.push('');
      L.push('**信号异动**：');
      for (const s of r.signals) L.push(`- ${s.name}(${s.code}) ${s.type} 信号 ${s.date}：${s.reason}`);
    }
    if ((r.rejectedSignals ?? []).length > 0) {
      L.push('');
      L.push('**信号放弃**：');
      for (const s of r.rejectedSignals) L.push(`- ${s.name}(${s.code}) ${s.type} 候选 ${s.date}：${s.reject}`);
    }
    if (r.tierChanges.length > 0) {
      L.push('');
      L.push('**分级变动**：');
      for (const t of r.tierChanges) L.push(`- ${t.name}(${t.code}) ${t.from}级 → ${t.to}级`);
    }
    if (r.watchUp.length > 0 || r.watchDown.length > 0) {
      L.push('');
      L.push(`**自选异动**：领涨 ${r.watchUp.map((w) => `${w.name} ${w.changePct >= 0 ? '+' : ''}${w.changePct.toFixed(2)}%`).join('、') || '—'}`
        + `；领跌 ${r.watchDown.map((w) => `${w.name} ${w.changePct.toFixed(2)}%`).join('、') || '—'}`);
    }
    L.push('');
    L.push(`**当日交易**：${r.trades.length} 笔${r.trades.length > 0 ? '：' + r.trades.map((t) => `${t.direction === 'buy' ? '买' : '卖'} ${t.name} ${t.qty}股@${t.price}`).join('；') : ''}`);
    L.push(`**预警触发**：${r.alertCount} 条${r.alertSamples.length > 0 ? `（${r.alertSamples.join('；')}）` : ''}`);
    if (r.execSummary) {
      L.push('');
      L.push(r.execSummary);
    }
    return L.join('\n');
  }

  async function genReport() {
    const today = dateStr();
    const { trades } = loadAccount();
    const positions = replayPositions(trades);
    const watch = loadWatchlist().stocks;
    const codes = [...new Set([
      ...positions.map((p) => p.code),
      ...watch.map((s) => s.code),
      ...pendingExecOpenCodes(today),   // P2：待锁开盘价计划可能不在自选/持仓，拉行情前并入保 server 自洽
    ])];

    let quotes = {};
    try {
      quotes = await fetchQuotes(codes);
    } catch (err) {
      status.stats.quoteFails++;
      status.lastError = `日报行情拉取失败：${err.message}`;
    }

    // P2 执行偏差台账：执行日开盘价快照兜底锁定（盘中已锁定的幂等跳过；行情失败不锁）
    if (Object.keys(quotes).length > 0) lockExecOpens(quotes);

    // P2 月度摘要：本月首次生成日报时附上月执行偏差（lastExecSummaryMonth 棘轮防重）
    const es = loadEngineState();
    const month = today.slice(0, 7);
    const execSummary = es.lastExecSummaryMonth !== month
      ? execMonthlySummaryText(prevMonthOf(month))
      : null;
    if (execSummary) es.lastExecSummaryMonth = month;

    // 持仓盯市（含分级与距止损）
    const posRows = [];
    for (const p of positions) {
      const q = quotes[p.code];
      const week = await getK(p.code, 'week', 320);
      const tier = week ? ind.tier41(ind.atrRatioOf(week), ind.isEtfCode(p.code)) : null;
      const open = week ? ind.engineWeeklySignals(week).openTrade : null;
      const price = q?.price ?? 0;
      const avgCost = p.qty > 0 ? p.cost / p.qty : 0;
      posRows.push({
        code: p.code, name: p.name, qty: p.qty,
        price, avgCost: +avgCost.toFixed(3),
        dayPnl: q ? +(price * p.qty * q.changePct / 100).toFixed(2) : null,
        totalPnl: price > 0 ? +((price - avgCost) * p.qty).toFixed(2) : null,
        tier: tier?.level ?? null,
        stop: open?.stop ?? null,
        stopDistPct: open?.stop != null && price > 0 ? +(((price - open.stop) / price) * 100).toFixed(1) : null,
      });
    }
    const dayPnl = +posRows.reduce((a, r) => a + (r.dayPnl ?? 0), 0).toFixed(2);
    const totalPnl = +posRows.reduce((a, r) => a + (r.totalPnl ?? 0), 0).toFixed(2);

    // 自选异动（涨跌幅前后三）
    const watchRows = watch
      .map((s) => ({ code: s.code, name: s.name, changePct: quotes[s.code]?.changePct ?? null }))
      .filter((w) => w.changePct != null)
      .sort((a, b) => b.changePct - a.changePct);

    // 预警与当日交易
    const eventsToday = loadAlerts().events.filter((e) => String(e.time ?? '').startsWith(today));
    const tradesToday = trades
      .filter((t) => String(t.time ?? '').startsWith(today))
      .map((t) => ({ code: t.code, name: t.name, direction: t.direction, price: t.price, qty: t.qty, amount: +(t.price * t.qty).toFixed(2) }));

    // 信号异动取当日收盘扫描结果（服务重启导致缺失时为空）
    const closeRes = status.lastCloseResults?.date === today
      ? status.lastCloseResults
      : { signals: [], rejectedSignals: [], tierChanges: [] };

    const report = {
      date: today, createdAt: new Date().toISOString(),
      positions: posRows, dayPnl, totalPnl,
      signals: closeRes.signals, tierChanges: closeRes.tierChanges,
      watchUp: watchRows.slice(0, 3), watchDown: watchRows.slice(-3).reverse(),
      alertCount: eventsToday.length,
      alertSamples: eventsToday.slice(0, 5).map((e) => `${e.time} ${e.message}`),
      trades: tradesToday,
      execSummary,
    };

    // 存档（按日期 upsert，保留最近 90 期）
    saveReports([report, ...loadReports().filter((r) => r.date !== today)].slice(0, 90));

    // 自动日报写入工作台交易日记（source: 'auto'，与手写日记并存不覆盖）
    const wb = loadWb();
    const idx = wb.diaries.findIndex((d) => d.date === today && d.source === 'auto');
    const diary = {
      id: idx >= 0 ? wb.diaries[idx].id : `auto-${today}`,
      date: today, mood: 'calm',
      pnlAttribution: `自动盯市：当日盈亏 ${fmtMoney(dayPnl)} 元 · 持仓累计 ${fmtMoney(totalPnl)} 元 · 当日成交 ${tradesToday.length} 笔 · 预警 ${eventsToday.length} 条`,
      review: reportText(report),
      createdAt: new Date().toISOString(),
      source: 'auto',
    };
    if (idx >= 0) wb.diaries[idx] = diary;
    else wb.diaries.unshift(diary);
    wb.diaries.sort((a, b) => (a.date < b.date ? 1 : -1));
    saveWb(wb);

    // 推送（未开启时仅存档；发送失败不抛错）
    await sendPushText(`StockRadar 盘后日报 ${today}`, reportText(report));

    es.lastReportDate = today;
    saveEngineState(es);
    status.stats.reports++;
    status.lastScan.report = new Date().toISOString();
    return { date: today, positions: posRows.length, signals: report.signals.length, alertCount: report.alertCount, trades: tradesToday.length };
  }

  /* ---------------- 分钟数据落盘（P2-②） ---------------- */

  /**
   * 自选+持仓股当日分时存 data/minutes/{code}/{yyyy-mm-dd}.json（15:10 随日报触发）。
   * - items 与前端 IntradayItem 同构（time/price/avg/volume），prevClose 提到顶层省冗余，
   *   未来验证可直接 intradaySignals(items) 回放
   * - 单股失败不阻塞其余；全量成功或第 5 轮后才标记当日完成（分钟级重试防数据源抖动 + 防故障时空转）
   * - 文件幂等覆写：重试轮对已成功股票是原位重写，无累积副作用
   * - probe=true 零副作用核验（盘中可安全使用）：不写文件不置位不计轮，仅返回每股点数/末点/均价区间
   */
  async function saveMinutes({ probe = false } = {}) {
    const today = dateStr();
    const positions = replayPositions(loadAccount().trades);
    const watch = loadWatchlist().stocks;
    const codes = [...new Set([...watch.map((s) => s.code), ...positions.map((p) => p.code)])];

    // probe：零副作用核验——不写文件、不置位 lastMinutesDate、不计重试轮，仅返回每股数据质量
    if (probe) {
      const results = [];
      for (const code of codes) {
        try {
          const { prevClose, items } = await fetchMinute(code);
          results.push({
            code, name: nameOf(code, watch, positions), ok: items.length > 0,
            points: items.length, prevClose,
            last: items[items.length - 1]?.time ?? null,
            avgRange: items.length ? [Math.min(...items.map((i) => i.avg)), Math.max(...items.map((i) => i.avg))] : null,
          });
        } catch (err) {
          results.push({ code, name: nameOf(code, watch, positions), ok: false, error: err.message });
        }
      }
      return { date: today, probe: true, codes: codes.length, results };
    }

    const es = loadEngineState();
    if (minutesAttempts.date !== today) minutesAttempts = { date: today, count: 0 };

    let ok = 0;
    const failed = [];
    for (const code of codes) {
      try {
        const { prevClose, items } = await fetchMinute(code);
        if (items.length === 0) throw new Error('分时数据为空');
        const dir = path.join(DATA_DIR, 'minutes', code);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${today}.json`), JSON.stringify({
          code,
          name: nameOf(code, watch, positions),
          date: today,
          prevClose,
          fetchedAt: new Date().toISOString(),
          items,
        }), 'utf8');
        ok++;
        status.stats.minutesFiles++;
      } catch {
        failed.push(code);
      }
    }

    minutesAttempts.count++;
    if (failed.length === 0 || minutesAttempts.count >= 5) es.lastMinutesDate = today;
    saveEngineState(es);

    status.lastScan.minutes = new Date().toISOString();
    status.lastMinutesResults = { date: today, codes: codes.length, ok, failed, attempts: minutesAttempts.count };
    if (failed.length > 0) {
      status.lastError = `分钟落盘部分失败（第 ${minutesAttempts.count} 轮）：${failed.join('、')}`;
    }
    return { date: today, codes: codes.length, ok, failed: failed.length, attempts: minutesAttempts.count };
  }

  /**
   * 历史分钟K回补（一次性能力，可重复执行补缺）：东财 klt=5 全窗口（约 31 个交易日，不复权真实价）→
   * data/minutes/{code}/{yyyy-mm-dd}.json，与当日 1 分钟落盘同构，另带 source/granularity 标注。
   * - 只写不存在的日期文件（当日 1 分钟精度文件/既有文件一律不覆盖，防降级）
   * - 只回补 date < today 的完整天（当日部分数据留给 15:10 正式落盘）
   * - prevClose 取自腾讯不复权日K的前一交易日收盘（与分钟数据真实价基准一致）
   */
  async function backfillMinutes() {
    const today = dateStr();
    const positions = replayPositions(loadAccount().trades);
    const watch = loadWatchlist().stocks;
    const codes = [...new Set([...watch.map((s) => s.code), ...positions.map((p) => p.code)])];

    let filesWritten = 0;
    const daysByCode = {};
    const failed = [];
    for (const code of codes) {
      try {
        // 分钟K：东财 klt=5 优先（窗口长）；限流失败逐股回退腾讯 mkline（窗口短但可用，见 tencentMinute.mjs）
        let source = 'eastmoney-klt5';
        let dayItems;
        try {
          dayItems = klt5ToDayItems(code, await fetchMinuteKLine(code));
        } catch {
          dayItems = mkline5ToDayItems(await fetchTencentMinuteK(txSymOf(code)));
          source = 'tencent-mkline5';
        }
        // 不复权日K：prevClose 与分钟数据真实价基准一致（qfq 会在窗口含除权时与分时错位）
        const dayK = await fetchKLine(code, 'day', 90, '');
        const days = [...dayItems.entries()]
          .filter(([day]) => day < today && dayK.some((k) => k.date === day))
          .sort(([a], [b]) => (a < b ? -1 : 1));
        let written = 0;
        for (const [day, d] of days) {
          const file = path.join(DATA_DIR, 'minutes', code, `${day}.json`);
          // 已有完整文件跳过（1 分钟精度恒跳过、5 分钟 ≥46 根视为完整）；残缺 5 分钟文件（腾讯窗口边缘）重抓升级
          if (fs.existsSync(file)) {
            try {
              const ex = JSON.parse(fs.readFileSync(file, 'utf8'));
              if ((ex.granularity ?? 1) === 1 || (Array.isArray(ex.items) && ex.items.length >= 46)) continue;
            } catch { /* 损坏文件按缺失重写 */ }
          }
          const dayIdx = dayK.findIndex((k) => k.date === day);
          if (dayIdx <= 0) continue; // 日K首日无昨收（90 根 >> 31 天窗口，防御性跳过）
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify({
            code,
            name: nameOf(code, watch, positions),
            date: day,
            prevClose: dayK[dayIdx - 1].close,
            fetchedAt: new Date().toISOString(),
            source,
            granularity: 5,
            items: d.items,
          }), 'utf8');
          written++;
          filesWritten++;
        }
        daysByCode[code] = { days: days.length, written };
        status.stats.minutesFiles += written;
      } catch (err) {
        failed.push(code);
        daysByCode[code] = { error: err.message };
      }
    }

    status.lastMinutesBackfill = { date: today, codes: codes.length, filesWritten, failed, daysByCode };
    return { date: today, codes: codes.length, filesWritten, failed: failed.length };
  }

  /**
   * 分钟落盘完整性巡检（15:15，saveMinutes 5 轮重试窗口之后）：
   * - 校验当日应落盘每只股票的文件：存在、点数 ≥ 241（242 理论/241 容差，≤120 为缺半天）、末点 ≥ 14:55
   * - 发现缺陷先自动补一轮 saveMinutes（幂等覆写）再复检；仍缺才发 warn 事件（停牌股正常缺失可忽略）
   */
  async function auditMinutes() {
    const today = dateStr();
    const es = loadEngineState();
    const positions = replayPositions(loadAccount().trades);
    const watch = loadWatchlist().stocks;
    const codes = [...new Set([...watch.map((s) => s.code), ...positions.map((p) => p.code)])];

    const checkFile = (code) => {
      const file = path.join(DATA_DIR, 'minutes', code, `${today}.json`);
      if (!fs.existsSync(file)) return { code, issue: '文件缺失' };
      try {
        const d = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(d.items) || d.items.length === 0) return { code, issue: 'items 为空' };
        if (d.items.length < 241) return { code, issue: `仅 ${d.items.length} 点（<241）` };
        if (d.items[d.items.length - 1].time < '14:55') return { code, issue: `末点 ${d.items[d.items.length - 1].time}（<14:55）` };
        return null;
      } catch {
        return { code, issue: '文件解析失败' };
      }
    };

    let issues = codes.map(checkFile).filter(Boolean);
    let repaired = false;
    if (issues.length > 0) {
      // 缺陷自动补一轮（幂等覆写），补完复检——仍缺才算真缺陷
      try { await saveMinutes(); repaired = true; } catch { /* 补写失败走告警 */ }
      issues = codes.map(checkFile).filter(Boolean);
    }

    status.lastMinutesAudit = { date: today, checked: codes.length, ok: issues.length === 0, repaired, issues };
    es.lastMinutesAuditDate = today;
    saveEngineState(es);
    if (issues.length === 0) {
      return { date: today, checked: codes.length, ok: true, repaired };
    }
    await emitEvent({
      key: `minutes|audit|${today}`,
      event: {
        id: `e${Date.now()}_minutes_audit`, time: timeStr(),
        code: 'MINUTES', name: '分钟落盘巡检', level: 'warn',
        message: `【分钟落盘巡检】当日分时数据存在缺陷：${issues.map((i) => `${i.code}（${i.issue}）`).join('、')}。已自动补写一轮仍未修复，请检查数据源或手动触发 manualScan('minutes')（停牌股正常缺失可忽略）`,
        read: false,
      },
    });
    return { date: today, checked: codes.length, ok: false, repaired, issues };
  }

  /**
   * 3O ④ 回放分析摘要（仅 manualScan('replay') 手动触发，不进 tick——结论已定稿，
   * 日常自动跑无人消费；真要复核时跑脚本 replay_minutes/replay_variants 更全）：
   * 全量分钟数据 → intradaySignals 回放四窗口关键指标写入状态面 lastReplay。
   * 与 scripts/replay_minutes.mjs 同口径——四窗口、全点基线 sum/cnt 加权、双边摩擦 0.15%
   */
  async function replaySummary() {
    const FEE = 0.0015;
    const WINS = [
      { key: '+15min', minutes: 15 },
      { key: '+30min', minutes: 30 },
      { key: 'close', minutes: null },
      { key: 'nextOpen', minutes: null, next: true },
    ];
    const days = [];
    const codes = fs.existsSync(MINUTES_DIR) ? fs.readdirSync(MINUTES_DIR) : [];
    for (const code of codes) {
      const dir = path.join(MINUTES_DIR, code);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
        try { days.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* 损坏文件跳过 */ }
      }
    }
    // 按股分组排序（次日开盘需要跨天）
    const byCode = new Map();
    for (const d of days) {
      const g = byCode.get(d.code) ?? [];
      g.push(d);
      byCode.set(d.code, g);
    }

    const base = {}; // win → {sum,cnt}
    const sig = {}; // `${type}|${win}` → rets[]
    let sigCount = 0;
    for (const [, ds] of byCode) {
      ds.sort((a, b) => (a.date < b.date ? -1 : 1));
      for (let di = 0; di < ds.length; di++) {
        const d = ds[di];
        if (!Array.isArray(d.items) || d.items.length < 15) continue;
        const step = d.granularity ?? 1;
        const nextOpen = ds[di + 1]?.items?.[0]?.price ?? null;
        const closeP = d.items[d.items.length - 1].price;
        for (const w of WINS) {
          const n = w.minutes ? Math.round(w.minutes / step) : null;
          let sum = 0, cnt = 0;
          for (let i = 0; i < d.items.length; i++) {
            const future = w.next ? nextOpen : w.minutes ? d.items[i + n]?.price : closeP;
            if (future == null) continue;
            sum += (future - d.items[i].price) / d.items[i].price;
            cnt++;
          }
          const b = base[w.key] ?? (base[w.key] = { sum: 0, cnt: 0 });
          b.sum += sum; b.cnt += cnt;
        }
        const idxOf = new Map(d.items.map((it, i) => [it.time, i]));
        for (const s of ind.intradaySignals(d.items)) {
          sigCount++;
          const i = idxOf.get(s.time);
          if (i == null) continue;
          for (const w of WINS) {
            const n = w.minutes ? Math.round(w.minutes / step) : null;
            const future = w.next ? nextOpen : w.minutes ? d.items[i + n]?.price : closeP;
            if (future == null) continue;
            const ret = (s.type === 'B' ? 1 : -1) * (future - s.price) / s.price;
            const key = `${s.type}|${w.key}`;
            (sig[key] ?? (sig[key] = [])).push(ret);
          }
        }
      }
    }

    const pct = (x) => +(x * 100).toFixed(3);
    const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
    const out = { date: dateStr(), stockDays: days.length, signals: sigCount, windows: {} };
    for (const w of WINS) {
      const b = base[w.key];
      out.windows[w.key] = { baseline: b ? pct(b.sum / b.cnt) : null, B: null, S: null };
      for (const type of ['B', 'S']) {
        const a = sig[`${type}|${w.key}`];
        if (!a) continue;
        out.windows[w.key][type] = {
          n: a.length,
          net: pct(mean(a) - FEE),
          winRate: +((a.filter((x) => x > 0).length / a.length) * 100).toFixed(1),
        };
      }
    }
    return out;
  }

  /* ---------------- 调度循环 ---------------- */

  let timer = null;
  let ticking = false;

  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      const now = new Date();
      if (!isTradingDay(now)) return;
      const m = now.getHours() * 60 + now.getMinutes();
      if (isMarketOpen(now)) {
        try { await scanIntraday(); } catch (err) { status.lastError = `盘中扫描异常：${err.message}`; }
      }
      if (m >= 15 * 60 + 5 && loadEngineState().closeScanDate !== dateStr()) {
        try { await scanClose(); } catch (err) { status.lastError = `收盘扫描异常：${err.message}`; }
      }
      if (m >= 15 * 60 + 10 && loadEngineState().lastReportDate !== dateStr()) {
        try { await genReport(); } catch (err) { status.lastError = `日报生成异常：${err.message}`; }
      }
      if (m >= 15 * 60 + 10 && loadEngineState().lastMinutesDate !== dateStr()) {
        try { await saveMinutes(); } catch (err) { status.lastError = `分钟落盘异常：${err.message}`; }
      }
      if (m >= 15 * 60 + 12 && loadEngineState().lastSellProtoDate !== dateStr()) {
        try { await sellProto.scanSellProtocol(); } catch (err) { status.lastError = `卖出协议扫描异常：${err.message}`; }
      }
      if (m >= 15 * 60 + 15 && loadEngineState().lastMinutesAuditDate !== dateStr()) {
        try { await auditMinutes(); } catch (err) { status.lastError = `分钟落盘巡检异常：${err.message}`; }
      }
    } finally {
      ticking = false;
    }
  };

  function start() {
    if (status.started) return;
    // 节假日表不存在时创建空表（格式：["2026-10-01", ...]，手动维护）
    try {
      if (!fs.existsSync(HOLIDAYS_FILE)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(HOLIDAYS_FILE, '[]\n', 'utf8');
      }
    } catch { /* 创建失败仅影响节假日识别，按工作日处理 */ }
    timer = setInterval(() => { tick().catch(() => {/* tick 内部已捕获，防御兜底 */ }); }, 60_000);
    tick().catch(() => {/* 启动即跑一轮（含收盘后补扫） */ });
    status.started = true;
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    status.started = false;
  }

  /** 引擎运行状态（GET /api/engine/status） */
  function getStatus() {
    const alerts = loadAlerts();
    const today = dateStr();
    const es = loadEngineState();
    return {
      available: true,
      node: process.version,
      started: status.started,
      tradingDay: isTradingDay(),
      marketOpen: isMarketOpen(),
      lastScan: status.lastScan,
      stats: { ...status.stats },
      pushedToday: alerts.pushedKeys?.date === today ? alerts.pushedKeys.keys.length : 0,
      lastError: status.lastError,
      lastMinutesResults: status.lastMinutesResults,
      lastMinutesBackfill: status.lastMinutesBackfill,
      lastMinutesAudit: status.lastMinutesAudit,
      lastSellProto: sellProto.getLastResult(),
      lastReplay: status.lastReplay,
      schedule: { intradayIntervalSec: 60, closeAt: '15:05', reportAt: '15:10', minutesAt: '15:10', sellProtoAt: '15:12', minutesAuditAt: '15:15' },
      persisted: {
        closeScanDate: es.closeScanDate || null,
        lastMinutesDate: es.lastMinutesDate || null,
        lastMinutesAuditDate: es.lastMinutesAuditDate || null,
        lastSellProtoDate: es.lastSellProtoDate || null,
      },
    };
  }

  /** 手动触发扫描（测试用；force 跳过“本周最后一个交易日”门槛） */
  async function manualScan(type) {
    switch (type) {
      case 'intraday': return scanIntraday();
      case 'close': return scanClose(true);
      case 'report': return genReport();
      case 'minutes': return saveMinutes();
      case 'minutes-probe': return saveMinutes({ probe: true });
      case 'backfill': return backfillMinutes();
      case 'audit': return auditMinutes();
      case 'replay': return replaySummary();
      case 'sellproto': return sellProto.scanSellProtocol();
      case 'all': {
        const intraday = await scanIntraday();
        const close = await scanClose(true);
        const report = await genReport();
        const minutes = await saveMinutes();
        const sellproto = await sellProto.scanSellProtocol();
        const audit = await auditMinutes();
        return { intraday, close, report, minutes, sellproto, audit };
      }
      default:
        throw new Error(`未知扫描类型：${type}（可选 intraday / close / report / minutes / minutes-probe / backfill / audit / replay / sellproto / all）`);
    }
  }

  return { start, stop, getStatus, manualScan };
}
