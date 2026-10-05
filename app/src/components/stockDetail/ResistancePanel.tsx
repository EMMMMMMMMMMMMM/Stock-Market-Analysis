import { useState } from 'react';
import type { ResLevel } from '../../core/resistance';
import { nearestResistance } from '../../core/detailPresentation';
import DataStateView from '../DataStateView';

export default function ResistancePanel({ levels, state, barCount, livePrice, basisDate, period, activeKey, onHover, onRetry }: {
  levels: ResLevel[]; state: 'loading' | 'ok' | 'fail' | 'empty'; barCount: number; livePrice: boolean; basisDate?: string; period: string; activeKey: string | null; onHover: (key: string | null) => void; onRetry: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const sorted = nearestResistance(levels);
  const visible = expanded ? sorted : sorted.slice(0, 3);
  return <section className="panel sec detail-focus-panel" aria-label="压力位提示">
    <div className="sec-title">压力位提示 <span className="detail-meta">距现价由近到远</span></div>
    <div className="detail-meta">日 K 依据 {basisDate ?? '—'}{!livePrice && ' · 报价不可用，按最近收盘价参照'}</div>
    {state !== 'ok' ? <DataStateView state={state} onRetry={onRetry} failTitle="日 K 获取失败，无法计算压力位" emptyText="暂无日 K 数据" /> : barCount < 25 ? <DataStateView state="empty" onRetry={onRetry} emptyText="数据不足，需至少 25 根日 K" /> : sorted.length === 0 ? <p className="detail-empty">当前计算范围内未识别到显著上方压力位。</p> : <>
      <div className="detail-res-list">{visible.map((l, i) => <div key={l.key} className={`detail-res-row ${activeKey === l.key ? 'active' : ''}`} onMouseEnter={() => onHover(l.key)} onMouseLeave={() => onHover(null)}>
        <div><span className="detail-meta">{i === 0 ? '最近压力' : `第 ${i + 1} 道压力`}</span><b className="num">{l.value.toFixed(3).replace(/0$/, '')}</b><span className="num detail-distance">+{l.distPct.toFixed(2)}%</span></div>
        <div className="detail-meta">{l.name} · 强度 {l.strength}／100{expanded && l.touchDates?.length ? ` · 最近触及 ${l.touchDates[0]}` : ''}</div>
      </div>)}</div>
      {sorted.length > 3 && <button className="ghost-btn detail-expand" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>{expanded ? '收起压力位' : `查看全部 ${sorted.length} 个压力位`}</button>}
    </>}
    <div className="detail-meta">{period === 'intraday' ? '分时图不叠加压力线；切换日 K 可查看。' : '图中压力线范围与显隐通过“图表标注”调整。'} 强度沿用现有历史校准口径。</div>
  </section>;
}
