/**
 * 交易工作台（P1-4）
 * - 盘前清单：隔夜数据 → 预警检查 → 持仓风险 → 今日计划 四步流程
 * - 待办提醒：自选股 + 持仓股的财报披露 / 限售解禁 / 分红除权自动生成
 * - 交易日记：当日操作自动汇总 + 盈亏归因 + 情绪标记
 * - 个股笔记：买入逻辑 / 目标价 / 卖出条件
 * 计划/日记/笔记经本地服务 data/workbench.json 持久化
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Tabs, Modal, Form, Input, InputNumber, Select, Popconfirm, Checkbox } from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { useAccount, computePositions, type PositionRow } from '../stores/account';
import { useFeeConfig } from '../stores/fees';
import { useAlerts } from '../stores/alerts';
import { useWatchlist } from '../stores/watchlist';
import { useWorkbench } from '../stores/workbench';
import { PositionSizerCard } from '../components/PositionSizer';
import { fetchQuotes, fetchKLine, type LiveQuote } from '../api/market';
import { injectLiveWeek, engineWeeklySignals, atrRatioOf } from '../core/indicators';
import { isStructuredBsPlan } from '../core/executionLedger';
import type { KLineItem } from '../core/types';
import { fetchGlobalQuotes, type OverseasItem } from '../api/dashboard';
import {
  fetchEarnings, fetchLifts, fetchDividends, todayStr,
  type CalendarItem, type CalendarKind, type DiaryMood, type StockNote, type PlanItem,
} from '../api/workbench';
import { useRealData } from '../hooks/useRealData';
import { antd } from '../antd-static';
import { QuantSnapshotReview } from '../components/QuantSnapshotReview';
import { EngineHeartbeatBanner } from '../components/EngineHeartbeatBanner';
import { ExecutionDisciplinePanel } from '../components/ExecutionDisciplinePanel';
import { PlanRiskReviewModal } from '../components/PlanRiskReviewModal';
import { isRiskReviewCurrent } from '../core/profitRealization';
import { AIAnalysisDrawer } from '../components/aiAnalysis/AIAnalysisDrawer';
import { fetchSnapshotApi } from '../api/quant';
import type { AnalysisSnapshot } from '../core/quant';

/** 数据源状态标签：实时（accent）/ 拉取失败（warn）/ 加载中 */
function SrcTag({ status }: { status: 'loading' | 'ok' | 'fail' }) {
  if (status === 'loading') return <span className="tag" style={{ marginLeft: 8 }}>加载中</span>;
  return (
    <span className={`tag ${status === 'ok' ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
      {status === 'ok' ? '实时数据' : '拉取失败'}
    </span>
  );
}

/** 区块空态占位 */
function Empty({ text = '暂无数据' }: { text?: string }) {
  return <div style={{ padding: '18px 0', textAlign: 'center', color: 'var(--text-faint)', fontSize: 13 }}>{text}</div>;
}

/** 情绪标记字典（交易日记） */
const MOODS: { value: DiaryMood; label: string; emoji: string }[] = [
  { value: 'calm', label: '平静', emoji: '😌' },
  { value: 'confident', label: '自信', emoji: '😎' },
  { value: 'hesitant', label: '犹豫', emoji: '🤔' },
  { value: 'anxious', label: '焦虑', emoji: '😰' },
  { value: 'excited', label: '兴奋', emoji: '🤩' },
  { value: 'regretful', label: '懊悔', emoji: '😞' },
];

/** 待办事件类型标签配色：财报=蓝 / 解禁=黄 / 除权=红 */
const KIND_META: Record<CalendarKind, { label: string; cls: string }> = {
  earnings: { label: '财报', cls: 'tag-accent' },
  lifts: { label: '解禁', cls: 'tag-warn' },
  dividends: { label: '除权', cls: 'tag-up' },
};

/** 日期倒计时文案：今天 / 明天 / N 天后 */
function daysLabel(date: string): string {
  const days = Math.round((new Date(date).getTime() - new Date(todayStr()).getTime()) / 86_400_000);
  if (days <= 0) return '今天';
  if (days === 1) return '明天';
  return `${days} 天后`;
}

/** 交易工作台主页面 */
export default function Workbench() {
  const [searchParams] = useSearchParams();
  const urlCode = searchParams.get('code') || undefined;

  // tab 受控：引擎计划「转日记」需从盘前清单跳到交易日记
  const [tab, setTab] = useState('checklist');
  // 日记 tab 的打开接口（event 回调打开预填弹窗，避免 effect 内 setState）；
  // 日记 tab forceRender 保证接口在任何 tab 下都已注册
  const diaryApiRef = useRef<{ openWithDraft: (text: string) => void } | null>(null);

  useEffect(() => {
    useAccount.getState().loadAll().catch(() => {
      antd.message.error('本地数据服务未启动：请先运行 cd server && npm install && npm start');
    });
    useWorkbench.getState().loadAll().catch(() => {
      antd.message.error('工作台数据加载失败：本地数据服务未启动');
    });
  }, []);

  return (
    <div className="page-wrap">
      <div className="dash-head">
        <div>
          <div className="page-title">交易工作台</div>
          <div className="page-sub">盘前清单 · 待办提醒 · 交易日记 · 个股笔记（数据经本地服务持久化）</div>
        </div>
      </div>
      {/* 引擎心跳守护与漏扫自愈横幅（异常时黄色警报，正常时静默） */}
      <EngineHeartbeatBanner />
      {/* 实盘收益兑现与执行纪律总控面板 */}
      <ExecutionDisciplinePanel />
      <div className="panel sec">
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: 'checklist',
              label: '盘前清单',
              children: (
                <PreChecklist
                  initialCode={urlCode}
                  onToDiary={(text) => { setTab('diary'); diaryApiRef.current?.openWithDraft(text); }}
                />
              ),
            },
            { key: 'todos', label: '待办提醒', children: <TodoReminders /> },
            {
              key: 'diary',
              label: '交易日记',
              forceRender: true,
              children: (
                <TradeDiary registerApi={(api) => { diaryApiRef.current = api; }} />
              ),
            },
            { key: 'notes', label: '个股笔记', children: <StockNotes /> },
            { key: 'quantReview', label: '量化复盘', children: <QuantSnapshotReview /> },
          ]}
        />
      </div>
    </div>
  );
}

// ================= 盘前清单 =================

/** 交易股票代码集合（净数量 > 0） */
function holdingCodesOf(trades: { code: string; direction: 'buy' | 'sell'; qty: number }[]): string[] {
  const qtyMap = new Map<string, number>();
  for (const t of trades) {
    const cur = (qtyMap.get(t.code) ?? 0) + (t.direction === 'buy' ? t.qty : -t.qty);
    qtyMap.set(t.code, cur);
  }
  return [...qtyMap.entries()].filter(([, q]) => q > 0).map(([c]) => c);
}

/** 可选股票映射：自选股 + 交易记录涉及股票（去重），自选为空时持仓仍可选 */
function stockNameMap(
  stocks: { code: string; name: string }[],
  trades: { code: string; name: string }[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of stocks) map.set(s.code, s.name);
  for (const t of trades) if (!map.has(t.code)) map.set(t.code, t.name);
  return map;
}

/** 持仓行情拉取（codesKey 变化时重拉，失败保留上轮数据） */
function usePositionQuotes(codesKey: string): { quotes: Record<string, LiveQuote>; loading: boolean; refresh: () => void } {
  const [quotes, setQuotes] = useState<Record<string, LiveQuote>>({});
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!codesKey) return;
    const codes = codesKey.split(',');
    const pull = () => {
      setLoading(true);
      fetchQuotes(codes)
        .then(setQuotes)
        .catch(() => {/* 拉取失败保留上轮数据 */ })
        .finally(() => setLoading(false));
    };
    pull();
  }, [codesKey]);
  return { quotes, loading, refresh: () => { if (codesKey) fetchQuotes(codesKey.split(',')).then(setQuotes).catch(() => {}); } };
}

/** 周K 每日缓存（止损线口径与详情页/服务端引擎同源：320 根周K） */
const weekKCache = new Map<string, { date: string; data: KLineItem[] | null }>();

/**
 * 持仓止损线（设计方案 4.4）：引擎持仓线 live 注入重算优先（含 1R 保本、2R 追踪上移），
 * 无引擎线降级静态初始线（入场均价 − 2.5×周ATR14）；周K 当日拉取一次，现价每次行情刷新重算
 */
function useStopLines(positions: PositionRow[], quotes: Record<string, LiveQuote>): Map<string, { stop: number; kind: 'engine' | 'static' }> {
  const codesKey = useMemo(() => positions.map((p) => p.code).join(','), [positions]);
  const [weeks, setWeeks] = useState<Record<string, KLineItem[] | null>>({});
  useEffect(() => {
    if (!codesKey) return;
    let cancelled = false;
    (async () => {
      const today = todayStr();
      const out: Record<string, KLineItem[] | null> = {};
      for (const code of codesKey.split(',')) {
        const slot = weekKCache.get(code);
        if (slot && slot.date === today) { out[code] = slot.data; continue; }
        try {
          const data = await fetchKLine(code, 'week', 320);
          out[code] = data;
          weekKCache.set(code, { date: today, data });
        } catch {
          out[code] = null;
          weekKCache.set(code, { date: today, data: null }); // 失败当日不再重试，避免刷新风暴
        }
      }
      if (!cancelled) setWeeks(out);
    })();
    return () => { cancelled = true; };
  }, [codesKey]);

  return useMemo(() => {
    const m = new Map<string, { stop: number; kind: 'engine' | 'static' }>();
    for (const p of positions) {
      const price = quotes[p.code]?.price;
      const week = weeks[p.code];
      if (!(price > 0) || !week?.length) continue;
      const weekLive = injectLiveWeek(week, price, todayStr());
      const open = engineWeeklySignals(weekLive).openTrade;
      if (open) { m.set(p.code, { stop: open.stop, kind: 'engine' }); continue; }
      const ratio = atrRatioOf(weekLive);
      if (ratio != null && p.avgCost > 0) {
        const stop = +(p.avgCost - 2.5 * ratio * price).toFixed(2);
        if (stop > 0) m.set(p.code, { stop, kind: 'static' });
      }
    }
    return m;
  }, [positions, quotes, weeks]);
}

/** 引擎信号类型徽标（P3-3：B/S 周K 信号与做T 触发的计划项来源标记） */
const SIGNAL_META: Record<string, { label: string; cls: string }> = {
  B: { label: 'B 信号', cls: 'sig-tag-B' },
  S: { label: 'S 信号', cls: 'sig-tag-S' },
  'T-buy': { label: 'T 买', cls: 'sig-tag-T' },
  'T-sell': { label: 'T 卖', cls: 'sig-tag-T' },
};

/** AI 审计排雷状态徽标样式与提示 */
const AI_STATUS_META: Record<string, { label: string; cls: string; tip: string }> = {
  green: { label: '未见明确异常', cls: 'tag-accent', tip: '本次数据源范围内未见明确重大异常（不代表绝对无风险）' },
  yellow: { label: '需人工复核', cls: 'tag-warn', tip: '存在中度关注点或舆情争议，建议人工复核' },
  red: { label: '重大排雷风险', cls: 'tag-down', tip: '发现明确重大风险（财务暴雷/立案调查/清仓减持等）' },
  unknown: { label: '状态未知', cls: 'tag-engine', tip: '大模型服务超时或数据缺失，状态待查' },
};

/** 计划 AI 排雷复核徽章与操作入口 */
function PlanReviewBadge({ plan, onClick }: { plan: PlanItem; onClick: () => void }) {
  const isCurrent = isRiskReviewCurrent(plan);
  const isExpired = Boolean(
    plan.riskReviewSnapshotId && plan.aiSnapshotId && plan.riskReviewSnapshotId !== plan.aiSnapshotId,
  );

  if (isCurrent) {
    if (plan.riskReviewDecision === 'execute') {
      return (
        <span className="tag tag-up" style={{ cursor: 'pointer', marginLeft: 4 }} onClick={onClick} title="点击查看或修改复核决策">
          已复核(照常)
        </span>
      );
    }
    if (plan.riskReviewDecision === 'watch') {
      return (
        <span className="tag tag-warn" style={{ cursor: 'pointer', marginLeft: 4 }} onClick={onClick} title="点击查看或修改复核决策">
          已复核(观察)
        </span>
      );
    }
    if (plan.riskReviewDecision === 'manual-skip') {
      return (
        <span className="tag tag-down" style={{ cursor: 'pointer', marginLeft: 4 }} onClick={onClick} title="点击查看或修改复核决策">
          已人工跳过
        </span>
      );
    }
  }

  if (isExpired) {
    return (
      <button className="ghost-btn" style={{ padding: '1px 6px', fontSize: 11, marginLeft: 4, borderColor: '#ff4d4f', color: '#ff4d4f' }} onClick={onClick}>
        复核过期
      </button>
    );
  }

  if (plan.aiReviewStatus && ['yellow', 'red', 'unknown'].includes(plan.aiReviewStatus)) {
    return (
      <button
        className="ghost-btn"
        style={{
          padding: '1px 6px',
          fontSize: 11,
          marginLeft: 4,
          borderColor: plan.aiReviewStatus === 'red' ? '#ff4d4f' : 'var(--warn)',
          color: plan.aiReviewStatus === 'red' ? '#ff4d4f' : 'var(--warn)',
        }}
        onClick={onClick}
      >
        待人工复核
      </button>
    );
  }

  return null;
}

/** 盘前清单四步流程 + 仓位计算器（onToDiary：引擎计划一键转日记素材） */
function PreChecklist({ onToDiary, initialCode }: { onToDiary: (text: string) => void; initialCode?: string }) {
  const navigate = useNavigate();
  const quotesQ = useRealData(fetchGlobalQuotes, 60_000);
  const { rules, events } = useAlerts();
  const { trades, loaded } = useAccount();
  const { stocks } = useWatchlist();
  const { fee } = useFeeConfig();
  const { plans, notes, addPlan, togglePlan, updatePlan, removePlan } = useWorkbench();

  // AI 只读快照抽屉状态（免重复计算）
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [preloadedSnapshot, setPreloadedSnapshot] = useState<AnalysisSnapshot | null>(null);
  const [aiDrawerTarget, setAiDrawerTarget] = useState<{ code?: string; name?: string }>({});
  // 人工复核弹窗状态
  const [reviewTargetPlan, setReviewTargetPlan] = useState<PlanItem | null>(null);

  const handleOpenAiSnapshot = async (snapshotId: string, code?: string, name?: string) => {
    try {
      const snap = await fetchSnapshotApi(snapshotId);
      if (snap) {
        setPreloadedSnapshot(snap);
        setAiDrawerTarget({ code: code || snap.stockCode || undefined, name: name || snap.stockCode || undefined });
        setAiDrawerOpen(true);
      } else {
        antd.message.warning('未能读取到对应 AI 排雷快照数据');
      }
    } catch {
      antd.message.error('加载 AI 排雷快照失败');
    }
  };

  const [planText, setPlanText] = useState('');
  const [planCode, setPlanCode] = useState<string | undefined>(undefined);
  // 计划关联股票选项：自选 + 交易记录涉及股票（自选为空时持仓仍可选）
  const planStockOptions = useMemo(() => {
    const m = stockNameMap(stocks, trades);
    const opts = [...m.entries()].map(([code, name]) => ({ value: code, label: `${name} (${code})` }));
    if (initialCode && !opts.some((o) => o.value === initialCode)) {
      opts.unshift({ value: initialCode, label: `${initialCode}` });
    }
    return opts;
  }, [stocks, trades, initialCode]);

  // 持仓 + 实时行情 + 待办事件（持仓风险步骤）
  const positions = useMemo(() => computePositions(trades, stocks, {}, fee), [trades, stocks, fee]);
  const posCodesKey = useMemo(() => positions.map((p) => p.code).join(','), [positions]);
  const { quotes, refresh: refreshQuotes } = usePositionQuotes(posCodesKey);
  const livePositions = useMemo(
    () => computePositions(trades, stocks, quotes, fee),
    [trades, stocks, quotes, fee],
  );
  const stopLines = useStopLines(livePositions, quotes);
  const totalMarket = livePositions.reduce((a, p) => a + p.market, 0);
  const [calItems, setCalItems] = useState<CalendarItem[]>([]);
  useEffect(() => {
    const codes = [...new Set([...stocks.map((s) => s.code), ...holdingCodesOf(trades)])];
    if (codes.length === 0) return;
    Promise.allSettled([fetchEarnings(codes), fetchLifts(codes), fetchDividends(codes)])
      .then((rs) => {
        const items = rs.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
        setCalItems(items);
      });
  }, [stocks, trades]);

  const today = todayStr();
  const todayPlans = plans.filter((p) => p.date === today);
  const doneCount = todayPlans.filter((p) => p.done).length;

  const overseas = quotesQ.data?.overseas ?? [];
  const upCount = overseas.filter((i) => i.changePct > 0).length;
  const downCount = overseas.filter((i) => i.changePct < 0).length;
  const envText = quotesQ.status !== 'ok' ? '—'
    : upCount > downCount + 1 ? `偏多（外盘 ${upCount} 涨 ${downCount} 跌）`
    : downCount > upCount + 1 ? `偏空（外盘 ${upCount} 涨 ${downCount} 跌）`
    : `中性（外盘 ${upCount} 涨 ${downCount} 跌）`;

  // 预警统计
  const enabledRules = rules.filter((r) => r.enabled).length;
  const todayEvents = events.filter((e) => e.time.startsWith(today));
  const unread = events.filter((e) => !e.read).length;

  const onAddPlan = async () => {
    const text = planText.trim();
    if (!text) return;
    const nameMap = stockNameMap(stocks, trades);
    try {
      await addPlan(text, planCode, planCode ? nameMap.get(planCode) : undefined);
      setPlanText('');
      setPlanCode(undefined);
    } catch {
      antd.message.error('保存失败：本地数据服务未启动');
    }
  };

  return (
    <div className="wb-steps">
      {/* 01 隔夜数据 */}
      <section className="panel sec wb-step">
        <div className="wb-step-head">
          <span className="wb-step-num">01</span>
          <div style={{ flex: 1 }}>
            <div className="wb-step-title">隔夜数据</div>
            <div className="wb-step-desc">外盘与汇率商品环境</div>
          </div>
          <SrcTag status={quotesQ.status} />
        </div>
        {quotesQ.status === 'ok' ? (
          <>
            <div className="wb-env">
              隔夜环境：<b className={upCount > downCount ? 'up' : downCount > upCount ? 'down' : ''}>{envText}</b>
            </div>
            <div className="wb-quote-grid">
              {overseas.map((i: OverseasItem) => (
                <div className="wb-quote-item" key={i.name}>
                  <span className="wb-quote-name">{i.name}</span>
                  <span className={`num ${i.changePct >= 0 ? 'up' : 'down'}`}>
                    {i.changePct >= 0 ? '+' : ''}{i.changePct.toFixed(2)}%
                  </span>
                </div>
              ))}
            </div>
            <div className="wb-quote-grid" style={{ marginTop: 6 }}>
              {(quotesQ.data?.fxCommodity ?? []).map((i) => (
                <div className="wb-quote-item" key={i.name}>
                  <span className="wb-quote-name">{i.name}</span>
                  <span className="num">{i.value}</span>
                </div>
              ))}
            </div>
          </>
        ) : <Empty text={quotesQ.status === 'loading' ? '加载中…' : '行情拉取失败，等待下轮重试'} />}
      </section>

      {/* 02 预警检查 */}
      <section className="panel sec wb-step">
        <div className="wb-step-head">
          <span className="wb-step-num">02</span>
          <div style={{ flex: 1 }}>
            <div className="wb-step-title">预警检查</div>
            <div className="wb-step-desc">规则运行与今日触发</div>
          </div>
          <span className="tag tag-accent">本地</span>
        </div>
        <div className="wb-alert-stats">
          <div><span className="num wb-big">{enabledRules}</span><span className="wb-mini">启用规则</span></div>
          <div><span className="num wb-big">{todayEvents.length}</span><span className="wb-mini">今日触发</span></div>
          <div><span className={`num wb-big ${unread > 0 ? 'up' : ''}`}>{unread}</span><span className="wb-mini">未读</span></div>
        </div>
        {todayEvents.length > 0 ? (
          <ul className="wb-event-list">
            {todayEvents.slice(0, 5).map((e) => (
              <li key={e.id}>
                <span className="num">{e.time.slice(11, 16)}</span>
                <span className={`tag ${e.level === 'critical' ? 'tag-down' : e.level === 'warn' ? 'tag-warn' : 'tag-accent'}`}>
                  {e.name}
                </span>
                <span className="wb-event-msg">{e.message}</span>
              </li>
            ))}
          </ul>
        ) : <Empty text="今日暂无预警触发" />}
        <button className="ghost-btn" style={{ marginTop: 8 }} onClick={() => navigate('/alerts')}>查看预警中心 →</button>
      </section>

      {/* 03 持仓风险 */}
      <section className="panel sec wb-step">
        <div className="wb-step-head">
          <span className="wb-step-num">03</span>
          <div style={{ flex: 1 }}>
            <div className="wb-step-title">持仓风险</div>
            <div className="wb-step-desc">占比 / 浮盈 / 事件窗口扫描</div>
          </div>
          <button className="ghost-btn" onClick={refreshQuotes}><ReloadOutlined /> 刷新行情</button>
        </div>
        {livePositions.length === 0 ? (
          <Empty text={loaded ? '暂无持仓（在账户页录入交易后自动汇总）' : '正在连接本地数据服务…'} />
        ) : (
          <>
            <table className="mini-table">
              <thead><tr><th>股票</th><th className="num">现价</th><th className="num">涨跌幅</th><th className="num">浮盈</th><th className="num">占比</th><th className="num">距止损</th><th>风险提示</th></tr></thead>
              <tbody>
                {livePositions.map((p) => {
                  const s = stopLines.get(p.code);
                  const dist = s && p.price > 0 ? +(((p.price - s.stop) / p.price) * 100).toFixed(1) : null;
                  return (
                    <tr key={p.code}>
                      <td>{p.name}</td>
                      <td className="num">
                        {p.price.toFixed(2)}
                        {!p.real && <span className="tag tag-warn" style={{ marginLeft: 4, fontSize: 10 }}>模拟</span>}
                      </td>
                      <td className={`num ${p.changePct == null ? '' : p.changePct >= 0 ? 'up' : 'down'}`}>
                        {p.changePct != null ? `${p.changePct >= 0 ? '+' : ''}${p.changePct.toFixed(2)}%` : '—'}
                      </td>
                      <td className={`num ${p.pnl >= 0 ? 'up' : 'down'}`}>{p.pnl >= 0 ? '+' : ''}{p.pnl.toFixed(0)}</td>
                      <td className="num">{((p.market / totalMarket) * 100).toFixed(1)}%</td>
                      <td className="num" title={s == null ? '周K 未加载'
                        : s.kind === 'engine' ? `引擎止损线 ${s.stop.toFixed(2)}（2.5ATR 追踪止损，含保本/追踪上移）`
                        : `静态初始线 ${s.stop.toFixed(2)}（入场均价 − 2.5×周ATR14，未含保本/追踪上移）`}>
                        {dist == null ? '—'
                          : dist <= 0 ? <span className="up" style={{ fontWeight: 700 }}>已破线</span>
                          : <span className={dist <= 2 ? 'up' : ''}>{dist}%{s?.kind === 'static' ? '*' : ''}</span>}
                      </td>
                      <td>{riskTags(p, totalMarket, calItems, notes)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p style={{ fontSize: 12, color: 'var(--text-faint)', margin: '8px 0 0' }}>
              市值合计 {totalMarket.toLocaleString()} 元 · 集中度阈值 40% · 事件窗口扫描未来财报/解禁/除权（自选+持仓口径）
              · 距止损 = 现价距止损线 %（* 为静态初始线，≤2% 标红）
            </p>
          </>
        )}
      </section>

      {/* 04 今日计划 */}
      <section className="panel sec wb-step">
        <div className="wb-step-head">
          <span className="wb-step-num">04</span>
          <div style={{ flex: 1 }}>
            <div className="wb-step-title">今日计划</div>
            <div className="wb-step-desc">{today} · 完成 {doneCount}/{todayPlans.length}</div>
          </div>
          <span className="tag tag-accent">已持久化</span>
        </div>
        <div className="wb-plan-input">
          <Input
            placeholder="计划内容，如：茅台回踩触发线挂 T 买单"
            value={planText}
            onChange={(e) => setPlanText(e.target.value)}
            onPressEnter={onAddPlan}
          />
          <Select
            allowClear placeholder="关联股票（可选）"
            style={{ minWidth: 150 }}
            showSearch optionFilterProp="label"
            value={planCode}
            onChange={setPlanCode}
            options={planStockOptions}
          />
          <button className="ghost-btn" onClick={onAddPlan}><PlusOutlined /> 添加</button>
        </div>
        {todayPlans.length === 0 ? (
          <Empty text="今日暂无计划，添加第一条盘前计划" />
        ) : (
          <ul className="wb-plan-list">
            {todayPlans.map((p) => {
              const sig = p.source === 'engine' && p.signalType ? SIGNAL_META[p.signalType] : null;
              const isStructured = isStructuredBsPlan(p);
              return (
                <li key={p.id} className={p.done ? 'done' : ''}>
                  <Checkbox
                    checked={p.done}
                    disabled={isStructured}
                    title={isStructured ? '结构化引擎计划已锁定：由成交、未成交落定或人工跳过自动闭环' : undefined}
                    onChange={isStructured ? undefined : () => togglePlan(p.id).catch(() => antd.message.error('保存失败：本地数据服务未启动'))}
                  />
                  {p.source === 'engine' && <span className="tag tag-engine">引擎</span>}
                  {sig && <span className={`tag ${sig.cls}`}>{sig.label}</span>}
                  <span className="wb-plan-text">{p.text}</span>
                  {p.codeName && <span className="tag tag-sector">{p.codeName}</span>}
                  {p.aiReviewStatus && (
                    <span
                      className={`tag ${AI_STATUS_META[p.aiReviewStatus]?.cls || 'tag-engine'}`}
                      style={{ cursor: p.aiSnapshotId ? 'pointer' : 'default', marginLeft: 4 }}
                      title={p.aiSnapshotId ? `点击查看只读不可变排雷快照 · ${AI_STATUS_META[p.aiReviewStatus]?.tip || ''}` : undefined}
                      onClick={() => p.aiSnapshotId && handleOpenAiSnapshot(p.aiSnapshotId, p.code, p.codeName)}
                    >
                      AI: {AI_STATUS_META[p.aiReviewStatus]?.label || p.aiReviewStatus}
                    </span>
                  )}
                  {/* 人工复核状态与操作入口 */}
                  {p.source === 'engine' && (
                    <PlanReviewBadge plan={p} onClick={() => setReviewTargetPlan(p)} />
                  )}
                  {p.source === 'engine' && (
                    <button
                      className="ghost-btn"
                      style={{ padding: '2px 10px', fontSize: 12 }}
                      onClick={() => onToDiary(p.text)}
                      title="以此为素材打开写日记"
                    >
                      转日记
                    </button>
                  )}
                  <Popconfirm title="删除该计划项？" onConfirm={() => removePlan(p.id).catch(() => antd.message.error('删除失败：本地数据服务未启动'))}>
                    <button className="link-danger">×</button>
                  </Popconfirm>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 05 仓位计算器（P3-2）：ATR 风险预算 + 分级口径对照 */}
      <section className="panel sec wb-step" style={{ gridColumn: '1 / -1' }}>
        <div className="wb-step-head">
          <span className="wb-step-num">05</span>
          <div style={{ flex: 1 }}>
            <div className="wb-step-title">仓位计算器</div>
            <div className="wb-step-desc">ATR 风险预算换算建议股数 · 分级口径对照</div>
          </div>
          <span className="tag tag-accent">P3-2</span>
        </div>
        <PositionSizerCard options={planStockOptions} initialCode={initialCode} />
      </section>

      {/* AI 不可变快照只读抽屉（免重复计算） */}
      <AIAnalysisDrawer
        open={aiDrawerOpen}
        onClose={() => setAiDrawerOpen(false)}
        request={
          preloadedSnapshot
            ? {
                trigger: 'stock',
                sourcePage: 'workbench',
                targetType: 'stock',
                targetId: preloadedSnapshot.stockCode || 'unknown',
                analysisMode: 'historical_review',
                focus: { tradeDate: preloadedSnapshot.tradeDate },
              }
            : null
        }
        targetName={aiDrawerTarget.name}
        preloadedSnapshot={preloadedSnapshot}
      />

      {/* 计划 AI 排雷人工复核弹窗 */}
      <PlanRiskReviewModal
        open={Boolean(reviewTargetPlan)}
        onClose={() => setReviewTargetPlan(null)}
        plan={reviewTargetPlan}
        onSave={updatePlan}
      />
    </div>
  );
}

/** 持仓风险标签集合：集中度 / 急跌 / 深亏 / 未来事件窗口 / 达到目标价 */
function riskTags(p: PositionRow, totalMarket: number, calItems: CalendarItem[], notes: { code: string; targetPrice?: number }[]): ReactNode[] {
  const tags: ReactNode[] = [];
  if (totalMarket > 0 && p.market / totalMarket >= 0.4 && p.market > 0) {
    tags.push(<span className="tag tag-warn" key="focus">集中度高</span>);
  }
  if (p.avgCost > 0) {
    const pct = ((p.price - p.avgCost) / p.avgCost) * 100;
    if (pct <= -10) tags.push(<span className="tag tag-down" key="loss">深亏 {pct.toFixed(1)}%</span>);
  }
  if (p.changePct != null && p.changePct <= -3) {
    tags.push(<span className="tag tag-down" key="drop">当日急跌</span>);
  }
  for (const c of calItems.filter((x) => x.code === p.code).slice(0, 3)) {
    tags.push(
      <span className={`tag ${KIND_META[c.kind].cls}`} key={`${c.kind}-${c.date}`}>
        {KIND_META[c.kind].label} {daysLabel(c.date)}
      </span>,
    );
  }
  const note = notes.find((n) => n.code === p.code && n.targetPrice != null);
  if (note?.targetPrice && p.price > 0 && p.price >= note.targetPrice) {
    tags.push(<span className="tag tag-up" key="target">已达目标价</span>);
  }
  return tags.length > 0 ? tags : [<span key="none" style={{ color: 'var(--text-faint)' }}>—</span>];
}

// ================= 待办提醒 =================

/** 待办提醒：自选 + 持仓股三类日历事件 */
function TodoReminders() {
  const { stocks } = useWatchlist();
  const { trades } = useAccount();
  const [items, setItems] = useState<CalendarItem[] | null>(null);
  const [status, setStatus] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [filter, setFilter] = useState<'all' | CalendarKind>('all');
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  const codes = useMemo(() => {
    const set = new Set<string>(stocks.map((s) => s.code));
    for (const c of holdingCodesOf(trades)) set.add(c);
    return [...set];
  }, [stocks, trades]);
  const codesKey = codes.join(',');

  useEffect(() => {
    let alive = true;
    const pull = () => {
      const list = codesKey ? codesKey.split(',') : [];
      setStatus('loading');
      Promise.allSettled([fetchEarnings(list), fetchLifts(list), fetchDividends(list)])
        .then((rs) => {
          if (!alive) return;
          const ok = rs.some((r) => r.status === 'fulfilled');
          if (!ok) { setStatus('fail'); return; }
          const all = rs.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
          all.sort((a, b) => (a.date < b.date ? -1 : 1));
          setItems(all);
          setStatus('ok');
          setUpdatedAt(new Date());
        });
    };
    pull();
    const timer = setInterval(pull, 300_000);
    return () => { alive = false; clearInterval(timer); };
  }, [codesKey]);

  const shown = (items ?? []).filter((x) => filter === 'all' || x.kind === filter);
  const counts = {
    all: items?.length ?? 0,
    earnings: items?.filter((x) => x.kind === 'earnings').length ?? 0,
    lifts: items?.filter((x) => x.kind === 'lifts').length ?? 0,
    dividends: items?.filter((x) => x.kind === 'dividends').length ?? 0,
  };

  return (
    <div>
      <div className="wb-todo-head">
        <span style={{ fontSize: 13, color: 'var(--text-dim)' }}>
          自选股 {stocks.length} + 持仓股事件自动生成 · 每 5 分钟刷新
          {updatedAt ? ` · 更新于 ${updatedAt.toLocaleTimeString('zh-CN', { hour12: false })}` : ''}
        </span>
        <SrcTag status={status} />
      </div>
      <div className="wb-filter">
        {(['all', 'earnings', 'lifts', 'dividends'] as const).map((k) => (
          <button
            key={k}
            className={`wb-filter-btn ${filter === k ? 'on' : ''}`}
            onClick={() => setFilter(k)}
          >
            {k === 'all' ? `全部 ${counts.all}` : `${KIND_META[k].label} ${counts[k]}`}
          </button>
        ))}
      </div>
      {status !== 'ok' ? (
        <Empty text={status === 'loading' ? '加载中…' : '日历数据拉取失败（东财数据中心直连与本地代理均不可达）'} />
      ) : shown.length === 0 ? (
        <Empty text="未来暂无自选/持仓股财报、解禁、除权事件" />
      ) : (
        <table className="mini-table">
          <thead><tr><th style={{ width: 150 }}>日期</th><th style={{ width: 70 }}>类型</th><th style={{ width: 140 }}>股票</th><th>事件</th></tr></thead>
          <tbody>
            {shown.map((c) => (
              <tr key={`${c.kind}-${c.code}-${c.date}`}>
                <td className="num">{c.date}<span className="wb-days">{daysLabel(c.date)}</span></td>
                <td><span className={`tag ${KIND_META[c.kind].cls}`}>{KIND_META[c.kind].label}</span></td>
                <td><a href={`/stock/${c.code}`}>{c.name}</a></td>
                <td>{c.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ================= 交易日记 =================

/** 某日交易汇总文案（自动从交易记录生成） */
function tradesSummary(trades: { code: string; name: string; direction: 'buy' | 'sell'; price: number; qty: number; time: string }[], date: string): string {
  const list = trades.filter((t) => t.time.startsWith(date));
  if (list.length === 0) return '无交易';
  return list.map((t) => `${t.direction === 'buy' ? '买' : '卖'} ${t.name} ${t.qty} 股 @ ${t.price.toFixed(2)}`).join('；');
}

/** 交易日记：当日操作自动汇总 + 盈亏归因 + 情绪标记（registerApi：暴露 openWithDraft 供引擎计划「转日记」调用） */
function TradeDiary({ registerApi }: { registerApi: (api: { openWithDraft: (text: string) => void }) => void }) {
  const { diaries, saveDiary, removeDiary } = useWorkbench();
  const { trades } = useAccount();
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm();
  const watchDate = Form.useWatch('date', form);

  const openNew = () => {
    form.setFieldsValue({ date: todayStr(), mood: 'calm', pnlAttribution: '', review: '' });
    setOpen(true);
  };

  // 引擎计划「转日记」入口：以计划文本预填复盘笔记后打开弹窗（父组件事件触发，无 effect setState）
  const openWithDraft = (text: string) => {
    form.setFieldsValue({ date: todayStr(), mood: 'calm', pnlAttribution: '', review: text });
    setOpen(true);
  };
  useEffect(() => {
    registerApi({ openWithDraft });
  });

  const openEdit = (id: string) => {
    const d = diaries.find((x) => x.id === id);
    if (!d) return;
    form.setFieldsValue({ date: d.date, mood: d.mood, pnlAttribution: d.pnlAttribution, review: d.review });
    setOpen(true);
  };

  const onSave = async () => {
    const v = await form.validateFields();
    try {
      await saveDiary(v.date.trim(), v.mood, v.pnlAttribution?.trim() ?? '', v.review?.trim() ?? '');
      antd.message.success(`日记已保存（${v.date.trim()}，同日重复保存将覆盖）`);
      setOpen(false);
    } catch {
      antd.message.error('保存失败：本地数据服务未启动');
    }
  };

  return (
    <div>
      <div className="wb-todo-head">
        <span style={{ fontSize: 13, color: 'var(--text-dim)' }}>
          共 {diaries.length} 篇 · 当日操作自动汇总自交易记录，归因与情绪手动记录
        </span>
        <button className="ghost-btn" onClick={openNew}><PlusOutlined /> 写日记</button>
      </div>
      {diaries.length === 0 ? (
        <Empty text="暂无日记，收盘后写第一篇复盘" />
      ) : (
        <div className="wb-diary-list">
          {diaries.map((d) => {
            const mood = MOODS.find((m) => m.value === d.mood);
            return (
              <div className="wb-diary-card" key={d.id}>
                <div className="wb-diary-head">
                  <span className="num wb-diary-date">{d.date}</span>
                  <span className={`tag ${d.source === 'auto' ? 'tag-engine' : 'tag-accent'}`}>
                    {d.source === 'auto' ? '引擎自动日报' : `${mood?.emoji ?? ''} ${mood?.label ?? d.mood}`}
                  </span>
                  <span style={{ flex: 1 }} />
                  {d.source !== 'auto' && (
                    <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12 }} onClick={() => openEdit(d.id)}>编辑</button>
                  )}
                  <Popconfirm title="删除该日记？" onConfirm={() => removeDiary(d.id).catch(() => antd.message.error('删除失败：本地数据服务未启动'))}>
                    <button className="link-danger">删除</button>
                  </Popconfirm>
                </div>
                <div className="wb-diary-row"><span className="wb-diary-label">当日操作</span><span>{tradesSummary(trades, d.date)}</span></div>
                {d.pnlAttribution && <div className="wb-diary-row"><span className="wb-diary-label">盈亏归因</span><span>{d.pnlAttribution}</span></div>}
                {d.review && <div className="wb-diary-row"><span className="wb-diary-label">复盘笔记</span><span style={{ whiteSpace: 'pre-wrap' }}>{d.review}</span></div>}
              </div>
            );
          })}
        </div>
      )}

      <Modal title="写交易日记" open={open} onOk={onSave} onCancel={() => setOpen(false)} okText="保存" cancelText="取消">
        <Form form={form} layout="vertical">
          <Form.Item
            name="date" label="日期"
            rules={[{ required: true, message: '请输入日期' }, { pattern: /^\d{4}-\d{2}-\d{2}$/, message: '格式 YYYY-MM-DD' }]}
            extra="同一天重复保存会覆盖旧日记"
          >
            <Input placeholder="YYYY-MM-DD" />
          </Form.Item>
          <Form.Item name="mood" label="情绪标记" rules={[{ required: true }]}>
            <Select options={MOODS.map((m) => ({ value: m.value, label: `${m.emoji} ${m.label}` }))} />
          </Form.Item>
          <Form.Item label={<span>当日操作（自动汇总，不可编辑）</span>}>
            <div className="panel" style={{ padding: '8px 12px', fontSize: 13, color: 'var(--text-dim)' }}>
              {tradesSummary(trades, watchDate ?? '')}
            </div>
          </Form.Item>
          <Form.Item name="pnlAttribution" label="盈亏归因">
            <Input.TextArea rows={2} placeholder="今日盈亏主要来自哪里？执行是否符合计划？" />
          </Form.Item>
          <Form.Item name="review" label="复盘笔记">
            <Input.TextArea rows={3} placeholder="做对了什么 / 做错了什么 / 明日注意什么" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}

// ================= 个股笔记 =================

/** 个股笔记：买入逻辑 / 目标价 / 卖出条件 */
function StockNotes() {
  const { notes, saveNote, removeNote } = useWorkbench();
  const { stocks } = useWatchlist();
  const { trades } = useAccount();
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm();
  const [editingCode, setEditingCode] = useState<string | null>(null);
  // 选项：自选 + 交易记录涉及股票 + 已有笔记（去重；自选为空时持仓仍可选）
  const nameMap = useMemo(() => stockNameMap(stocks, trades), [stocks, trades]);
  const options = useMemo(() => {
    const m = new Map(nameMap);
    for (const n of notes) if (!m.has(n.code)) m.set(n.code, n.name);
    return [...m.entries()].map(([code, name]) => ({ value: code, label: `${name} (${code})` }));
  }, [nameMap, notes]);

  const codesKey = notes.map((n) => n.code).join(',');
  const [live, setLive] = useState<Record<string, LiveQuote>>({});
  useEffect(() => {
    if (!codesKey) return;
    fetchQuotes(codesKey.split(',')).then(setLive).catch(() => {/* 失败不显示现价 */ });
  }, [codesKey]);

  const openNew = () => {
    setEditingCode(null);
    form.resetFields();
    setOpen(true);
  };

  const openEdit = (code: string) => {
    const n = notes.find((x) => x.code === code);
    if (!n) return;
    setEditingCode(code);
    form.setFieldsValue({ code: n.code, buyLogic: n.buyLogic, targetPrice: n.targetPrice, sellCondition: n.sellCondition });
    setOpen(true);
  };

  const onSave = async () => {
    const v = await form.validateFields();
    const note: StockNote = {
      code: v.code,
      name: nameMap.get(v.code) ?? v.code,
      buyLogic: v.buyLogic?.trim() ?? '',
      targetPrice: v.targetPrice,
      sellCondition: v.sellCondition?.trim() ?? '',
      updatedAt: new Date().toISOString(),
    };
    try {
      await saveNote(note);
      antd.message.success(`「${note.name}」笔记已保存`);
      setOpen(false);
    } catch {
      antd.message.error('保存失败：本地数据服务未启动');
    }
  };

  return (
    <div>
      <div className="wb-todo-head">
        <span style={{ fontSize: 13, color: 'var(--text-dim)' }}>
          共 {notes.length} 条 · 买入逻辑 / 目标价 / 卖出条件，详情页同步展示
        </span>
        <button className="ghost-btn" onClick={openNew}><PlusOutlined /> 新增笔记</button>
      </div>
      {notes.length === 0 ? (
        <Empty text="暂无个股笔记，为关注股票记录买入逻辑与卖出条件" />
      ) : (
        <table className="pos-table">
          <thead><tr><th>股票</th><th>买入逻辑</th><th className="num">目标价</th><th className="num">现价</th><th className="num">距目标</th><th>卖出条件</th><th className="num">更新</th><th></th></tr></thead>
          <tbody>
            {notes.map((n) => {
              const q = live[n.code];
              const gap = q && n.targetPrice ? ((n.targetPrice - q.price) / q.price) * 100 : null;
              return (
                <tr key={n.code}>
                  <td><a href={`/stock/${n.code}`}>{n.name}</a></td>
                  <td style={{ maxWidth: 220 }} title={n.buyLogic}>
                    <span className="wb-clip">{n.buyLogic || '—'}</span>
                  </td>
                  <td className="num">{n.targetPrice ?? '—'}</td>
                  <td className="num">{q ? q.price.toFixed(2) : '—'}</td>
                  <td className={`num ${gap == null ? '' : gap >= 0 ? 'up' : 'down'}`}>
                    {gap != null ? `${gap >= 0 ? '+' : ''}${gap.toFixed(1)}%` : '—'}
                  </td>
                  <td style={{ maxWidth: 220 }} title={n.sellCondition}>
                    <span className="wb-clip">{n.sellCondition || '—'}</span>
                  </td>
                  <td className="num" style={{ fontSize: 12 }}>{n.updatedAt.slice(5, 10)}</td>
                  <td>
                    <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12, marginRight: 6 }} onClick={() => openEdit(n.code)}>编辑</button>
                    <Popconfirm title="删除该笔记？" onConfirm={() => removeNote(n.code).catch(() => antd.message.error('删除失败：本地数据服务未启动'))}>
                      <button className="link-danger">删</button>
                    </Popconfirm>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <Modal title={editingCode ? '编辑个股笔记' : '新增个股笔记'} open={open} onOk={onSave} onCancel={() => setOpen(false)} okText="保存" cancelText="取消">
        <Form form={form} layout="vertical">
          <Form.Item name="code" label="股票" rules={[{ required: true, message: '请选择股票' }]}>
            <Select
              showSearch optionFilterProp="label" disabled={!!editingCode}
              options={options}
              placeholder={options.length ? '自选 / 持仓 / 已有笔记股票' : '暂无可选股票：请先在个股中心添加自选或在账户页录入交易'}
            />
          </Form.Item>
          <Form.Item name="buyLogic" label="买入逻辑">
            <Input.TextArea rows={3} placeholder="为什么买它：基本面 / 技术形态 / 事件驱动…" />
          </Form.Item>
          <Form.Item name="targetPrice" label="目标价（元）">
            <InputNumber style={{ width: '100%' }} min={0.01} step={0.01} placeholder="达到后重新评估或止盈" />
          </Form.Item>
          <Form.Item name="sellCondition" label="卖出条件">
            <Input.TextArea rows={3} placeholder="什么情况下卖出：破位 / 逻辑证伪 / 达到目标…" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
