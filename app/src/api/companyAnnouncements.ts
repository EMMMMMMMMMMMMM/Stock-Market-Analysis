import type { StockNews } from '../core/sector';

export interface CompanyAnnouncement extends StockNews { kind: 'announcement'; topics: string[]; noticeDate: string; publishedAt: string | null }
export interface AnnouncementPage { code: string; page: number; pageSize: number; total: number; items: CompanyAnnouncement[]; source: string; fetchedAt: string }

export async function fetchAnnouncements(code: string, page: number, signal: AbortSignal): Promise<AnnouncementPage> {
  const response = await fetch(`/api/announcements/${code}?page=${page}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]) });
  if (!response.ok) throw new Error('公司公告获取失败');
  const data = await response.json() as AnnouncementPage;
  if (data.code !== code || data.page !== page || !Array.isArray(data.items) || !Number.isInteger(data.total) || data.total < 0 || data.pageSize !== 100) throw new Error('公告响应无效');
  if (data.items.some(item => !item.id || !item.title || !item.time || !Array.isArray(item.topics) || !item.url?.startsWith(`https://data.eastmoney.com/notices/detail/${code}/`))) throw new Error('公告条目无效');
  return data;
}
