import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button, Modal, Form, InputNumber, Select, Checkbox } from 'antd';
import { ArrowLeftOutlined, BellOutlined } from '@ant-design/icons';
import KLineChart from '../components/KLineChart';
import IntradayChart from '../components/IntradayChart';
import { genKLine, genIntraday, aggregateKLine, genFundFlow, type IntradayItem, type KLineItem, type Period, type FundFlowDay } from '../mock/data';
import type { StockNews } from '../mock/sector';
import { fetchDailyKLine, fetchIntraday, fetchQuotes, fetchKLine, fetchOrderBook, fetchFundFlow, fetchSector, fetchStockNews, enhanceNewsSentiment, isMarketOpen, type LiveQuote, type KPeriod, type OrderLevel, type SectorInfo } from '../api/market';
import { indicatorReadouts, refLines, nearestRefLine, crossSignals, realSignals, intradaySignals, type RefLine } from '../mock/indicators';
import { getSector as mockSector, getChain, getChainAsync, hasLocalChain, getStockNews, type ChainResult } from '../mock/sector';
import { llmChat } from '../api/llm';
import OrderBook from '../components/OrderBook';
import { useAlerts } from '../stores/alerts';
import { useAccount, calcFees } from '../stores/account';
import { lookupName } from '../mock/dict';
import { useWatchlist } from '../stores/watchlist';
import { antd } from '../antd-static';

type TabKey = Period | 'intraday';

const PERIODS: { key: TabKey; label: string }[] = [
  { key: 'intraday', label: '分时' },
  { key: 'day', label: '日K' },
  { key: 'week', label: '周K' },
  { key: 'month', label: '月K' },
  { key: 'year', label: '年K' },
];

/** 个股详情 · 全景视图 */
export default function StockDetail() {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const { addRule } = useAlerts();
  // 默认落在分时 tab（盘中场景最常用），日/周/月 K 仍可手动切换
  const [period, setPeriod] = useState<TabKey>('intraday');
  const [alertOpen, setAlertOpen] = useState(false);
  const [form] = Form.useForm();

  const { stocks } = useWatchlist();
  const info = stocks.find((s) => s.code === code);
  const name = info?.name ?? lookupName(code) ?? code;
  // K 线/分时/现价：优先真实行情（腾讯前复权日K + 当日分钟线 + 东财实时快照），失败回退确定性模拟
  const mockDaily = useMemo(() => genKLine(code || '000000', 260, info?.price ?? 50), [code, info?.price]);
  const mockIntraday = useMemo(() => genIntraday(code || '000000', info?.price ?? 50), [code, info?.price]);
  const [realDaily, setRealDaily] = useState<KLineItem[] | null>(null);
  const [realIntraday, setRealIntraday] = useState<IntradayItem[] | null>(null);
  const [liveQuote, setLiveQuote] = useState<LiveQuote | null>(null);
  const [orderBook, setOrderBook] = useState<{ bids: OrderLevel[]; asks: OrderLevel[] } | null>(null);
  const [srcState, setSrcState] = useState<'loading' | 'ok' | 'fail'>('loading');
  // 周/月 K 由腾讯接口拉取，缓存与代码绑定（渲染期派生，切换股票不串台）：
  // undefined 未加载 / null 失败回退聚合 / 数组成功
  const [weekCache, setWeekCache] = useState<{ code: string; data: KLineItem[] | null } | null>(null);
  const [monthCache, setMonthCache] = useState<{ code: string; data: KLineItem[] | null } | null>(null);
  const realWeek = weekCache?.code === code ? weekCache.data : undefined;
  const realMonth = monthCache?.code === code ? monthCache.data : undefined;
  const validCode = /^\d{6}$/.test(code);
  useEffect(() => {
    if (!validCode) return;
    let alive = true;
    let anyOk = false;
    const p1 = fetchDailyKLine(code, 320)
      .then((d) => { if (alive) { setRealDaily(d); anyOk = true; setSrcState('ok'); } })
      .catch(() => {});
    const p2 = fetchIntraday(code)
      .then((d) => { if (alive) { setRealIntraday(d); anyOk = true; setSrcState('ok'); } })
      .catch(() => {});
    const p3 = fetchQuotes([code])
      .then((q) => { if (alive && q[code]) { setLiveQuote(q[code]); anyOk = true; setSrcState('ok'); } })
      .catch(() => {});
    const p4 = fetchOrderBook(code)
      .then((ob) => { if (alive && ob) setOrderBook(ob); })
      .catch(() => {});
    void Promise.all([p1, p2, p3, p4]).then(() => { if (alive && !anyOk) setSrcState('fail'); });
    return () => { alive = false; };
  }, [code, validCode]);
  // 盘中 30s 轮询：头部现价持续刷新；停在分时 tab 时同步刷新分时（休市时段跳过）
  useEffect(() => {
    if (!validCode) return;
    const tick = () => {
      if (!isMarketOpen()) return;
      fetchQuotes([code]).then((q) => { if (q[code]) setLiveQuote(q[code]); }).catch(() => {});
      if (period === 'intraday') fetchIntraday(code).then(setRealIntraday).catch(() => {});
    };
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, [code, validCode, period]);
  // 五档高频轮询：独立 5s 节奏（仅详情页 + 盘中生效），腾讯单源（东财 f11-f40 实测无数据，备源已移除）
  useEffect(() => {
    if (!validCode) return;
    const id = setInterval(() => {
      if (!isMarketOpen()) return;
      fetchOrderBook(code).then((ob) => { if (ob) setOrderBook(ob); }).catch(() => {});
    }, 5_000);
    return () => clearInterval(id);
  }, [code, validCode]);
  const daily = realDaily ?? mockDaily;
  const intraday = realIntraday ?? mockIntraday;
  // 周/月 K 懒加载：切到对应周期（年K 依赖月K）时才向腾讯接口拉取，失败置 null 回退本地聚合
  useEffect(() => {
    const p: KPeriod | null =
      period === 'week' ? 'week' : (period === 'month' || period === 'year') ? 'month' : null;
    if (!validCode || !p) return;
    if ((p === 'week' ? realWeek : realMonth) !== undefined) return;
    let alive = true;
    fetchKLine(code, p, 320)
      .then((d) => { if (alive) (p === 'week' ? setWeekCache : setMonthCache)({ code, data: d }); })
      .catch(() => { if (alive) (p === 'week' ? setWeekCache : setMonthCache)({ code, data: null }); });
    return () => { alive = false; };
  }, [period, code, validCode, realWeek, realMonth]);
  // 日/周/月直接用对应周期真实 K 线，年 K 由真实月 K 聚合；分时 tab 下 kline 不参与渲染
  const kline = useMemo(() => {
    if (period === 'day') return daily;
    if (period === 'week') return realWeek ?? aggregateKLine(daily, 'week');
    if (period === 'month') return realMonth ?? aggregateKLine(daily, 'month');
    if (period === 'year') return aggregateKLine(realMonth ?? daily, 'year');
    return aggregateKLine(daily, 'day');
  }, [period, daily, realWeek, realMonth]);
  // B/S 信号基于当前周期 K 线计算（周/月/年各自算各自周期，位置与蜡烛逐根对齐）
  const signals = useMemo(() => realSignals(kline), [kline]);
  // 分时 B/S 信号：同一套指标逻辑按分钟现价计算（30s 轮询数据更新后自动重算）
  const intradaySigs = useMemo(() => intradaySignals(intraday), [intraday]);
  const readouts = useMemo(() => indicatorReadouts(daily), [daily]);
  // 个股消息面：真实东财新闻列表（关键词情感分类），失败回退模拟。
  // 缓存与代码绑定（渲染期派生回退 mock，切换股票不串台），与周/月 K 缓存同款模式
  const [newsCache, setNewsCache] = useState<{ code: string; data: StockNews[] } | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchStockNews(code)
      .then((items) => { if (!cancelled) setNewsCache({ code, data: items }); })
      .catch(() => {/* 保留 mock 模拟消息 */});
    return () => { cancelled = true; };
  }, [code]);
  const news = newsCache?.code === code ? newsCache.data : getStockNews(code, name);
  const newsReal = newsCache?.code === code;
  // AI 情感增强（#5C）：关键词结果先展示，LLM 批量分类返回后原地更新标签（失败静默保持规则结果）
  const newsRef = useRef(news);
  newsRef.current = news;
  useEffect(() => {
    if (!newsReal) return;
    let cancelled = false;
    enhanceNewsSentiment(newsRef.current)
      .then((map) => {
        if (cancelled || map.size === 0) return;
        setNewsCache((prev) => prev?.code === code
          ? { code, data: prev.data.map((n) => (n.id && map.has(n.id) ? { ...n, sentiment: map.get(n.id)! } : n)) }
          : prev);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [code, newsReal]);
  const allEvents = useAlerts((s) => s.events);
  const stockEvents = allEvents.filter((e) => e.code === code);

  // 压力/支撑参考线（基于日 K 计算，勾选后叠加到当前周期图上）
  const allLines = useMemo(() => refLines(daily), [daily]);
  const [checkedLines, setCheckedLines] = useState<string[]>(['ma20']);
  const overlayLines = useMemo<RefLine[]>(
    () => allLines.filter((l) => checkedLines.includes(l.key)),
    [allLines, checkedLines],
  );
  // 动态判断最接近的压力线（真实现价优先）
  const curPrice = liveQuote?.price ?? daily[daily.length - 1]?.close ?? 0;
  const nearest = nearestRefLine(allLines, curPrice);
  const headQuote = liveQuote ?? (info ? { price: info.price, changePct: info.changePct } : null);

  // 金叉信号
  const crosses = useMemo(() => crossSignals(daily), [daily]);

  // 当前周期数据源状态：周/月看各自拉取结果，未完成时沿用日线状态
  const klineState: 'loading' | 'ok' | 'fail' = useMemo(() => {
    if (period === 'week' && realWeek !== undefined) return realWeek ? 'ok' : 'fail';
    if ((period === 'month' || period === 'year') && realMonth !== undefined) return realMonth ? 'ok' : 'fail';
    return srcState;
  }, [period, realWeek, realMonth, srcState]);

  // 买入资金信息：真实东财资金流，失败回退模拟
  const [fundFlow, setFundFlow] = useState<FundFlowDay[]>(() => genFundFlow(code));
  const [fundFlowReal, setFundFlowReal] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetchFundFlow(code, 5)
      .then(({ data, real }) => {
        if (cancelled) return;
        // 真实数据不足 5 天时用 mock 补齐前几日
        if (data.length < 5) {
          const mock = genFundFlow(code).slice(0, 5 - data.length);
          setFundFlow([...mock, ...data]);
        } else {
          setFundFlow(data);
        }
        setFundFlowReal(real);
      })
      .catch(() => { if (!cancelled) { setFundFlow(genFundFlow(code)); setFundFlowReal(false); } });
    return () => { cancelled = true; };
  }, [code]);
  const todayFlow = fundFlow[fundFlow.length - 1];
  const flowSum5 = fundFlow.reduce((a, d) => a + d.main, 0);

  // 板块归属：真实东财板块数据，失败回退 mock
  const [sector, setSector] = useState<SectorInfo | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchSector(code)
      .then((data) => { if (!cancelled) setSector(data); })
      .catch(() => { if (!cancelled) setSector(null); });
    return () => { cancelled = true; };
  }, [code]);
  const sectorInfo = sector ?? {
    code,
    name: code,
    industry: mockSector(code).concepts[0] ?? '综合',
    region: '',
    concepts: mockSector(code).concepts,
    sectorChangePct: mockSector(code).sectorChangePct,
  };
  // 产业链（#4B）：AI 缓存 → 本地字典 → LLM 生成（按概念缓存 localStorage）→ 兜底链
  const conceptKey = sectorInfo.concepts.join(',');
  const [chainRes, setChainRes] = useState<{ code: string; data: ChainResult } | null>(null);
  useEffect(() => {
    let cancelled = false;
    getChainAsync(conceptKey ? conceptKey.split(',') : [])
      .then((data) => { if (!cancelled) setChainRes({ code, data }); })
      .catch(() => {/* 理论不可达（内部已兜底）*/});
    return () => { cancelled = true; };
  }, [code, conceptKey]);
  const chainLoaded = chainRes?.code === code ? chainRes.data : null;
  const chain = chainLoaded?.chain
    ?? (sector && hasLocalChain(sectorInfo.concepts) ? getChain(sectorInfo.concepts) : []);

  // AI 指标综合研判（#3B）：当日同股 sessionStorage 缓存；LLM 不可用/无 key 时整段隐藏
  const lastClose = daily[daily.length - 1]?.close ?? 0;
  const [aiReadout, setAiReadout] = useState<{ code: string; text: string } | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const aiText = aiReadout?.code === code ? aiReadout.text : null;
  useEffect(() => {
    if (!validCode || (!realDaily && srcState !== 'fail')) return; // 等真实日 K 就绪，mock 指标无研判意义
    const cacheKey = `ai_readout_${code}_${new Date().toISOString().slice(0, 10)}`;
    let cached: string | null = null;
    try { cached = sessionStorage.getItem(cacheKey); } catch { /* 隐私模式忽略 */ }
    if (cached) { setAiReadout({ code, text: cached }); setAiLoading(false); return; }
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
        setAiReadout({ code, text });
        setAiLoading(false);
      })
      .catch(() => { if (!cancelled) setAiLoading(false); });
    return () => { cancelled = true; };
  }, [validCode, code, name, readouts, lastClose, realDaily, srcState]);

  // 持仓信息（有买入该股才显示）
  const { trades, loadAll } = useAccount();
  useEffect(() => {
    loadAll().catch(() => {/* 服务未启动时静默，账户页会给出提示 */});
  }, [loadAll]);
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
    return qty > 0 ? { qty, avgCost: +(cost / qty).toFixed(3), pnl: +((curPrice - cost / qty) * qty).toFixed(2) } : null;
  })();

  const addAlert = async () => {
    const v = await form.validateFields();
    addRule({
      id: `r${Date.now()}`,
      code, name,
      condition: v.condition,
      threshold: v.threshold,
      enabled: true,
    });
    antd.message.success(`已创建 ${name} 的预警规则`);
    setAlertOpen(false);
    form.resetFields();
  };

  return (
    <div className="page-wrap">
      {/* 头部：返回 + 股票信息 + 预警按钮 */}
      <div className="detail-head">
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => navigate('/stock')} />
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
          </div>
          <div className="page-sub">{sectorInfo.industry}{sectorInfo.region ? ` · ${sectorInfo.region}` : ''}</div>
        </div>
        <Button icon={<BellOutlined />} onClick={() => setAlertOpen(true)}>设预警</Button>
      </div>

      {/* 持仓信息条（有买入才显示） */}
      {position && (
        <div className="panel pos-bar">
          <span className="tag tag-up">我的持仓</span>
          <span>持有 <b className="num">{position.qty}</b> 股</span>
          <span>成本价 <b className="num">{position.avgCost}</b></span>
          <span>现价 <b className="num">{curPrice.toFixed(2)}</b></span>
          <span className={`num ${position.pnl >= 0 ? 'up' : 'down'}`}>
            浮动盈亏 {position.pnl >= 0 ? '+' : ''}{position.pnl.toLocaleString()}
          </span>
        </div>
      )}

      {/* K 线区 + 周期切换 + 参考线勾选 */}
      <section className="panel sec" style={{ marginBottom: 16 }}>
        <div className="kline-head">
          <div className="sec-title" style={{ marginBottom: 0 }}>
            {period === 'intraday' ? '分时走势' : 'K 线走势 · B/S 信号'}
            <span
              className={`tag ${klineState === 'ok' ? 'tag-accent' : klineState === 'fail' && srcState !== 'ok' ? 'tag-warn' : ''}`}
              style={{ marginLeft: 8 }}
            >
              {klineState === 'ok' ? '实时数据' : klineState === 'loading' ? '加载中' : srcState === 'ok' ? '日线聚合' : '模拟数据'}
            </span>
          </div>
          <div className="period-tabs">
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
        {/* 压力/支撑线勾选叠加（仅对 K 线周期生效） */}
        {period !== 'intraday' && (
        <div className="line-checks">
          <span className="line-checks-label">压力/支撑线：</span>
          {allLines.map((l) => (
            <Checkbox
              key={l.key}
              checked={checkedLines.includes(l.key)}
              onChange={(e) => {
                setCheckedLines((prev) => e.target.checked ? [...prev, l.key] : prev.filter((k) => k !== l.key));
              }}
            >
              <span style={{ color: l.color }}>{l.name} {l.value}</span>
            </Checkbox>
          ))}
          {nearest && (
            <span className="tag tag-accent" style={{ marginLeft: 'auto' }}>
              {nearest.isPressure ? '临近压力' : '临近支撑'}：{nearest.line.name} {nearest.line.value}（{nearest.isPressure ? '+' : '-'}{nearest.distPct}%）
            </span>
          )}
        </div>
        )}
        <div className="kline-ob-wrap">
          <div className="kline-chart-area" style={{ flex: 1, minWidth: 0 }}>
            {period === 'intraday'
              ? <IntradayChart data={intraday} height={420} code={code} signals={intradaySigs} />
              : <KLineChart key={period} period={period} data={kline} signals={signals} lines={overlayLines} height={420} />}
          </div>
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

      {/* 金叉信号 + 买入资金 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">金叉信号</div>
          <div className="ind-list">
            {crosses.map((c) => (
              <div className="ind-row" key={c.key}>
                <div className="ind-name">{c.name}</div>
                <div className="num ind-value">{c.hint ?? (c.lastCrossDate ? `最近金叉 ${c.lastCrossDate}` : '近期无金叉')}</div>
                <span className={`tag ${c.tone === 'bull' ? 'tag-up' : c.tone === 'bear' ? 'tag-down' : 'tag-accent'}`}>{c.state}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="panel sec">
          <div className="sec-title">
            买入资金信息
            <span className={`tag ${fundFlowReal ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
              {fundFlowReal ? '真实' : '模拟'}
            </span>
          </div>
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
              <tr><th>日期</th><th>主力</th><th>超大单</th><th>大单</th><th>中单</th><th>小单</th></tr>
            </thead>
            <tbody>
              {fundFlow.slice().reverse().map((d, i) => (
                <tr key={`${d.date}-${i}`}>
                  <td className="num">{d.date}</td>
                  <td className={`num ${d.main >= 0 ? 'up' : 'down'}`}>{d.main >= 0 ? '+' : ''}{d.main}</td>
                  <td className={`num ${d.superLarge >= 0 ? 'up' : 'down'}`}>{d.superLarge >= 0 ? '+' : ''}{d.superLarge}</td>
                  <td className={`num ${d.large >= 0 ? 'up' : 'down'}`}>{d.large >= 0 ? '+' : ''}{d.large}</td>
                  <td className="num">{d.mid >= 0 ? '+' : ''}{d.mid}</td>
                  <td className="num">{d.small >= 0 ? '+' : ''}{d.small}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="ph-sub" style={{ marginTop: 6 }}>单位：万元 · 红色流入 / 绿色流出</div>
        </section>
      </div>

      {/* 指标解读 + 板块产业链 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">技术指标解读</div>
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
        </section>

        <section className="panel sec">
          <div className="sec-title">
            板块归属与上下游产业链
            <span className={`tag ${sector ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
              {sector ? '真实' : '模拟'}
            </span>
          </div>
          <div className="sector-badges">
            {sectorInfo.concepts.map((c) => (
              <span className="tag tag-accent" key={c}>{c}</span>
            ))}
            <span className={`num sector-pct ${sectorInfo.sectorChangePct >= 0 ? 'up' : 'down'}`}>
              板块今日 {sectorInfo.sectorChangePct >= 0 ? '+' : ''}{sectorInfo.sectorChangePct}%
            </span>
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
              <p>AI 生成产业链中…</p>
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

      {/* 消息面 + 该股预警记录 两栏 */}
      <div className="dash-grid-2" style={{ marginTop: 16 }}>
        <section className="panel sec">
          <div className="sec-title">
            个股消息面
            <span className={`tag ${newsReal ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
              {newsReal ? '真实' : '模拟'}
            </span>
          </div>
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
        </section>

        <section className="panel sec">
          <div className="sec-title">该股预警与触发记录</div>
          {stockEvents.length === 0 ? (
            <div className="placeholder-box" style={{ padding: 20 }}>
              <p>暂无触发记录，点击右上角「设预警」创建规则</p>
            </div>
          ) : (
            <ul className="event-list">
              {stockEvents.map((e) => (
                <li key={e.id}>
                  <span className="num event-time">{e.time}</span>
                  <span className={`tag ${e.level === 'critical' ? 'tag-up' : e.level === 'warn' ? 'tag-warn' : 'tag-accent'}`}>
                    {e.level === 'critical' ? '重要' : e.level === 'warn' ? '警告' : '提示'}
                  </span>
                  <span>{e.message}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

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
    </div>
  );
}
