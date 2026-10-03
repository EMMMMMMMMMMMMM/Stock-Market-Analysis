import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useNavigationType, useParams } from 'react-router-dom';
import { Button, Modal, Form, InputNumber, Select, Checkbox, Popconfirm, Segmented } from 'antd';
import { ArrowLeftOutlined, BellOutlined, StarOutlined, StarFilled, ExperimentOutlined } from '@ant-design/icons';
import { AIAnalysisDrawer } from '../components/aiAnalysis';
import KLineChartSVG, { type PolyLine } from '../components/KLineChartSVG';
import IntradayInsightChart from '../components/IntradayInsightChart';
import IntradayInsightModal from '../components/IntradayInsightModal';
import CapitalContrastModal from '../components/CapitalContrastModal';
import ChartLayerControls, { loadChartLayers, saveChartLayers, type ChartLayers } from '../components/ChartLayerControls';
import DataStateView from '../components/DataStateView';
import EqualScrollPanel from '../components/EqualScrollPanel';
import { resistanceLevels, resToRefLine, type ResLevel } from '../core/resistance';
import { topDivergences, type DivergenceSignal } from '../core/divergence';
import { detectTopPatterns, type TopPattern } from '../core/patterns';
import { topSignal, type TopSignal } from '../core/top_scoring';
import TopWarningPanel from '../components/TopWarningPanel';
import TopWarningBadge from '../components/TopWarningBadge';
import ChipLooseningPanel from '../components/ChipLooseningPanel';
import ResonanceCard from '../components/ResonanceCard';
import SectorMatrixPanel from '../components/SectorMatrixPanel';
import TraderProfilerModal from '../components/TraderProfilerModal';
import { buildChipLooseningEvents, supportsChipLooseningCode } from '../core/chipLoosening';
import { aggregateKLine, type IntradayItem, type KLineItem, type Period, type FundFlowDay, type TradeMark, type SurgeMarker } from '../core/types';
import { buildSellProtocol, REFLOW_PCT, windowRuleText, type RotationState, type SellProtocolView } from '../core/sellProtocol';
import { fetchDailyKLine, fetchIntraday, fetchQuotes, fetchKLine, fetchOrderBook, fetchFundFlow, fetchSector, fetchStockNews, enhanceNewsSentiment, isMarketOpen, isGlobalCode, indexNameOf, globalNameOf, type LiveQuote, type OrderLevel, type SectorInfo } from '../api/market';
import { startFreshPoll } from '../utils/poll';
import { indicatorReadouts, refLines, nearestRefLine, crossSignals, realSignals, intradaySignals, tier41, atrRatioOf, atrSeries, tOverlay, isEtfCode, engineWeeklySignals, pendingDailySignal, injectLiveWeek, dateStrLocal, mondayOf, STOP_EXIT_REASONS, type RefLine, type SignalPoint, type SignalSource, type IntradaySignalPoint } from '../core/indicators';
import { getChain, getChainAsync, hasLocalChain, type ChainResult, type StockNews } from '../core/sector';
import { useCloseScanSync } from '../hooks/useCloseScanSync';
import { useDiagnosticIntradayCatchup } from '../hooks/useDiagnosticIntradayCatchup';
import { llmChat } from '../api/llm';
import OrderBook from '../components/OrderBook';
import PositionSizer from '../components/PositionSizer';
import { useAlerts } from '../stores/alerts';
import { useAccount, calcFees } from '../stores/account';
import { lookupName } from '../core/dict';
import { useWatchlist } from '../stores/watchlist';
import GroupSelect from '../components/GroupSelect';
import { useWorkbench } from '../stores/workbench';
import { antd } from '../antd-static';

type TabKey = Period | 'intraday';

/** 空数组常量：日K/分时未就绪时的稳定引用，避免 useMemo 依赖随渲染抖动 */
const EMPTY_KLINE: KLineItem[] = [];
const EMPTY_INTRADAY: IntradayItem[] = [];

/** 量价背离的量值格式：大值折算万手 */
const fmtDvVol = (v1: number, v2: number) =>
  v1 >= 10000
    ? `${(v1 / 10000).toFixed(1)}→${(v2 / 10000).toFixed(1)}万手`
    : `${Math.round(v1)}→${Math.round(v2)}手`;

/** 压力位卡片左侧类型短标签：按名称前缀映射十路来源（两字宽对齐网格列） */
const resTagOf = (l: ResLevel): string =>
  l.name.startsWith('整数') ? '整数'
    : l.name.startsWith('前高') ? '前高'
      : l.name.startsWith('未回补') ? '缺口'
        : l.name.startsWith('MA') ? '均线'
          : l.name.startsWith('布林') ? '布林'
            : l.name.startsWith('斐波') ? '斐波'
              : l.name.startsWith('下降趋势') ? '趋势'
                : l.name.startsWith('巨量') ? '巨量'
                  : l.name.startsWith('持仓成本') ? '成本'
                    : '量价';

/** 压力位显示范围档位：控制卡片与图表叠加线的距离上限（评分仍用全量） */
type ResRangeKey = 'near' | 'mid' | 'all';
const RES_RANGE_MAX: Record<ResRangeKey, number> = { near: 5, mid: 10, all: Infinity };
const RES_RANGE_OPTIONS: { label: string; value: ResRangeKey }[] = [
  { label: '近距≤5%', value: 'near' },
  { label: '中距≤10%', value: 'mid' },
  { label: '全部', value: 'all' },
];
const RES_RANGE_KEY = 'sr-res-range';          // 档位持久化键（记忆上次选择）
const loadResRange = (): ResRangeKey => {
  const v = localStorage.getItem(RES_RANGE_KEY);
  return v === 'near' || v === 'mid' || v === 'all' ? v : 'near';
};

const PERIODS: { key: TabKey; label: string }[] = [
  { key: 'intraday', label: '分时' },
  { key: 'day', label: '日K' },
  { key: 'week', label: '周K' },
  { key: 'month', label: '月K' },
  { key: 'year', label: '年K' },
];

/** 仅 KDJ 触发（3O 最大噪声源：占 B 信号 63%、净贡献 −0.17%）→ 弱化展示；多源合并按最强源定级不算弱化 */
const isKdjOnly = (srcs?: SignalSource[]) =>
  srcs != null && srcs.length > 0 && srcs.every((s) => s === 'KDJ');

/** 净占比百分点格式化（卖出协议吸筹/回流判定口径，带符号保留 1 位小数） */
const pp = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}pp`;

/** 解析事件时间为结构化日期与时分，防止窄列折行错乱 */
function formatEventTime(timeStr: string): { date: string; clock: string } {
  if (!timeStr) return { date: '', clock: '' };
  const str = timeStr.trim();
  const spaceIdx = str.indexOf(' ');
  if (spaceIdx > 0) {
    return {
      date: str.slice(0, spaceIdx),
      clock: str.slice(spaceIdx + 1, spaceIdx + 6),
    };
  }
  if (str.includes(':')) {
    return { date: '', clock: str.slice(0, 5) };
  }
  return { date: str, clock: '' };
}

/** 预备徽章分级提示（tooltip，注明 3O 分级依据） */
const PROV_TIP = '盘中指标随现价实时变动，尾盘跳水可能使信号消失（重绘属性，非缺陷）；收盘确认后才计入信号序列。观察层定位，不构成交易依据（3O）。触发源分级：RSI 类 15 年净贡献 +0.26%、KDJ 类 −0.17%，故 KDJ 类弱化展示。';

/**
 * 预备信号去抖（滞回）：点亮需连续 n 个轮询周期命中、熄灭需连续 n 个周期未命中（防秒级闪烁）。
 * raw 为 useMemo 产物（每轮询周期新引用）作周期 tick；resetKey 变化（切股/开闭市转换）清零重来
 */
function usePendingDebounce(raw: unknown[], resetKey: string, n = 2): boolean {
  const [on, setOn] = useState(false);
  const c = useRef({ hit: 0, miss: 0, on: false });
  useEffect(() => {
    c.current = { hit: 0, miss: 0, on: false };
    setOn(false);
  }, [resetKey]);
  useEffect(() => {
    const st = c.current;
    if (raw.length > 0) { st.miss = 0; st.hit += 1; } else { st.hit = 0; st.miss += 1; }
    const next = st.hit >= n || (st.on && st.miss < n);
    if (next !== st.on) { st.on = next; setOn(next); }
  }, [raw, n]);
  return on;
}

/** 个股详情 · 全景视图 */
export default function StockDetail() {
  // 路由可带市场前缀（sh000001）：上证指数 000001 与平安银行同码须消歧；个股纯 6 位代码行为不变
  const { code: rawCode = '' } = useParams();
  const code = /^(sh|sz)\d{6}$/.test(rawCode) ? rawCode.slice(2) : rawCode; // 展示/存储用纯代码
  const navigate = useNavigate();
  const navType = useNavigationType();
  const { addRule } = useAlerts();
  // 默认落在分时 tab（盘中场景最常用），日/周/月 K 仍可手动切换
  const [period, setPeriod] = useState<TabKey>('intraday');
  const [layerSettings, setLayerSettings] = useState<Record<TabKey, ChartLayers>>(() => ({
    intraday: loadChartLayers('intraday'), day: loadChartLayers('day'), week: loadChartLayers('week'), month: loadChartLayers('month'), year: loadChartLayers('year'),
  }));
  const layers = layerSettings[period];
  const changeLayers = (next: ChartLayers) => { saveChartLayers(period, next); setLayerSettings((all) => ({ ...all, [period]: next })); };
  const [insightDate, setInsightDate] = useState<string | null>(null);
  const [insightEntry, setInsightEntry] = useState<{ code: string; date: string } | null>(null);

  // 换股或切换周期时清空分时总结入口与日期，严防跨股票/跨周期残留
  useEffect(() => {
    setInsightEntry(null);
    setInsightDate(null);
  }, [rawCode, period]);

  // 换股时立即清空上一只股票的行情数据、报价缓存与板块状态，严防跨代码幽灵数据
  useEffect(() => {
    setDailyCache(null);
    setDailyState('loading');
    setRealIntraday(null);
    setIntradayState('loading');
    setQuoteCache(null);
    setOrderBook(null);
    setSectorState(null);
    setSectorCode(null);
    setSectorName('');
  }, [rawCode]);
  const [contrastOpen, setContrastOpen] = useState(false);
  const [alertOpen, setAlertOpen] = useState(false);
  const [watchOpen, setWatchOpen] = useState(false);
  const [aiAnalysisOpen, setAiAnalysisOpen] = useState(false);

  const [profilerOpen, setProfilerOpen] = useState(false);
  const [profilerTarget, setProfilerTarget] = useState(code);
  const [sectorCode, setSectorCode] = useState<string | null>(null);
  const [sectorName, setSectorName] = useState<string>('');
  const [sectorResolveStatus, setSectorResolveStatus] = useState<'success' | 'source_failed' | 'no_sector' | 'loading'>('loading');
  const [sectorResolveError, setSectorResolveError] = useState<string | null>(null);
  const [sectorRetryTrigger, setSectorRetryTrigger] = useState<number>(0);
  const [form] = Form.useForm();
  const [watchForm] = Form.useForm();

  // 日 K 与代码强绑定存储，仅当代码完全匹配时渲染，换股首轮渲染立即派生为 null，杜绝跨代码幽灵日 K
  const [dailyCache, setDailyCache] = useState<{ code: string; data: KLineItem[] } | null>(null);
  const realDaily = dailyCache?.code === rawCode ? dailyCache.data : null;
  const [realIntraday, setRealIntraday] = useState<IntradayItem[] | null>(null);
  // 日 K 请求版本序号：单调递增防御竞态倒灌，Hook 确认收盘新日 K 时递增，杜绝页面初始慢请求覆盖新日 K
  const dailyReqSeqRef = useRef(0);
  // 报价与代码绑定存储，仅当代码完全匹配时渲染，换股时立即清空旧报价
  const [quoteCache, setQuoteCache] = useState<{ code: string; quote: LiveQuote } | null>(null);
  const liveQuote = quoteCache?.code === rawCode ? quoteCache.quote : null;
  const [quoteStatusCache, setQuoteStatusCache] = useState<{ code: string; status: 'loading' | 'ok' | 'fail' } | null>(null);
  const quoteStatus = quoteStatusCache?.code === rawCode ? quoteStatusCache.status : 'loading';
  const quoteRequestSeqRef = useRef(0);

  const validCode = /^\d{6}$/.test(code) || isGlobalCode(rawCode);

  // 收盘扫描跨时段持续监听、日 K 原子核验与诊断刷新生命周期
  const {
    engineCloseDate,
    refreshKey: diagRefreshKey,
    refreshDiagnostic,
  } = useCloseScanSync({
    code: rawCode,
    validCode,
    isOpen: aiAnalysisOpen,
    onDailyBarsArrived: (bars) => {
      dailyReqSeqRef.current++;
      setDailyCache({ code: rawCode, data: bars });
    },
    onDailyStateChange: (st) => setDailyState(st),
  });

  const { stocks, addStock, removeStock } = useWatchlist();
  const info = stocks.find((s) => s.code === rawCode);
  const name = info?.name ?? liveQuote?.name ?? indexNameOf(rawCode) ?? globalNameOf(rawCode) ?? lookupName(code) ?? code;
  // 个股笔记（P1-4 交易工作台）：服务端持久化，此页只读展示
  const { notes, loadAll: loadNotes } = useWorkbench();
  useEffect(() => { loadNotes().catch(() => {/* 服务未启动时隐藏笔记卡片 */}); }, [loadNotes]);
  const stockNote = notes.find((n) => n.code === code);
  // K 线/分时/现价：真实行情（腾讯前复权日K + 当日分钟线 + 东财实时快照）；
  // 各源独立三态（加载中/成功/失败）：加载中渲染骨架屏、失败渲染拉取失败面板，不再用模拟数据占位
  const [orderBook, setOrderBook] = useState<{ bids: OrderLevel[]; asks: OrderLevel[] } | null>(null);
  const [dailyState, setDailyState] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [intradayState, setIntradayState] = useState<'loading' | 'ok' | 'fail'>('loading');
  // 失败重试计数：递增触发日K/分时/现价/资金流全量重拉，并清空周/月 K 缓存
  const [reloadKey, setReloadKey] = useState(0);
  // 周/月 K 由腾讯接口拉取，缓存与代码绑定（渲染期派生，切换股票不串台）：
  // undefined 未加载 / null 失败回退聚合 / 数组成功
  const [weekCache, setWeekCache] = useState<{ code: string; data: KLineItem[] | null } | null>(null);
  const [monthCache, setMonthCache] = useState<{ code: string; data: KLineItem[] | null } | null>(null);
  const realWeek = weekCache?.code === rawCode ? weekCache.data : undefined;
  const realMonth = monthCache?.code === rawCode ? monthCache.data : undefined;
  useEffect(() => {
    if (!validCode) return;
    let alive = true;
    const reqVer = ++dailyReqSeqRef.current;
    fetchDailyKLine(rawCode, 320)
      .then((d) => {
        if (alive && reqVer >= dailyReqSeqRef.current) {
          setDailyCache({ code: rawCode, data: d });
          setDailyState('ok');
        }
      })
      .catch(() => {
        if (alive && reqVer >= dailyReqSeqRef.current) {
          setDailyState('fail');
        }
      });
    fetchIntraday(rawCode)
      .then((d) => { if (alive) { setRealIntraday(d); setIntradayState('ok'); } })
      .catch(() => { if (alive) setIntradayState('fail'); });
    setQuoteStatusCache({ code: rawCode, status: 'loading' });
    const quoteRequestSeq = ++quoteRequestSeqRef.current;
    fetchQuotes([rawCode])
      .then((q) => {
        if (!alive || quoteRequestSeq !== quoteRequestSeqRef.current) return;
        const quote = q[rawCode];
        if (quote && Number.isFinite(quote.price) && quote.price > 0 && Number.isFinite(quote.changePct)) {
          setQuoteCache({ code: rawCode, quote });
          setQuoteStatusCache({ code: rawCode, status: 'ok' });
        } else {
          setQuoteCache(null);
          setQuoteStatusCache({ code: rawCode, status: 'fail' });
        }
      })
      .catch(() => {
        if (alive && quoteRequestSeq === quoteRequestSeqRef.current) {
          setQuoteCache(null);
          setQuoteStatusCache({ code: rawCode, status: 'fail' });
        }
      });
    fetchOrderBook(rawCode)
      .then((ob) => { if (alive && ob) setOrderBook(ob); })
      .catch(() => {});
    return () => { alive = false; };
  }, [rawCode, validCode, reloadKey]);
  // 失败重试：三态复位 + 周/月/资金流缓存清空后重拉
  const retryFetch = () => {
    quoteRequestSeqRef.current++;
    setQuoteCache(null);
    setQuoteStatusCache({ code: rawCode, status: 'loading' });
    setDailyState('loading');
    setIntradayState('loading');
    setWeekCache(null);
    setMonthCache(null);
    setFundCache(null);
    setReloadKey((k) => k + 1);
  };
  // 盘中现价轮询：3s 节奏 + 新鲜度保底（常规超时立即取消换新 / 替补宽限一轮 / 两周期强制重发；休市跳过）
  useEffect(() => {
    if (!validCode) return;
    return startFreshPoll(async (signal) => {
      const quoteRequestSeq = ++quoteRequestSeqRef.current;
      try {
        const q = await fetchQuotes([rawCode], signal);
        if (signal.aborted || quoteRequestSeq !== quoteRequestSeqRef.current) return;
        const quote = q[rawCode];
        if (!quote || !Number.isFinite(quote.price) || quote.price <= 0 || !Number.isFinite(quote.changePct)) throw new Error('实时报价为空');
        setQuoteCache({ code: rawCode, quote });
        setQuoteStatusCache({ code: rawCode, status: 'ok' });
      } catch {
        if (!signal.aborted && quoteRequestSeq === quoteRequestSeqRef.current) {
          setQuoteCache(null);
          setQuoteStatusCache({ code: rawCode, status: 'fail' });
        }
      }
    }, 3_000, { active: isMarketOpen });
  }, [rawCode, validCode]);
  // 盘中分时轮询：5s 节奏 + 新鲜度保底（分钟粒度数据源；停在分时 tab 时才刷新，离开即停）
  useEffect(() => {
    if (!validCode || period !== 'intraday') return;
    return startFreshPoll(async (signal) => {
      const d = await fetchIntraday(rawCode, signal);
      if (!signal.aborted && d && d.length > 0) setRealIntraday(d);
    }, 5_000, { active: isMarketOpen });
  }, [rawCode, validCode, period]);
  useDiagnosticIntradayCatchup({
    code: rawCode,
    enabled: validCode && aiAnalysisOpen && period !== 'intraday',
    bars: realIntraday,
    onBars: setRealIntraday,
  });
  // 盘中五档高频轮询：3s 节奏 + 新鲜度保底（仅详情页 + 盘中生效），腾讯单源（东财 f11-f40 实测无数据，备源已移除）
  useEffect(() => {
    if (!validCode) return;
    return startFreshPoll(async (signal) => {
      const ob = await fetchOrderBook(rawCode, signal);
      if (!signal.aborted && ob) setOrderBook(ob);
    }, 3_000, { active: isMarketOpen });
  }, [rawCode, validCode]);
  // 交易时段时钟（30s 检查，仅在开闭市/尾盘边界翻转时 setState，无数据轮询）：
  // 预备徽章与止损盯守的开市门控 + 14:45 尾盘收敛标注共用
  const [mktClock, setMktClock] = useState(() => ({ open: isMarketOpen(), tail: false }));
  useEffect(() => {
    const tickClock = () => {
      const d = new Date();
      const open = isMarketOpen(d);
      const m = d.getHours() * 60 + d.getMinutes();
      setMktClock((prev) => {
        const next = { open, tail: open && m >= 14 * 60 + 45 };
        return prev.open === next.open && prev.tail === next.tail ? prev : next;
      });
    };
    tickClock();
    const id = setInterval(tickClock, 30_000);
    return () => clearInterval(id);
  }, []);
  const marketOpen = mktClock.open;
  const daily = realDaily ?? EMPTY_KLINE;
  const intraday = realIntraday ?? EMPTY_INTRADAY;
  // 日 K/分时综合状态（代码不匹配时首轮渲染立即呈现 loading 隔离旧数据，无效代码直接判失败避免骨架屏常驻；ok 但数据为空归入 empty）
  const isDailyMatched = dailyCache?.code === rawCode;
  const dailySt: 'loading' | 'ok' | 'fail' | 'empty' = !validCode ? 'fail'
    : !isDailyMatched ? 'loading'
    : dailyState === 'ok' ? (daily.length ? 'ok' : 'empty') : dailyState;
  const intradaySt: 'loading' | 'ok' | 'fail' | 'empty' = !validCode ? 'fail'
    : intradayState === 'ok' ? (intraday.length ? 'ok' : 'empty') : intradayState;
  // 周 K 始终拉取（V4.1 分级需要周线 ATR14，与当前 tab 无关）；月 K 仅在切到月/年时懒加载
  useEffect(() => {
    if (!validCode) return;
    let alive = true;
    if (realWeek === undefined) {
      fetchKLine(rawCode, 'week', 320)
        .then((d) => { if (alive) setWeekCache({ code: rawCode, data: d }); })
        .catch(() => { if (alive) setWeekCache({ code: rawCode, data: null }); });
    }
    if ((period === 'month' || period === 'year') && realMonth === undefined) {
      fetchKLine(rawCode, 'month', 320)
        .then((d) => { if (alive) setMonthCache({ code: rawCode, data: d }); })
        .catch(() => { if (alive) setMonthCache({ code: rawCode, data: null }); });
    }
    return () => { alive = false; };
  }, [period, rawCode, validCode, realWeek, realMonth]);
  // K 线 tab 数据解析（渲染用）：周/月接口失败但日 K 可用时回退日线聚合（仍为真实数据，标「日线聚合」）
  const klineView = useMemo<{ data: KLineItem[] | null; state: 'loading' | 'ok' | 'fail' | 'empty'; fallback: boolean }>(() => {
    if (period === 'day') {
      return daily.length
        ? { data: realDaily, state: 'ok', fallback: false }
        : { data: null, state: dailySt, fallback: false };
    }
    if (period === 'week') {
      if (realWeek && realWeek.length) return { data: realWeek, state: 'ok', fallback: false };
      if (realWeek === null && daily.length) return { data: aggregateKLine(daily, 'week'), state: 'ok', fallback: true };
      return { data: null, state: !validCode || realWeek === null ? 'fail' : realWeek ? 'empty' : 'loading', fallback: false };
    }
    // month / year
    if (realMonth && realMonth.length) {
      return { data: period === 'month' ? realMonth : aggregateKLine(realMonth, 'year'), state: 'ok', fallback: false };
    }
    if (realMonth === null && daily.length) return { data: aggregateKLine(daily, period === 'year' ? 'year' : 'month'), state: 'ok', fallback: true };
    return { data: null, state: !validCode || realMonth === null ? 'fail' : realMonth ? 'empty' : 'loading', fallback: false };
  }, [period, realDaily, realWeek, realMonth, daily, dailySt, validCode]);
  // B/S 信号：周K 用 V4.1 引擎口径（零轴上金叉入场 + 20周/2.5ATR 退出，与回测 pool_weekly15.mjs 一致）；
  // 日/月/年保留 V3.0 指标口径（文档定位：日K = 观察层）；分时 tab 下 K 线信号不参与渲染
  const weeklyK = useMemo(() => realWeek ?? aggregateKLine(daily, 'week'), [realWeek, daily]);
  const engine = useMemo(() => engineWeeklySignals(weeklyK), [weeklyK]);
  // 周K 决策层自解释：最近信号 + 晚于它的最近被拒金叉（说明"为何近期没有新信号"）
  const lastEngPt = engine.points.at(-1) ?? null;
  const lastEngRej = engine.rejected.filter((r) => !lastEngPt || r.date > lastEngPt.date).at(-1) ?? null;
  const signals = useMemo(
    () => (period === 'week' ? engine.points : realSignals(period === 'intraday' ? [] : klineView.data ?? [])),
    [period, klineView, engine],
  );
  // 分时 B/S 信号：同一套指标逻辑按分钟现价计算（分时数据 5s 轮询更新后自动重算）
  const intradaySigs = useMemo(() => intradaySignals(intraday), [intraday]);
  // 账户数据（交易标记与持仓计算的数据源；直进个股页也要加载，故在此先行拉取）
  const { trades, loadAll } = useAccount();
  useEffect(() => {
    loadAll().catch(() => {/* 服务未启动时静默，账户页会给出提示 */});
  }, [loadAll]);
  // 我的交易标记：账户买卖记录映射到 K 线各周期（圈形 B/S 徽章，与信号三角区分）
  const tradeMarks = useMemo<TradeMark[]>(
    () => trades
      .filter((t) => t.code === code)
      .map((t) => {
        const [d, tm] = String(t.time).split(' ');
        return { date: d, time: tm, direction: t.direction, price: t.price, qty: t.qty };
      })
      .filter((m) => /^\d{4}-\d{2}-\d{2}$/.test(m.date)),
    [trades, code],
  );
  // 分时图标记仅取当日交易（分时数据为当日分钟流；历史交易在 K 线图上体现）
  const intradayMarks = useMemo(
    () => tradeMarks.filter((m) => m.date === dateStrLocal()),
    [tradeMarks],
  );
  const readouts = useMemo(() => indicatorReadouts(daily), [daily]);
  // 个股消息面：真实东财新闻列表（关键词情感分类）；data 为 null 表示拉取失败（不再回退模拟数据）
  // 缓存与代码绑定（切换股票不串台），与周/月 K 缓存同款模式
  const [newsState, setNewsState] = useState<{ code: string; data: StockNews[] | null } | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchStockNews(rawCode)
      .then((items) => { if (!cancelled) setNewsState({ code: rawCode, data: items }); })
      .catch(() => { if (!cancelled) setNewsState({ code: rawCode, data: null }); });
    return () => { cancelled = true; };
  }, [rawCode]);
  // undefined = 加载中（含切换股票）/ null = 失败 / 数组 = 数据
  const news = newsState?.code === rawCode ? newsState.data : undefined;
  const newsReal = news != null;
  const retryNews = () => setNewsState(null);
  // AI 情感增强（#5C）：关键词结果先展示，LLM 批量分类返回后原地更新标签（失败静默保持规则结果）
  const newsRef = useRef<StockNews[]>([]);
  newsRef.current = news ?? [];
  useEffect(() => {
    if (!newsReal) return;
    let cancelled = false;
    enhanceNewsSentiment(newsRef.current)
      .then((map) => {
        if (cancelled || map.size === 0) return;
        setNewsState((prev) => prev?.code === rawCode && prev.data
          ? { code: rawCode, data: prev.data.map((n) => (n.id && map.has(n.id) ? { ...n, sentiment: map.get(n.id)! } : n)) }
          : prev);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [rawCode, newsReal]);
  const allEvents = useAlerts((s) => s.events);
  const stockEvents = allEvents.filter((e) => e.code === rawCode);
  // 盘中量价异动标记（观察层）：本股 surge 事件映射图表徽章；量比为盘中实时值，
  // 标记自模块上线日前向积累，上线前历史 K 线无盘中异动标记
  const surgeMarkers = useMemo<SurgeMarker[]>(
    () => stockEvents
      .filter((e) => e.id.includes('_surge_'))
      .map((e) => ({
        date: e.time.slice(0, 10),
        time: e.time.slice(11, 16),
        dir: e.id.endsWith('_down') ? 'down' : 'up',
        summary: e.message,
      })),
    [stockEvents],
  );
  // 分时图仅取当日事件（分时数据为当日分钟流；历史事件在 K 线图上体现）
  const intradaySurge = useMemo(
    () => surgeMarkers.filter((m) => m.date === dateStrLocal()),
    [surgeMarkers],
  );

  // 现价只接受本股有效实时报价，历史日 K 不参与实时盈亏与信号判断
  const curPrice = liveQuote?.price ?? 0;

  /* ===== 3O 功能一：盘中预备信号（现价充当未收盘 K 线，零口径漂移） ===== */
  // 盘中累积高低（渲染期幂等极值合并，每日重置）：live bar 三处合成源之二
  const dayHiLoRef = useRef<{ date: string; hi: number; lo: number } | null>(null);
  if (liveQuote && liveQuote.price > 0) {
    const today = dateStrLocal();
    const cur = dayHiLoRef.current;
    dayHiLoRef.current = cur?.date === today
      ? { date: today, hi: Math.max(cur.hi, liveQuote.price), lo: Math.min(cur.lo, liveQuote.price) }
      : { date: today, hi: liveQuote.price, lo: liveQuote.price };
  }
  // live bar：date=今日，high/low = 日线末根快照 ∪ 盘中累积 ∪ 分时极值 ∪ 现价，close=现价（RSI/KDJ/MACD 不用 volume）
  const liveBar = useMemo<KLineItem | null>(() => {
    if (!marketOpen || !(curPrice > 0) || daily.length === 0) return null;
    const today = dateStrLocal();
    const last = daily[daily.length - 1];
    const snap = last.date === today ? last : null;
    const hiLo = dayHiLoRef.current?.date === today ? dayHiLoRef.current : null;
    const intraHi = intraday.length ? Math.max(...intraday.map((d) => d.price)) : null;
    const intraLo = intraday.length ? Math.min(...intraday.map((d) => d.price)) : null;
    return {
      date: today,
      open: snap?.open ?? curPrice,
      high: Math.max(snap?.high ?? curPrice, hiLo?.hi ?? curPrice, intraHi ?? curPrice, curPrice),
      low: Math.min(snap?.low ?? curPrice, hiLo?.lo ?? curPrice, intraLo ?? curPrice, curPrice),
      close: curPrice,
      volume: snap?.volume ?? 0,
    };
  }, [marketOpen, curPrice, daily, intraday]);
  // 日K 口径预备：realSignals 原函数直调（冷却/多空中性/暖机全量继承），A股（含指数/ETF）专属——全球品种收盘时点不同不出
  const rawDailyPend = useMemo<SignalPoint[]>(
    () => (liveBar && !isGlobalCode(rawCode) && dailySt === 'ok' ? pendingDailySignal(daily, liveBar) : []),
    [liveBar, daily, dailySt, rawCode],
  );
  // 分时口径预备：形成中分钟（末根）上的信号即"分钟预备"（渲染层判定语义，不写入信号序列）
  const rawIntraPend = useMemo(() => {
    if (!marketOpen || intraday.length === 0) return [];
    const lastT = intraday[intraday.length - 1].time;
    return intradaySigs.filter((s) => s.time === lastT);
  }, [marketOpen, intraday, intradaySigs]);
  // 去抖滞回（点亮/熄灭各需连续 2 个轮询周期）；休市立即熄灭（&& marketOpen）；切股/开闭市清零
  const dailyPendOn = usePendingDebounce(rawDailyPend, `${rawCode}|${marketOpen}`) && marketOpen;
  const intraPendOn = usePendingDebounce(rawIntraPend, `${rawCode}|${marketOpen}`) && marketOpen;
  // 熄灭宽限期内的展示值取最近一次命中（渲染期幂等写 ref）
  const lastDailyPendRef = useRef<SignalPoint | null>(null);
  if (rawDailyPend.length > 0) lastDailyPendRef.current = rawDailyPend[0];
  const dailyPend = dailyPendOn && curPrice > 0 ? lastDailyPendRef.current : null;
  const lastIntraPendRef = useRef<IntradaySignalPoint | null>(null);
  if (rawIntraPend.length > 0) lastIntraPendRef.current = rawIntraPend[0];
  const intraPend = intraPendOn ? lastIntraPendRef.current : null;

  // 持仓信息（有买入该股才显示）
  const position = (() => {
    let qty = 0, cost = 0;
    for (const t of trades.filter((x) => x.code === code)) {
      const fees = calcFees(t.direction, t.price, t.qty);
      const totalFees = fees.commission + fees.stampTax + fees.transferFee;
      if (t.direction === 'buy') {
        cost += fees.amount + totalFees;
        qty += t.qty;
      } else if (qty > 0) {
        cost -= (cost / qty) * t.qty;
        qty -= t.qty;
      }
    }
    return qty > 0 ? { qty, avgCost: +(cost / qty).toFixed(3), pnl: curPrice > 0 ? +((curPrice - cost / qty) * qty).toFixed(2) : null } : null;
  })();
  // 当前持仓期起点：qty 从 0 转正的买入日（卖出清零后重新起算），做T 锚定用
  const entryDate = (() => {
    let qty = 0, start: string | null = null;
    const list = trades.filter((x) => x.code === code).sort((a, b) => a.time.localeCompare(b.time));
    for (const t of list) {
      if (t.direction === 'buy') {
        if (qty === 0) start = t.time.slice(0, 10);
        qty += t.qty;
      } else {
        qty = Math.max(0, qty - t.qty);
        if (qty === 0) start = null;
      }
    }
    return qty > 0 ? start : null;
  })();

  // V4.1 信号分级（BS信号计算逻辑.md 3E 节）：周K 决策层用周线 ATR14÷收盘；
  // 日K 观察层同因子按 ×√5 折算周口径（周 ATR ≈ √5 × 日 ATR）；ETF 用 ETF 池阈值
  const etf = isEtfCode(code);
  const weekTier = useMemo(() => tier41(atrRatioOf(weeklyK), etf), [weeklyK, etf]);
  // 周 K 数据状态（决策层分级/引擎信号数据源）：接口失败但日 K 可聚合时仍按真实数据分级
  const weeklySt: 'loading' | 'ok' | 'fail' = !validCode ? 'fail'
    : realWeek === undefined ? 'loading'
    : realWeek && realWeek.length ? 'ok'
    : daily.length ? 'ok' : 'fail';
  // 周K ATR14（P3-2 仓位计算器：止损缺省 = 入场价 − 2.5×ATR，与引擎初始止损同口径）
  const weekAtr = useMemo(() => atrSeries(weeklyK).at(-1) ?? null, [weeklyK]);
  const dayTier = useMemo(() => {
    const r = atrRatioOf(daily);
    return tier41(r == null ? null : +(r * Math.sqrt(5)).toFixed(4), etf);
  }, [daily, etf]);

  /* ===== 3O 功能二：2.5ATR 止损线盘中盯守（只提示不执行，官方记账仍由周五 15:05 引擎闭环） ===== */
  // 周K live 注入：末根为本周形成中周K 时以现价修正 high/low/close，回放即得"若本周以现价定型"的止损线，
  // 与周五 15:05 记账同一回放逻辑（零口径漂移）；休市时回退挂载快照的静态回放
  const liveWeek = useMemo(
    () => (curPrice > 0 && weeklyK.length ? injectLiveWeek(weeklyK, curPrice) : []),
    [weeklyK, curPrice],
  );
  // 静态初始线的 live ATR 口径（与 Workbench/服务端 scanStops 一致：ratio × 现价还原周 ATR14）
  const liveWeekAtrRatio = useMemo(() => (liveWeek.length ? atrRatioOf(liveWeek) : null), [liveWeek]);
  const engineLive = useMemo(
    () => (liveWeek.length ? engineWeeklySignals(liveWeek) : null),
    [liveWeek],
  );
  const liveOpenTrade = engineLive?.openTrade ?? engine.openTrade;
  // 当日开盘价（跳空判定）：分时首笔（集合竞价）优先，日线末根快照兜底
  const todayOpen = intraday.length > 0
    ? intraday[0].price
    : (daily.length > 0 && daily[daily.length - 1].date === dateStrLocal() ? daily[daily.length - 1].open : null);
  // 止损盯守视图（纯派生，语义与 stopWatchStep 状态机一致）：
  // live 回放持仓 → 棘轮线；live 回放已平仓且为本周止损类退出 → 取回放末笔 stop（触线瞬间回放即平仓，
  // 该值含本周新高棘轮上移，即被跌破的那根线）；live 不可用时回退挂载快照回放；
  // 引擎无持仓但用户持有 → 静态初始线（入场均价 − 2.5×周ATR14，未含保本/追踪上移）
  const stopWatch: { stop: number; distPct: number; kind: 'watch' | 'near' | 'hit' | 'gap'; lineKind: 'engine' | 'static' } | null = (() => {
    if (!(curPrice > 0)) return null;
    let stop: number | null = null;
    let lineKind: 'engine' | 'static' = 'engine';
    if (engineLive?.openTrade) {
      stop = engineLive.openTrade.stop;
    } else if (engineLive) {
      const last = engineLive.trades[engineLive.trades.length - 1];
      if (last?.exitDate != null && mondayOf(last.exitDate) === mondayOf(dateStrLocal())
        && (STOP_EXIT_REASONS as readonly string[]).includes(last.exitReason)) {
        stop = last.stop;
      }
    }
    if (stop == null && engine.openTrade) stop = engine.openTrade.stop;
    if (stop == null && position && liveWeekAtrRatio != null) {
      stop = +(position.avgCost - 2.5 * liveWeekAtrRatio * curPrice).toFixed(2);
      lineKind = 'static';
    }
    if (stop == null || !(stop > 0)) return null;
    const distPct = +(((curPrice - stop) / curPrice) * 100).toFixed(2);
    if (todayOpen != null && todayOpen <= stop) return { stop, distPct, kind: 'gap', lineKind };
    if (curPrice <= stop) return { stop, distPct, kind: 'hit', lineKind };
    return { stop, distPct, kind: distPct <= 2 ? 'near' : 'watch', lineKind };
  })();

  // 做T 状态回放（3D 节锚B · 回撤 3% 买 / 反弹 5% 卖 · 次日开盘成交；C 级免T——k3/j5 为 2026-09-01 起正式方案）
  const tState = position && entryDate && weekTier.tOn ? tOverlay(daily, entryDate) : null;
  // 做T 接刀提示线（锚 × 97%）：持仓且开T 时自动叠加到 K 线
  const tLine = useMemo<RefLine | null>(
    () => (tState ? { key: 't-trigger', name: '做T触发线', value: tState.triggerPrice, color: '#ff5c8a' } : null),
    [tState],
  );
  // 止损线叠加（2.5ATR · 保本/追踪上移后，随 live 注入实时重算）：引擎线优先；
  // 引擎无持仓但用户持有 → 静态初始线（入场均价 − 2.5×周ATR14，图上标注"静态"）
  const engineStopLine = useMemo<RefLine | null>(() => {
    if (!stopWatch) return null;
    return stopWatch.lineKind === 'engine'
      ? { key: 'engine-stop', name: '引擎止损线', value: stopWatch.stop, color: '#ffb020' }
      : { key: 'engine-stop-static', name: '静态止损线', value: stopWatch.stop, color: '#ffb020' };
  }, [stopWatch]);

  // 压力/支撑参考线（与当前周期 K 线同源计算：均线叠加为跟随走势的曲线，20/60 高点线为现值水平虚线；做T 触发线与引擎止损线自动附带）
  const allLines = useMemo(() => refLines(klineView.data ?? [], period === 'intraday' ? 'day' : period), [klineView, period]);
  const [checkedLines, setCheckedLines] = useState<string[]>(['ma20']);
  // V4.2 P0 压力位：基于日 K 计算（十路来源聚合），与参考线独立开关
  const resLevels = useMemo(() => resistanceLevels(daily, curPrice > 0 ? curPrice : undefined), [daily, curPrice]);
  const showRes = layers.pressure;
  // 显示范围档位（记忆上次选择）：卡片与图表叠加线共用，评分用全量不受影响
  const [resRange, setResRange] = useState<ResRangeKey>(loadResRange);
  useEffect(() => { localStorage.setItem(RES_RANGE_KEY, resRange); }, [resRange]);
  const shownRes = useMemo(
    () => resLevels.filter((l) => l.distPct <= RES_RANGE_MAX[resRange]),
    [resLevels, resRange],
  );
  // 逐条显隐：卡片前复选框控制单条压力线是否叠加到日K（取消勾选后卡片淡化保留、图线移除）
  const [hiddenRes, setHiddenRes] = useState<Set<string>>(() => new Set());
  const toggleRes = (key: string) =>
    setHiddenRes((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  // 图上实际叠加的压力线：范围档位 + 逐条复选框双重过滤
  const chartRes = useMemo(() => shownRes.filter((l) => !hiddenRes.has(l.key)), [shownRes, hiddenRes]);
  // 悬浮高亮联动：悬浮图表压力线或左侧卡片时，其他压力线与形态骨架降半透明、命中线加亮
  const [hoverResKey, setHoverResKey] = useState<string | null>(null);
  // 压力位列表内部滚动（三栏等高，超出部分滚）：提示条在未滚到底时显示
  const resScrollRef = useRef<HTMLDivElement>(null);
  const [resMore, setResMore] = useState(false);
  useLayoutEffect(() => {
    const el = resScrollRef.current;
    if (!el) { setResMore(false); return; }
    const check = () => setResMore(el.scrollTop + el.clientHeight < el.scrollHeight - 2);
    check();
    const ro = new ResizeObserver(check);  // 面板宽度变化导致卡片换行/scrollHeight 变化
    ro.observe(el);
    return () => ro.disconnect();
  }, [shownRes, resRange, dailySt]);
  // V4.2 P1 顶背离 + 顶部形态：均基于日 K（形态是周期级结构，分时图已决策不纳入）
  const divergences = useMemo(() => topDivergences(daily), [daily]);
  const topPatterns = useMemo(() => detectTopPatterns(daily), [daily]);
  const showPattern = layers.pattern;
  // 形态骨架折线：仅在日 K 周期叠加（形态基于日 K 计算，周/月/年切换时隐藏避免错位）
  const patternPolylines = useMemo<PolyLine[]>(() => {
    if (!showPattern || period !== 'day') return [];
    const out: PolyLine[] = [];
    for (const p of topPatterns) {
      const color = p.status === 'confirmed' ? '#f6465d' : '#9d7cff';
      out.push({
        key: p.key,
        label: `${p.name}${p.status === 'confirmed' ? '·已确认' : ''}`,
        color,
        points: p.points,
        closed: p.type === 'DIAMOND',
      });
      if (p.necklinePts) {
        out.push({ key: `${p.key}-nl`, color: p.status === 'confirmed' ? '#f6465d' : '#9d7cff', points: p.necklinePts });
      }
    }
    return out;
  }, [showPattern, period, topPatterns]);
  const overlayLines = useMemo<RefLine[]>(
    () => [
      ...allLines.filter((l) => checkedLines.includes(l.key)),
      ...(tLine ? [tLine] : []),
      ...(engineStopLine ? [engineStopLine] : []),
      ...(showRes && period !== 'intraday' ? chartRes.map(resToRefLine) : []),
    ],
    [allLines, checkedLines, tLine, engineStopLine, showRes, period, chartRes],
  );
  // V4.2 P2 登顶概率：消费 P0 压力位 + P1 形态/背离 + 日K 动量/量能，五因子加权
  const topSig = useMemo<TopSignal>(
    () => topSignal(daily, resLevels, topPatterns, divergences),
    [daily, resLevels, topPatterns, divergences],
  );
  // 评分面板数据三态提示（与压力位/形态卡片同款口径）
  const topSigStateText = dailySt !== 'ok'
    ? dailySt === 'loading' ? '日 K 加载中…' : dailySt === 'empty' ? '暂无日 K 数据' : '日 K 拉取失败，无法评分'
    : daily.length < 40 ? '数据不足（需 ≥40 根日K）' : undefined;
  // 高位量价结构拆解：基于日 K 五因子评分（纯解释工具，非预警信号）
  // 交易时段内若末根 K 恰为当日，可能尚未收盘，先剔除再计算
  const chipDaily = useMemo(() => {
    if (dailySt !== 'ok' || daily.length === 0) return daily;
    const last = daily[daily.length - 1];
    const today = dateStrLocal();
    if (isMarketOpen() && last.date === today) return daily.slice(0, -1);
    return daily;
  }, [daily, dailySt]);
  const chipSupported = supportsChipLooseningCode(rawCode);
  const chipReplay = useMemo(() => {
    if (!chipSupported || chipDaily.length < 120) return null;
    return buildChipLooseningEvents(chipDaily);
  }, [chipDaily, chipSupported]);
  const chipStateText = !chipSupported
    ? '不适用于指数 / ETF / 债券，只看个股'
    : dailySt !== 'ok'
      ? dailySt === 'loading' ? '日 K 加载中…' : dailySt === 'empty' ? '暂无日 K 数据' : '日 K 拉取失败'
      : chipDaily.length < 120 ? `日K 不够（需 ≥120 根，当前 ${chipDaily.length} 根）` : undefined;
  const nearest = curPrice > 0 ? nearestRefLine(allLines, curPrice) : null;
  // 行情不可达时头部价格回退 watchlist 存量：行情数字已不入库（仅旧 localStorage 残留可能带值），数字缺失时置 null 走不渲染分支
  const headQuote = liveQuote;

  // 金叉信号
  const crosses = useMemo(() => crossSignals(daily), [daily]);

  // 图表数据源标签（三态）：实时数据 / 日线聚合（周月接口失败回退）/ 加载中 / 拉取失败
  const chartTag = period === 'intraday'
    ? intradaySt === 'ok' ? { cls: 'tag-accent', text: '实时数据' }
      : intradaySt === 'fail' ? { cls: 'tag-warn', text: '拉取失败' }
      : { cls: '', text: intradaySt === 'empty' ? '暂无数据' : '加载中' }
    : klineView.state === 'ok' ? { cls: 'tag-accent', text: klineView.fallback ? '日线聚合' : '实时数据' }
      : klineView.state === 'fail' ? { cls: 'tag-warn', text: '拉取失败' }
      : { cls: '', text: klineView.state === 'empty' ? '暂无数据' : '加载中' };

  // 买入资金信息：真实东财资金流（缓存与代码绑定，切换股票不串台；三态占位：加载中骨架/失败面板，不再回退模拟）
  // 拉取 20 日：前 5 日供卖出协议吸筹判定、信号后 2 日供熔断判定，展示仍取最近 5 日
  const [fundCache, setFundCache] = useState<{ code: string; data: FundFlowDay[] | null } | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchFundFlow(rawCode, 20)
      .then(({ data }) => { if (!cancelled) setFundCache({ code: rawCode, data }); })
      .catch(() => { if (!cancelled) setFundCache({ code: rawCode, data: null }); });
    return () => { cancelled = true; };
  }, [rawCode, reloadKey]);
  const fundFlow = fundCache?.code === rawCode ? fundCache.data : null;
  const fundState: 'loading' | 'ok' | 'fail' = !validCode
    ? 'fail'
    : fundFlow ? 'ok' : fundCache?.code === rawCode ? 'fail' : 'loading';
  const todayFlow = fundFlow?.at(-1);
  const flowSum5 = fundFlow?.slice(-5).reduce((a, d) => a + d.main, 0) ?? 0;

  // 轮动状态（引擎每日 15:12 落盘；服务未启动或未生成为 null，卖出协议走通用分支）
  const [rotCache, setRotCache] = useState<{ got: boolean; data: RotationState | null }>({ got: false, data: null });
  useEffect(() => {
    let cancelled = false;
    fetch('/api/rotation')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled) setRotCache({ got: true, data: d?.current ?? null }); })
      .catch(() => { if (!cancelled) setRotCache({ got: true, data: null }); });
    return () => { cancelled = true; };
  }, []);
  const rotation = rotCache.data;

  // 板块归属：真实东财板块数据；data 为 null 表示拉取失败（不再构造模拟板块兜底）
  const [sectorState, setSectorState] = useState<{ code: string; data: SectorInfo | null } | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchSector(rawCode)
      .then((data) => { if (!cancelled) setSectorState({ code: rawCode, data }); })
      .catch(() => { if (!cancelled) setSectorState({ code: rawCode, data: null }); });
    return () => { cancelled = true; };
  }, [rawCode]);
  // undefined = 加载中（含切换股票）/ null = 失败 / 对象 = 数据
  const sector = sectorState?.code === rawCode ? sectorState.data : undefined;

  // S 信号卖出协议（五轮回测结论落地：分批卖出 + 轮动门控 + 资金流熔断；近 10 个交易日无日K S 信号则为 null 不渲染）
  // 轮动侧分类链（方案①）：传入东财行业名启用行业归类层；sector 异步到达前后 side 可能从通用分支切换为归侧分支（预期行为）
  const sellProto = useMemo<SellProtocolView | null>(
    () => (validCode && dailySt === 'ok' && !isGlobalCode(rawCode)
      ? buildSellProtocol(daily, realSignals(daily), fundFlow ?? [], rotation, rawCode, sector?.industry || undefined)
      : null),
    [validCode, dailySt, rawCode, daily, fundFlow, rotation, sector],
  );
  // 轮动门控行文案（协议面板展示；未分类/无轮动数据时明示走通用协议；来源标注透明展示外推口径）
  const sideSrc = !sellProto || sellProto.side == null ? ''
    : sellProto.sideSource === 'industry' ? `（行业归类：${sector?.industry || '未知'}）`
    : sellProto.sideSource === 'side-map' ? '（代表表收录）'
    : sellProto.sideSource === 'etf-map' ? '（ETF 映射）' : '';
  const rotText = !sellProto ? '' : sellProto.side == null
    ? '本股未收录轮动分类（银行/科技），走通用协议'
    : sellProto.rotation == null
      ? `属${sellProto.side === 'bank' ? '银行' : '科技'}侧${sideSrc} · 轮动数据未生成（引擎每交易日 15:12 计算），暂走通用协议`
      : `属${sellProto.side === 'bank' ? '银行' : '科技'}侧${sideSrc} · 当前轮动${sellProto.rotation.side === 'bank' ? '银行侧' : sellProto.rotation.side === 'tech' ? '科技侧' : '均衡'}（20 日动量差 ${sellProto.rotation.rot >= 0 ? '+' : ''}${sellProto.rotation.rot.toFixed(1)}%）`;

  const concepts = sector?.concepts ?? [];
  // 产业链（#4B）：AI 缓存 → 本地字典 → LLM 生成（按概念缓存 localStorage）→ 空兜底
  const conceptKey = concepts.join(',');
  const [chainRes, setChainRes] = useState<{ code: string; data: ChainResult } | null>(null);
  useEffect(() => {
    let cancelled = false;
    getChainAsync(conceptKey ? conceptKey.split(',') : [])
      .then((data) => { if (!cancelled) setChainRes({ code: rawCode, data }); })
      .catch(() => {/* 理论不可达（内部已兜底）*/});
    return () => { cancelled = true; };
  }, [rawCode, conceptKey]);
  const chainLoaded = chainRes?.code === rawCode ? chainRes.data : null;
  const chain = chainLoaded?.chain
    ?? (sector && hasLocalChain(concepts) ? getChain(concepts) : []);

  // AI 指标综合研判（#3B）：当日同股 sessionStorage 缓存；LLM 不可用/无 key 时整段隐藏
  const lastClose = daily[daily.length - 1]?.close ?? 0;
  const [aiReadout, setAiReadout] = useState<{ code: string; text: string } | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const aiText = aiReadout?.code === rawCode ? aiReadout.text : null;
  useEffect(() => {
    if (dailySt !== 'ok') return; // 等真实日 K 就绪再研判，加载中/失败均无指标可送
    const cacheKey = `ai_readout_${rawCode}_${new Date().toISOString().slice(0, 10)}`;
    let cached: string | null = null;
    try { cached = sessionStorage.getItem(cacheKey); } catch { /* 隐私模式忽略 */ }
    if (cached) { setAiReadout({ code: rawCode, text: cached }); setAiLoading(false); return; }
    let cancelled = false;
    setAiLoading(true);
    const lines = readouts.map((r) => `- ${r.name}：${r.state}（${r.value}）`).join('\n');
    llmChat([
      { role: 'system', content: '你是严谨的 A 股技术分析师，基于给定指标直接给出结论，语言精炼客观。' },
      { role: 'user', content: `股票「${name}」(${code}) 最新价 ${lastClose}，今日技术指标：\n${lines}\n请给出 80~150 字综合研判，涵盖趋势判断、短线空间、主要风险。不用列表、不加免责声明。` },
    ], { temperature: 0.3 })
      .then((text) => {
        if (cancelled) return;
        try { sessionStorage.setItem(cacheKey, text); } catch { /* 隐私模式忽略 */ }
        setAiReadout({ code: rawCode, text });
        setAiLoading(false);
      })
      .catch(() => { if (!cancelled) setAiLoading(false); });
    return () => { cancelled = true; };
  }, [rawCode, code, name, readouts, lastClose, dailySt]);

  // 分时执行层摘要（今日 B/S 信号数与最近一次，供 V4.1 三层卡片）
  const intraB = intradaySigs.filter((s) => s.type === 'B').length;
  const intraS = intradaySigs.filter((s) => s.type === 'S').length;
  const intraLast = intradaySigs.at(-1);

  // 做T 状态文案（tone：buy 红=接刀买入提示 / sell 绿=平仓提示 / hold 蓝 / warn 橙 / 空=中性等待）
  const tStatus = (() => {
    if (!position) return null;
    if (!(curPrice > 0)) return { tone: 'warn', text: '实时报价不可用，做T 状态暂不可判断' };
    if (dailySt !== 'ok') {
      return { tone: 'warn', text: dailySt === 'fail' ? '日K 拉取失败，做T 状态暂不可用' : dailySt === 'empty' ? '日K 无数据，做T 状态不可用' : '日K 加载中，做T 状态待就绪' };
    }
    if (!weekTier.tOn) return { tone: 'warn', text: 'C 级信号波动过高，免T（高波动组 IS 段 PF 0.39）' };
    if (!tState || !entryDate) return { tone: 'warn', text: '持仓记录早于日线数据窗口，无法回放做T 状态' };
    const dist = +((curPrice / tState.triggerPrice - 1) * 100).toFixed(2);
    switch (tState.state) {
      case 'buy-signal':
        return { tone: 'buy', text: `T 买入信号今日触发（收盘 ≤ 触发价 ${tState.triggerPrice}），次日开盘执行` };
      case 'holding': {
        const pct = tState.buyPrice != null ? +(((curPrice - tState.buyPrice) / tState.buyPrice) * 100).toFixed(2) : 0;
        return { tone: 'hold', text: `持有 T 单位：买价 ${tState.buyPrice} → 目标卖价 ${tState.targetPrice}，现价 ${curPrice.toFixed(2)}（${pct >= 0 ? '+' : ''}${pct}%）` };
      }
      case 'sell-signal':
        return { tone: 'sell', text: `T 卖出信号今日触发（收盘 ≥ 目标价 ${tState.targetPrice}），次日开盘平仓` };
      default:
        return dist > 0
          ? { tone: '', text: `等待回调：现价 ${curPrice.toFixed(2)} 距触发价 +${dist}%，收盘跌破即出买入信号` }
          : { tone: 'buy', text: `现价已低于触发价 ${Math.abs(dist)}%，收盘确认后出买入信号` };
    }
  })();

  const addAlert = async () => {
    const v = await form.validateFields();
    addRule({
      id: `r${Date.now()}`,
      code: rawCode, name,
      condition: v.condition,
      threshold: v.threshold,
      enabled: true,
    });
    antd.message.success(`已创建 ${name} 的预警规则`);
    setAlertOpen(false);
    form.resetFields();
  };

  // 自选股开关：未添加 → 选分组加入；已添加 → 二次确认后移除
  const inWatchlist = stocks.some((s) => s.code === rawCode);
  const addWatch = async () => {
    const v = await watchForm.validateFields();
    // 行情数字不入库：自选列表行情实时拉取，接口不可达时显示 — 占位
    addStock({
      code: rawCode,
      name,
      group: v.group ?? '',
      signal: null,
    });
    antd.message.success(`已添加 ${name}${v.group ? ` 到「${v.group}」` : '（未分组）'}`);
    setWatchOpen(false);
    watchForm.resetFields();
  };
  const removeWatch = () => {
    removeStock(rawCode);
    antd.message.success(`已从自选移除 ${name}`);
  };

  return (
    <div className="page-wrap">
      {/* 头部：返回 + 股票信息 + 预警按钮 */}
      <div className="detail-head">
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => (navType === 'PUSH' ? navigate(-1) : navigate('/stock'))} />
        <div>
          <div className="detail-title">
            {name} <span className="num detail-code">{code}</span>
            {headQuote && (
              <span className={`num detail-price ${headQuote.changePct >= 0 ? 'up' : 'down'}`}>
                {headQuote.price.toFixed(2)}
                {' '}
                {headQuote.changePct >= 0 ? '+' : ''}{headQuote.changePct.toFixed(2)}%
              </span>
            )}
            {!headQuote && (quoteStatus === 'loading'
              ? <span className="detail-price">现价加载中…</span>
              : <span className="detail-price">现价拉取失败 <button className="ghost-btn" onClick={retryFetch}>重试</button></span>)}
          </div>
          <div className="page-sub">
            {sector
              ? `${sector.industry}${sector.region ? ` · ${sector.region}` : ''}`
              : sector === null ? '行业信息获取失败' : '行业加载中'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
          <Button
            type="primary"
            icon={<ExperimentOutlined />}
            onClick={() => setAiAnalysisOpen(true)}
            style={{ background: '#2b6cb0', borderColor: '#2b6cb0' }}
          >
            AI量化分析
          </Button>
          <Button icon={<BellOutlined />} onClick={() => setAlertOpen(true)}>设预警</Button>
          {inWatchlist ? (
            <Popconfirm
              title={`移除 ${name}？`}
              description="将从自选股列表中移除，预警规则不受影响"
              okText="移除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={removeWatch}
            >
              <Button icon={<StarFilled />}>移除自选</Button>
            </Popconfirm>
          ) : (
            <Button icon={<StarOutlined />} onClick={() => setWatchOpen(true)}>加自选</Button>
          )}
        </div>
      </div>

      {/* 持仓数量与成本不依赖报价，实时盈亏仅在现价有效时展示 */}
      {position && (
        <div className="panel pos-bar">
          <span className="tag tag-up">我的持仓</span>
          <span>持有 <b className="num">{position.qty}</b> 股</span>
          <span>成本价 <b className="num">{position.avgCost}</b></span>
          {position.pnl == null
            ? <span>现价与浮动盈亏：{quoteStatus === 'loading' ? '加载中…' : '报价失败，暂不可计算'}</span>
            : <>
              <span>现价 <b className="num">{curPrice.toFixed(2)}</b></span>
              <span className={`num ${position.pnl >= 0 ? 'up' : 'down'}`}>
                浮动盈亏 {position.pnl >= 0 ? '+' : ''}{position.pnl.toLocaleString()}
              </span>
            </>}
          {stopWatch && (
            <span
              className={`tag stop-badge ${stopWatch.kind === 'watch' ? '' : 'stop-alert'}`}
              title={stopWatch.lineKind === 'static'
                ? '静态初始止损线：入场均价 − 2.5×周ATR14（未含保本/追踪上移，引擎无此股持仓时的降级口径）'
                : '引擎 2.5ATR 追踪止损线（含保本/追踪上移，随本周新高棘轮上移），与周五 15:05 引擎记账同源；只提示不执行'}
            >
              {stopWatch.kind !== 'watch' && <span className="prov-dot stop-dot">●</span>}
              {stopWatch.kind === 'gap' ? '跳空破线' : stopWatch.kind === 'hit' ? '已触及止损' : '止损盯守'}
              {' '}<b className="num">{stopWatch.stop.toFixed(2)}</b>
              {stopWatch.kind === 'gap'
                ? ` · 开盘 ${todayOpen?.toFixed(2)}`
                : ` · 距离 ${stopWatch.distPct}%`}
              {stopWatch.lineKind === 'static' ? '（静态初始线）' : ''}
            </span>
          )}
        </div>
      )}

      {/* 所属板块与个股共振分析卡 */}
      <ResonanceCard
        stockCode={code}
        stockName={name}
        stockChangePct={headQuote?.changePct}
        volumeRatio={headQuote && 'volumeRatio' in headQuote ? headQuote.volumeRatio : undefined}
        onSectorResolved={(sc, sn, resolution) => {
          setSectorCode(sc);
          setSectorName(sn);
          if (resolution) {
            setSectorResolveStatus(resolution.status);
            setSectorResolveError(resolution.error || null);
          } else {
            setSectorResolveStatus(sc ? 'success' : 'no_sector');
            setSectorResolveError(null);
          }
        }}
        retryTrigger={sectorRetryTrigger}
        onOpenProfiler={(c) => {
          setProfilerTarget(c);
          setProfilerOpen(true);
        }}
      />

      {/* K 线区 + 周期切换 + 参考线勾选 */}
      <section className="panel sec" style={{ marginBottom: 16 }}>
        <div className="kline-head">
          <div className="sec-title" style={{ marginBottom: 0 }}>
            {period === 'intraday' ? '分时走势' : 'K 线走势 · B/S 信号'}
            <span className={`tag ${chartTag.cls}`} style={{ marginLeft: 8 }}>{chartTag.text}</span>
            {period !== 'intraday' && (
              <span className={`tag ${period === 'week' ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
                {period === 'week' ? 'V4.1 引擎口径' : 'V3.0 指标 · 观察层'}
              </span>
            )}
          </div>
          <div className="period-tabs">
            <ChartLayerControls period={period} value={layers} onChange={changeLayers} extra={<div style={{ maxHeight: 250, overflowY: 'auto' }}>
              <b>趋势线</b>
              {allLines.map((l) => <div key={l.key}><Checkbox checked={checkedLines.includes(l.key)} onChange={(e) => setCheckedLines((prev) => e.target.checked ? [...prev, l.key] : prev.filter((k) => k !== l.key))}>{l.name} {l.value}</Checkbox></div>)}
              <b>压力范围</b><div><Segmented size="small" value={resRange} onChange={(v) => setResRange(v as ResRangeKey)} options={RES_RANGE_OPTIONS} /></div>
              {hiddenRes.size > 0 && <Button size="small" onClick={() => setHiddenRes(new Set())}>恢复全部压力线</Button>}
              {shownRes.map((l) => <div key={l.key}><Checkbox checked={!hiddenRes.has(l.key)} onChange={() => toggleRes(l.key)}>{l.name} {l.value.toFixed(2)}</Checkbox></div>)}
            </div>} />
            <Button size="small" onClick={() => setContrastOpen(true)}>强弱对比</Button>
            {PERIODS.map((p) => (
              <button
                key={p.key}
                className={`period-tab ${period === p.key ? 'active' : ''}`}
                onClick={() => setPeriod(p.key)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
        {/* 周K 决策层口径自解释：引擎只认零轴上金叉入场（信号稀疏属设计），最近信号/被拒金叉直接可见 */}
        {period === 'week' && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 12, color: 'var(--text-dim)', padding: '4px 0 6px' }}>
            <span>周K · 决策层：仅「零轴上 MACD 金叉」才入场（V4.1 引擎 · 15 年回测口径），信号稀疏属设计而非数据缺失</span>
            {lastEngPt && (
              <span className="tag tag-accent">最近信号 {lastEngPt.date} {lastEngPt.type === 'B' ? '买' : '卖'} · {lastEngPt.reason}</span>
            )}
            {!lastEngPt && weeklyK.length <= 64 && (
              <span className="tag tag-warn">周K 仅 {weeklyK.length} 根，不足引擎暖机（64 根），无信号</span>
            )}
            {lastEngRej && (
              <span className="tag tag-warn">最近金叉 {lastEngRej.date} 未入场：{lastEngRej.note}</span>
            )}
          </div>
        )}
        {/* 参考价状态；图层开关统一位于标注筛选器 */}
        {period !== 'intraday' && (
        <div className="line-checks">
          <span className="line-checks-label">参考价：</span>
          {tLine && (
            <span className="tag t-line-tag">做T触发线 {tLine.value.toFixed(2)}（锚 × 97%）</span>
          )}
          {engineStopLine && (
            <span className="tag tag-warn">
              {engineStopLine.name} {engineStopLine.value.toFixed(2)}
              {stopWatch?.lineKind === 'engine'
                ? `（2.5ATR · 第 ${liveOpenTrade?.weeksHeld ?? '—'}/20 周）`
                : '（入场均价 − 2.5×周ATR · 未含追踪上移）'}
            </span>
          )}
          {nearest && (
            <span className="tag tag-accent" style={{ marginLeft: 'auto' }}>
              {nearest.isPressure ? '临近压力' : '临近支撑'}：{nearest.line.name} {nearest.line.value}（{nearest.isPressure ? '+' : '-'}{nearest.distPct}%）
            </span>
          )}
        </div>
        )}
        {/* V4.2 P2 顶部预警状态条：登顶概率 ≥ 中时显示，点击锚点滚动到评分面板 */}
        <TopWarningBadge signal={topSig} />
        <div className="kline-ob-wrap">
          <div className="kline-chart-area" style={{ flex: 1, minWidth: 0 }}>
            {period === 'intraday'
              ? intradaySt === 'ok'
                ? <IntradayInsightChart key={rawCode} data={intraday} code={code} signals={layers.signals ? intradaySigs : []} formingTime={marketOpen ? intraday[intraday.length - 1]?.time ?? null : null} stopLine={position && stopWatch ? { value: stopWatch.stop } : null} tradeMarks={layers.trades ? intradayMarks : []} surgeMarkers={layers.events ? intradaySurge : []} showInsight={layers.insight} playbackEnabled={layers.playback} />
                : <DataStateView state={intradaySt} kind="chart" height={420} onRetry={retryFetch} emptyText="今日暂无分时成交" />
              : klineView.state === 'ok' && klineView.data && klineView.data.length > 0
                // 四周期全用纯 SVG 版（V4.2 方案 A 完成）：无 G2 实例重建开销，形态标注可原生叠加；
                // 压力线悬浮联动（activeLineKey）实现"贴线高亮其余淡化"
                ? <KLineChartSVG key={period} period={period} data={klineView.data} signals={layers.signals ? signals : []} tradeMarks={layers.trades ? tradeMarks : []} surgeMarkers={layers.events ? surgeMarkers : []} lines={overlayLines} polylines={patternPolylines} height={420} activeLineKey={hoverResKey} onLineHover={setHoverResKey} onBarClick={period === 'day' ? (bar) => setInsightEntry({ code: rawCode, date: bar.date }) : undefined} />
                : <DataStateView state={klineView.state === 'ok' ? 'empty' : klineView.state} kind="chart" height={420} onRetry={retryFetch} emptyText="暂无 K 线数据" />}
          </div>
          {period === 'day' && insightEntry && insightEntry.code === rawCode && <Button onClick={() => setInsightDate(insightEntry.date)}>分时总结 · {insightEntry.date}</Button>}
          {orderBook && (
            <div className="kline-ob-side">
              <div className="ob-side-title">
                五档买卖盘
                <span className="tag tag-accent" style={{ marginLeft: 6 }}>实时 · 5s</span>
              </div>
              <OrderBook
                bids={orderBook.bids}
                asks={orderBook.asks}
                currentPrice={liveQuote?.price}
                layout="vertical"
              />
            </div>
          )}
        </div>
      </section>
      <IntradayInsightModal code={code} date={insightDate} onClose={() => setInsightDate(null)} />
      <CapitalContrastModal code={code} open={contrastOpen} onClose={() => setContrastOpen(false)} />

      {/* V4.2 P0+P1+P2 三栏并排：上方压力位（数据）| 登顶概率评分（结论）| 顶背离与顶部形态（风险），
          grid stretch 等高（上限 480px 内部滚动），窄屏折叠单列 */}
      <div className="v42-pair v42-trio">
        {/* V4.2 P0 压力位：现价上方压力带（十路来源），与 K 线图橙色虚线联动；范围档位过滤展示密度；
            内容超出面板高度时列表区内部滚动，底部提示条明示剩余内容 */}
        <section className="panel sec res-panel">
        <div className="sec-title">
          上方压力位
          <span className="tag tag-warn">V4.2 P0</span>
        </div>
        {/* 压力位图层开关与范围已迁入图表标注筛选器 */}
        <div className="res-filter-row">
          <span className="res-period-hint">{showRes ? '压力线已开启' : '压力线已关闭'} · 范围：{RES_RANGE_OPTIONS.find((o) => o.value === resRange)?.label}{curPrice > 0 ? '' : ' · 报价不可用，距离按最近日 K 收盘价计算'}</span>
          {/* 分时档常驻提示：勾选/开关在分时图上无视觉反馈（按设计不叠加），明示原因避免误解为失效 */}
          {period === 'intraday' ? (
            <span className="res-period-hint">分时图不叠加压力线 · 切到日K/周K/月K/年K生效</span>
          ) : null}
          {/* 3O 功能一：盘中预备信号徽章（分时 tab 两级口径并存·日K 在上 / 日K tab 仅日K 口径；KDJ-only 灰阶弱化不点亮） */}
          {period === 'intraday' || period === 'day' ? (
            <div className="prov-badges">
              {dailyPend && (
                <span
                  className={`tag prov-badge ${isKdjOnly(dailyPend.sources) ? 'prov-kdj' : dailyPend.type === 'B' ? 'prov-b' : 'prov-s'}`}
                  title={PROV_TIP}
                >
                  {isKdjOnly(dailyPend.sources)
                    ? `${dailyPend.reason}（弱化展示）`
                    : <><span className="prov-dot">◉</span> 预备 {dailyPend.type} · {dailyPend.reason} · 若维持至 15:00 收盘将确认{mktClock.tail ? ' · 距收盘 ≤15 分钟，重绘风险收敛' : ''}</>}
                </span>
              )}
              {intraPend && (
                <span
                  className={`tag prov-badge prov-minute ${isKdjOnly(intraPend.sources) ? 'prov-kdj' : intraPend.type === 'B' ? 'prov-b' : 'prov-s'}`}
                  title={PROV_TIP}
                >
                  {isKdjOnly(intraPend.sources)
                    ? `${intraPend.reason}（弱化展示）`
                    : <><span className="prov-dot">◌</span> 分钟预备 {intraPend.type} · {intraPend.reason} · 本分钟收盘确认</>}
                </span>
              )}
            </div>
          ) : null}
        </div>
        {dailySt !== 'ok' || daily.length < 25 ? (
          <div className="res-empty">
            {dailySt === 'loading' ? '日 K 加载中…' : dailySt === 'empty' ? '暂无日 K 数据' : dailySt === 'fail' ? '日 K 拉取失败，无法计算压力位' : '数据不足（需 ≥25 根日K）'}
          </div>
        ) : resLevels.length === 0 ? (
          <div className="res-empty">{curPrice > 0 ? '现价上方 15% 内未识别到显著压力位（强势突破形态）' : '最近日 K 收盘价上方 15% 内未识别到显著压力位；实时报价不可用'}</div>
        ) : shownRes.length === 0 ? (
          <div className="res-empty">当前范围档位内无压力位（共识别 {resLevels.length} 条），可切换右上「中距/全部」查看更远压力</div>
        ) : (
          <div
            className="res-scroll"
            ref={resScrollRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              setResMore(el.scrollTop + el.clientHeight < el.scrollHeight - 2);
            }}
          >
            <div className="res-list">
            {shownRes.map((l: ResLevel) => {
              const off = hiddenRes.has(l.key);
              return (
              <div
                key={l.key}
                className={`res-item${hoverResKey === l.key ? ' res-item-active' : ''}${off ? ' res-item-off' : ''}`}
                onMouseEnter={() => setHoverResKey(l.key)}
                onMouseLeave={() => setHoverResKey(null)}
              >
                <span className="res-check" title={off ? '已在图表标注筛选器中隐藏' : '已在图表标注筛选器中开启'}>{off ? '○' : '●'}</span>
                <span className={`res-tag t-${l.type}`}>{resTagOf(l)}</span>
                <b className="num res-val">{l.value.toFixed(2)}</b>
                <span className="num res-dist">{l.distPct.toFixed(2)}%</span>
                <div className="res-bar" title={`强度 ${l.strength}/100${l.touches > 0 ? ` · 触及 ${l.touches} 次${l.touchDates?.length ? `，最近：${l.touchDates.join('、')}` : ''}` : ''}`}>
                  <div className="res-bar-fill" style={{ width: `${l.strength}%` }} />
                </div>
                <span className="res-name">{l.name}{l.touchDates?.length ? ` · 近触${l.touchDates[0].slice(5)}` : ''}</span>
              </div>
              );
            })}
            <div className="res-note num">
              显示 {chartRes.length}/{shownRes.length} 条叠加（复选框逐条控制，范围档位可调）· 悬浮卡片或图中压力线可高亮对应线 · 十路来源：前高/整数/缺口 · 均线/布林/斐波/趋势线 · 密集区/巨量K线/成本线 · 强度经 49 股 15 年回测校准（=历史守住率）· 仅供参考非交易指令
            </div>
            </div>
          </div>
        )}
        {resMore && (
          <button
            type="button"
            className="res-scroll-hint"
            onClick={() => resScrollRef.current?.scrollTo({ top: resScrollRef.current.scrollHeight, behavior: 'smooth' })}
          >
            ↓ 下方还有压力位（共 {shownRes.length} 条）· 点击滚动到底
          </button>
        )}
        </section>

        {/* V4.2 P2 登顶概率评分：五因子加权（形态30%/压力位20%/背离20%/动量15%/量能15%），可折叠 */}
        <TopWarningPanel signal={topSig} stateText={topSigStateText} />

        {/* V4.2 P1 顶背离 + 顶部形态：持仓风险预警（非做空信号），形态骨架折线仅日 K 叠加；超出面板高度内部滚动 */}
        <section className="panel sec res-panel dv-panel">
        <div className="sec-title">
          顶背离与顶部形态
          <span className="tag tag-warn">V4.2 P1</span>
          <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-dim)' }}>形态骨架{showPattern ? '已开启' : '已关闭'}</span>
        </div>
        {dailySt !== 'ok' || daily.length < 60 ? (
          <div className="res-empty">
            {dailySt === 'loading' ? '日 K 加载中…' : dailySt === 'empty' ? '暂无日 K 数据' : dailySt === 'fail' ? '日 K 拉取失败，无法检测背离与形态' : '数据不足（需 ≥60 根日K）'}
          </div>
        ) : divergences.length === 0 && topPatterns.length === 0 ? (
          <div className="res-empty">近 120 根未检测到顶背离与顶部形态（动能健康或数据不满足结构条件）</div>
        ) : (
          <div className="res-scroll">
            <div className="dv-list">
            {topPatterns.map((p: TopPattern) => (
              <div key={p.key} className={`dv-item ${p.status === 'confirmed' ? 'st-confirmed' : 'st-forming'}`}>
                <span className="dv-tag">
                  {p.name}
                </span>
                <span className={`dv-status ${p.status}`}>
                  {p.status === 'confirmed' ? `已确认·跌${p.declinePct.toFixed(1)}%` : '形成中'}
                </span>
                {p.neckline != null && <span className="num dv-neck">颈线 {p.neckline.toFixed(2)}</span>}
                <span className="num dv-date">{p.date}</span>
                <div className="res-bar" title={`强度 ${p.strength}/100`}>
                  <div className="res-bar-fill" style={{ width: `${p.strength}%` }} />
                </div>
              </div>
            ))}
            {divergences.map((d: DivergenceSignal) => (
              <div key={d.key} className={`dv-item ${d.status === 'verified' ? 'st-confirmed' : 'st-forming'}`}>
                <span className="dv-tag">{d.name}</span>
                <span className={`dv-status ${d.status}`}>
                  {d.status === 'verified' ? '已验证' : '观察中'}
                </span>
                <span className="num dv-range">
                  {d.p1.price.toFixed(2)}→{d.p2.price.toFixed(2)} · {d.kind === 'volume' ? `量${fmtDvVol(d.v1, d.v2)}` : `${d.v1.toFixed(1)}→${d.v2.toFixed(1)}`}
                </span>
                <span className="num dv-date">{d.date}</span>
                <div className="res-bar" title={`强度 ${d.strength}/100`}>
                  <div className="res-bar-fill" style={{ width: `${d.strength}%` }} />
                </div>
              </div>
            ))}
            <div className="res-note num">
              背离 = 价格新高而指标/量能未同步（动能衰减预警）· 形态 = M顶/头肩顶/钻石顶骨架（紫色形成中·红色已确认）
              · 已确认 = 收盘跌破颈线或自背离点回落≥3% · 持仓风险预警，非做空指令
            </div>
            </div>
          </div>
        )}
        {/* 高位量价结构拆解（筹码松动代理·纯解释工具）：基于日 K 五因子评分，可折叠子区块 */}
        <ChipLooseningPanel
          signal={chipReplay?.signal ?? null}
          stateText={chipStateText}
          period={period}
        />
        </section>
      </div>

      {/* 同板块身位矩阵联动（真实动态行业板块） */}
      <SectorMatrixPanel boardCode={sectorCode} boardName={sectorName} currentCode={code} />

      {/* V4.1 信号分级：周K 决策层 → 日K 观察层 → 分时 执行层（BS信号计算逻辑.md 3D/3E 节） */}
      <section className="panel sec" style={{ marginBottom: 16 }}>
        <div className="sec-title">
          V4.1 信号分级
          <span className="tag tag-accent">周K ATR/close · 15 年验证</span>
          {etf && <span className="tag tag-warn">ETF 池阈值</span>}
        </div>
        <div className="tier-grid">
          {/* 周K · 决策层：正式交易分级 */}
          <div className="tier-card">
            <div className="tier-head">
              <span className="tier-layer">周K · 决策层</span>
              <span className={`tier-badge lv-${weekTier.level}`}>{weekTier.level} 级</span>
              {weeklySt !== 'ok' && (
                <span className={`tag ${weeklySt === 'fail' ? 'tag-warn' : ''}`} style={{ marginLeft: 'auto' }}>
                  {weeklySt === 'loading' ? '周K 加载中' : '周K 拉取失败'}
                </span>
              )}
            </div>
            <div className="tier-body">
              <div className="tier-item"><span>建议仓位</span><b className="num">{weekTier.size.toFixed(1)}</b></div>
              <div className="tier-item"><span>做T 开关</span><b className={weekTier.tOn ? '' : 'down'}>{weekTier.tOn ? '开（A/B 级）' : '免（C 级）'}</b></div>
              <div className="tier-item"><span>atrRatio</span><b className="num">{weekTier.atrRatio ?? '—'}</b></div>
              {engine.openTrade ? (
                <div className="tier-item"><span>引擎持仓</span><b className="num">第 {engine.openTrade.weeksHeld}/20 周 · 入场 {engine.openTrade.entryDate} @ {engine.openTrade.entryPrice}</b></div>
              ) : engine.trades.at(-1) && (
                <div className="tier-item">
                  <span>最近引擎交易</span>
                  <b className="num">
                    {engine.trades.at(-1)!.exitDate} · {engine.trades.at(-1)!.exitReason}
                    {engine.trades.at(-1)!.netReturn != null && ` ${engine.trades.at(-1)!.netReturn! >= 0 ? '+' : ''}${(engine.trades.at(-1)!.netReturn! * 100).toFixed(1)}%`}
                  </b>
                </div>
              )}
            </div>
            <div className="tier-note num">
              A ≤ {weekTier.t1} · B ≤ {weekTier.t2} · 超出为 C{weekTier.atrRatio == null && '（周K 数据不足，按 B 级默认）'}<br />
              B = 零轴上金叉（次周开盘入场）· S = 20 周时间退出 / 2.5 ATR 止损
            </div>
          </div>
          {/* 日K · 观察层：非交易决策，提示当前波动状态是否利于周线动量存活 */}
          <div className="tier-card obs">
            <div className="tier-head">
              <span className="tier-layer">日K · 观察层</span>
              <span className={`tier-badge lv-${dayTier.level}`}>{dayTier.level} 级</span>
              {dailySt !== 'ok' && (
                <span className={`tag ${dailySt === 'fail' ? 'tag-warn' : ''}`} style={{ marginLeft: 'auto' }}>
                  {dailySt === 'loading' ? '日K 加载中' : dailySt === 'empty' ? '日K 无数据' : '日K 拉取失败'}
                </span>
              )}
            </div>
            <div className="tier-body">
              <div className="tier-item"><span>折算 atrRatio</span><b className="num">{dayTier.atrRatio ?? '—'}</b></div>
              <div className="tier-item">
                <span>波动状态</span>
                <b>{dayTier.level === 'C' ? '偏高，不利周线动量存活' : dayTier.level === 'A' ? '低波动，利于动量存活' : '中性'}</b>
              </div>
            </div>
            <div className="tier-note">观察用途 · 非交易决策（日 ATR × √5 折算周口径）</div>
          </div>
          {/* 分时 · 执行层：沿用 V3.0 规则 */}
          <div className="tier-card exec">
            <div className="tier-head">
              <span className="tier-layer">分时 · 执行层</span>
              <span className="tag tag-accent">V3.0 规则</span>
            </div>
            <div className="tier-body">
              <div className="tier-item">
                <span>今日分时信号</span>
                <b className="num">{intradaySt === 'ok' ? `B×${intraB} / S×${intraS}` : '—'}</b>
              </div>
              <div className="tier-item">
                <span>最近信号</span>
                <b className="num">{intradaySt === 'ok' && intraLast ? `${intraLast.time} ${intraLast.type}` : '—'}</b>
              </div>
            </div>
            <div className="tier-note">持有期极短 · 不适用 ATR 分级</div>
          </div>
        </div>

        {/* 单股仓位计算器（P3-2）：ATR 风险预算 + 分级口径对照；止损预填引擎持仓止损线 */}
        <PositionSizer
          key={rawCode}
          code={rawCode}
          name={name}
          price={curPrice > 0 ? curPrice : null}
          atr={weekAtr}
          stop={engine.openTrade?.stop ?? null}
          tier={weekTier}
        />

        {/* 做T 增强面板（持仓时显示，与任务 6 合并落地） */}
        {position && (
          <div className="t-panel">
            <div className="t-panel-head">
              <span className="chain-label">做T 增强（锚B · 回撤 3% 买 / 反弹 5% 卖 · 次日开盘成交）</span>
              <span className={`tag ${weekTier.tOn ? 'tag-accent' : 'tag-warn'}`}>
                {weekTier.tOn ? `${weekTier.level} 级 · 开T` : 'C 级 · 免T'}
              </span>
            </div>
            {tStatus && <div className={`t-status ${tStatus.tone}`}>{tStatus.text}</div>}
            {tState && (
              <div className="t-stats">
                <div className="fund-cell">
                  <div className="stat-label">锚定（入场价与持仓期最高收盘取高）</div>
                  <div className="num stat-value">{tState.anchor.toFixed(2)}</div>
                </div>
                <div className="fund-cell">
                  <div className="stat-label">T 买入触发价（锚 × 97%）</div>
                  <div className="num stat-value">{tState.triggerPrice.toFixed(2)}</div>
                </div>
                <div className="fund-cell">
                  <div className="stat-label">T 单位买价 → 目标卖价</div>
                  <div className="num stat-value">{tState.buyPrice != null ? `${tState.buyPrice} → ${tState.targetPrice}` : '—（未持有）'}</div>
                </div>
                <div className="fund-cell">
                  <div className="stat-label">已完成 T 往返</div>
                  <div className="num stat-value">{tState.doneCount} 次</div>
                </div>
              </div>
            )}
            <div className="t-risk">
              15 年回测（450 次）：主仓盈利时 T 胜率 91%、均 +5.75%；主仓亏损时 56%、均 -0.51%——做T 是「赢家放大器」，不改变主仓盈亏结构。
              {tState?.truncated && ' 注：入场早于日线窗口（约 320 根），锚定按可见数据近似。'}
            </div>
          </div>
        )}
      </section>

      {/* 金叉信号 + 买入资金 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">金叉信号</div>
          {dailySt === 'ok' ? (
            <div className="ind-list">
              {crosses.map((c) => (
                <div className="ind-row" key={c.key}>
                  <div className="ind-name">{c.name}</div>
                  <div className="num ind-value">{c.hint ?? (c.lastCrossDate ? `最近金叉 ${c.lastCrossDate}` : '近期无金叉')}</div>
                  <span className={`tag ${c.tone === 'bull' ? 'tag-up' : c.tone === 'bear' ? 'tag-down' : 'tag-accent'}`}>{c.state}</span>
                </div>
              ))}
            </div>
          ) : (
            <DataStateView state={dailySt} onRetry={retryFetch} emptyText="暂无金叉数据" />
          )}
        </section>

        <section className="panel sec">
          <div className="sec-title">
            买入资金信息
            <span className={`tag ${fundState === 'ok' ? 'tag-accent' : fundState === 'fail' ? 'tag-warn' : ''}`} style={{ marginLeft: 8 }}>
              {fundState === 'ok' ? '真实' : fundState === 'fail' ? '拉取失败' : '加载中'}
            </span>
          </div>
          {fundState === 'ok' && fundFlow && todayFlow ? (
            <>
              <div className="fund-head">
                <div className="fund-cell">
                  <div className="stat-label">今日主力净流入</div>
                  <div className={`num stat-value ${todayFlow.main >= 0 ? 'up' : 'down'}`}>
                    {todayFlow.main >= 0 ? '+' : ''}{(todayFlow.main / 10000).toFixed(2)} 亿
                  </div>
                </div>
                <div className="fund-cell">
                  <div className="stat-label">近 5 日主力合计</div>
                  <div className={`num stat-value ${flowSum5 >= 0 ? 'up' : 'down'}`}>
                    {flowSum5 >= 0 ? '+' : ''}{(flowSum5 / 10000).toFixed(2)} 亿
                  </div>
                </div>
              </div>
              <table className="mini-table">
                <thead>
                  <tr><th>日期</th><th>主力</th><th>主力占比</th><th>超大单</th><th>大单</th><th>中单</th><th>小单</th></tr>
                </thead>
                <tbody>
                  {fundFlow.slice().reverse().map((d, i) => (
                    <tr key={`${d.date}-${i}`}>
                      <td className="num">{d.date}</td>
                      <td className={`num ${d.main >= 0 ? 'up' : 'down'}`}>{d.main >= 0 ? '+' : ''}{d.main}</td>
                      <td className={`num ${d.mainPct != null && d.mainPct > REFLOW_PCT ? 'up' : ''}`}>
                        {d.mainPct != null ? `${d.mainPct >= 0 ? '+' : ''}${d.mainPct.toFixed(1)}%` : '—'}
                      </td>
                      <td className={`num ${d.superLarge >= 0 ? 'up' : 'down'}`}>{d.superLarge >= 0 ? '+' : ''}{d.superLarge}</td>
                      <td className={`num ${d.large >= 0 ? 'up' : 'down'}`}>{d.large >= 0 ? '+' : ''}{d.large}</td>
                      <td className="num">{d.mid >= 0 ? '+' : ''}{d.mid}</td>
                      <td className="num">{d.small >= 0 ? '+' : ''}{d.small}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="ph-sub" style={{ marginTop: 6 }}>单位：万元 · 红色流入 / 绿色流出 · 占比红色为超熔断阈值（&gt;{REFLOW_PCT}%）</div>
            </>
          ) : (
            <DataStateView state={fundState === 'ok' ? 'empty' : fundState} onRetry={retryFetch} emptyText="暂无资金流数据" />
          )}
        </section>
      </div>

      {/* S 信号卖出协议：近 10 个交易日内有日K S 信号才渲染（分批卖出 + 轮动门控 + 资金流熔断） */}
      {sellProto && (
        <section className="panel sec sell-protocol-panel">
          <div className="sec-title">
            S 信号卖出协议
            <span className={`tag ${sellProto.phase === 'halt' || sellProto.phase === 'passed-halt' ? 'tag-up' : ''}`}>
              {sellProto.phaseText}
            </span>
            {isKdjOnly(sellProto.sources) && <span className="tag tag-warn">KDJ 单源弱信号</span>}
          </div>
          <div className={`proto-box level-${sellProto.advice.level}`}>
            <div className="proto-advice-title">{sellProto.advice.title}</div>
            <div className="proto-advice-detail">{sellProto.advice.detail}</div>
          </div>
          <div className="proto-rows">
            <div className="proto-row">
              <span className="proto-k">触发信号</span>
              <span className="proto-v">{sellProto.sigDate} · {sellProto.reason}</span>
            </div>
            <div className="proto-row">
              <span className="proto-k">主力回流</span>
              <span className={`proto-v ${sellProto.reflow ? 'up' : ''}`}>
                {sellProto.reflow
                  ? `已触发（${sellProto.reflow.date.slice(5)} 主力净占比 +${sellProto.reflow.pct.toFixed(1)}%）→ 判定卖飞，停止剩余卖出`
                  : sellProto.phase === 'trigger'
                    ? '观察窗口尚未开始（信号后 2 个交易日内判定）'
                    : sellProto.windowFfDays > 0
                      ? `未触发（熔断阈值：观察期内单日主力净占比 >${REFLOW_PCT}%）`
                      : '观察窗口无资金流数据（数据源降级或历史缺失），回流无法判定'}
              </span>
            </div>
            <div className="proto-row">
              <span className="proto-k">吸筹形态</span>
              <span className="proto-v">
                {sellProto.acc == null ? '数据不足（需信号前 5 日占比数据）'
                  : sellProto.acc.acc
                    ? `成立（前 5 日主力净占比合计 ${pp(sellProto.acc.mainPctSum)} · 小单合计 ${pp(sellProto.acc.smallPctSum)}），此类信号误报率显著升高，卖出后重点盯回流`
                    : `不成立（前 5 日主力净占比合计 ${pp(sellProto.acc.mainPctSum)} · 小单合计 ${pp(sellProto.acc.smallPctSum)}）`}
              </span>
            </div>
            {sellProto.eventDefer && (
              <div className="proto-row">
                <span className="proto-k">事件顺延</span>
                <span className="proto-v">
                  {sellProto.eventDefer.pending
                    ? `预延（信号日 ${sellProto.eventDefer.hitDate.slice(5)} 为非农发布日，次一交易日即 A 股反应日，观察窗先行延长至 3 个交易日；事件日仍计入回流判定）`
                    : sellProto.windowDays === 3
                      ? `成立（观察窗撞 ${sellProto.eventDefer.type === 'FOMC' ? 'FOMC' : '非农'}反应日 ${sellProto.eventDefer.hitDate.slice(5)}，R1 顺延 1 日至 3 个交易日，无回流第 3 日收盘清仓）`
                      : `退化（观察窗撞 ${sellProto.eventDefer.type === 'FOMC' ? 'FOMC' : '非农'}反应日 ${sellProto.eventDefer.hitDate.slice(5)}，但 T+3 资金流数据缺失，按现行 T=2 口径处理）`}
                </span>
              </div>
            )}
            <div className="proto-row">
              <span className="proto-k">轮动门控</span>
              <span className="proto-v">{rotText}</span>
            </div>
          </div>
          <div className="proto-note">
            协议规则（15 年 49 股回测）：S 触发先卖 1/3，{windowRuleText(sellProto.windowDays, sellProto.eventDefer)}{!sellProto.eventDefer && '；观察窗撞非农/FOMC A 股反应日时 R1 顺延 1 日（3R 决策记录，事件日仍计入回流判定）'}。
          </div>
        </section>
      )}

      {/* 指标解读 + 板块产业链 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">技术指标解读</div>
          {dailySt === 'ok' ? (
            <>
              <div className="ind-list">
                {readouts.map((r) => (
                  <div className="ind-row" key={r.key}>
                    <div className="ind-name">{r.name}</div>
                    <div className="num ind-value">{r.value}</div>
                    <span className={`tag ${r.tone === 'bull' ? 'tag-down' : r.tone === 'bear' ? 'tag-up' : 'tag-accent'}`}>
                      {r.state}
                    </span>
                  </div>
                ))}
              </div>
              {aiText && (
                <div className="ai-readout">
                  <span className="ai-badge">AI</span>
                  <p>{aiText}</p>
                </div>
              )}
              {!aiText && aiLoading && <div className="ai-readout ai-loading">AI 研判生成中…</div>}
            </>
          ) : (
            <DataStateView state={dailySt} onRetry={retryFetch} emptyText="暂无指标数据" />
          )}
        </section>

        <section className="panel sec">
          <div className="sec-title">
            板块归属与上下游产业链
            <span className={`tag ${sector ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
              {sector ? '真实' : sector === null ? '获取失败' : '加载中'}
            </span>
          </div>
          <div className="sector-badges">
            {sector ? (
              <>
                {concepts.map((c) => (
                  <span className="tag tag-accent" key={c}>{c}</span>
                ))}
                <span className={`num sector-pct ${sector.sectorChangePct >= 0 ? 'up' : 'down'}`}>
                  板块今日 {sector.sectorChangePct >= 0 ? '+' : ''}{sector.sectorChangePct}%
                </span>
              </>
            ) : (
              <span className="tag">{sector === null ? '板块数据获取失败' : '板块加载中'}</span>
            )}
          </div>
          <div className="chain-head">
            <span className="chain-label">上下游产业链</span>
            {chainLoaded && (
              <span className={`tag ${chainLoaded.source === 'ai' ? 'tag-accent' : chainLoaded.source === 'local' ? '' : 'tag-warn'}`}>
                {chainLoaded.source === 'ai' ? 'AI 生成' : chainLoaded.source === 'local' ? '本地字典' : '兜底'}
              </span>
            )}
          </div>
          {chain.length === 0 ? (
            <div className="placeholder-box" style={{ padding: 16 }}>
              <p>{chainLoaded?.source === 'fallback' || chainLoaded?.chain.length === 0
                ? '产业链暂不可用（LLM 未配置或生成失败）'
                : 'AI 生成产业链中…'}</p>
            </div>
          ) : (
          <div className="chain-flow">
            {chain.map((node, i) => (
              <div className="chain-node" key={node.stage}>
                <div className="chain-stage">{node.stage}</div>
                <div className="chain-title">{node.title}</div>
                <div className="chain-items">
                  {node.items.map((it) => <span key={it} className="chain-item">{it}</span>)}
                </div>
                {i < chain.length - 1 && <div className="chain-arrow">→</div>}
              </div>
            ))}
          </div>
          )}
        </section>
      </div>

      {/* 消息面 + 该股预警记录 两栏：grid stretch 自动等高（上限 480），超出时内部滚动 + 底部提示条 */}
      <div className="dash-grid-2" style={{ marginTop: 16 }}>
        <EqualScrollPanel
          count={news?.length ?? 0}
          unit="消息"
          titleExtra={(
            <>
              个股消息面
              <span className={`tag ${newsReal ? 'tag-accent' : news === null ? 'tag-warn' : ''}`} style={{ marginLeft: 8 }}>
                {newsReal ? '真实' : news === null ? '获取失败' : '加载中'}
              </span>
            </>
          )}
        >
          {news == null ? (
            <DataStateView
              state={news === null ? 'fail' : 'loading'}
              kind="list"
              onRetry={retryNews}
              emptyText="暂无新闻"
            />
          ) : news.length === 0 ? (
            <DataStateView state="empty" kind="list" onRetry={retryNews} emptyText="暂无相关新闻" />
          ) : (
            <ul className="news-list">
              {news.map((n, i) => (
                <li key={n.id ?? `${n.time}-${i}`} className="news-item" style={{ alignItems: 'flex-start' }}>
                  <span className="num news-time" style={{ width: 92 }}>{n.time}</span>
                  <span className={`tag ${n.sentiment === 'bull' ? 'tag-up' : n.sentiment === 'bear' ? 'tag-down' : 'tag-accent'}`}>
                    {n.sentiment === 'bull' ? '利多' : n.sentiment === 'bear' ? '利空' : '中性'}
                  </span>
                  <span className="news-title">
                    {n.url
                      ? <a className="news-link" href={n.url} target="_blank" rel="noreferrer">{n.title}</a>
                      : n.title}
                    <em className="news-src">{n.source}</em>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </EqualScrollPanel>

        <EqualScrollPanel count={stockEvents.length} unit="触发记录" titleExtra="该股预警与触发记录">
          {stockEvents.length === 0 ? (
            <div className="placeholder-box" style={{ padding: 20 }}>
              <p>暂无触发记录，点击右上角「设预警」创建规则</p>
            </div>
          ) : (
            <ul className="event-list">
              {stockEvents.map((e) => {
                const { date, clock } = formatEventTime(e.time);
                return (
                  <li key={e.id} className="event-item">
                    <div className="event-time-col">
                      {date && <span className="event-date num">{date}</span>}
                      {clock && <span className="event-clock num">{clock}</span>}
                    </div>
                    <span className={`tag event-tag ${e.level === 'critical' ? 'tag-up' : e.level === 'warn' ? 'tag-warn' : 'tag-accent'}`}>
                      {e.level === 'critical' ? '重要' : e.level === 'warn' ? '警告' : '提示'}
                    </span>
                    <span className="event-msg">{e.message}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </EqualScrollPanel>
      </div>

      {/* 个股笔记（交易工作台写入，此处只读展示） */}
      {stockNote && (
        <section className="panel sec" style={{ marginTop: 16 }}>
          <div className="sec-title">
            我的交易笔记
            <span className="tag tag-accent" style={{ marginLeft: 8 }}>工作台同步</span>
            <span style={{ flex: 1 }} />
            <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12 }} onClick={() => navigate('/workbench')}>去工作台编辑 →</button>
          </div>
          {stockNote.buyLogic && (
            <div className="note-card-row"><span className="note-card-label">买入逻辑</span><span>{stockNote.buyLogic}</span></div>
          )}
          {stockNote.targetPrice != null && (
            <div className="note-card-row"><span className="note-card-label">目标价</span><span className="num">{stockNote.targetPrice} 元</span></div>
          )}
          {stockNote.sellCondition && (
            <div className="note-card-row"><span className="note-card-label">卖出条件</span><span>{stockNote.sellCondition}</span></div>
          )}
          <div className="note-card-row" style={{ color: 'var(--text-faint)', fontSize: 12 }}>
            <span className="note-card-label" />
            <span>更新于 {stockNote.updatedAt.slice(0, 10)}</span>
          </div>
        </section>
      )}

      <Modal title={`设置预警 · ${name}`} open={alertOpen} onOk={addAlert} onCancel={() => setAlertOpen(false)} okText="创建" cancelText="取消">
        <Form form={form} layout="vertical">
          <Form.Item name="condition" label="条件类型" initialValue="价格上穿" rules={[{ required: true }]}>
            <Select options={['价格上穿', '价格跌破', '涨跌幅超', 'MACD 金叉', 'MACD 死叉', 'KDJ 金叉', 'KDJ 死叉', 'RSI 超买', 'RSI 超卖', '量比异常'].map((c) => ({ value: c, label: c }))} />
          </Form.Item>
          <Form.Item name="threshold" label="阈值（价格/百分比类条件需填）">
            <InputNumber style={{ width: '100%' }} placeholder="如 52.50" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`添加自选 · ${name}`}
        open={watchOpen}
        onOk={addWatch}
        onCancel={() => { setWatchOpen(false); watchForm.resetFields(); }}
        okText="添加"
        cancelText="取消"
      >
        <Form form={watchForm} layout="vertical">
          <Form.Item name="group" label="添加到分组（可不选，默认全部）">
            <GroupSelect />
          </Form.Item>
        </Form>
      </Modal>

      {/* 交易者操作反推 10 问速查弹窗 */}
      <TraderProfilerModal
        open={profilerOpen}
        initialCode={profilerTarget}
        onClose={() => setProfilerOpen(false)}
      />

      {/* 轻量量化 + AI 分析多维诊断抽屉 */}
      <AIAnalysisDrawer
        open={aiAnalysisOpen}
        onClose={() => setAiAnalysisOpen(false)}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: rawCode,
          parentContext: {
            sectorCode: sectorCode || undefined,
            sectorName: sectorName || sector?.industry || undefined,
          },
          analysisMode: 'realtime',
        }}
        targetName={name}
        currentPrice={headQuote?.price}
        dailyBars={daily}
        dailyState={dailySt}
        sectorState={sectorState ? (sectorState.data ? 'ok' : 'fail') : 'loading'}
        intradayBars={realIntraday}
        serverCloseScanDate={engineCloseDate}
        refreshKey={diagRefreshKey}
        onRefreshDiagnostic={refreshDiagnostic}
        industryName={sector?.industry || null}
        sectorResolveStatus={sectorResolveStatus}
        sectorResolveError={sectorResolveError}
        onRetrySectorResolve={() => {
          setSectorResolveStatus('loading');
          setSectorRetryTrigger((k) => k + 1);
        }}
      />
    </div>
  );
}
