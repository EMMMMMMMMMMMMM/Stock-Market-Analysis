import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Input, Segmented } from 'antd';
import { useEtfHoldings } from '../../hooks/useEtfHoldings';
import DataStateView from '../DataStateView';

export default function EtfHoldingsPanel({ code }: { code: string }) {
  const { data, state, quote, retry, retryQuotes } = useEtfHoldings(code);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('权重');
  const [all, setAll] = useState(false);
  const rows = useMemo(() => (data?.items ?? []).filter(i => `${i.name}${i.code}`.toLowerCase().includes(search.trim().toLowerCase())).slice().sort((a, b) => {
    if (sort === '权重') return (b.weight ?? -Infinity) - (a.weight ?? -Infinity);
    const av = a.secid ? quote?.data[a.secid]?.changePct : undefined;
    const bv = b.secid ? quote?.data[b.secid]?.changePct : undefined;
    if (av == null) return bv == null ? 0 : 1;
    if (bv == null) return -1;
    return sort === '涨幅' ? bv - av : av - bv;
  }), [data, search, sort, quote]);
  const valid = data?.items.map(i => i.secid ? quote?.data[i.secid]?.changePct : undefined).filter((v): v is number => v != null && Number.isFinite(v)) ?? [];
  const times = Object.values(quote?.data ?? {}).map(q => q.asOf).filter((v): v is string => !!v).sort();
  const sources = [...new Set(Object.values(quote?.data ?? {}).map(q => q.source).filter(Boolean))];
  const timeLabel = (t: string) => new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  return <section className="panel sec detail-etf-panel" aria-label="ETF 成分与披露持仓">
    <div className="sec-title">ETF 成分观察 <span className="tag tag-accent">披露持仓</span></div>
    {state !== 'ok' ? <DataStateView state={state} onRetry={retry} failTitle="ETF 披露持仓获取失败" /> : !data?.items.length ? <DataStateView state="empty" onRetry={retry} emptyText="暂无披露股票持仓，债券／商品类基金可能不适用" /> : <>
      <div className="detail-meta">持仓截止 {data.asOf} · <a href={data.sourceUrl} target="_blank" rel="noreferrer">{data.source}</a></div>
      <p className="detail-meta">{data.scope}。占净值比例为披露日权重。</p>
      <div className="detail-etf-summary" aria-live="polite">已披露名单：<span className="up">上涨 {quote?.state === 'ok' ? valid.filter(v => v > 0).length : '—'}</span><span>平盘 {quote?.state === 'ok' ? valid.filter(v => v === 0).length : '—'}</span><span className="down">下跌 {quote?.state === 'ok' ? valid.filter(v => v < 0).length : '—'}</span><span>有效行情 {valid.length}／{data.items.length}</span></div>
      {quote?.state === 'fail' ? <div className="detail-meta">持仓股行情获取失败，涨跌幅暂不可用。<Button size="small" onClick={retryQuotes}>重试行情</Button></div> : quote?.state === 'loading' || !quote ? <div className="list-skeleton" aria-label="持仓股行情加载中"><div className="list-skeleton-row" /></div> : <div className="detail-meta">{times.length ? `行情源时间 ${timeLabel(times[0])}${times.at(-1) !== times[0] ? ` ～ ${timeLabel(times.at(-1)!)}` : ''}` : `行情获取时间 ${quote.fetchedAt ? timeLabel(quote.fetchedAt) : '—'}`}{valid.length < data.items.length && ' · 部分证券行情缺失'}</div>}
      <div className="detail-etf-tools"><Segmented value={sort} options={['权重', '涨幅', '跌幅']} onChange={v => setSort(String(v))} /><Input aria-label="搜索 ETF 持仓" placeholder="搜索名称或代码" value={search} onChange={e => setSearch(e.target.value)} allowClear /></div>
      {sources.length > 0 && <div className="detail-meta">行情来源：{sources.join('、')}</div>}
      <div className="detail-table-scroll"><table className="mini-table"><thead><tr><th>股票名称</th><th>代码</th><th>当日涨跌幅</th><th>披露占净值比例</th></tr></thead><tbody>{rows.slice(0, all || search ? undefined : 10).map(i => { const pct = i.secid ? quote?.data[i.secid]?.changePct : undefined; return <tr key={i.secid ?? i.code}><td>{i.route ? <Link to={`/stock/${i.route}`}>{i.name}</Link> : i.name}</td><td className="num">{i.code}</td><td className={`num ${pct != null && pct > 0 ? 'up' : pct != null && pct < 0 ? 'down' : ''}`}>{pct == null ? '—' : `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`}</td><td className="num">{i.weight == null ? '—' : `${i.weight.toFixed(2)}%`}</td></tr>; })}</tbody></table></div>
      {!rows.length && <p className="detail-empty">没有匹配的持仓股</p>}
      {rows.length > 10 && !search && <button className="ghost-btn detail-expand" aria-expanded={all} onClick={() => setAll(v => !v)}>{all ? '收起至前 10 只' : `查看全部已披露 ${rows.length} 只`}</button>}
    </>}
  </section>;
}
