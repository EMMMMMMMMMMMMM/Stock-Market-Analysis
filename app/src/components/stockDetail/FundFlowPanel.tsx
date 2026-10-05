import { useState } from 'react';
import DataStateView from '../DataStateView';
import type { DetailFundFlow } from '../../api/detailFundFlow';
import { formatFlow, summarizeFundFlow } from '../../core/detailPresentation';

export default function FundFlowPanel({ data, state, onRetry, etf = false, supported = true }: { data: DetailFundFlow | null; state: 'loading' | 'ok' | 'fail'; onRetry: () => void; etf?: boolean; supported?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const summary = summarizeFundFlow(data?.data ?? []);
  const max = Math.max(1, ...summary.days.map(d => Math.abs(d.main)));
  return <section className="panel sec detail-focus-panel" aria-label="资金动态">
    <div className="sec-title">资金动态 {data && <span className="detail-meta">{data.basis === 'sina' ? '大额＝超大单＋大单' : '主力＝超大单＋大单'}</span>}</div>
    {!supported ? <DataStateView state="empty" onRetry={onRetry} emptyText="此品种暂不支持资金数据" /> : state !== 'ok' || !summary.latest ? <><DataStateView state={state === 'ok' ? 'empty' : state} onRetry={onRetry} failTitle="资金数据获取失败" emptyText="暂无有效资金流数据" />{etf && state === 'fail' && <div className="detail-meta">当前 ETF 资金源不可用；个股资金备源不适用于 ETF。</div>}</> : <>
      <div className="detail-meta">数据日期 {summary.latest.date} · 来源：<a href={data?.sourceUrl} target="_blank" rel="noreferrer">{data?.source}</a></div>
      <div className="detail-metrics">
        <div><span>最新{data?.mainLabel}</span><b className={`num ${summary.latest.main > 0 ? 'up' : summary.latest.main < 0 ? 'down' : ''}`}>{formatFlow(summary.latest.main)}</b></div>
        <div><span>{summary.count === 5 ? '近 5 日合计' : `已获取 ${summary.count}／5 日合计`}</span><b className={`num ${summary.total > 0 ? 'up' : summary.total < 0 ? 'down' : ''}`}>{formatFlow(summary.total)}</b></div>
      </div>
      <div className="detail-meta">{data?.mainLabel}占比 <b className="num">{summary.latest.mainPct != null && Number.isFinite(summary.latest.mainPct) ? `${summary.latest.mainPct.toFixed(2)}%` : '—'}</b></div>
      <svg className="fund-trend" viewBox="0 0 360 110" role="img" aria-label={`最近 ${summary.days.length} 个有效交易日${data?.mainLabel}趋势`}>
        <line x1="0" x2="360" y1="47" y2="47" stroke="var(--border)" />
        {summary.days.map((d, i) => { const width = 360 / summary.days.length; const h = Math.abs(d.main) / max * 38; return <g key={d.date}><title>{d.date} {data?.mainLabel} {formatFlow(d.main)}</title><rect x={i * width + width * .2} y={d.main >= 0 ? 47 - h : 47} width={width * .6} height={Math.max(1, h)} fill={d.main > 0 ? 'var(--up)' : d.main < 0 ? 'var(--down)' : 'var(--text-dim)'} /><text x={(i + .5) * width} y="101" textAnchor="middle" fill="var(--text-dim)" fontSize="9">{d.date.slice(5)}</text></g>; })}
      </svg>
      <div className="detail-meta">{data?.definition} 净流入不等同于机构建仓。</div>
      <button className="ghost-btn detail-expand" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>{expanded ? '收起资金明细' : '查看资金明细'}</button>
      {expanded && <div className="detail-table-scroll"><table className="mini-table"><thead><tr><th>日期</th><th>{data?.mainLabel}</th>{data?.labels.map(label => <th key={label}>{label}</th>)}</tr></thead><tbody>{summary.days.slice().reverse().map(d => <tr key={d.date}><td>{d.date}</td>{[d.main, ...d.breakdown].map((v, i) => <td key={i} className={v > 0 ? 'up' : v < 0 ? 'down' : ''}>{formatFlow(v)}</td>)}</tr>)}</tbody></table></div>}
    </>}
  </section>;
}
