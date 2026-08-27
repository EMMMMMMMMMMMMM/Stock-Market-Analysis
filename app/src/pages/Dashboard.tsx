import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  fetchGlobalQuotes, fetchMarketOverview, fetchLimitTiers, fetchFlashNews,
  fetchJin10Flash, fetchMacroCalendar,
  type GlobalQuotes, type MarketOverview, type Jin10FlashItem, type CalendarEvent,
  type OverseasItem, type NewsItem, type AShareStat, type LimitTier,
} from '../api/dashboard';
import IndexBar from '../components/IndexBar';
import SectorRank from '../components/SectorRank';

/** 各区块轮询间隔（毫秒）：行情/快讯 30s、涨停梯队 300s、日历当日静态不轮询 */
const REFRESH = { quotes: 30_000, overview: 30_000, news: 30_000, jin10: 30_000, tiers: 300_000, calendar: 0 };

/** 带默认参数的模块级 fetcher（保持引用稳定，避免 effect 重复触发） */
const loadJin10 = () => fetchJin10Flash(20);
const loadCalendar = () => fetchMacroCalendar(8);

/** 涨跌幅着色：红涨绿跌 */
function pctClass(v: number) { return v >= 0 ? 'up' : 'down'; }
function pctText(v: number) { return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`; }

/** 区块数据源状态标签：真实实时（accent）/ 拉取失败（warn）/ 加载中 */
function SrcTag({ status }: { status: 'loading' | 'ok' | 'fail' }) {
  if (status === 'loading') return <span className="tag" style={{ marginLeft: 8 }}>加载中</span>;
  return (
    <span className={`tag ${status === 'ok' ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
      {status === 'ok' ? '实时数据' : '拉取失败'}
    </span>
  );
}

/** 区块空态占位（拉取失败或无数据时展示） */
function Empty({ text = '暂无数据' }: { text?: string }) {
  return <div style={{ padding: '22px 0', textAlign: 'center', color: 'var(--text-faint)', fontSize: 13 }}>{text}</div>;
}

/** 行情小卡片（外盘/汇率商品通用） */
function QuoteCard({ item }: { item: OverseasItem }) {
  return (
    <div className="q-card">
      <div className="q-name">{item.name}</div>
      <div className={`num q-value ${pctClass(item.changePct)}`}>{item.value}</div>
      <div className={`num q-pct ${pctClass(item.changePct)}`}>{pctText(item.changePct)}</div>
    </div>
  );
}

/** 要闻情感标签 */
function SentimentTag({ s }: { s: NewsItem['sentiment'] }) {
  if (s === 'bull') return <span className="tag tag-up">利多</span>;
  if (s === 'bear') return <span className="tag tag-down">利空</span>;
  return <span className="tag tag-accent">中性</span>;
}

/** 数字千分位（亿元量纲由调用方换算） */
const fmtNum = (v: number) => Math.round(v).toLocaleString('zh-CN');
const fmtSignedYi = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)} 亿`;

/** A 股六格标签（概览拉取失败时占位显示 —） */
const STAT_LABELS = ['两市成交额', '上涨家数', '下跌家数', '涨停 / 跌停', '融资净买入', '两融余额'];

/** 按需拉取真实数据：成功返回 data，失败置 fail 由调用方展示空态；intervalMs > 0 时定时轮询，refresh 支持手动触发 */
function useRealData<T>(fetcher: () => Promise<T>, intervalMs = 0): {
  data: T | null; status: 'loading' | 'ok' | 'fail'; updatedAt: Date | null; refresh: () => void;
} {
  const [state, setState] = useState<{ data: T | null; status: 'loading' | 'ok' | 'fail'; updatedAt: Date | null }>(
    { data: null, status: 'loading', updatedAt: null },
  );
  const runRef = useRef<() => void>(() => {});
  // fetcher 均为模块级稳定函数（fetchGlobalQuotes / loadJin10 等），依赖变化不会引发重复拉取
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

/** 今日看板 · 隔夜数据汇总 */
export default function Dashboard() {
  const navigate = useNavigate();

  // 六路独立拉取 + 定时轮询，任一失败仅对应区块显示空态（mock 回退已移除，2026-08-26）
  const quotesQ = useRealData(fetchGlobalQuotes, REFRESH.quotes);   // 外盘 + 汇率商品（一次请求）
  const overviewQ = useRealData(fetchMarketOverview, REFRESH.overview); // A 股六格概览
  const newsQ = useRealData(fetchFlashNews, REFRESH.news);          // 东财 7×24 快讯
  const jin10Q = useRealData(loadJin10, REFRESH.jin10);             // 金十 7×24 快讯流
  const calQ = useRealData(loadCalendar, REFRESH.calendar);         // 今日财经日历（当日静态）
  const tiersQ = useRealData(fetchLimitTiers, REFRESH.tiers);       // 涨停梯队

  const quotes = quotesQ.data as GlobalQuotes | null;
  const overview = overviewQ.data as MarketOverview | null;
  const overseas: OverseasItem[] = quotes?.overseas ?? [];
  const fxCommodity: OverseasItem[] = quotes?.fxCommodity ?? [];
  const news: NewsItem[] = newsQ.data ?? [];
  const tiers: LimitTier[] = tiersQ.data ?? [];
  const jin10: Jin10FlashItem[] = jin10Q.data ?? [];
  // 日历展示行（统一补 actual 列：真实数据公布后回填）
  const calendar: (CalendarEvent & { impact: 'bull' | 'bear' | 'neutral' })[] =
    calQ.data ? calQ.data.map((e) => ({ ...e, impact: 'neutral' as const })) : [];

  // 全页最后更新时间 = 各区块最近一次成功拉取时间
  const lastUpdate = [quotesQ, overviewQ, newsQ, jin10Q, calQ, tiersQ]
    .reduce((mx, q) => Math.max(mx, q.updatedAt?.getTime() ?? 0), 0);
  const updatedStr = lastUpdate ? new Date(lastUpdate).toTimeString().slice(0, 8) : '—';
  const refreshAll = () => {
    quotesQ.refresh(); overviewQ.refresh(); newsQ.refresh();
    jin10Q.refresh(); calQ.refresh(); tiersQ.refresh();
  };

  // A 股六格：成交额/涨跌家数/涨停跌停实时，两融为 T-1 快照（拉取失败显示 —）
  const stats: AShareStat[] = overview
    ? [
        { label: '两市成交额', value: `${fmtNum(overview.turnover)} 亿`, trend: 'flat' },
        { label: '上涨家数', value: fmtNum(overview.up), trend: 'up' },
        { label: '下跌家数', value: fmtNum(overview.down), trend: 'down' },
        { label: '涨停 / 跌停', value: `${overview.limitUp} / ${overview.limitDown}`, trend: overview.limitUp >= overview.limitDown ? 'up' : 'down' },
        { label: '融资净买入', value: overview.margin ? fmtSignedYi(overview.margin.netBuy) : '—', trend: overview.margin ? (overview.margin.netBuy >= 0 ? 'up' : 'down') : 'flat' },
        { label: '两融余额', value: overview.margin ? `${fmtNum(overview.margin.balance)} 亿` : '—', trend: 'flat' },
      ]
    : STAT_LABELS.map((label) => ({ label, value: '—', trend: 'flat' as const }));

  const now = new Date();
  const week = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()];
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} 周${week}`;

  return (
    <div className="page-wrap">
      <div className="dash-head">
        <div>
          <div className="page-title">今日看板 · 隔夜数据汇总</div>
          <div className="page-sub">{dateStr} · 盘前必读（两融为 T-1 快照）</div>
        </div>
        <div className="dash-actions">
          <span className="refresh-info">行情/快讯每 30s 自动刷新 · 更新于 {updatedStr}</span>
          <button className="ghost-btn" onClick={refreshAll}>手动刷新</button>
          <button className="ghost-btn" onClick={() => navigate('/alerts')}>查看今日预警 →</button>
        </div>
      </div>

      {/* A 股指数栏：收起只显示简称+点位，展开显示完整涨跌 */}
      <IndexBar />

      {/* 昨日 A 股回顾：六格指标 */}
      <div className="stat-grid">
        {stats.map((s) => (
          <div className="panel stat-card" key={s.label}>
            <div className="stat-label">{s.label}</div>
            <div className={`num stat-value ${s.trend}`}>{s.value}</div>
          </div>
        ))}
      </div>

      {/* 外盘 + 汇率商品 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">隔夜外盘行情<SrcTag status={quotesQ.status} /></div>
          {overseas.length > 0 ? (
            <div className="q-grid">
              {overseas.map((i) => <QuoteCard key={i.name} item={i} />)}
            </div>
          ) : <Empty text={quotesQ.status === 'loading' ? '加载中…' : '行情拉取失败，等待下轮重试'} />}
        </section>
        <section className="panel sec">
          <div className="sec-title">汇率与大宗商品<SrcTag status={quotesQ.status} /></div>
          {fxCommodity.length > 0 ? (
            <div className="q-grid">
              {fxCommodity.map((i) => <QuoteCard key={i.name} item={i} />)}
            </div>
          ) : <Empty text={quotesQ.status === 'loading' ? '加载中…' : '行情拉取失败，等待下轮重试'} />}
        </section>
      </div>

      {/* 要闻 + 日历 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">财经快讯 · 7×24<SrcTag status={newsQ.status} /></div>
          {news.length > 0 ? (
            <ul className="news-list">
              {news.map((n) => (
                <li key={n.time + n.title} className="news-item" style={{ alignItems: 'flex-start' }}>
                  <span className="num news-time">{n.time}</span>
                  <SentimentTag s={n.sentiment} />
                  <span className="news-body">
                    {n.link ? (
                      <a className="news-title news-link" href={n.link} target="_blank" rel="noreferrer">{n.title}</a>
                    ) : (
                      <span className="news-title">{n.title}</span>
                    )}
                    {n.sector && <span className="tag tag-sector">{n.sector}</span>}
                  </span>
                </li>
              ))}
            </ul>
          ) : <Empty text={newsQ.status === 'loading' ? '加载中…' : '快讯拉取失败，等待下轮重试'} />}
        </section>
        <section className="panel sec">
          <div className="sec-title">今日财经日历<SrcTag status={calQ.status} /></div>
          {calendar.length > 0 ? (
            <table className="mini-table">
              <thead>
                <tr><th>时间</th><th>事件</th><th>前值</th><th>预期</th><th>公布</th></tr>
              </thead>
              <tbody>
                {calendar.map((c) => (
                  <tr key={c.time + c.event}>
                    <td className="num">{c.time}</td>
                    <td>{c.event}</td>
                    <td className="num">{c.prev}</td>
                    <td className={`num ${c.impact === 'bull' ? 'up' : c.impact === 'bear' ? 'down' : ''}`}>
                      {c.forecast}
                    </td>
                    <td className="num">{c.actual}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <Empty text={calQ.status === 'loading' ? '加载中…' : calQ.status === 'fail' ? '日历拉取失败，等待下轮重试' : '今日暂无重要财经事件'} />}
          <div className="sec-title" style={{ marginTop: 12, marginBottom: 8, fontSize: 13 }}>涨停梯队<SrcTag status={tiersQ.status} /></div>
          {tiers.length > 0 ? (
            <div className="tier-row">
              {tiers.map((t) => (
                <div className="tier-chip" key={t.tier}>
                  <span className="tier-name">{t.tier}</span>
                  <span className="num tier-count">{t.count} 家</span>
                  <span className="tier-top">{t.top}</span>
                </div>
              ))}
            </div>
          ) : <Empty text={tiersQ.status === 'loading' ? '加载中…' : '梯队拉取失败，等待下轮重试'} />}
        </section>
      </div>

      {/* 板块热度：行业/概念排行，点击展开成分股联动（300s 轮询，自管理状态） */}
      <SectorRank />

      {/* 金十数据汇总：7×24 快讯流（标题级聚合展示，每 30s 轮询） */}
      <section className="panel sec jin10">
        <div className="sec-title">金十数据汇总 · 7×24 快讯流<SrcTag status={jin10Q.status} /></div>
        {jin10.length > 0 ? (
          <ul className="news-list jin10-stream">
            {jin10.map((n) => (
              <li key={n.time + n.title} className="news-item" style={{ alignItems: 'flex-start' }}>
                <span className="num news-time">{n.time}</span>
                {n.important ? <span className="tag tag-up">重要</span> : <span className="tag">快讯</span>}
                <span className="news-body"><span className="news-title">{n.title}</span></span>
              </li>
            ))}
          </ul>
        ) : <Empty text={jin10Q.status === 'loading' ? '加载中…' : '快讯拉取失败，等待下轮重试'} />}
      </section>
    </div>
  );
}
