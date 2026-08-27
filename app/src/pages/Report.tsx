import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tabs, Button } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import {
  useAccount, calcFees, computePositions, computeRoundTrips,
  type AccountInfo, type RoundTrip, type TradeRecord,
} from '../stores/account';
import { useFeeConfig, type FeeConfig } from '../stores/fees';
import { useWatchlist } from '../stores/watchlist';
import { fetchQuotes, fetchKLine, type LiveQuote } from '../api/market';
import { engineWeeklySignals, isEtfCode, type EngineTrade } from '../mock/indicators';
import { EquityCurve, MonthlyBars, type EquityPoint } from '../components/ReportCharts';
import type { KLineItem } from '../mock/data';

/** 金额格式：带正负号，千位由等宽数字字体保证可读 */
const fmtMoney = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
const fmtPct = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;

/** 一笔交易的税费合计（已存明细锁定，缺失按当前费率估算） */
function feesOf(t: TradeRecord, fee: FeeConfig): number {
  if (t.commission != null) return t.commission + (t.stampTax ?? 0) + (t.transferFee ?? 0);
  const f = calcFees(t.direction, t.price, t.qty, fee);
  return f.commission + f.stampTax + f.transferFee;
}

/** 累计盈亏序列的最大回撤（含起点 0） */
function maxDrawdown(cums: number[]): number {
  let peak = 0;
  let dd = 0;
  for (const v of cums) {
    peak = Math.max(peak, v);
    dd = Math.max(dd, peak - v);
  }
  return dd;
}

/** 空态提示（与工作台同款） */
function Empty({ text }: { text: string }) {
  return <div className="empty-cell">{text}</div>;
}

/** 数值格（正红负绿） */
function V({ v, money = true }: { v: number; money?: boolean }) {
  return <span className={`num ${v >= 0 ? 'up' : 'down'}`}>{money ? fmtMoney(v) : fmtPct(v)}</span>;
}

/* ==================== Tab1 盈亏分析（P2-1） ==================== */

function PnlAnalysis() {
  const navigate = useNavigate();
  const { trades, loaded, loadAll } = useAccount();
  const { fee } = useFeeConfig();

  useEffect(() => {
    loadAll().catch(() => {/* 服务未启动时下方展示空态 */ });
  }, [loadAll]);

  const trips = useMemo(() => computeRoundTrips(trades, fee), [trades, fee]);

  // 概览统计
  const stats = useMemo(() => {
    const totalPnl = trips.reduce((a, t) => a + t.pnl, 0);
    const wins = trips.filter((t) => t.pnl > 0);
    const losses = trips.filter((t) => t.pnl <= 0);
    const avgWin = wins.length > 0 ? wins.reduce((a, t) => a + t.pnl, 0) / wins.length : 0;
    const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((a, t) => a + t.pnl, 0) / losses.length) : 0;
    const totalFees = trades.reduce((a, t) => a + feesOf(t, fee), 0);
    return {
      totalPnl,
      closed: trips.length,
      winRate: trips.length > 0 ? (wins.length / trips.length) * 100 : 0,
      ratio: avgLoss > 0 ? avgWin / avgLoss : null,
      fees: totalFees,
      avgHold: trips.length > 0 ? trips.reduce((a, t) => a + t.holdDays, 0) / trips.length : 0,
    };
  }, [trips, trades, fee]);

  // 阶段收益曲线（累计已实现盈亏，起点 0）
  const equity = useMemo<EquityPoint[]>(() => {
    if (trips.length === 0) return [];
    const pts: EquityPoint[] = [{ date: trips[0].entryDate.slice(0, 10), cum: 0 }];
    let cum = 0;
    for (const t of trips) {
      cum += t.pnl;
      pts.push({ date: t.exitDate.slice(0, 10), cum: +cum.toFixed(2) });
    }
    return pts;
  }, [trips]);
  const mdd = useMemo(() => maxDrawdown(equity.map((p) => p.cum)), [equity]);

  // 月度盈亏
  const monthly = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of trips) {
      const key = t.exitDate.slice(0, 7);
      m.set(key, (m.get(key) ?? 0) + t.pnl);
    }
    return [...m.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([month, pnl]) => ({ month, pnl: +pnl.toFixed(2), sign: (pnl >= 0 ? '盈' : '亏') as '盈' | '亏' }));
  }, [trips]);

  // 年度统计
  const yearly = useMemo(() => {
    const m = new Map<string, { count: number; wins: number; pnl: number; cost: number; retSum: number }>();
    for (const t of trips) {
      const y = t.exitDate.slice(0, 4);
      const cur = m.get(y) ?? { count: 0, wins: 0, pnl: 0, cost: 0, retSum: 0 };
      cur.count += 1;
      if (t.pnl > 0) cur.wins += 1;
      cur.pnl += t.pnl;
      cur.cost += t.costBasis;
      cur.retSum += t.returnPct;
      m.set(y, cur);
    }
    return [...m.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([year, v]) => ({
        year,
        count: v.count,
        winRate: (v.wins / v.count) * 100,
        pnl: +v.pnl.toFixed(2),
        avgReturn: v.retSum / v.count,
        returnPct: (v.pnl / v.cost) * 100,
      }));
  }, [trips]);

  // 个股盈亏排行
  const byStock = useMemo(() => {
    const m = new Map<string, { code: string; name: string; count: number; wins: number; pnl: number; last: string }>();
    for (const t of trips) {
      const cur = m.get(t.code) ?? { code: t.code, name: t.name, count: 0, wins: 0, pnl: 0, last: '' };
      cur.count += 1;
      if (t.pnl > 0) cur.wins += 1;
      cur.pnl += t.pnl;
      if (t.exitDate > cur.last) cur.last = t.exitDate;
      m.set(t.code, cur);
    }
    return [...m.values()].sort((a, b) => b.pnl - a.pnl);
  }, [trips]);

  if (!loaded && trades.length === 0) {
    return <Empty text="正在加载交易记录…" />;
  }
  if (trades.length === 0) {
    return (
      <section className="panel sec">
        <Empty text="暂无交易记录：请先到「账户交易」录入买卖记录，再来查看盈亏分析" />
        <div style={{ textAlign: 'center', marginTop: 12 }}>
          <Button type="primary" onClick={() => navigate('/account')}>去录入交易</Button>
        </div>
      </section>
    );
  }

  return (
    <div>
      {/* 概览卡 */}
      <div className="stat-grid">
        <div className="panel stat-card">
          <div className="stat-label">已实现盈亏</div>
          <div className="stat-value"><V v={stats.totalPnl} /></div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">胜率</div>
          <div className="stat-value num">{stats.closed > 0 ? `${stats.winRate.toFixed(1)}%` : '—'}</div>
          <div className="stat-label" style={{ marginTop: 2 }}>{stats.closed} 笔已平仓</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">盈亏比</div>
          <div className="stat-value num">{stats.ratio != null ? stats.ratio.toFixed(2) : '—'}</div>
          <div className="stat-label" style={{ marginTop: 2 }}>平均盈利 ÷ 平均亏损</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">最大回撤</div>
          <div className="stat-value num">{mdd > 0 ? `-${mdd.toFixed(0)}` : '0'} 元</div>
          <div className="stat-label" style={{ marginTop: 2 }}>累计已实现口径</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">累计税费</div>
          <div className="stat-value num">{stats.fees.toFixed(2)} 元</div>
          <div className="stat-label" style={{ marginTop: 2 }}>{trades.length} 笔交易</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">平均持仓</div>
          <div className="stat-value num">{stats.closed > 0 ? `${stats.avgHold.toFixed(0)} 天` : '—'}</div>
          <div className="stat-label" style={{ marginTop: 2 }}>已平仓回合</div>
        </div>
      </div>

      {/* 曲线 + 月度 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">阶段收益曲线（累计已实现盈亏）</div>
          {equity.length > 1 ? <EquityCurve data={equity} /> : <Empty text="已平仓不足 1 笔，暂无曲线" />}
        </section>
        <section className="panel sec">
          <div className="sec-title">月度盈亏</div>
          {monthly.length > 0 ? <MonthlyBars data={monthly} /> : <Empty text="暂无已平仓数据" />}
        </section>
      </div>

      {/* 年度 + 个股 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">年度统计</div>
          {yearly.length > 0 ? (
            <table className="sr-table">
              <thead>
                <tr><th>年份</th><th className="num">笔数</th><th className="num">胜率</th><th className="num">盈亏（元）</th><th className="num">平均收益率</th></tr>
              </thead>
              <tbody>
                {yearly.map((y) => (
                  <tr key={y.year}>
                    <td>{y.year}</td>
                    <td className="num">{y.count}</td>
                    <td className="num">{y.winRate.toFixed(0)}%</td>
                    <td><V v={y.pnl} /></td>
                    <td><V v={y.avgReturn} money={false} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <Empty text="暂无已平仓数据" />}
        </section>
        <section className="panel sec">
          <div className="sec-title">个股盈亏排行</div>
          {byStock.length > 0 ? (
            <table className="sr-table">
              <thead>
                <tr><th>股票</th><th className="num">笔数</th><th className="num">胜率</th><th className="num">盈亏（元）</th><th className="num">最后平仓</th></tr>
              </thead>
              <tbody>
                {byStock.map((s) => (
                  <tr key={s.code} onClick={() => navigate(`/stock/${s.code}`)}>
                    <td>{s.name} <span className="num" style={{ color: 'var(--text-faint)' }}>{s.code}</span></td>
                    <td className="num">{s.count}</td>
                    <td className="num">{((s.wins / s.count) * 100).toFixed(0)}%</td>
                    <td><V v={s.pnl} /></td>
                    <td className="num">{s.last.slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <Empty text="暂无已平仓数据" />}
        </section>
      </div>
    </div>
  );
}

/* ==================== Tab2 账户对比（P2-3） ==================== */

/** 单账户统计（交易与持仓 + 实时行情市值） */
function accountStats(
  acc: AccountInfo,
  trades: TradeRecord[],
  trips: RoundTrip[],
  positions: ReturnType<typeof computePositions>,
) {
  const my = trades.filter((t) => t.accountId === acc.id);
  const buy = my.filter((t) => t.direction === 'buy').reduce((a, t) => a + t.price * t.qty, 0);
  const sell = my.filter((t) => t.direction === 'sell').reduce((a, t) => a + t.price * t.qty, 0);
  const realized = trips.filter((t) => t.accountId === acc.id).reduce((a, t) => a + t.pnl, 0);
  return {
    count: my.length,
    netIn: buy - sell,
    realized: +realized.toFixed(2),
    posCount: positions.length,
    market: +positions.reduce((a, p) => a + p.market, 0).toFixed(2),
    floatPnl: +positions.reduce((a, p) => a + p.pnl, 0).toFixed(2),
  };
}

function AccountCompare() {
  const { accounts, trades, loadAll } = useAccount();
  const { stocks } = useWatchlist();
  const { fee } = useFeeConfig();

  useEffect(() => {
    loadAll().catch(() => {/* 服务未启动时下方展示空态 */ });
  }, [loadAll]);

  const trips = useMemo(() => computeRoundTrips(trades, fee), [trades, fee]);

  // 持仓代码集合（全账户合并），用于实时行情
  const holdingCodes = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of trades) m.set(t.code, (m.get(t.code) ?? 0) + (t.direction === 'buy' ? t.qty : -t.qty));
    return [...m.entries()].filter(([, q]) => q > 0).map(([c]) => c);
  }, [trades]);
  const codesKey = holdingCodes.join(',');
  const [quotes, setQuotes] = useState<Record<string, LiveQuote>>({});
  useEffect(() => {
    if (!codesKey) return;
    fetchQuotes(codesKey.split(',')).then(setQuotes).catch(() => {/* 失败保留空行情，市值回退自选价 */ });
  }, [codesKey]);

  // 每账户持仓（实时行情共用）
  const perAccount = useMemo(() => accounts.map((acc) => {
    const myTrades = trades.filter((t) => t.accountId === acc.id);
    const positions = computePositions(myTrades, stocks, quotes, fee);
    return { acc, positions, stats: accountStats(acc, trades, trips, positions) };
  }), [accounts, trades, trips, stocks, quotes, fee]);

  const merged = useMemo(() => {
    const count = trades.length;
    const fees = trades.reduce((a, t) => a + feesOf(t, fee), 0);
    const realized = trips.reduce((a, t) => a + t.pnl, 0);
    const market = perAccount.reduce((a, x) => a + x.stats.market, 0);
    const floatPnl = perAccount.reduce((a, x) => a + x.stats.floatPnl, 0);
    const posCount = perAccount.reduce((a, x) => a + x.stats.posCount, 0);
    return { count, fees: +fees.toFixed(2), realized: +realized.toFixed(2), market: +market.toFixed(2), floatPnl: +floatPnl.toFixed(2), posCount };
  }, [trades, trips, fee, perAccount]);

  if (accounts.length === 0) {
    return <Empty text="暂无账户：请先到「账户交易」创建券商账户" />;
  }

  return (
    <div>
      {/* 合并总览 */}
      <div className="stat-grid">
        <div className="panel stat-card">
          <div className="stat-label">账户数</div>
          <div className="stat-value num">{accounts.length}</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">合并持仓市值</div>
          <div className="stat-value num">{merged.market.toFixed(0)} 元</div>
          <div className="stat-label" style={{ marginTop: 2 }}>{merged.posCount} 只持仓 · {merged.count} 笔交易</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">合并浮动盈亏</div>
          <div className="stat-value"><V v={merged.floatPnl} /></div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">合并已实现盈亏</div>
          <div className="stat-value"><V v={merged.realized} /></div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">合并税费合计</div>
          <div className="stat-value num">{merged.fees.toFixed(2)} 元</div>
        </div>
      </div>

      {/* 每账户卡片 */}
      <div className="account-grid">
        {perAccount.map(({ acc, stats }) => (
          <section className="panel sec" key={acc.id}>
            <div className="sec-title" style={{ marginBottom: 8 }}>
              {acc.name}
              <span className="tag tag-accent" style={{ fontWeight: 400 }}>总资金 {acc.total.toFixed(0)}</span>
            </div>
            <table className="sr-table">
              <tbody>
                <tr><td>交易笔数</td><td className="num">{stats.count}</td></tr>
                <tr><td>净投入</td><td className="num">{stats.netIn.toFixed(0)} 元</td></tr>
                <tr><td>已实现盈亏</td><td><V v={stats.realized} /></td></tr>
                <tr><td>持仓 / 市值</td><td className="num">{stats.posCount} 只 / {stats.market.toFixed(0)} 元</td></tr>
                <tr><td>浮动盈亏</td><td><V v={stats.floatPnl} /></td></tr>
              </tbody>
            </table>
          </section>
        ))}
      </div>

      {/* 对比表 */}
      <section className="panel sec">
        <div className="sec-title">账户对比明细</div>
        <table className="sr-table">
          <thead>
            <tr>
              <th>账户</th><th className="num">交易笔数</th><th className="num">净投入（元）</th><th className="num">已实现盈亏</th>
              <th className="num">持仓数</th><th className="num">持仓市值</th><th className="num">浮动盈亏</th>
            </tr>
          </thead>
          <tbody>
            {perAccount.map(({ acc, stats }) => (
              <tr key={acc.id}>
                <td>{acc.name}</td>
                <td className="num">{stats.count}</td>
                <td className="num">{stats.netIn.toFixed(2)}</td>
                <td><V v={stats.realized} /></td>
                <td className="num">{stats.posCount}</td>
                <td className="num">{stats.market.toFixed(2)}</td>
                <td><V v={stats.floatPnl} /></td>
              </tr>
            ))}
            <tr style={{ background: 'var(--panel-2)' }}>
              <td><b>合并</b></td>
              <td className="num">{merged.count}</td>
              <td className="num">{perAccount.reduce((a, x) => a + x.stats.netIn, 0).toFixed(2)}</td>
              <td><V v={merged.realized} /></td>
              <td className="num">{merged.posCount}</td>
              <td className="num">{merged.market.toFixed(2)}</td>
              <td><V v={merged.floatPnl} /></td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>
  );
}

/* ==================== Tab3 信号统计（P2-4） ==================== */

/** 周K会话级缓存：code → 数据（null = 拉取失败） */
const weekCache = new Map<string, KLineItem[] | null>();

/** 单股信号统计行 */
interface SigRow {
  code: string;
  name: string;
  etf: boolean;
  bars: number;
  trades: EngineTrade[];
}

function SignalStats() {
  const navigate = useNavigate();
  const { stocks } = useWatchlist();
  const [rows, setRows] = useState<SigRow[]>([]);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const running = useRef(false);

  const load = useCallback(async (force = false) => {
    if (running.current) return;
    const list = stocks;
    if (list.length === 0) { setRows([]); setProgress({ done: 0, total: 0 }); return; }
    running.current = true;
    if (force) weekCache.clear();
    setProgress({ done: 0, total: list.length });
    const out: SigRow[] = [];
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      let data = weekCache.get(s.code);
      if (data === undefined) {
        try {
          data = await fetchKLine(s.code, 'week', 320);
          weekCache.set(s.code, data);
        } catch {
          data = null;
          weekCache.set(s.code, null);
        }
      }
      if (data) {
        out.push({ code: s.code, name: s.name, etf: isEtfCode(s.code), bars: data.length, trades: engineWeeklySignals(data).trades });
      }
      setProgress({ done: i + 1, total: list.length });
      setRows([...out]);
    }
    running.current = false;
  }, [stocks]);

  useEffect(() => {
    // 微任务启动回放：所有 setState 均发生在异步回调内，避免 effect 内同步 setState 触发额外渲染
    let alive = true;
    Promise.resolve().then(() => { if (alive) void load(); });
    return () => { alive = false; };
  }, [load]);

  const closed = useMemo(() => rows.flatMap((r) => r.trades.filter((t) => t.netReturn != null)), [rows]);
  const openCount = useMemo(() => rows.reduce((a, r) => a + r.trades.filter((t) => t.netReturn == null).length, 0), [rows]);

  const stats = useMemo(() => {
    const wins = closed.filter((t) => (t.netReturn ?? 0) > 0);
    const losses = closed.filter((t) => (t.netReturn ?? 0) <= 0);
    const avgWin = wins.length > 0 ? wins.reduce((a, t) => a + (t.netReturn ?? 0), 0) / wins.length : 0;
    const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((a, t) => a + (t.netReturn ?? 0), 0) / losses.length) : 0;
    return {
      total: closed.length + openCount,
      closed: closed.length,
      winRate: closed.length > 0 ? (wins.length / closed.length) * 100 : 0,
      avgReturn: closed.length > 0 ? closed.reduce((a, t) => a + (t.netReturn ?? 0), 0) / closed.length : 0,
      ratio: avgLoss > 0 ? avgWin / avgLoss : null,
    };
  }, [closed, openCount]);

  // 分年统计（按入场年）
  const yearly = useMemo(() => {
    const m = new Map<string, { count: number; wins: number; retSum: number }>();
    for (const t of closed) {
      const y = t.entryDate.slice(0, 4);
      const cur = m.get(y) ?? { count: 0, wins: 0, retSum: 0 };
      cur.count += 1;
      if ((t.netReturn ?? 0) > 0) cur.wins += 1;
      cur.retSum += t.netReturn ?? 0;
      m.set(y, cur);
    }
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([year, v]) => ({ year, count: v.count, winRate: (v.wins / v.count) * 100, avgReturn: v.retSum / v.count }));
  }, [closed]);

  if (stocks.length === 0) {
    return (
      <section className="panel sec">
        <Empty text="自选股为空：请先到「个股中心」添加自选股，信号统计将对其逐只回放周K引擎" />
        <div style={{ textAlign: 'center', marginTop: 12 }}>
          <Button type="primary" onClick={() => navigate('/stock')}>去添加自选</Button>
        </div>
      </section>
    );
  }

  const loading = progress.done < progress.total;

  return (
    <div>
      {/* 汇总卡 */}
      <div className="stat-grid">
        <div className="panel stat-card">
          <div className="stat-label">回放股票数</div>
          <div className="stat-value num">{rows.length} / {progress.total}</div>
          <div className="stat-label" style={{ marginTop: 2 }}>{loading ? `加载中 ${progress.done}/${progress.total}` : '周K引擎逐只回放'}</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">历史信号总数</div>
          <div className="stat-value num">{stats.total}</div>
          <div className="stat-label" style={{ marginTop: 2 }}>含持仓中 {openCount} 笔</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">已平仓胜率</div>
          <div className="stat-value num">{stats.closed > 0 ? `${stats.winRate.toFixed(1)}%` : '—'}</div>
          <div className="stat-label" style={{ marginTop: 2 }}>{stats.closed} 笔已平仓</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">平均净收益率</div>
          <div className="stat-value"><V v={stats.avgReturn} money={false} /></div>
          <div className="stat-label" style={{ marginTop: 2 }}>含费用与滑点口径</div>
        </div>
        <div className="panel stat-card">
          <div className="stat-label">盈亏比</div>
          <div className="stat-value num">{stats.ratio != null ? stats.ratio.toFixed(2) : '—'}</div>
          <div className="stat-label" style={{ marginTop: 2 }}>平均盈利 ÷ 平均亏损</div>
        </div>
      </div>

      {/* 分年 + 单股明细 */}
      <div className="dash-grid-2" style={{ alignItems: 'start' }}>
        <section className="panel sec">
          <div className="sec-title">分年胜率（按入场年）</div>
          {yearly.length > 0 ? (
            <table className="sr-table">
              <thead>
                <tr><th>年份</th><th className="num">笔数</th><th className="num">胜率</th><th className="num">平均收益率</th></tr>
              </thead>
              <tbody>
                {yearly.map((y) => (
                  <tr key={y.year}>
                    <td>{y.year}</td>
                    <td className="num">{y.count}</td>
                    <td className="num">{y.winRate.toFixed(0)}%</td>
                    <td><V v={y.avgReturn} money={false} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <Empty text={loading ? '回放中…' : '暂无已平仓信号'} />}
        </section>

        <section className="panel sec">
          <div className="sec-title">
            单股信号明细
            <span style={{ flex: 1 }} />
            <Button size="small" className="ghost-btn" icon={<ReloadOutlined />} loading={loading} onClick={() => load(true)}>
              重新拉取
            </Button>
          </div>
          <table className="sr-table">
            <thead>
              <tr><th>股票</th><th className="num">信号</th><th className="num">已平仓</th><th className="num">胜率</th><th className="num">平均收益</th><th className="num">周K根数</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const cs = r.trades.filter((t) => t.netReturn != null);
                const wins = cs.filter((t) => (t.netReturn ?? 0) > 0).length;
                const avg = cs.length > 0 ? cs.reduce((a, t) => a + (t.netReturn ?? 0), 0) / cs.length : null;
                return (
                  <tr key={r.code} onClick={() => navigate(`/stock/${r.code}`)}>
                    <td>
                      {r.name} <span className="num" style={{ color: 'var(--text-faint)' }}>{r.code}</span>
                      {r.etf && <span className="tag tag-accent" style={{ marginLeft: 4, fontSize: 11 }}>ETF</span>}
                    </td>
                    <td className="num">{r.trades.length}</td>
                    <td className="num">{cs.length}</td>
                    <td className="num">{cs.length > 0 ? `${((wins / cs.length) * 100).toFixed(0)}%` : '—'}</td>
                    <td>{avg != null ? <V v={avg} money={false} /> : <span className="num" style={{ color: 'var(--text-faint)' }}>—</span>}</td>
                    <td className="num" style={{ color: r.bars < 80 ? 'var(--warn)' : undefined }}>{r.bars}</td>
                  </tr>
                );
              })}
              {rows.length === 0 && (
                <tr><td colSpan={6}><Empty text={loading ? '回放中…' : '暂无数据'} /></td></tr>
              )}
            </tbody>
          </table>
          <div style={{ color: 'var(--text-faint)', fontSize: 12, marginTop: 8 }}>
            引擎口径：零轴上 MACD 金叉入场次周开盘 + 20 周时间退出 / 2.5ATR 止损，与详情页周K信号同源；周K根数不足 80 时引擎预热不充分，结果仅供参考
          </div>
        </section>
      </div>
    </div>
  );
}

/* ==================== 页面入口 ==================== */

/** 策略报表：盈亏分析 / 账户对比 / 信号统计 */
export default function Report() {
  return (
    <div className="page-wrap">
      <div className="page-title">策略报表</div>
      <div className="page-sub" style={{ marginBottom: 16 }}>
        盈亏分析与阶段收益曲线 · 多账户合并报表 · 自选股 BS 信号胜率回放
      </div>
      <Tabs
        defaultActiveKey="pnl"
        items={[
          { key: 'pnl', label: '盈亏分析', children: <PnlAnalysis /> },
          { key: 'accounts', label: '账户对比', children: <AccountCompare /> },
          { key: 'signals', label: '信号统计', children: <SignalStats /> },
        ]}
      />
    </div>
  );
}
