/**
 * 执行偏差台账面板（P2 执行题 · Account 页第三个 Tab）
 * - 逐笔台账：信号类型/日期、计划价、基准价（来源必标注）、成交价/量、滑点 bp、完成度、延迟、状态、原因
 * - 月度聚合：分方向滑点均值/中位/P90、未成交率、延迟均值、滑点成本与 Top1
 * - suspect 超时行内联「确认未成交」落定（missReason=limit → blocked，其余 → missed），可撤销；
 *   引擎不自动改写，防误伤慢执行
 * - 红线：观察层展示，不构成任何买卖规则依据；基准价只读已锁定值，不用实时行情回算历史
 * - 交易日序列取沪深300 日K 日期（suspect 判定用；拉取失败时不判定，不影响其余展示）
 */
import { useEffect, useMemo, useState } from 'react';
import { Select, Button } from 'antd';
import type { PlanItem } from '../api/workbench';
import type { TradeRecord } from '../stores/account';
import { useWorkbench } from '../stores/workbench';
import { fetchKLine } from '../api/market';
import {
  computeExecLedger, execWindowBars, summarizeExecMonthly,
  buildStructuredPlanClosurePatch,
  type ExecMissReason, type ExecRow,
} from '../core/executionLedger';
import { recordTelemetryMetric } from '../core/telemetry';
import { antd } from '../antd-static';
import DataStateView from './DataStateView';
import { isExecutablePlan } from './TradePlanSelect';
import { QuickTradeModal } from './QuickTradeModal';

/** 状态中文与徽标样式（tag-up 红 / tag-down 绿 / tag-warn 黄 系既有全局样式） */
const STATUS_META: Record<string, { label: string; cls: string }> = {
  pending: { label: '待执行', cls: 'tag-warn' },
  filled: { label: '已成交', cls: 'tag-up' },
  partial: { label: '部分成交', cls: 'tag-warn' },
  missed: { label: '未成交', cls: 'tag-down' },
  blocked: { label: '涨跌停', cls: 'tag-down' },
};
const SCOPE_LABEL: Record<string, string> = { weekly: '周K', 'daily-protocol': '协议日K', stop: '止损' };
const BASE_LABEL: Record<string, string> = { plan: '挂单价', open: '开盘价', close: '信号收盘' };
/** 未成交原因（键域即 ExecMissReason，Select 取值直接入 execStatus 落定） */
const REASON_LABEL: Record<ExecMissReason, string> = {
  limit: '涨跌停', price: '价格放弃', liquidity: '流动性', gaveup: '主动放弃',
};
const REASON_OPTIONS = (Object.keys(REASON_LABEL) as ExecMissReason[]).map((value) => ({ value, label: REASON_LABEL[value] }));

const slipText = (v: number | null) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}`);

interface Props {
  plans: PlanItem[];
  trades: TradeRecord[];
  loading: boolean;
  failed?: boolean;    // 账户/工作台数据源加载失败（优先于 loading，显示重试）
  onRetry: () => void;
}

export default function ExecLedgerPanel({ plans, trades, loading, failed = false, onRetry }: Props) {
  const { updatePlan } = useWorkbench();
  const [tradingDays, setTradingDays] = useState<string[] | null>(null);
  const [settling, setSettling] = useState<string | null>(null);   // 落定中的 planId
  const [reasonDraft, setReasonDraft] = useState<Record<string, ExecMissReason>>({});
  const [quickTradeRow, setQuickTradeRow] = useState<ExecRow | null>(null);

  /** 最早待执行计划 execDate：动态决定交易日窗拉取根数（固定 40 根会截断久远计划，suspect 永不触发） */
  const earliestExec = useMemo(
    () => plans.filter((p) => isExecutablePlan(p) && p.execDate).map((p) => p.execDate as string).sort()[0],
    [plans],
  );
  useEffect(() => {
    let cancelled = false;
    fetchKLine('sh000300', 'day', execWindowBars(earliestExec))
      .then((k) => { if (!cancelled) setTradingDays(k.map((x) => x.date)); })
      .catch(() => { if (!cancelled) setTradingDays([]); });   // 拉取失败不判定 suspect，不影响其余展示
    return () => { cancelled = true; };
  }, [earliestExec]);

  const rows = useMemo(
    () => (tradingDays == null ? [] : computeExecLedger(plans, trades, { tradingDays: tradingDays ?? undefined })),
    [plans, trades, tradingDays],
  );
  const monthlies = useMemo(() => summarizeExecMonthly(rows), [rows]);
  const nameOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of plans) if (p.code) m.set(p.code, p.codeName ?? '');
    for (const t of trades) m.set(t.code, t.name);
    return (code: string) => m.get(code) ?? '';
  }, [plans, trades]);

  /** suspect/已落定行的确认与撤销（引擎不自动改写，missReason=limit → blocked 别名，落定统一写 done=true） */
  const settle = async (planId: string, reason: ExecMissReason | null) => {
    const hasTrades = trades.some((t) => t.planId === planId);
    if (!reason && hasTrades) {
      antd.message.warning('该计划已有真实成交记录，禁止撤销为未闭环');
      return;
    }
    setSettling(planId);
    try {
      const action = reason ? (reason === 'limit' ? 'blocked' : 'missed') : 'reopen';
      const patch = buildStructuredPlanClosurePatch(action, { reason, hasTrades });
      if (Object.keys(patch).length > 0) {
        await updatePlan(planId, patch);
      }
    } catch {
      recordTelemetryMetric('closureActionFails');
      antd.message.error('执行状态更新失败：本地数据服务未启动或网络异常');
    } finally {
      setSettling(null);
    }
  };

  if (failed) return <DataStateView state="fail" onRetry={onRetry} failTitle="本地数据服务连接失败" />;
  if (loading) return <DataStateView state="loading" onRetry={onRetry} />;
  if (tradingDays == null) return <DataStateView state="loading" onRetry={onRetry} />;
  if (rows.length === 0) {
    return (
      <DataStateView
        state="empty"
        onRetry={onRetry}
        emptyText="暂无入账计划——引擎 B/S 计划 2026-09 起写入结构化字段，台账前向积累（不回溯历史）"
      />
    );
  }

  const sorted = [...rows].sort((a, b) => (a.month === b.month
    ? (b.execDate ?? b.sigDate ?? '') .localeCompare(a.execDate ?? a.sigDate ?? '')
    : b.month.localeCompare(a.month)));

  return (
    <div>
      {/* 月度聚合卡 */}
      {monthlies.length > 0 && (
        <table className="pos-table" style={{ marginBottom: 14 }}>
          <thead>
            <tr>
              <th>月份</th><th>笔数（待/成/部/未）</th><th className="num">买入滑点 均值/中位</th>
              <th className="num">卖出滑点 均值/中位</th><th className="num">未成交率</th>
              <th className="num">延迟均值</th><th className="num">滑点成本</th>
            </tr>
          </thead>
          <tbody>
            {[...monthlies].reverse().map((m) => (
              <tr key={m.month}>
                <td className="num">{m.month}</td>
                <td>{m.total}（{m.byStatus.pending}/{m.byStatus.filled}/{m.byStatus.partial}/{m.byStatus.missed + m.byStatus.blocked}）</td>
                <td className="num">
                  {m.buy.n > 0 ? `${slipText(m.buy.slipMean)} / ${slipText(m.buy.slipMedian)} bp（n=${m.buy.n}）` : '—'}
                  {m.buy.slipMean != null && m.buy.slipMean >= 150 && (
                    <span className="tag tag-warn" style={{ marginLeft: 4, fontSize: 10 }} title="月度平均买入滑点≥150bp">高滑点</span>
                  )}
                </td>
                <td className="num">{m.sell.n > 0 ? `${slipText(m.sell.slipMean)} / ${slipText(m.sell.slipMedian)} bp（n=${m.sell.n}）` : '—'}</td>
                <td className="num">{m.missRate != null ? `${m.missRate}%` : '—'}</td>
                <td className="num">{m.delayMean != null ? `${m.delayMean} 天` : '—'}</td>
                <td className={`num ${(m.merged.costYuan ?? 0) >= 0 ? 'up' : 'down'}`}>
                  {m.merged.costYuan != null ? `${m.merged.costYuan.toFixed(2)} 元` : '—'}
                  {m.topSlip && `（Top1 ${m.topSlip.code} ${slipText(m.topSlip.slipBp)}bp）`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {/* 逐笔台账 */}
      <table className="pos-table">
        <thead>
          <tr>
            <th>信号</th><th>股票</th><th className="num">计划价</th><th className="num">基准价</th>
            <th className="num">成交价/量</th><th className="num">滑点(bp)</th><th className="num">完成度</th>
            <th className="num">延迟</th><th>状态</th><th>原因</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => (
            <ExecRowView
              key={r.planId} r={r} name={nameOf(r.code)}
              settling={settling === r.planId}
              reasonDraft={reasonDraft[r.planId] ?? undefined}
              onDraft={(v) => setReasonDraft((d) => ({ ...d, [r.planId]: v }))}
              onSettle={() => r.planId in reasonDraft && settle(r.planId, reasonDraft[r.planId])}
              onUndo={() => settle(r.planId, null)}
              onQuickTrade={(target) => setQuickTradeRow(target)}
            />
          ))}
        </tbody>
      </table>
      <p style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 10 }}>
        滑点正=不利（买贵/卖贱），基准价优先手填挂单价 → 执行日开盘价 → 信号K线收盘兜底；
        完成度缺失表示未填计划数量；「疑未成交」= 执行日 5 个交易日后仍无关联成交，选择原因后落定。
        <br />
        待执行引擎计划 {plans.filter(isExecutablePlan).length} 条 · 台账为观察层数据，不构成买卖依据。
      </p>

      {/* 快捷成交对拍录入模态框 */}
      <QuickTradeModal
        open={Boolean(quickTradeRow)}
        onClose={() => setQuickTradeRow(null)}
        row={quickTradeRow}
        name={quickTradeRow ? nameOf(quickTradeRow.code) : ''}
      />
    </div>
  );
}

/** 单行渲染（含 suspect 确认与撤销控件及快捷对拍录入） */
function ExecRowView({ r, name, settling, reasonDraft, onDraft, onSettle, onUndo, onQuickTrade }: {
  r: ExecRow;
  name: string;
  settling: boolean;
  reasonDraft: ExecMissReason | undefined;
  onDraft: (v: ExecMissReason) => void;
  onSettle: () => void;
  onUndo: () => void;
  onQuickTrade: (r: ExecRow) => void;
}) {
  const meta = STATUS_META[r.status] ?? STATUS_META.pending;
  const settled = r.status === 'missed' || r.status === 'blocked';
  return (
    <tr>
      <td style={{ whiteSpace: 'nowrap' }}>
        <span className={`tag ${r.signalType === 'B' ? 'tag-up' : 'tag-down'}`}>{r.signalType}</span>
        {r.signalScope && <span className="tag tag-warn" style={{ marginLeft: 4 }}>{SCOPE_LABEL[r.signalScope]}</span>}
        {r.orphan && <span className="tag tag-warn" style={{ marginLeft: 4 }}>计划已删</span>}
        <div style={{ fontSize: 11, color: 'var(--text-faint)', marginTop: 2 }}>
          {r.sigDate ?? '—'}{r.execDate ? ` → ${r.execDate}` : ''}
        </div>
      </td>
      <td>{name ? `${name}(${r.code})` : r.code}</td>
      <td className="num">{r.planPrice != null ? r.planPrice.toFixed(2) : '—'}</td>
      <td className="num">
        {r.basePrice != null ? r.basePrice.toFixed(2) : '—'}
        {r.baseSource && (
          <span className="tag tag-warn" style={{ marginLeft: 4, fontSize: 10 }}>{BASE_LABEL[r.baseSource]}</span>
        )}
        {r.execOpen != null && r.sigClose != null && (
          <div style={{ fontSize: 10, color: 'var(--text-faint)' }} title="开盘滑点预算 (sigClose -> execOpen)">
            预算: {r.signalType === 'B'
              ? `${((r.execOpen / r.sigClose - 1) * 10000 >= 0 ? '+' : '')}${((r.execOpen / r.sigClose - 1) * 10000).toFixed(0)}`
              : `${((1 - r.execOpen / r.sigClose) * 10000 >= 0 ? '+' : '')}${((1 - r.execOpen / r.sigClose) * 10000).toFixed(0)}`}bp
          </div>
        )}
      </td>
      <td className="num">{r.fillPrice != null ? `${r.fillPrice.toFixed(2)} / ${r.fillQty?.toLocaleString()}` : '—'}</td>
      <td className={`num ${r.slipBp == null ? '' : r.slipBp >= 0 ? 'up' : 'down'}`}>
        {slipText(r.slipBp)}
        {r.slipBp != null && r.slipBp >= 150 && (
          <span className="tag tag-down" style={{ marginLeft: 4, fontSize: 10 }} title="正滑点偏大(≥150bp)，摩擦损耗偏高">偏高</span>
        )}
      </td>
      <td className="num">{r.fillRate != null ? `${(r.fillRate * 100).toFixed(0)}%` : '—'}</td>
      <td className="num">{r.delayDays != null ? `${r.delayDays} 天` : '—'}</td>
      <td>
        <span className={`tag ${meta.cls}`}>{meta.label}</span>
        {r.suspectMissed && <div style={{ fontSize: 11, color: 'var(--warn)', marginTop: 2 }}>疑未成交</div>}
      </td>
      <td style={{ fontSize: 12 }}>{r.missReason ? REASON_LABEL[r.missReason] : '—'}</td>
      <td style={{ whiteSpace: 'nowrap' }}>
        {r.status === 'pending' && (
          <Button
            size="small"
            type="primary"
            style={{ marginRight: 6 }}
            onClick={() => onQuickTrade(r)}
          >
            对拍录入
          </Button>
        )}
        {r.suspectMissed && (
          <span style={{ display: 'inline-flex', gap: 4 }}>
            <Select
              size="small" style={{ width: 110 }} value={reasonDraft} onChange={onDraft}
              placeholder="选原因" options={REASON_OPTIONS} />
            <Button size="small" type="primary" loading={settling} disabled={!reasonDraft} onClick={onSettle}>落定</Button>
          </span>
        )}
        {settled && (
          <button className="link-danger" disabled={settling} onClick={onUndo} style={{ fontSize: 11 }}>撤销</button>
        )}
      </td>
    </tr>
  );
}
