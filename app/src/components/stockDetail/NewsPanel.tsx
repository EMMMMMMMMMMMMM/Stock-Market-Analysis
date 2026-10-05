import { useState } from 'react';
import type { StockNews } from '../../core/sector';
import { describeNews, recentRiskAnnouncement, MESSAGE_CATEGORIES, type EventMessage } from '../../core/detailPresentation';
import { useCompanyAnnouncements } from '../../hooks/useCompanyAnnouncements';
import DataStateView from '../DataStateView';
import MessageList from './MessageList';

export default function NewsPanel({ news, onRetry, companyCode }: { news: StockNews[] | null | undefined; onRetry: () => void; companyCode?: string }) {
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState('全部');
  const [source, setSource] = useState(companyCode ? 'announcement' : 'news');
  const announcements = useCompanyAnnouncements(companyCode);
  const risk = recentRiskAnnouncement(announcements.data?.items ?? [], new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }));
  const isAnnouncement = !!companyCode && source === 'announcement';
  const data: EventMessage[] | null | undefined = isAnnouncement ? announcements.state === 'loading' ? undefined : announcements.state === 'fail' ? null : announcements.data?.items : news;
  const items = data?.filter(n => filter === '全部' || describeNews(n).category === filter) ?? [];
  const counts = Object.fromEntries(MESSAGE_CATEGORIES.map(c => [c, c === '全部' ? data?.length ?? 0 : data?.filter(n => describeNews(n).category === c).length ?? 0]));
  const changeSource = (next: string) => { setSource(next); setFilter('全部'); setExpanded(false); };
  return <section className="panel sec detail-news-panel" aria-label="消息与事件">
    <div className="sec-title">消息与事件 <span className="detail-meta">公告类别／标题分类提示 · 原文为准</span></div>
    {risk && <div className="detail-risk-notice" role="status"><b>近 30 日风险公告</b> · {risk.noticeDate ?? risk.time.slice(0, 10)}<br /><a href={risk.url} target="_blank" rel="noreferrer">{risk.title}</a><div className="detail-meta">公司公告提示，具体风险与核查结果以原文为准。</div></div>}
    {companyCode && <div className="detail-news-sources" role="group" aria-label="消息来源">{[['announcement', '公司公告'], ['news', '相关新闻']].map(([key, label]) => <button key={key} className={`period-tab ${source === key ? 'active' : ''}`} aria-pressed={source === key} onClick={() => changeSource(key)}>{label}{key === 'announcement' ? announcements.data ? `（${announcements.data.items.length}）` : '' : news ? `（${news.length}）` : ''}</button>)}</div>}
    {data == null ? <DataStateView state={data === null ? 'fail' : 'loading'} onRetry={isAnnouncement ? announcements.retry : onRetry} failTitle={isAnnouncement ? '公司公告获取失败' : '相关新闻获取失败'} /> : <>
      <div className="detail-meta detail-news-scope">{isAnnouncement ? `已加载 ${data.length} 条公司公告 · 上游共 ${announcements.data?.total ?? 0} 条${data.length ? ` · 日期范围 ${data.at(-1)?.time.slice(0, 10)} 至 ${data[0].time.slice(0, 10)}` : ''}` : `最新一页相关新闻 ${data.length} 条` }。分类仅统计已加载内容。</div>
      <div className="detail-news-filters">{MESSAGE_CATEGORIES.filter(f => isAnnouncement ? f !== '相关资讯' : f !== '其他公告').map(f => <button key={f} className={`period-tab ${filter === f ? 'active' : ''}`} onClick={() => { setFilter(f); setExpanded(false); }}>{f}（{counts[f]}）</button>)}</div>
      {items.length === 0 ? <DataStateView state="empty" onRetry={onRetry} emptyText={data.length === 0 ? isAnnouncement ? '公告源当前未返回本公司的公告' : '当前未返回相关新闻' : isAnnouncement ? '已加载公告中没有此类消息，可切回全部或加载更早公告' : '已加载相关新闻中未匹配此类标题，可切回全部'} /> : <MessageList items={items.slice(0, expanded ? undefined : 5)} />}
      {items.length > 5 && <button className="ghost-btn detail-expand" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>{expanded ? '收起消息' : `查看全部 ${items.length} 条消息`}</button>}
      {isAnnouncement && announcements.moreState === 'fail' && <p className="detail-meta" role="status">更早公告获取失败，已加载内容仍可查看。</p>}
      {isAnnouncement && announcements.hasMore && <button className="ghost-btn detail-expand" disabled={announcements.moreState === 'loading'} onClick={announcements.loadMore}>{announcements.moreState === 'loading' ? '正在加载更早公告…' : announcements.moreState === 'fail' ? '重试加载更早公告' : '加载更早公告'}</button>}
    </>}
  </section>;
}
