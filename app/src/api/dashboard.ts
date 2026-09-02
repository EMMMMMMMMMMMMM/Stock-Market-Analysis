/**
 * 今日看板真实数据层（免鉴权公开接口）
 * - 外盘指数 / 汇率商品 / 沪深成交额：东财批量行情 push2（fltt=2 浮点，自动回退延迟主机）
 * - 涨跌分布 / 涨停池：东财 push2ex 专题接口
 * - 两融余额：东财数据中心 datacenter-web（无 CORS 头，经本地 server /api/rzrq 代理）
 * - 7×24 快讯：东财 np-weblist（WAF 拦外域 Referer，直连禁发 Referer 即可，降级本地 server /api/fastnews 代理）
 * 均为按需拉取，失败抛错由调用方展示空态（mock 回退已于 2026-08-26 移除）
 */
import { emGet, getJSON } from './market';

/** 行情条目（外盘/汇率商品通用，route 为详情页路由 = 东财 secid，站内 /stock/{route} 直查 K 线/分时） */
export interface OverseasItem {
  name: string;
  value: string;
  changePct: number;
  route: string;
}

/** 快讯条目（含情感标注 + 所属板块 + 原文链接） */
export interface NewsItem {
  time: string;
  title: string;
  sentiment: 'bull' | 'bear' | 'neutral';
  sector: string;
  link?: string;
}

/** A 股概览六格指标 */
export interface AShareStat {
  label: string;
  value: string;
  trend: 'up' | 'down' | 'flat';
}

/** 涨停梯队条目 */
export interface LimitTier {
  tier: string;
  count: number;
  top: string;
}

/** 行情条目 secid 配置（decimals 为展示小数位；route = secid 本身，点击进站内详情页） */
interface QuoteCfg {
  secid: string;
  name: string;
  decimals: number;
}

/** 隔夜外盘：美股三大指数 + 沪深300期指（富时A50期货无公开 secid，以 IF 当月连续替代）+ 亚太/欧洲 */
const OVERSEAS_CFG: QuoteCfg[] = [
  { secid: '100.DJIA', name: '道琼斯', decimals: 2 },
  { secid: '100.NDX', name: '纳斯达克', decimals: 2 },
  { secid: '100.SPX', name: '标普500', decimals: 2 },
  { secid: '8.040120', name: '沪深300期指', decimals: 1 },
  { secid: '100.HSI', name: '恒生指数', decimals: 2 },
  { secid: '100.N225', name: '日经225', decimals: 2 },
  { secid: '100.GDAXI', name: '德国DAX', decimals: 2 },
];

/** 汇率与大宗商品（美债收益率无免费行情源，以 COMEX 白银替代凑五格） */
const FX_COMMODITY_CFG: QuoteCfg[] = [
  { secid: '133.USDCNH', name: '离岸人民币', decimals: 4 },
  { secid: '101.GC00Y', name: 'COMEX黄金', decimals: 1 },
  { secid: '101.SI00Y', name: 'COMEX白银', decimals: 2 },
  { secid: '102.CL00Y', name: 'WTI原油', decimals: 2 },
  { secid: '100.UDI', name: '美元指数', decimals: 2 },
];

/** 东财批量行情响应（fltt=2 时 f2/f3/f6 为浮点，停牌/无效时为 "-" 字符串占位） */
interface EmUlistFloatResp {
  data?: { diff?: Record<string, number | string>[] };
}

/** 全球行情（外盘 + 汇率商品，一次请求合并拉取） */
export interface GlobalQuotes {
  overseas: OverseasItem[];
  fxCommodity: OverseasItem[];
}

/** 拉取外盘与汇率商品行情（东财批量接口，部分条目无效时仅返回有效条目） */
export async function fetchGlobalQuotes(): Promise<GlobalQuotes> {
  const cfgs = [...OVERSEAS_CFG, ...FX_COMMODITY_CFG];
  const secids = cfgs.map((c) => c.secid).join(',');
  const j = await emGet<EmUlistFloatResp>(`/api/qt/ulist.np/get?secids=${secids}&fltt=2&fields=f2,f3,f12`);
  const byCode = new Map<string, Record<string, number | string>>();
  for (const d of j.data?.diff ?? []) byCode.set(String(d.f12 ?? ''), d);
  const build = (cfg: QuoteCfg): OverseasItem | null => {
    const d = byCode.get(cfg.secid.split('.')[1]);
    if (!d || typeof d.f2 !== 'number' || typeof d.f3 !== 'number') return null;
    return {
      name: cfg.name,
      value: d.f2.toLocaleString('zh-CN', { minimumFractionDigits: cfg.decimals, maximumFractionDigits: cfg.decimals }),
      changePct: d.f3,
      route: cfg.secid,
    };
  };
  const overseas = OVERSEAS_CFG.map(build).filter((x): x is OverseasItem => x !== null);
  const fxCommodity = FX_COMMODITY_CFG.map(build).filter((x): x is OverseasItem => x !== null);
  if (overseas.length === 0 && fxCommodity.length === 0) throw new Error('全球行情数据为空');
  return { overseas, fxCommodity };
}

/** 涨跌分布响应（fenbu 为单键对象数组，如 [{"-1":509},{"-11":2},...]，key 为涨跌幅档位，-11 / 11 为跌停 / 涨停桶） */
interface EmZDFenBuResp {
  data?: { fenbu?: Record<string, number>[] };
}

/** 两融余额响应（按日期倒序取第一条，RZRQYE 两融余额 / RZJME 融资净买入，单位元） */
interface EmRzrqResp {
  result?: { data?: { DIM_DATE?: string; RZRQYE?: number; RZJME?: number }[] };
}

/** 两融信息（T-1 日披露，balance / netBuy 单位亿元） */
export interface MarginInfo {
  balance: number;
  netBuy: number;
  date: string; // MM-DD
}

/** A 股市场概览（turnover 单位亿元；北向资金自 2024-08 起停止披露，故不含） */
export interface MarketOverview {
  turnover: number;
  up: number;
  down: number;
  limitUp: number;
  limitDown: number;
  margin: MarginInfo | null; // 两融经代理拉取，失败为 null（其余指标不受影响）
}

/** 拉取 A 股市场概览：沪深成交额 + 涨跌分布并行，两融独立降级 */
export async function fetchMarketOverview(): Promise<MarketOverview> {
  const [quotesJ, fenbuJ] = await Promise.all([
    emGet<EmUlistFloatResp>('/api/qt/ulist.np/get?secids=1.000001,0.399001&fltt=2&fields=f2,f6,f12'),
    getJSON<EmZDFenBuResp>('https://push2ex.eastmoney.com/getTopicZDFenBu?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt'),
  ]);
  let turnover = 0;
  let shOk = false;
  let szOk = false;
  for (const d of quotesJ.data?.diff ?? []) {
    if (typeof d.f6 !== 'number') continue;
    if (d.f12 === '000001') { turnover += d.f6; shOk = true; }
    if (d.f12 === '399001') { turnover += d.f6; szOk = true; }
  }
  if (!shOk || !szOk) throw new Error('两市成交额数据缺失');
  // fenbu 为单键对象数组，先摊平成 {档位: 家数} 映射
  const fenbu: Record<string, number> = {};
  for (const item of fenbuJ.data?.fenbu ?? []) {
    for (const [k, v] of Object.entries(item)) fenbu[k] = v;
  }
  let up = 0;
  let down = 0;
  for (const [k, v] of Object.entries(fenbu)) {
    const n = +k;
    if (n > 0) up += v;
    else if (n < 0) down += v;
  }
  const margin = await fetchMargin().catch(() => null);
  return {
    turnover: turnover / 1e8,
    up,
    down,
    limitUp: fenbu['11'] ?? 0,
    limitDown: fenbu['-11'] ?? 0,
    margin,
  };
}

/** 拉取最新两融余额（东财数据中心，浏览器直连无 CORS 头时经本地服务代理） */
async function fetchMargin(): Promise<MarginInfo> {
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_RZRQ_LSHJ&columns=ALL&sortColumns=dim_date&sortTypes=-1&pageSize=1&pageNumber=1&source=WEB&client=WEB';
  let j: EmRzrqResp;
  try {
    j = await getJSON<EmRzrqResp>(url);
  } catch {
    j = await getJSON<EmRzrqResp>('/api/rzrq');
  }
  const d = j.result?.data?.[0];
  if (!d || typeof d.RZRQYE !== 'number' || typeof d.RZJME !== 'number') throw new Error('两融数据为空');
  return {
    balance: d.RZRQYE / 1e8,
    netBuy: d.RZJME / 1e8,
    date: (d.DIM_DATE ?? '').slice(5, 10),
  };
}

/** 涨停池响应（pool 元素 c 代码 / n 名称 / lbc 连板数，tc 总数） */
interface EmZTPoolResp {
  data?: { tc?: number; pool?: { c?: string; n?: string; lbc?: number }[] };
}

/** push2ex 专题接口公共参数（东财 web 端公开 token） */
const ZT_UT = '7eea3edcaed734bea9cbfc24409ed989';

/**
 * 拉取最近一个交易日的涨停梯队（3连板+ / 2连板 / 首板）
 * 非交易日或盘前当日池为空时，最多向前回退 5 天找最近有数据的交易日
 */
export async function fetchLimitTiers(): Promise<LimitTier[]> {
  for (let i = 0; i < 5; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const url = `https://push2ex.eastmoney.com/getTopicZTPool?ut=${ZT_UT}&dpt=wz.ztzt&Pageindex=0&pagesize=350&sort=fbt%3Aasc&date=${ymd}`;
    let pool: { n?: string; lbc?: number }[] = [];
    try {
      const j = await getJSON<EmZTPoolResp>(url);
      pool = j.data?.pool ?? [];
    } catch {
      continue;
    }
    const rows = pool.filter((s): s is { n: string; lbc: number } => !!s.n && typeof s.lbc === 'number');
    if (rows.length === 0) continue;
    const tier3 = rows.filter((s) => s.lbc >= 3);
    const maxLbc = tier3.length > 0 ? Math.max(...tier3.map((s) => s.lbc)) : 0;
    const top3 = tier3.find((s) => s.lbc === maxLbc);
    return [
      { tier: '3连板+', count: tier3.length, top: top3 ? `${top3.n}·${maxLbc}板` : '—' },
      { tier: '2连板', count: rows.filter((s) => s.lbc === 2).length, top: rows.find((s) => s.lbc === 2)?.n ?? '—' },
      { tier: '首板', count: rows.filter((s) => s.lbc === 1).length, top: '—' },
    ];
  }
  throw new Error('涨停池数据为空');
}

/** 快讯响应（showTime "YYYY-MM-DD HH:mm:ss"，按时间倒序） */
interface EmFastNewsResp {
  data?: { fastNewsList?: { code?: string; title?: string; showTime?: string }[] };
}

/** 快讯情感分类词表（宏观向，与个股新闻词表语料不同）：仅命中利多→bull，仅命中利空→bear，其余中性 */
const FLASH_BULL_WORDS = ['利好', '利多', '上涨', '大涨', '涨停', '降息', '降准', '宽松', '回购', '增持', '净买入', '超预期', '创新高', '新高', '增长', '回升', '反弹', '突破', '达成', '协议', '刺激', '振兴', '扩内需', '促消费'];
const FLASH_BEAR_WORDS = ['利空', '下跌', '大跌', '暴跌', '跌停', '加息', '收紧', '制裁', '关税', '冲突', '战争', '袭击', '下调', '预亏', '亏损', '下滑', '违约', '危机', '衰退', '调查', '处罚', '减持', '事故'];

/**
 * 拉取 7×24 财经快讯（东财 np-weblist）
 * 与个股新闻同款 WAF 特征：响应带 ACAO: * 但外域 Referer 被 567 秒拒，
 * 直连需禁发 Referer；仍失败时经本地服务 /api/fastnews 代理（依赖 3210 服务）
 * 返回空列表抛错，由调用方按空态处理
 */
export async function fetchFlashNews(limit = 8): Promise<NewsItem[]> {
  const direct = `https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=30&req_trace=${Date.now()}`;
  let j: EmFastNewsResp;
  try {
    j = await getJSON<EmFastNewsResp>(direct, {
      referrerPolicy: 'no-referrer', // 浏览器默认带 localhost 来源会被东财 WAF 以 567 拒绝
    });
  } catch {
    j = await getJSON<EmFastNewsResp>('/api/fastnews');
  }
  const items: NewsItem[] = [];
  for (const n of j.data?.fastNewsList ?? []) {
    const title = n.title ?? '';
    const showTime = n.showTime ?? '';
    if (!title || showTime.length < 16) continue;
    const bull = FLASH_BULL_WORDS.some((w) => title.includes(w));
    const bear = FLASH_BEAR_WORDS.some((w) => title.includes(w));
    items.push({
      time: showTime.slice(11, 16),
      title,
      sentiment: bull && !bear ? 'bull' : bear && !bull ? 'bear' : 'neutral',
      sector: '',
      link: n.code ? `https://finance.eastmoney.com/a/${n.code}.html` : undefined,
    });
    if (items.length >= limit) break;
  }
  if (items.length === 0) throw new Error('快讯数据为空');
  return items;
}

/** 金十快讯条目（标题级展示） */
export interface Jin10FlashItem {
  time: string;       // HH:mm
  title: string;
  important: boolean; // 金十标记的重要快讯
  link: string;       // 详情页：data.link（金十资讯）或 flash.jin10.com/detail/{id}
}

/** 金十 flash_newest.js 原始条目（data.title 常为空，正文以【标题】开头） */
interface Jin10FlashRaw {
  id?: string;
  time?: string;
  important?: number;
  data?: { title?: string | null; content?: string | null; link?: string | null };
}

/**
 * 拉取金十 7×24 快讯流（jin10.com/flash_newest.js，JSONP 文本格式）
 * 其 CDN 响应带重复 Access-Control-Allow-Origin 头，浏览器直连必被 CORS 拒绝
 * 降级链路：vite /jin10 代理（dev server Node 侧转发，不依赖 3210 服务）→ 本地服务
 * /api/jin10 代理（vite /api 代理 → server 3210 转发）→ 抛错由调用方按空态处理
 * 仅展示标题层级信息（title 字段或正文【】内标题），不含全文
 */
export async function fetchJin10Flash(limit = 20): Promise<Jin10FlashItem[]> {
  let r: Response;
  try {
    r = await fetch(`/jin10/flash_newest.js?t=${Date.now()}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch {
    r = await fetch('/api/jin10');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  }
  const text = await r.text();
  const m = text.match(/var newest = (\[[\s\S]*\]);/);
  if (!m) throw new Error('金十快讯格式异常');
  const list = JSON.parse(m[1]) as Jin10FlashRaw[];
  const items: Jin10FlashItem[] = [];
  for (const n of list) {
    const time = n.time ?? '';
    if (time.length < 16) continue;
    let title = (n.data?.title ?? '').trim();
    if (!title) {
      const content = (n.data?.content ?? '').replace(/<[^>]+>/g, '');
      title = content.match(/【(.+?)】/)?.[1] ?? content.slice(0, 50);
    }
    if (!title) continue;
    const link = (n.data?.link ?? '').trim() || (n.id ? `https://flash.jin10.com/detail/${n.id}` : '');
    items.push({ time: time.slice(11, 16), title, important: n.important === 1, link });
    if (items.length >= limit) break;
  }
  if (items.length === 0) throw new Error('金十快讯为空');
  return items;
}

/** 华尔街见闻宏观日历响应（public_date 为 Unix 秒，importance 1-4） */
interface WscnMacroResp {
  code?: number;
  data?: {
    items?: {
      public_date?: number;
      country?: string;
      title?: string;
      importance?: number;
      actual?: string;
      forecast?: string;
      previous?: string;
    }[];
  };
}

/** 财经日历条目（actual 公布后回填） */
export interface CalendarEvent {
  time: string;     // HH:mm
  event: string;    // 国家 · 事件
  prev: string;
  forecast: string;
  actual: string;
  importance: number;
}

/**
 * 拉取今日宏观财经日历（华尔街见闻 api-one-wscn，CORS 反射 Origin 可直连）
 * 过滤重要性 >= 2 的事件，按时间升序取前 limit 条；无事件抛错由调用方按空态处理
 */
export async function fetchMacroCalendar(limit = 8): Promise<CalendarEvent[]> {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const start = Math.floor(dayStart.getTime() / 1000);
  const j = await getJSON<WscnMacroResp>(`https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas?start=${start}&end=${start + 86399}`);
  const rows = (j.data?.items ?? [])
    .filter((x) => typeof x.public_date === 'number' && !!x.title && (x.importance ?? 0) >= 2)
    .sort((a, b) => (a.public_date ?? 0) - (b.public_date ?? 0))
    .slice(0, limit);
  if (rows.length === 0) throw new Error('今日无重要财经事件');
  return rows.map((x) => ({
    time: new Date((x.public_date ?? 0) * 1000).toTimeString().slice(0, 5),
    event: `${x.country ?? ''} · ${x.title}`,
    prev: x.previous || '—',
    forecast: x.forecast || '—',
    actual: x.actual || '—',
    importance: x.importance ?? 0,
  }));
}

/** 板块排行响应（clist 板块维度：f12/f14/f128/f140 字符串字段，f3/f104/f105/f136 数字字段） */
interface EmClistBoardResp {
  data?: { diff?: { f3?: number; f12?: string; f14?: string; f104?: number; f105?: number; f128?: string; f136?: number; f140?: string }[] };
}

/** 板块排行条目 */
export interface SectorBoard {
  code: string;       // 板块代码（BKxxxx）
  name: string;
  changePct: number;  // 板块指数涨跌幅 %
  upCount: number;    // 成分上涨家数
  downCount: number;  // 成分下跌家数
  leader: string;     // 领涨股名称
  leaderCode: string; // 领涨股代码
  leaderPct: number;  // 领涨股涨跌幅 %
}

/** 拉取板块排行（东财 clist：行业 t:2 / 概念 t:3，按涨跌幅降序前 20） */
export async function fetchSectorBoards(kind: 'industry' | 'concept'): Promise<SectorBoard[]> {
  const fs = kind === 'industry' ? 'm:90+t:2+f:!50' : 'm:90+t:3+f:!50';
  const j = await emGet<EmClistBoardResp>(
    `/api/qt/clist/get?pn=1&pz=20&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${fs}&fields=f3,f12,f14,f104,f105,f128,f136,f140`,
  );
  const diff = j.data?.diff ?? [];
  const rows = diff.filter((s) => !!s.f12 && !!s.f14 && typeof s.f3 === 'number');
  if (rows.length === 0) throw new Error('板块数据为空');
  return rows.map((s) => ({
    code: s.f12!, name: s.f14!, changePct: s.f3!,
    upCount: s.f104 ?? 0, downCount: s.f105 ?? 0,
    leader: s.f128 ?? '—', leaderCode: s.f140 ?? '', leaderPct: s.f136 ?? 0,
  }));
}

/** 板块成分股响应（f2 现价 / f3 涨跌幅 / f12 代码 / f14 名称） */
interface EmClistStockResp {
  data?: { diff?: { f2?: number; f3?: number; f12?: string; f14?: string }[] };
}

/** 板块成分股条目 */
export interface BoardStock {
  code: string;
  name: string;
  price: number;
  changePct: number;
}

/** 拉取板块成分股（按涨跌幅降序，默认前 8，用于板块大火→关联个股联动） */
export async function fetchBoardStocks(boardCode: string, limit = 8): Promise<BoardStock[]> {
  const j = await emGet<EmClistStockResp>(
    `/api/qt/clist/get?pn=1&pz=${limit}&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b:${boardCode}&fields=f2,f3,f12,f14`,
  );
  const diff = j.data?.diff ?? [];
  const rows = diff.filter((s) => !!s.f12 && !!s.f14 && typeof s.f2 === 'number' && typeof s.f3 === 'number');
  if (rows.length === 0) throw new Error('成分股数据为空');
  return rows.map((s) => ({ code: s.f12!, name: s.f14!, price: s.f2!, changePct: s.f3! }));
}

/* ===================== 细分板块观察（今日看板 SectorWatch） ===================== */

/** 东财批量行情响应（板块维度 ulist：f12/f14 字符串，f3/f104/f105 数字） */
interface EmUlistBoardResp {
  data?: { diff?: Record<string, number | string>[] };
}

/** 细分板块行情条目（板块观察用，轻量：不含领涨股） */
export interface BoardQuote {
  code: string;       // 板块代码（BKxxxx）
  name: string;
  changePct: number;  // 板块指数涨跌幅 %
  upCount: number;    // 成分上涨家数
  downCount: number;  // 成分下跌家数
}

/** 批量拉取指定板块行情（东财 ulist：secids=90.BKxxxx，行业/概念板块可混合，一次请求） */
export async function fetchBoardQuotes(codes: string[]): Promise<Record<string, BoardQuote>> {
  if (codes.length === 0) return {};
  const secids = codes.map((c) => `90.${c}`).join(',');
  const j = await emGet<EmUlistBoardResp>(`/api/qt/ulist.np/get?secids=${secids}&fltt=2&fields=f3,f12,f14,f104,f105`);
  const out: Record<string, BoardQuote> = {};
  for (const d of j.data?.diff ?? []) {
    const code = String(d.f12 ?? '');
    if (!code || !d.f14 || typeof d.f3 !== 'number') continue;
    out[code] = {
      code, name: String(d.f14), changePct: d.f3,
      upCount: typeof d.f104 === 'number' ? d.f104 : 0,
      downCount: typeof d.f105 === 'number' ? d.f105 : 0,
    };
  }
  if (Object.keys(out).length === 0) throw new Error('板块行情数据为空');
  return out;
}

/** 分页拉取全量板块清单（板块管理选择器用：行业约 86 个一页拉完，概念数百个自动翻页，上限 8 页） */
export async function fetchAllBoards(kind: 'industry' | 'concept'): Promise<SectorBoard[]> {
  const fs = kind === 'industry' ? 'm:90+t:2+f:!50' : 'm:90+t:3+f:!50';
  const out: SectorBoard[] = [];
  const pz = 100;
  for (let pn = 1; pn <= 8; pn++) {
    const j = await emGet<EmClistBoardResp>(
      `/api/qt/clist/get?pn=${pn}&pz=${pz}&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${fs}&fields=f3,f12,f14,f104,f105,f128,f136,f140`,
    );
    const rows = (j.data?.diff ?? []).filter((s) => !!s.f12 && !!s.f14 && typeof s.f3 === 'number');
    for (const s of rows) {
      out.push({
        code: s.f12!, name: s.f14!, changePct: s.f3!,
        upCount: s.f104 ?? 0, downCount: s.f105 ?? 0,
        leader: s.f128 ?? '—', leaderCode: s.f140 ?? '', leaderPct: s.f136 ?? 0,
      });
    }
    if (rows.length < pz) break; // 最后一页不足一整页，翻页结束
  }
  if (out.length === 0) throw new Error('板块清单为空');
  return out;
}

/** 板块成分股分页响应（total 为成分股总数，含平盘与停牌） */
interface EmClistStockPageResp {
  data?: { total?: number; diff?: { f2?: number; f3?: number; f12?: string; f14?: string }[] };
}

/** 板块成分股涨/平/跌三栏视图 */
export interface BoardStocksView {
  up: BoardStock[];   // 上涨股，按涨幅降序（仅 changePct > 0）
  flat: BoardStock[]; // 平盘股（changePct === 0，位于两页拉取交界，通常可全部覆盖）
  down: BoardStock[]; // 下跌股，跌幅最深的在前（仅 changePct < 0）
  total: number;      // 成分股总数（含平盘与停牌）
}

/**
 * 拉取板块成分股涨/平/跌三向列表（细分板块观察用）
 * 涨幅降序 + 升序各取前 N：分别过滤出纯涨/纯跌；平盘股正处两页交界，取并集去重
 */
export async function fetchBoardStocksBoth(boardCode: string, limit = 50): Promise<BoardStocksView> {
  const base = `/api/qt/clist/get?pn=1&pz=${limit}&np=1&fltt=2&invt=2&fid=f3&fs=b:${boardCode}&fields=f2,f3,f12,f14`;
  const [top, bottom] = await Promise.all([
    emGet<EmClistStockPageResp>(`${base}&po=1`),
    emGet<EmClistStockPageResp>(`${base}&po=0`),
  ]);
  const map = (j: EmClistStockPageResp) =>
    (j.data?.diff ?? [])
      .filter((s) => !!s.f12 && !!s.f14 && typeof s.f2 === 'number' && typeof s.f3 === 'number')
      .map((s) => ({ code: s.f12!, name: s.f14!, price: s.f2!, changePct: s.f3! }));
  const topList = map(top);
  const bottomList = map(bottom);
  const up = topList.filter((s) => s.changePct > 0);
  const down = bottomList.filter((s) => s.changePct < 0);
  const flat: BoardStock[] = [];
  const seen = new Set<string>();
  for (const s of [...topList, ...bottomList]) {
    if (s.changePct !== 0 || seen.has(s.code)) continue;
    seen.add(s.code);
    flat.push(s);
  }
  const total = top.data?.total ?? bottom.data?.total ?? 0;
  if (up.length === 0 && flat.length === 0 && down.length === 0 && total === 0) throw new Error('成分股数据为空');
  return { up, flat, down, total };
}
