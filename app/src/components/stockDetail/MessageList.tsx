import { describeNews, type EventMessage } from '../../core/detailPresentation';

/** 公告和新闻共用排版，来源与日期保留各自真实口径。 */
export default function MessageList({ items }: { items: EventMessage[] }) {
  return <ul className="detail-news-list">{items.map((n, i) => { const desc = describeNews(n); return <li key={n.id ?? `${n.time}-${i}`}>
    <div className="detail-meta"><time>{n.kind === 'announcement' ? n.publishedAt ? '发布于 ' : '公告日期 ' : ''}{n.time}</time><span>{n.source}</span><span className="tag">{desc.category}</span>{desc.progress && <span className="tag tag-warn">{desc.progress}</span>}{n.kind === 'announcement' && n.publishedAt && n.noticeDate && <span>公告日期 {n.noticeDate}</span>}</div>
    {n.url ? <a href={n.url} target="_blank" rel="noreferrer">{n.title}</a> : <span>{n.title}</span>}
  </li>; })}</ul>;
}
