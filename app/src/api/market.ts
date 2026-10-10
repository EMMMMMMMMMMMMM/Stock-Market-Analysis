/**
 * 真实行情数据层（免鉴权公开接口，浏览器可直连）
 * - 日 K / 分时：腾讯行情（web.ifzq.gtimg.cn）
 * - 国内批量行情：本地服务代理腾讯／东方财富；全球行情：东方财富
 * 均为按需拉取，失败抛错由调用方按三态渲染（加载中/数据/失败重试）
 */
import type { FundFlowDay, IntradayItem, KLineItem } from '../core/types';
import { llmChat, llmJson } from './llm';
import { fetchDomesticQuotes } from './domesticQuotes';
import type { QuoteSource } from './dataSources';
import { fetchIndustrySectorChangePct } from './sectorDetail';

/** 资金流类型再导出（types.ts 定义，供调用方从 market 统一引入） */
export type { FundFlowDay } from '../core/types';

export interface MinutesStreamResponse {
  ok: boolean;
  code: string;
  date: string;
  source: string | null;
  granularity: string | null;
  cacheHit: boolean;
  prevClose: number | null;
  items: IntradayItem[];
  reason?: string;
  retryable: boolean;
}

export async function fetchMinutesStream(code: string, date: string): Promise<MinutesStreamResponse> {
  const query = new URLSearchParams({ code, date });
  const response = await fetch(`/api/market/minutes-stream?${query}`);
  if (!response.ok) throw new Error(`分时接口 HTTP ${response.status}`);
  const data = (await response.json()) as MinutesStreamResponse;
  if (data && Array.isArray(data.items)) {
    for (const item of data.items) {
      if (!item.date && data.date) {
        item.date = data.date;
      }
    }
  }
  return data;
}

/**
 * 6 位代码转市场前缀：92 北交所 / 5 沪市基金(ETF/LOF) / 6、9 沪股 /
 * 0、2、3 深股 / 15~18 深市基金(ETF/LOF) / 其余(4、8 开头老北交所)按北交所处理
 * 路由级代码可带市场前缀（sh000001/sz399001）：上证指数 000001 与平安银行同码，须前缀消歧，前缀优先
 */
const bareCode = (code: string) => code.replace(/^(sh|sz|bj)(?=\d{6}$)/, '');

/**
 * 全球品种路由代码 = 东财 secid 本身（如 100.DJIA / 133.USDCNH / 8.040120）：
 * 腾讯源不支持全球品种，K 线/分时改走东财 push2his（CORS 反射 Origin 可直连，2026-08-27 实测）
 */
const GLOBAL_CODE_RE = /^\d+\.[A-Za-z0-9]+$/;
export const isGlobalCode = (code: string) => GLOBAL_CODE_RE.test(code);

const mktOf = (code: string) =>
  isGlobalCode(code) ? 'gl'
  : /^(sh|sz|bj)\d{6}$/.test(code) ? code.slice(0, 2)
  : /^92/.test(code) ? 'bj'
  : /^[569]/.test(code) ? 'sh'
  : /^[023]/.test(code) ? 'sz'
  : /^1[568]/.test(code) ? 'sz'
  : 'bj';

/** 东财 secid（市场前缀.代码），支持带路由前缀的代码；全球品种代码即 secid 原样直查 */
const secidOf = (code: string) => isGlobalCode(code) ? code : (mktOf(code) === 'sh' ? '1.' : '0.') + bareCode(code);

/** 腾讯 sym（如 sh600519），支持带路由前缀的代码；全球品种不适用（各调用点已提前分流） */
const txSymOf = (code: string) => mktOf(code) + bareCode(code);

/** 全球品种路由代码 → 名称（详情页标题兜底，名称与今日看板 OVERSEAS/FX 配置一致） */
export const GLOBAL_ROUTE_NAMES: Record<string, string> = {
  '100.DJIA': '道琼斯', '100.NDX': '纳斯达克', '100.SPX': '标普500', '8.040120': '沪深300期指',
  '100.HSI': '恒生指数', '124.HSTECH': '恒生科技指数', '100.N225': '日经225', '100.GDAXI': '德国DAX',
  '133.USDCNH': '离岸人民币', '101.GC00Y': 'COMEX黄金', '101.SI00Y': 'COMEX白银',
  '102.CL00Y': 'WTI原油', '100.UDI': '美元指数',
};
export const globalNameOf = (route: string): string | null => GLOBAL_ROUTE_NAMES[route] ?? null;

/** 基金代码（沪市 5 开头 / 深市 15~18 开头的 ETF/LOF）：东财对其 f2 用三位小数定点 */
const isFundCode = (code: string) => /^5/.test(code) || /^1[568]/.test(code);

/**
 * 代码对应板块的日内涨跌幅限制（%）：科创板 688/689 与创业板 300~302 为 20，
 * 北交所（92 开头及 4/8 开头老段）为 30，其余（沪深主板、ETF/LOF）为 10；
 * 分时图 y 轴用它按昨收价定出上下沿，ST（5%）不识别按 10% 处理，超出时由调用方兜底扩域
 */
export function limitPctOf(code: string): number {
  if (/^68[89]/.test(code) || /^30[012]/.test(code)) return 20;
  if (/^92/.test(code) || /^[48]/.test(code)) return 30;
  return 10;
}

/** 东财 f2 定点价换算：股票 ÷100（两位小数），ETF/LOF ÷1000（三位小数） */
const emPrice = (code: string, f2: number) => (isFundCode(code) ? f2 / 1000 : f2 / 100);

/** 东财批量行情响应（f2/f3/f8/f10 为放大 100 倍的定点数，停牌时为字符串占位） */
interface EmUlistResp {
  data?: { diff?: Record<string, number | string>[] };
}

/** 腾讯 K 线响应（qfqday/qfqweek/qfqmonth 及不复权字段，元素为 [date, open, close, high, low, volume(手)]） */
interface TxKlineResp {
  data?: Record<string, Record<string, string[][] | undefined>>;
}

/** 腾讯分时响应（data.data 元素为 "HHmm price cumVolume(手) cumAmount(元)"，qt[sym][4] 为昨收） */
interface TxMinuteResp {
  data?: Record<string, { data?: { data?: string[] }; qt?: Record<string, string[]> }>;
}

export async function getJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

/**
 * 东财行情主机：实时版 push2 在部分网络下对浏览器直连返回 ERR_EMPTY_RESPONSE，
 * 自动回退到 15 分钟延迟版 push2delay（字段结构相同，盘后数据一致）
 */
const EM_HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];
let emHostIdx = 0;

export async function emGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  let firstErr: unknown;
  for (let i = 0; i < EM_HOSTS.length; i++) {
    try {
      const r = await fetch(EM_HOSTS[i] + path, { signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      emHostIdx = i;
      return (await r.json()) as T;
    } catch (e) {
      if (signal?.aborted) throw e; // 主动取消不算源不可达，不触发备源回退
      if (i === 0) firstErr = e;
    }
  }
  throw firstErr ?? new Error('行情接口不可达');
}

/** 当前行情是否来自延迟源（滞后约 15 分钟） */
export function emDelayed(): boolean {
  return emHostIdx === 1;
}

/** 是否处于 A 股交易时段（工作日 9:15~11:30 / 13:00~15:00，含集合竞价；节假日按工作日处理，仅多几次等值请求） */
export function isMarketOpen(now = new Date()): boolean {
  const day = now.getDay();
  if (day === 0 || day === 6) return false;
  const m = now.getHours() * 60 + now.getMinutes();
  return (m >= 555 && m <= 690) || (m >= 780 && m <= 900);
}

/** 五档买卖盘单档：价格（元）+ 挂单量（手） */
export interface OrderLevel {
  price: number;
  vol: number;
}

/** 实时行情快照，价格为元、涨跌和换手为百分点。 */
export interface LiveQuote {
  name: string;
  price: number;
  changePct: number;
  volumeRatio: number;
  turnover: number;
  amount?: number | null; // 成交额，单位元；源缺失保持空值
  source?: string; // 真实报价来源
  sourceId?: string; // 具体接口标识，用于切源一致性核验
  asOf?: string | null; // 源报价时间，不以获取时间替代
  open?: number | null; // 当日开盘价（止损盯守跳空判定用；停牌/无此字段为 null，缺失按触及处理）
  vel5m?: number;       // 五分钟涨速 %（f22 交易所现算，异动检测用；全球品种无此字段缺省不设）
  bids?: OrderLevel[];
  asks?: OrderLevel[];
}

export async function fetchQuotes(codes: string[], signal?: AbortSignal, source: QuoteSource = 'auto'): Promise<Record<string, LiveQuote>> {
  if (codes.length === 0) return {};
  const out: Record<string, LiveQuote> = {};
  const jobs: Promise<void>[] = [];
  // 全球品种（secid 路由）：fltt=2 浮点直取，f8/f10（换手/量比）多为 "-" 占位按 0 处理
  const globals = codes.filter(isGlobalCode);
  if (globals.length > 0) {
    jobs.push(emGet<EmUlistResp>(`/api/qt/ulist.np/get?secids=${globals.join(',')}&fltt=2&fields=f2,f3,f8,f10,f12,f14`, signal)
      .then((j) => {
        const inputOf = new Map(globals.map((c) => [c.split('.')[1], c]));
        for (const d of j.data?.diff ?? []) {
          const input = inputOf.get(String(d.f12 ?? ''));
          if (!input || typeof d.f2 !== 'number' || d.f2 <= 0) continue;
          out[input] = {
            name: String(d.f14 ?? input),
            price: d.f2,
            changePct: typeof d.f3 === 'number' ? d.f3 : 0,
            volumeRatio: typeof d.f10 === 'number' ? d.f10 : 0,
            turnover: typeof d.f8 === 'number' ? d.f8 : 0,
          };
        }
      }));
  }
  // 国内证券经本地多源报价，按市场与代码消歧，浮点元直取。
  const cns = codes.filter(c => !isGlobalCode(c));
  if (cns.length) jobs.push(fetchDomesticQuotes(cns.map(secidOf), signal, source).then(quotes => {
    for (const code of cns) if (quotes[secidOf(code)]) out[code] = quotes[secidOf(code)];
  }));
  await Promise.all(jobs);
  if (Object.keys(out).length === 0) throw new Error('行情数据为空');
  return out;
}

/** A 股主要指数条目（fltt=2 浮点直取，点位/涨跌额/涨跌幅） */
export interface IndexQuote {
  code: string;      // 指数代码（如 000001）
  route: string;     // 详情路由代码（市场前缀+代码，如 sh000001）：上证指数与平安银行同码须消歧
  name: string;      // 完整名称（上证指数）
  short: string;     // 收起态简称（上证）
  value: number;     // 点位
  change: number;    // 涨跌额
  changePct: number; // 涨跌幅 %
}

/** 大 A 核心指数配置：东财 secid（市场前缀.代码）+ 名称 + 收起态简称 */
const INDEX_SECIDS: [string, string, string][] = [
  ['1.000001', '上证指数', '上证'],
  ['0.399001', '深证成指', '深成'],
  ['0.399006', '创业板指', '创业板'],
  ['1.000688', '科创50', '科创50'],
  ['0.899050', '北证50', '北证50'],
  ['1.000300', '沪深300', '沪深300'],
  ['1.000905', '中证500', '中证500'],
  ['1.000852', '中证1000', '中证1000'],
];

/** 指数路由代码（sh000001）→ 名称，供详情页标题兜底 */
const INDEX_ROUTE_NAMES: Map<string, string> = new Map(
  INDEX_SECIDS.map(([secid, name]): [string, string] => {
    const [m, c] = secid.split('.');
    return [`${m === '1' ? 'sh' : 'sz'}${c}`, name];
  }),
);
export const indexNameOf = (route: string): string | null => INDEX_ROUTE_NAMES.get(route) ?? null;

/** 批量拉取 A 股主要指数（一次请求，按配置顺序返回，失败抛错） */
export async function fetchIndexQuotes(signal?: AbortSignal): Promise<IndexQuote[]> {
  const secids = INDEX_SECIDS.map(([s]) => s).join(',');
  const j = await emGet<EmUlistResp>(
    `/api/qt/ulist.np/get?secids=${secids}&fltt=2&fields=f2,f3,f4,f12,f14`,
    signal,
  );
  const byCode = new Map<string, Record<string, number | string>>();
  for (const d of j.data?.diff ?? []) byCode.set(String(d.f12 ?? ''), d);
  const out: IndexQuote[] = [];
  for (const [secid, name, short] of INDEX_SECIDS) {
    const d = byCode.get(secid.split('.')[1]);
    if (!d || typeof d.f2 !== 'number') continue; // 无效条目跳过
    const [m, c] = secid.split('.');
    out.push({
      code: c,
      route: `${m === '1' ? 'sh' : 'sz'}${c}`,
      name: String(d.f14 ?? name) || name,
      short,
      value: d.f2,
      change: typeof d.f4 === 'number' ? d.f4 : 0,
      changePct: typeof d.f3 === 'number' ? d.f3 : 0,
    });
  }
  if (out.length === 0) throw new Error('指数数据为空');
  return out;
}

/** K 线周期（腾讯接口原生支持 day/week/month） */
export type KPeriod = 'day' | 'week' | 'month';

/** 东财 push2his K 线响应（klines 元素 "date,open,close,high,low,volume,amount"） */
interface EmKlineResp {
  data?: { klines?: string[] };
}

/** K 线周期 → 东财 klt 参数（101 日 / 102 周 / 103 月） */
const EM_KLT: Record<KPeriod, number> = { day: 101, week: 102, month: 103 };

/** 东财 push2his K 线（按 secid 直查任意品种：全球品种主源 / A 股周K·月K 备源，日期升序，量纲与 A 股一致） */
async function emKLineBySecid(secid: string, period: KPeriod, count: number, signal?: AbortSignal): Promise<KLineItem[]> {
  const j = await getJSON<EmKlineResp>(
    `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=${EM_KLT[period]}&fqt=1&lmt=${count}&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`,
    { signal },
  );
  const rows = j.data?.klines ?? [];
  if (rows.length === 0) throw new Error(`${period}K数据为空`);
  return rows.map((r) => {
    const [date, open, close, high, low, volume] = r.split(',');
    return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume };
  });
}

export async function fetchKLine(code: string, period: KPeriod = 'day', count = 320, signal?: AbortSignal): Promise<KLineItem[]> {
  if (isGlobalCode(code)) return emKLineBySecid(code, period, count, signal);
  const sym = txSymOf(code);
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},${period},,,${count},qfq`;
  try {
    const j = await getJSON<TxKlineResp>(url, { signal });
    const node = j.data?.[sym] ?? {};
    const rows = node[`qfq${period}`] ?? node[period];
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`${period}K数据为空`);
    return rows.map((r) => ({
      date: r[0],
      open: +r[1],
      close: +r[2],
      high: +r[3],
      low: +r[4],
      volume: +r[5],
    }));
  } catch (e) {
    // 周K/月K 腾讯失败时回退东财：日线聚合降级只有 ~66 根周K，不足 V4.1 引擎 64 根暖机 + MACD 收敛，周K 信号会整体消失
    if (period !== 'day') return emKLineBySecid(secidOf(code), period, count, signal);
    throw e;
  }
}

/** 日 K（前复权，元素为 [date, open, close, high, low, volume(手)]） */
export async function fetchDailyKLine(code: string, count = 320, signal?: AbortSignal): Promise<KLineItem[]> {
  return fetchKLine(code, 'day', count, signal);
}

/** 板块总览行情（含板块涨跌幅及全量上涨/下跌家数，无分页截断） */
export async function fetchBoardOverview(boardCode: string, signal?: AbortSignal): Promise<{ changePct: number; upCount: number; downCount: number } | null> {
  const clean = boardCode.replace(/^90\./, '');
  interface BoardQuoteResp {
    data?: {
      f3?: number;   // 涨跌幅 %
      f104?: number; // 全板块上涨家数
      f105?: number; // 全板块下跌家数
    };
  }
  try {
    const res = await emGet<BoardQuoteResp>(`/api/qt/stock/get?secid=90.${clean}&fields=f3,f104,f105`, signal);
    if (!res.data) return null;
    return {
      changePct: res.data.f3 ?? 0,
      upCount: res.data.f104 ?? 0,
      downCount: res.data.f105 ?? 0,
    };
  } catch {
    return null;
  }
}

/** 板块日 K（东财 push2his，直查板块指数 90.BKxxxx，用于同窗口多日收益计算） */
export async function fetchSectorDailyKLine(boardCode: string, count = 10, signal?: AbortSignal): Promise<KLineItem[]> {
  const clean = boardCode.replace(/^90\./, '');
  return emKLineBySecid(`90.${clean}`, 'day', count, signal);
}

/** 按代码实时查询单只股票（添加自选用）：东财优先，查无/停牌/不可达均回退腾讯；
 *  两源都无有效报价返回 null；两源都不可达抛错 */
export async function queryStock(code: string): Promise<LiveQuote | null> {
  let emQuote: LiveQuote | null = null;
  let emOk = true;
  try {
    emQuote = await queryStockByEm(code);
  } catch {
    emOk = false;
  }
  if (emQuote) return emQuote;
  try {
    const txQuote = await queryStockByTx(code);
    if (txQuote) return txQuote;
  } catch {
    /* 腾讯不可达，落到下方结论 */
  }
  if (emOk) return null; // 东财可达且腾讯无数据：确属未收录/已失效代码
  throw new Error('行情接口不可达');
}

/** 东财查询单只：接口可达但未收录/停牌（f2 非正数）时返回 null；全球品种 fltt=2 浮点直取 */
async function queryStockByEm(code: string): Promise<LiveQuote | null> {
  if (isGlobalCode(code)) {
    const j = await emGet<EmUlistResp>(`/api/qt/ulist.np/get?secids=${code}&fltt=2&fields=f2,f3,f8,f10,f12,f14`);
    const d = (j.data?.diff ?? [])[0];
    if (!d || String(d.f12 ?? '') !== code.split('.')[1] || typeof d.f2 !== 'number' || d.f2 <= 0) return null;
    return {
      name: String(d.f14 ?? code),
      price: d.f2,
      changePct: typeof d.f3 === 'number' ? d.f3 : 0,
      volumeRatio: typeof d.f10 === 'number' ? d.f10 : 0,
      turnover: typeof d.f8 === 'number' ? d.f8 : 0,
    };
  }
  const secid = secidOf(code);
  const j = await emGet<EmUlistResp>(`/api/qt/ulist.np/get?secids=${secid}&fields=f2,f3,f8,f10,f12,f14`);
  const d = (j.data?.diff ?? [])[0];
  if (!d || String(d.f12 ?? '') !== bareCode(code) || typeof d.f2 !== 'number' || d.f2 <= 0) return null;
  return {
    name: String(d.f14 ?? code),
    price: emPrice(bareCode(code), d.f2 as number),
    changePct: (d.f3 as number) / 100,
    volumeRatio: (d.f10 as number) / 100,
    turnover: (d.f8 as number) / 100,
  };
}

/** 腾讯返回数组解析五档买卖盘（索引 9-18 买一至买五价量，19-28 卖一至卖五价量） */
function parseOrderBook(f: string[]): { bids: OrderLevel[]; asks: OrderLevel[] } {
  const bids: OrderLevel[] = [];
  const asks: OrderLevel[] = [];
  for (let i = 0; i < 5; i++) {
    const bp = +(f[9 + i * 2] ?? 0);
    const bv = +(f[10 + i * 2] ?? 0);
    const sp = +(f[19 + i * 2] ?? 0);
    const sv = +(f[20 + i * 2] ?? 0);
    if (bp > 0) bids.push({ price: bp, vol: bv });
    if (sp > 0) asks.push({ price: sp, vol: sv });
  }
  return { bids, asks };
}

/**
 * 腾讯单股原始字段数组拉取（GBK 文本协议）：字段序号 1 名称 / 3 现价 / 32 涨跌幅% / 38 换手率% / 49 量比
 * 9-28 为五档买卖盘价量。停牌股现价沿用停牌前收盘价，名称为空(已切换/退市代码)视为无效返回 null；网络失败抛错
 */
async function txFields(code: string, signal?: AbortSignal): Promise<string[] | null> {
  if (isGlobalCode(code)) return null; // 腾讯源不支持全球品种
  const sym = txSymOf(code);
  const r = await fetch(`https://qt.gtimg.cn/q=${sym}`, { signal });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = await r.arrayBuffer();
  const txt = new TextDecoder('gbk').decode(buf);
  const f = (txt.split('=')[1] ?? '').replace(/[";\s]/g, '').split('~');
  const price = +f[3];
  if (!f[1] || !(price > 0)) return null;
  return f;
}

/** 腾讯单只兜底（基于原始字段数组组装行情快照，含五档） */
async function queryStockByTx(code: string): Promise<LiveQuote | null> {
  const f = await txFields(code);
  if (!f) return null;
  const { bids, asks } = parseOrderBook(f);
  return {
    name: f[1],
    price: +f[3],
    changePct: +f[32] || 0,
    volumeRatio: +f[49] || 0,
    turnover: +f[38] || 0,
    bids: bids.length > 0 ? bids : undefined,
    asks: asks.length > 0 ? asks : undefined,
  };
}

/**
 * 东财单股五档备源：2026-08-26 盘中实测（含竞价/连续竞价/带 ut token），
 * push2 与 push2delay 的 stock/get 均不返回 f11-f40 盘口字段，备源不可行已移除
 */

/**
 * 独立拉取五档买卖盘（详情页 5s 高频轮询用，腾讯源）
 * 返回 null 表示接口可达但停牌/无盘口；不可达抛错
 */
export async function fetchOrderBook(code: string, signal?: AbortSignal): Promise<{ bids: OrderLevel[]; asks: OrderLevel[] } | null> {
  const f = await txFields(code, signal);
  if (!f) return null;
  return parseOrderBook(f);
}

/** 当日分时（"HHmm price cumVolume(手) cumAmount(元)"，均价线 = 累计额/累计量）
 * 指数量纲例外（2026-08-27 实测 sh000001）：指数的 cumVolume/cumAmount 是全市场口径，
 * ca/(cv*100) 得到的是全市场平均股价（≈19.5 元）而非指数点位，会把分时 y 轴动态定域撑爆到 ±10%；
 * 指数改用分钟价的量加权均价（VWAP = Σ(price×vol)/Σvol），实测首点=首价、末点 3929.24、偏离 ≤0.43% */
/** 东财 push2his 分时响应（trends 元素 "time,price,volume,amount,均价"；preClose 为昨收） */
interface EmTrendsResp {
  data?: { preClose?: number; trends?: string[] };
}

/** 全球品种分时（东财 trends2 按 secid 直查；外汇均价列为 0 时回退现价） */
async function emGlobalIntraday(code: string, signal?: AbortSignal): Promise<IntradayItem[]> {
  const j = await getJSON<EmTrendsResp>(
    `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=${code}&ndays=1&iscr=0&fields1=f1,f2,f3,f7,f8&fields2=f51,f53,f56,f57,f58`,
    { signal },
  );
  const rows = j.data?.trends ?? [];
  if (rows.length === 0) throw new Error('分时数据为空');
  const prevClose = j.data?.preClose ?? 0;
  return rows.map((r) => {
    const [t, p, v, , avg] = r.split(',');
    const price = +p;
    let itemDate: string | undefined;
    let timeStr = t;
    if (t.includes(' ')) {
      const parts = t.split(' ');
      itemDate = parts[0];
      timeStr = parts[1].slice(0, 5);
    } else {
      timeStr = t.slice(11, 16) || t.slice(0, 5);
    }
    return {
      time: timeStr,
      price,
      avg: +avg > 0 ? +avg : price,
      volume: +v,
      prevClose,
      date: itemDate,
    };
  });
}

export async function fetchIntraday(code: string, signal?: AbortSignal): Promise<IntradayItem[]> {
  if (isGlobalCode(code)) return emGlobalIntraday(code, signal);
  const sym = txSymOf(code);
  const url = `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${sym}`;
  const j = await getJSON<TxMinuteResp>(url, { signal });
  const node = j.data?.[sym];
  const rows = node?.data?.data;
  const qt = node?.qt?.[sym];
  if (!Array.isArray(rows) || rows.length === 0 || !qt) throw new Error('分时数据为空');
  const prevClose = +qt[4];

  // 解析交易日（YYYY-MM-DD）：优先腾讯返回的 node.data.date（如 "20260930"），次优 qt[30]
  let tradeDate: string | undefined;
  const rawDate = (node as any)?.data?.date || qt[30]?.slice(0, 8);
  if (rawDate && /^\d{8}$/.test(rawDate)) {
    tradeDate = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
  }

  // A 股分时仅保留 09:30~15:00：腾讯接口收盘后会追加盘后点（实测 600519 收盘后返回
  // 15:06~15:30 共 25 点），它们会被时间轴钳到最右槽位，堆成"尾盘直线拉升"假象 +
  // 末端巨量柱 + 盘后假信号（600519 2026-08-31 买点错位反馈的根源）
  const liveRows = rows.filter((row) => row.slice(0, 4) <= '1500');
  // 指数（命中指数名表）量纲与个股不同：个股均价 = 累计额/累计量×100（量是手），指数用 VWAP
  const isIndex = indexNameOf(sym) != null;
  // 科创板（688/689）腾讯分时累计量单位是"股"而非"手"（实测 688981 均价按手算仅 1.23、
  // 偏离 99% 把分时 y 轴窗口撑到满 ±20%）；北交所行缺累计额列（3 列），用分钟价×量 VWAP 兜底
  const isSTAR = /^68[89]/.test(code);
  let prevCumVol = 0;
  let cumPV = 0;
  return liveRows.map((row) => {
    const [t, p, cumVol, cumAmount] = row.split(' ');
    const price = +p;
    const volume = Math.max(0, +cumVol - prevCumVol);
    prevCumVol = +cumVol;
    const amount = +cumAmount;
    let avg: number;
    if (isIndex) {
      cumPV += price * volume;
      avg = +cumVol > 0 ? cumPV / +cumVol : price;
    } else if (+cumVol > 0 && isFinite(amount) && amount > 0) {
      avg = amount / (+cumVol * (isSTAR ? 1 : 100));
    } else {
      cumPV += price * volume;
      avg = +cumVol > 0 ? cumPV / +cumVol : price;
    }
    return {
      time: `${t.slice(0, 2)}:${t.slice(2)}`,
      price,
      avg: +avg.toFixed(3),
      volume,
      prevClose,
      date: tradeDate,
    };
  });
}

/** 东财资金流响应（klines 元素为 "日期,主力,小单,中单,大单,超大单,主力占比,小单占比,..." 逗号分隔字符串） */
interface EmFflowResp {
  data?: { klines?: string[] };
}

/**
 * 拉取个股近 N 日资金流向
 * 策略：先试 push2his（完整历史，浏览器可能不可达），
 * 失败则用 push2/push2delay（仅当日），历史 N-1 日由调用方按空态处理
 */
export async function fetchFundFlow(code: string, lmt = 5, signal?: AbortSignal): Promise<{ data: FundFlowDay[]; real: boolean }> {
  const secid = secidOf(code);
  const fields2 = 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65';
  const path = `/api/qt/stock/fflow/daykline/get?secid=${secid}&lmt=${lmt}&klt=101&fields1=f1,f2,f3,f7&fields2=${fields2}`;

  // 尝试 push2his（完整历史）
  try {
    const j = await getJSON<EmFflowResp>('https://push2his.eastmoney.com' + path, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
    const lines = j.data?.klines;
    if (Array.isArray(lines) && lines.length > 0) {
      return { data: parseFflowLines(lines), real: true };
    }
  } catch { /* 落到降级 */ }
  if (signal?.aborted) throw new Error('资金请求已取消');

  // 降级：push2/push2delay（仅当日数据）
  const j = await emGet<EmFflowResp>(path, signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000));
  const lines = j.data?.klines;
  if (Array.isArray(lines) && lines.length > 0) {
    return { data: parseFflowLines(lines), real: true };
  }
  throw new Error('资金流数据为空');
}

/**
 * 解析东财资金流 klines 字符串数组为 FundFlowDay[]
 * 字段序（东财 fflow 实测口径）：f51 日期、f52 主力、f53 小单、f54 中单、f55 大单、f56 超大单、
 * f57 主力净占比、f58 小单净占比；金额单位元 → 折算万元，占比保留原始百分点
 */
function parseFflowLines(lines: string[]): FundFlowDay[] {
  return lines.map((line) => {
    const [date, main, small, mid, large, superLarge, mainPct, smallPct] = line.split(',');
    return {
      date,
      main: Math.round(+main / 10000),
      superLarge: Math.round(+superLarge / 10000),
      large: Math.round(+large / 10000),
      mid: Math.round(+mid / 10000),
      small: Math.round(+small / 10000),
      mainPct: +mainPct,
      smallPct: +smallPct,
    };
  });
}

/** 个股新闻条目（东财个股新闻列表，情感由关键词规则分类） */
export interface StockNewsItem {
  id: string;        // Art_Code，唯一键
  time: string;      // YYYY-MM-DD HH:mm，避免跨年消息混淆
  title: string;
  sentiment: 'bull' | 'bear' | 'neutral';
  source: string;
  url: string;       // 原文链接
}

/** 东财个股新闻列表响应（list 按发布时间倒序） */
interface EmNewsResp {
  data?: {
    list?: {
      Art_Code?: string;
      Art_ShowTime?: string;
      Art_Title?: string;
      Art_OriginUrl?: string;
    }[];
  };
}

/** 情感分类关键词规则：仅命中利多→bull，仅命中利空→bear，同时命中或均未命中→中性 */
const NEWS_BULL_WORDS = ['增持', '回购', '中标', '预增', '净买入', '新高', '增长', '盈利', '超预期', '获批', '涨价', '扩产', '分红', '签约', '订单', '利好', '上调', '突破', '提价'];
const NEWS_BEAR_WORDS = ['减持', '处罚', '问询', '预亏', '立案', '调查', '违规', '诉讼', '亏损', '退市', '暴跌', '利空', '解禁', '质押', '违约', '下调', '下滑', '警示', '冻结'];

function classifyNewsSentiment(title: string): 'bull' | 'bear' | 'neutral' {
  const bull = NEWS_BULL_WORDS.some((w) => title.includes(w));
  const bear = NEWS_BEAR_WORDS.some((w) => title.includes(w));
  if (bull && !bear) return 'bull';
  if (bear && !bull) return 'bear';
  return 'neutral';
}

/** 新闻来源：由文章 URL 子域名映射东财频道名 */
function newsSourceOf(url: string): string {
  const map: Record<string, string> = {
    stock: '东财·股票', finance: '东财·财经', money: '东财·理财',
    bank: '东财·银行', biz: '东财·商业', fund: '东财·基金',
  };
  try {
    return map[new URL(url).hostname.split('.')[0]] ?? '东方财富';
  } catch {
    return '东方财富';
  }
}

/**
 * 拉取个股新闻列表（东财 np-listapi，CORS 全开但 WAF 拦外域 Referer）
 * 降级链路：浏览器直连（禁发 Referer 绕开 WAF）→ vite /emnews 代理（dev server 转发并
 * 覆盖 Referer，不依赖 3210 服务）→ 本地服务代理（vite /api 代理 → server 3210 转发）
 * 返回空列表抛错，由调用方按三态渲染失败面板
 */
export async function fetchStockNews(code: string, limit = 8, signal?: AbortSignal): Promise<StockNewsItem[]> {
  const mTypeAndCode = secidOf(code);
  const qs = `client=web&biz=web_news_list&mTypeAndCode=${mTypeAndCode}&pageSize=20&pageNumber=1&type=0`;
  let j: EmNewsResp;
  const request = (url: string, init?: RequestInit) => getJSON<EmNewsResp>(url, { ...init, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
  try {
    j = await request(`https://np-listapi.eastmoney.com/comm/web/getListInfo?${qs}`, {
      referrerPolicy: 'no-referrer', // 浏览器默认带 localhost 来源会被东财 WAF 以 567 拒绝
    });
  } catch {
    if (signal?.aborted) throw new Error('消息请求已取消');
    try {
      j = await request(`/emnews/comm/web/getListInfo?${qs}`);
    } catch {
      if (signal?.aborted) throw new Error('消息请求已取消');
      j = await request(`/api/news/${code}`);
    }
  }
  const seen = new Set<string>();
  const items: StockNewsItem[] = [];
  for (const n of j.data?.list ?? []) {
    if (!n.Art_Title || !n.Art_OriginUrl || !n.Art_Code) continue;
    if (seen.has(n.Art_Code)) continue;
    seen.add(n.Art_Code);
    const t = n.Art_ShowTime ?? '';
    items.push({
      id: n.Art_Code,
      time: t.length >= 16 ? t.slice(0, 16) : t,
      title: n.Art_Title,
      sentiment: classifyNewsSentiment(n.Art_Title),
      source: newsSourceOf(n.Art_OriginUrl),
      url: n.Art_OriginUrl,
    });
    if (items.length >= limit) break;
  }
  if (items.length === 0) throw new Error('新闻数据为空');
  return items;
}

/**
 * LLM 批量情感分类（#5C）：一次请求判断整批新闻标题的情感倾向
 * 返回 id → 情感 的映射；数量不符/值非法整批丢弃（抛错），由调用方保持关键词规则结果
 */
export async function enhanceNewsSentiment(
  items: { id?: string; title: string }[],
): Promise<Map<string, StockNewsItem['sentiment']>> {
  const withId = items.filter((n) => n.id);
  if (withId.length === 0) throw new Error('无可分类条目');
  const titles = withId.map((n, i) => `${i + 1}. ${n.title}`).join('\n');
  const text = await llmChat([
    { role: 'system', content: '你是 A 股新闻情感分类器，只输出 JSON 数组，不输出任何解释文字。' },
    {
      role: 'user',
      content: `对以下 ${withId.length} 条新闻标题逐条判断对该公司股价的情感倾向（bull 利多 / bear 利空 / neutral 中性），注意识别「拟」「计划」「不超过」「终止」等限定词的真实语义。\n`
        + `${titles}\n输出 JSON 数组，如 ["bull","neutral","bear"]，共 ${withId.length} 个元素，顺序与输入一致。`,
    },
  ], { temperature: 0 });
  const arr = llmJson<unknown>(text);
  if (!Array.isArray(arr) || arr.length !== withId.length) throw new Error('情感分类结果数量不符');
  const map = new Map<string, StockNewsItem['sentiment']>();
  withId.forEach((n, i) => {
    const v = arr[i];
    if (v === 'bull' || v === 'bear' || v === 'neutral') map.set(n.id as string, v);
  });
  if (map.size === 0) throw new Error('情感分类结果无效');
  return map;
}

/** 个股板块归属信息 */
export interface SectorInfo {
  code: string;
  name: string;
  /** 所属行业 */
  industry: string;
  /** 所属地域 */
  region: string;
  /** 概念板块列表 */
  concepts: string[];
  /** 所属行业今日涨跌幅 %（从 90.BK... 板块行情读取，缺失为 null，禁止以 0 补齐，AC005） */
  sectorChangePct: number | null;
}

/** 东财个股详情响应（f127 行业, f128 地域, f129 概念, f3 涨跌幅） */
interface EmStockResp {
  data?: Record<string, string | number | undefined>;
}

/**
 * 拉取个股板块归属（东财 push2 单股接口 + 90.BK 板块行情）
 * f127=行业, f128=地域, f129=概念（逗号分隔）
 * 修复 AC005：旧版将 stock/get 返回的单股自身 f3 赋给 sectorChangePct 并以 0 补齐；
 * 现改为：通过行业解析对应 BK 代码，从 90.BK... 读取真实板块涨跌幅 %；缺失或解析失败返回 null，禁止以 0 补齐。
 */
export async function fetchSector(code: string, signal?: AbortSignal): Promise<SectorInfo> {
  const secid = secidOf(code);
  const path = `/api/qt/stock/get?secid=${secid}&fields=f57,f58,f127,f128,f129,f3`;
  const j = await emGet<EmStockResp>(path, signal);
  const d = j.data;
  if (!d) throw new Error('板块数据为空');

  const industry = String(d.f127 ?? '').trim();
  const sectorChangePct = industry ? await fetchIndustrySectorChangePct(industry, signal) : null;

  return {
    code,
    name: String(d.f58 ?? code),
    industry,
    region: String(d.f128 ?? ''),
    concepts: String(d.f129 ?? '').split(',').filter(Boolean),
    sectorChangePct,
  };
}
